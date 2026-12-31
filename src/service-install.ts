// Runs the server as a macOS LaunchAgent so it survives the terminal (or agent session) that started it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveDataDir } from './paths.ts';

export const SERVICE_LABEL = 'ph.pastelero.switchyard.server';

export interface ServiceOptions {
  readonly plistPath: string;
  readonly programArguments: readonly string[];
  readonly workingDirectory: string;
  readonly logPath: string;
  readonly pathEnv: string;
  /** Switchyard's own settings, copied so the service uses the same data folder and limits as the shell that installed it. */
  readonly environment?: Readonly<Record<string, string>>;
  readonly uid: number;
  readonly platform: NodeJS.Platform;
  /** Runs `launchctl <args>`; throws when launchctl fails. */
  readonly launchctl: (args: readonly string[]) => void;
  /** Blocks for `ms` milliseconds between load attempts. */
  readonly wait: (ms: number) => void;
}

/** `bootout` returns before the old agent is gone, and `bootstrap` fails with error 5 until it is. */
const LOAD_ATTEMPTS = 10;
const LOAD_RETRY_MS = 300;

/**
 * PATH for the service: node's own directory and the system directories that hold git and lsof. The shell's PATH
 * is not copied, because it can carry project-local or user-writable directories the server would then run tools from.
 */
function servicePath(): string {
  return [path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
}

const SERVICE_SETTINGS = ['SWITCHYARD_DATA_DIR', 'SWITCHYARD_CLAUDE_HOME', 'SWITCHYARD_EVENT_RETENTION_DAYS', 'SWITCHYARD_COST_PER_TOOL_CALL'] as const;

/** The Switchyard settings in `env` that the server reads. Nothing else from the shell reaches the service. */
export function serviceEnvironment(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const name of SERVICE_SETTINGS) {
    const value = env[name];
    if (value) kept[name] = name === 'SWITCHYARD_DATA_DIR' || name === 'SWITCHYARD_CLAUDE_HOME' ? path.resolve(value) : value;
  }
  return kept;
}

/** Options for this machine: the same node binary, loader flags and entry script that are running now. */
export function defaultServiceOptions(port: number): ServiceOptions {
  const entry = path.resolve(process.argv[1]);
  return {
    plistPath: path.join(os.homedir(), 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`),
    // Node runs the TypeScript entry directly (type stripping); execArgv carries any flags it was started with.
    programArguments: [process.execPath, ...process.execArgv, entry, 'start', '--local', '--port', String(port)],
    workingDirectory: path.resolve(import.meta.dirname, '..'),
    logPath: path.join(resolveDataDir(), 'server.log'),
    pathEnv: servicePath(),
    environment: serviceEnvironment(process.env),
    uid: os.userInfo().uid,
    platform: process.platform,
    launchctl: (args) => {
      execFileSync('/bin/launchctl', [...args], { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf-8' });
    },
    wait: (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); },
  };
}

function xml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function buildServicePlist(opts: ServiceOptions): string {
  const args = opts.programArguments.map((a) => `    <string>${xml(a)}</string>`).join('\n');
  const settings = Object.entries(opts.environment ?? {})
    .map(([name, value]) => `\n    <key>${xml(name)}</key><string>${xml(value)}</string>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>WorkingDirectory</key><string>${xml(opts.workingDirectory)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(opts.pathEnv)}</string>${settings}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(opts.logPath)}</string>
  <key>StandardErrorPath</key><string>${xml(opts.logPath)}</string>
</dict>
</plist>
`;
}

function requireMac(opts: ServiceOptions): void {
  if (opts.platform !== 'darwin') throw new Error('The server LaunchAgent is only available on macOS');
}

/** Unloads the agent. "Not loaded" is the normal case on a first install, so that failure is reported, not fatal. */
function unload(opts: ServiceOptions): void {
  try {
    opts.launchctl(['bootout', `gui/${opts.uid}/${SERVICE_LABEL}`]);
  } catch (err) {
    console.log(`  (was not loaded: ${firstLine(err)})`);
  }
}

function firstLine(err: unknown): string {
  const e = err as { stderr?: string; message?: string };
  return (e.stderr || e.message || String(err)).trim().split('\n')[0];
}

function load(opts: ServiceOptions): void {
  for (let attempt = 1; ; attempt++) {
    try {
      opts.launchctl(['bootstrap', `gui/${opts.uid}`, opts.plistPath]);
      return;
    } catch (err) {
      if (attempt >= LOAD_ATTEMPTS) {
        throw new Error(`Could not load the Switchyard server LaunchAgent (${opts.plistPath}): ${firstLine(err)}`);
      }
      opts.wait(LOAD_RETRY_MS);
    }
  }
}

export function installService(opts: ServiceOptions): void {
  requireMac(opts);
  console.log('\n  Installing the Switchyard server LaunchAgent...\n');
  fs.mkdirSync(path.dirname(opts.plistPath), { recursive: true });
  fs.mkdirSync(path.dirname(opts.logPath), { recursive: true });
  // Owner-only: the log can hold paths and project names (older builds also wrote the access code).
  fs.closeSync(fs.openSync(opts.logPath, 'a', 0o600));
  fs.chmodSync(opts.logPath, 0o600);
  fs.writeFileSync(opts.plistPath, buildServicePlist(opts), { mode: 0o644 });
  unload(opts);
  load(opts);
  console.log(`  LaunchAgent: ${opts.plistPath}`);
  console.log(`  Log: ${opts.logPath}`);
  console.log('  Access code: menu bar icon > Copy dashboard access code, or `node src/index.ts access-code`.');
  console.log('  The server now starts at login and restarts if it stops.\n');
}

export function uninstallService(opts: ServiceOptions): void {
  requireMac(opts);
  console.log('\n  Removing the Switchyard server LaunchAgent...\n');
  unload(opts);
  fs.rmSync(opts.plistPath, { force: true });
  console.log(`  Removed ${opts.plistPath}. The log and data stay in place.\n`);
}
