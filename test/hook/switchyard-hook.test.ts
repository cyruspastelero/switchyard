import { describe, it, expect, beforeAll, afterAll } from '../support/harness.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import fs from 'node:fs';
import { setupTestDb, teardownTestDb, authenticate, authedFetch } from '../helpers.ts';

const execFileAsync = promisify(execFile);
const tmpDir = setupTestDb();

const { createServer } = await import('../../src/server.ts');

let stop: () => void;
let f: ReturnType<typeof authedFetch>;
const PORT = 14283;
const BASE = `http://localhost:${PORT}`;
const HOOK_SCRIPT = path.resolve(import.meta.dirname, '../../src/hook/switchyard-hook.js');

const TOKEN_FILE = path.join(tmpDir, 'hook-token');
let previousToken: string | null = null;

beforeAll(async () => {
  const server = createServer(PORT, true);
  stop = server.stop;
  server.start();
  await new Promise((resolve) => setTimeout(resolve, 500));
  const cookie = await authenticate(BASE, server.accessCode);
  f = authedFetch(cookie);

  // Save any existing token, then write the test server's hook token
  try {
    previousToken = fs.readFileSync(TOKEN_FILE, 'utf-8');
  } catch {
    previousToken = null;
  }
  fs.writeFileSync(TOKEN_FILE, server.hookToken, 'utf-8');
});

afterAll(() => {
  // Restore previous token file state
  if (previousToken !== null) {
    fs.writeFileSync(TOKEN_FILE, previousToken, 'utf-8');
  } else {
    try {
      fs.unlinkSync(TOKEN_FILE);
    } catch {
      // best-effort
    }
  }
  stop();
  teardownTestDb(tmpDir);
});

function runHook(stdin: string, env: Record<string, string> = {}): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'node',
      [HOOK_SCRIPT],
      {
        env: {
          ...process.env,
          SWITCHYARD_PORT: String(PORT),
          SWITCHYARD_HOST: 'localhost',
          ...env,
        },
        timeout: 5000,
      },
      (error, stdout, stderr) => {
        if (error) return reject(error);
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
    if (child.stdin) {
      child.stdin.write(stdin);
      child.stdin.end();
    }
  });
}

