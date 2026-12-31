import { describe, it, expect, beforeAll, afterAll } from '../support/harness.ts';
import { setupTestDb, teardownTestDb, authenticate, authedFetch, hookFetch } from '../helpers.ts';

const tmpDir = setupTestDb();

const { createServer } = await import('../../src/server.ts');

let stop: () => void;
let f: ReturnType<typeof authedFetch>;
let hf: ReturnType<typeof hookFetch>;
const PORT = 14280;
const BASE = `http://localhost:${PORT}`;

beforeAll(async () => {
  const server = createServer(PORT);
  stop = server.stop;
  server.start();
  await new Promise((resolve) => setTimeout(resolve, 500));
  const cookie = await authenticate(BASE, server.accessCode);
  f = authedFetch(cookie);
  hf = hookFetch(server.hookToken);
});

afterAll(() => {
  stop();
  teardownTestDb(tmpDir);
});

async function post(path: string, body: unknown) {
  return hf(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/events', () => {
  it('accepts a valid event', async () => {
    const res = await post('/api/events', {
      session_id: 'test-sess',
      agent_id: 'main',
      event_type: 'pre_tool_use',
      tool_name: 'Read',
      tool_input: { file_path: '/tmp/test.ts' },
    });
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.id).toBeGreaterThan(0);
    expect(data.agent_id).toBe('test-sess:main');
  });

  it('rejects missing session_id', async () => {
    const res = await post('/api/events', {
      event_type: 'pre_tool_use',
    });
    expect(res.status).toBe(400);
  });

  it('rejects missing event_type', async () => {
    const res = await post('/api/events', {
      session_id: 'test-sess',
    });
    expect(res.status).toBe(400);
  });

  it('rejects invalid JSON', async () => {
    const res = await hf(`${BASE}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json{{{',
    });
    expect(res.status).toBe(400);
  });

  it('accepts subagent events', async () => {
    const res = await post('/api/events', {
      session_id: 'test-sess',
      agent_id: 'sub-abc123',
      event_type: 'subagent_start',
    });
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.agent_id).toBe('test-sess:sub-abc123');
  });
});

describe('GET /api/events', () => {
  it('returns events with default pagination', async () => {
    const res = await f(`${BASE}/api/events`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(Array.isArray(data)).toBe(true);
    expect(data.length).toBeGreaterThanOrEqual(1);
  });

  it('filters_by_agent_before_paginating', async () => {
    for (const id of ['one', 'two', 'one', 'three']) {
      await post('/api/events', { session_id: 'filter', agent_id: id, event_type: 'PreToolUse', tool_name: 'Read' });
    }
    const events = await (await f(BASE + '/api/events?agent_id=filter%3Aone&limit=2')).json();
    expect(events.map((event: { agent_id: string }) => event.agent_id)).toEqual(['filter:one', 'filter:one']);
    const older = await (await f(BASE + '/api/events?agent_id=filter%3Aone&limit=1&offset=1')).json();
    expect(older[0].id).toBe(events[1].id);
  });

  it('respects limit parameter', async () => {
    const res = await f(`${BASE}/api/events?limit=1`);
    const data = await res.json();
    expect(data.length).toBe(1);
  });
});

describe('auto-mission creation', () => {
  it('creates a mission from cwd when main agent sends first event', async () => {
    const res = await post('/api/events', {
      session_id: 'auto-cwd-sess',
      agent_id: 'main',
      event_type: 'pre_tool_use',
      tool_name: 'Read',
      tool_input: { file_path: '/tmp/test.ts' },
      cwd: '/projects/my-cool-app',
    });
    expect(res.status).toBe(201);

    const missionsRes = await f(`${BASE}/api/missions`);
    const missions = await missionsRes.json();
    const created = missions.find((m: any) => m.title === 'my-cool-app');
    expect(created).toBeDefined();
    expect(created.status).toBe('active');
  });

  it('creates a mission from subagent_start description', async () => {
    const res = await post('/api/events', {
      session_id: 'auto-sub-sess',
      agent_id: 'main',
      event_type: 'subagent_start',
      tool_input: { description: 'Implement user authentication flow' },
    });
    expect(res.status).toBe(201);

    const missionsRes = await f(`${BASE}/api/missions`);
    const missions = await missionsRes.json();
    const created = missions.find((m: any) => m.title === 'Implement user authentication flow');
    expect(created).toBeDefined();
    expect(created.status).toBe('active');
  });

  it('a_secret_in_a_subagent_prompt_never_becomes_a_mission_title', async () => {
    const key = 'sk-' + 'abcdefghijklmnopqrstuvwxyz012345';
    await post('/api/events', {
      session_id: 'auto-secret-sess', agent_id: 'main', event_type: 'subagent_start',
      tool_input: { prompt: `Use API key ${key} to test the billing flow` },
    });
    const missions = await (await f(`${BASE}/api/missions`)).json();
    expect(missions.some((m: any) => m.title.includes(key))).toBe(false);
    expect(missions.some((m: any) => m.title.includes('to test the billing flow'))).toBe(true);
  });

  it('auto-completes the mission when a Stop event arrives', async () => {
    // First event creates an active mission
    await post('/api/events', {
      session_id: 'auto-stop-sess',
      agent_id: 'main',
      event_type: 'subagent_start',
      tool_input: { description: 'Refactor database layer thoroughly' },
    });

    // Stop event should mark it completed
    await post('/api/events', {
      session_id: 'auto-stop-sess',
      agent_id: 'main',
      event_type: 'stop',
    });

    const missionsRes = await f(`${BASE}/api/missions`);
    const missions = await missionsRes.json();
    const mission = missions.find((m: any) => m.title === 'Refactor database layer thoroughly');
    expect(mission).toBeDefined();
    expect(mission.status).toBe('completed');
  });

  it('does NOT create a mission when description looks like a shell command', async () => {
    const beforeRes = await f(`${BASE}/api/missions`);
    const before = await beforeRes.json();
    const beforeCount = before.length;

    await post('/api/events', {
      session_id: 'auto-junk-sess',
      agent_id: 'main',
      event_type: 'subagent_start',
      tool_input: { description: 'curl https://example.com/api/data' },
    });

    const afterRes = await f(`${BASE}/api/missions`);
    const after = await afterRes.json();
    // No new mission should have been created for junk input
    const junkMission = after.find((m: any) => m.title === 'curl https://example.com/api/data');
    expect(junkMission).toBeUndefined();
    // Count should not have grown (or may have grown by cwd fallback — but no cwd provided here)
    expect(after.length).toBe(beforeCount);
  });
});

describe('finishing a turn', () => {
  it('a_subagent_stop_completes_its_mission_and_releases_work_that_depends_on_it', async () => {
    const source = { session_id: 'group', agent_id: 'worker' };
    await post('/api/events', { ...source, event_type: 'SubagentStart', tool_input: { description: 'Organize test reports' } });
    const tasks = async () => (await f(BASE + '/api/missions')).json() as Promise<{ id: string; title: string; status: string }[]>;
    const first = (await tasks()).find((m) => m.title === 'Organize test reports')!;
    expect(first.status).toBe('active');
    const next = await f(BASE + '/api/missions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Check the collected reports', depends_on: [first.id] }),
    });
    expect(next.status).toBe(201);
    const dependent = await next.json();
    expect(dependent.status).toBe('blocked');
    await post('/api/events', { ...source, event_type: 'SubagentStop' });
    const after = await tasks();
    expect(after.find((m) => m.id === first.id)?.status).toBe('completed');
    expect(after.find((m) => m.id === dependent.id)?.status).toBe('queued');
    expect((await (await f(BASE + '/api/agents/group%3Aworker')).json()).status).toBe('idle');
  });

  it('a_finished_turn_appears_idle_until_the_next_tool_starts', async () => {
    const source = { session_id: 'turns', agent_id: 'main' };
    const read = async () => (await f(BASE + '/api/agents/turns%3Amain')).json();
    await post('/api/events', { ...source, event_type: 'Stop' });
    expect((await read()).status).toBe('idle');
    await post('/api/events', { ...source, event_type: 'PreToolUse', tool_name: 'Read' });
    expect((await read()).status).toBe('active');
  });
});
