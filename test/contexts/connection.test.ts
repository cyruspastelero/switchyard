import { mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { describe, it, expect, afterAll } from '../support/harness.ts';
import { setupTestDb, teardownTestDb } from '../helpers.ts';
import { SNAPSHOT_FRESH_MS } from '../../src/contexts/view.ts';
import type { Agent } from '../../src/db.ts';

const tmp = setupTestDb();
const { getDb } = await import('../../src/db.ts');
const { ContextsService } = await import('../../src/contexts/service.ts');
afterAll(() => teardownTestDb(tmp));

it('refresh_reads_recent_and_connected_session_titles_without_opening_archived_logs', async () => {
  const now = Date.parse('2026-01-02T00:00:00Z');
  const old = '2026-01-01T00:00:00Z';
  const agent = (id: string, status: string, seen: string): Agent => ({
    id, session_id: id, agent_id: 'main', name: id, status, cwd: '/work/example', model: null,
    current_mission_id: null, first_seen_at: old, last_seen_at: seen,
  });
  const reads: string[] = [];
  const service = new ContextsService({
    db: getDb(), now: () => now,
    listAgents: () => [
      agent('archived', 'disconnected', old), agent('connected', 'active', old),
      agent('recent', 'disconnected', new Date(now).toISOString()),
    ],
    signals: {
      folderRoot: async (cwd) => cwd, patterns: async () => [],
      sessionTitles: async (ids) => { reads.push(...ids); return new Map(); },
    },
  });
  try {
    await service.refresh();
    expect(reads.sort()).toEqual(['connected', 'recent']);
  } finally {
    service.stop();
    getDb().exec('DELETE FROM contexts');
  }
});

async function watch(run: (service: InstanceType<typeof ContextsService>, seen: boolean[]) => Promise<void>) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const service = new ContextsService({ db: getDb(), listAgents: () => [] });
  const seen: boolean[] = [];
  service.subscribe((view) => seen.push(view.windowControl));
  try {
    await service.applySnapshot({ windows: [] });
    await advance(300);
    await run(service, seen);
  } finally {
    service.stop();
    mock.timers.reset();
  }
}

async function advance(ms: number) {
  mock.timers.tick(ms);
  await setImmediate();
}

describe('Mac connection state', () => {
  it('reports_offline_at_the_deadline_of_the_last_snapshot_only', () => watch(async (service, seen) => {
    await advance(5000);
    await service.applySnapshot({ windows: [] });
    await advance(SNAPSHOT_FRESH_MS - 1000);
    expect(seen).toEqual([true]);
    await advance(1000);
    await advance(300);
    expect(seen).toEqual([true, false]);
    await service.applySnapshot({ windows: [] });
    await advance(300);
    expect(seen).toEqual([true, false, true]);
  }));

  it('a_client_that_saw_offline_can_reconnect_before_the_next_broadcast', () => watch(async (service, seen) => {
    await advance(SNAPSHOT_FRESH_MS - 300);
    expect((await service.view()).windowControl).toBe(false);
    const connected: boolean[] = [];
    service.subscribe((view) => connected.push(view.windowControl));
    await service.applySnapshot({ windows: [] });
    await advance(300);
    expect(connected).toEqual([true]);
    expect(seen.at(-1)).toBe(true);
  }));
});