describe('hook — event posting', () => {
  it('posts an event to the server', async () => {
    await runHook(
      JSON.stringify({
        tool_name: 'Read',
        tool_input: { file_path: '/tmp/test.ts' },
        session_id: 'hook-test-sess',
        agent_id: 'main',
      }),
      { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse' },
    );

    const res = await f(`${BASE}/api/agents`);
    const agents = await res.json();
    expect(agents.some((a: any) => a.id === 'hook-test-sess:main')).toBe(true);
  });

  it('a_notification_keeps_its_message_and_type_so_idle_reminders_can_be_told_from_prompts', async () => {
    await runHook(
      JSON.stringify({
        session_id: 'hook-notify-sess',
        hook_event_name: 'Notification',
        message: 'Claude is waiting for your input',
        notification_type: 'idle_prompt',
      }),
    );

    const res = await f(`${BASE}/api/events?agent_id=${encodeURIComponent('hook-notify-sess:main')}`);
    const events = await res.json();
    const stored = events.find((e: any) => e.event_type === 'Notification' && e.session_id === 'hook-notify-sess');
    expect(JSON.parse(stored.tool_input)).toEqual({ message: 'Claude is waiting for your input', notification_type: 'idle_prompt' });
  });

  it('uses_the_reported_working_folder_and_keeps_a_short_tool_result', async () => {
    await runHook(JSON.stringify({
      session_id: 'hook-result', hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: tmpDir,
      tool_response: { stdout: 'Tests passed', private_field: 'omit this' },
    }));
    const events = await (await f(BASE + '/api/events?agent_id=hook-result%3Amain')).json();
    expect(JSON.parse(events[0].tool_output)).toEqual({ preview: 'Tests passed' });
    const agents = await (await f(BASE + '/api/agents')).json();
    expect(agents.find((a: { id: string }) => a.id === 'hook-result:main')?.cwd).toBe(tmpDir);
  });

  it('a_write_larger_than_the_servers_body_limit_is_still_recorded_with_its_line_count', async () => {
    await runHook(JSON.stringify({
      session_id: 'hook-big', hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: tmpDir,
      tool_input: { file_path: '/tmp/big.txt', content: ('x'.repeat(99) + '\n').repeat(20_000) }, // 2 MB
    }));
    const events = await (await f(BASE + '/api/events?agent_id=hook-big%3Amain')).json();
    expect(JSON.parse(events[0].tool_input)).toEqual({ file_path: '/tmp/big.txt', added_lines: 20_001 });
  });

  it('an_edit_keeps_its_line_counts_and_short_fields_unchanged', async () => {
    await runHook(JSON.stringify({
      session_id: 'hook-edit', hook_event_name: 'PreToolUse', tool_name: 'Edit', cwd: tmpDir,
      tool_input: { file_path: '/tmp/a.ts', old_string: 'a\nb', new_string: 'a\nb\nc' },
    }));
    const events = await (await f(BASE + '/api/events?agent_id=hook-edit%3Amain')).json();
    expect(JSON.parse(events[0].tool_input)).toEqual({ file_path: '/tmp/a.ts', removed_lines: 2, added_lines: 3 });
  });

  it('reports_a_tool_failure_without_a_tool_response', async () => {
    await runHook(JSON.stringify({
      session_id: 'hook-failed', hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', error: 'Command failed',
    }));
    const events = await (await f(BASE + '/api/events?agent_id=hook-failed%3Amain')).json();
    expect(JSON.parse(events[0].tool_output)).toEqual({ is_error: true, error: 'Command failed' });
  });

  it('handles subagent events', async () => {
    await runHook(
      JSON.stringify({
        session_id: 'hook-test-sess',
        agent_id: 'sub-xyz',
      }),
      { CLAUDE_HOOK_EVENT_NAME: 'SubagentStart' },
    );

    const res = await f(`${BASE}/api/agents`);
    const agents = await res.json();
    expect(agents.some((a: any) => a.id === 'hook-test-sess:sub-xyz')).toBe(true);
  });
});

describe('hook — instruction delivery', () => {
  it('delivers_instructions_as_async_hook_context_without_changing_tool_permissions', async () => {
    // Create an instruction (authed)
    await f(`${BASE}/api/instructions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target_agent_id: 'hook-test-sess:main',
        message: 'Switch to tests',
      }),
    });

    const { stdout, stderr } = await runHook(
      JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        session_id: 'hook-test-sess',
        agent_id: 'main',
      }),
      { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse' },
    );

    expect(stderr).toBe('');
    expect(JSON.parse(stdout)).toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: '[Switchyard] Switch to tests' },
    });
  });

  it('does not fetch instructions on PostToolUse', async () => {
    await f(`${BASE}/api/instructions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target_agent_id: 'hook-test-sess:main',
        message: 'Should not appear',
      }),
    });

    const { stdout, stderr } = await runHook(
      JSON.stringify({
        tool_name: 'Bash',
        session_id: 'hook-test-sess',
        agent_id: 'main',
      }),
      { CLAUDE_HOOK_EVENT_NAME: 'PostToolUse' },
    );

    expect(stderr).not.toContain('Should not appear');
    expect(stdout).toBe('');
  });
});

describe('hook — resilience', () => {
  it('exits 0 when server is down', async () => {
    const { stderr } = await runHook(
      JSON.stringify({
        tool_name: 'Read',
        session_id: 'offline-sess',
        agent_id: 'main',
      }),
      {
        CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
        SWITCHYARD_PORT: '19999',
      },
    );
    expect(typeof stderr).toBe('string');
  });

  it('exits 0 with empty stdin', async () => {
    const { stderr } = await runHook('', {
      CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
    });
    expect(typeof stderr).toBe('string');
  });

  it('exits 0 with invalid JSON stdin', async () => {
    const { stderr } = await runHook('not valid json{{{', {
      CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
    });
    expect(typeof stderr).toBe('string');
  });
});

describe('hook server address', () => {
  it('defaults_to_the_ipv4_loopback_the_server_binds_not_a_name_that_may_resolve_elsewhere', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(HOOK_SCRIPT, 'utf8');
    expect(source).toMatch(/const SERVER_HOST = [^\n]*\|\| '127\.0\.0\.1';/);
  });
});
