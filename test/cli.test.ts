import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from './support/harness.ts';
import { setupTestDb, teardownTestDb } from './helpers.ts';

const root = join(import.meta.dirname, '..');
const metadata = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

function run(...args: string[]) {
  const home = setupTestDb();
  try {
    const result = spawnSync(process.execPath, [join(root, 'src/index.ts'), ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', timeout: 15_000,
    });
    if (result.error) throw result.error;
    expect(existsSync(join(home, '.claude/settings.json'))).toBe(false);
    expect(existsSync(join(home, 'hook-token'))).toBe(false);
    return result;
  } finally {
    teardownTestDb(home);
  }
}

describe('command line', () => {
  it('asking_for_install_help_does_not_change_settings', () => {
    const result = run('install', '--help');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('install-service');
    expect(result.stdout).toContain('--port');
  });

  it('the_reported_version_matches_the_package_without_running_the_command', () => {
    const result = run('install', '--version');
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(metadata.version);
  });

  it('rejects_a_partial_port_number_before_taking_any_action', () => {
    const result = run('install', '--port', '9000abc');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--port');
  });

  it('refuses_ambiguous_commands_and_unknown_options_before_changing_settings', () => {
    for (const args of [['uninstall', 'install'], ['install', '--hepl'], ['install', '--local', '--lan']]) {
      const result = run(...args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('--help');
    }
  });
});
