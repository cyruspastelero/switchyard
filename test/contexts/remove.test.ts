import { afterAll, beforeEach, describe, expect, it } from '../support/harness.ts';
import { setupTestDb, teardownTestDb } from '../helpers.ts';
import type { SnapshotWindow } from '../../src/contexts/types.ts';

const tmp = setupTestDb();
const { getDb, getAgents, upsertAgent } = await import('../../src/db.ts');
const { ContextsService } = await import('../../src/contexts/service.ts');
const db = getDb();
const signals = { folderRoot: async (cwd: string) => cwd, patterns: async () => [], sessionTitles: async () => new Map() };
const make = () => new ContextsService({ db, signals, listAgents: getAgents, now: () => now });
const browser: SnapshotWindow = {
  key: 'browser', title: 'work', app: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 3,
  document: null, desktop: 1, browser: { name: null, windowId: 1, tabs: [{id: 4, title: 'work', url: 'https://removed.example/work'}] },
};
let now = Date.now();
make();

beforeEach(() => {
  db.exec('DELETE FROM contexts; DELETE FROM window_last_seen; DELETE FROM agents; DELETE FROM window_unsorted;');
  now += 1000;
});
afterAll(() => teardownTestDb(tmp));

function agent(id: string, started: number) {
  upsertAgent({ id, agent_id: id + ':main', session_id: id, cwd: '/work/old-project', name: id, model: null,
    status: 'active', first_seen_at: new Date(started).toISOString(), last_seen_at: new Date(now).toISOString(), current_mission_id: null });
}

describe('removing a context', () => {
  it('windows_stay_open_and_unsorted_and_the_shortcut_becomes_available', async () => {
    const svc = make();
    const project = svc.createTopic('Old project');
    await svc.applySnapshot({ windows: [browser] });
    const {undoId} = svc.moveWindows([browser.key], project.id);
    svc.switchTo(project.id);
    const sequence = svc.commands.lastSeq;
    await svc.removeContext(project.id);
    expect(svc.store.getContext(project.id)).toBeUndefined();
    expect(svc.store.listRules().filter((r) => r.context_id === project.id)).toHaveLength(0);
    expect(svc.store.ownerUnsorted().has(browser.key)).toBe(true);
    expect((await svc.view()).activeContextId).toBeNull();
    expect(svc.commands.since(sequence).map((c) => c.type)).toEqual(['showAll']);
    expect(() => svc.undoMove(undoId)).toThrow(/Undo/);
    const replacement = svc.createTopic('work');
    expect(replacement.key).toBe(project.key);
    await svc.applySnapshot({ windows: [browser] });
    await svc.sort();
    expect((await svc.view()).unsorted.map((w) => w.key)).toEqual([browser.key]);
  });

  it('existing_sessions_cannot_recreate_a_removed_folder_after_refresh_or_restart', async () => {
    const start = now - 6000;
    agent('a', start);
    const svc = make();
    const [original] = (await svc.view()).contexts;
    await svc.removeContext(original.id);
    now += 1000;
    agent('a', start);
    expect((await svc.view()).contexts).toHaveLength(0);
    const next = make();
    expect((await next.view()).contexts).toHaveLength(0);
    agent('b', now);
    const [created] = (await next.view()).contexts;
    expect(created.folder).toBe('/work/old-project');
    expect(created.id).not.toBe(original.id);
  });

  it('discarding_parked_windows_requires_the_count_the_owner_confirmed', async () => {
    const svc = make();
    const project = svc.createTopic('Parked');
    await svc.applySnapshot({ windows: [browser] });
    svc.assign(browser.key, project.id);
    svc.park(project.id);
    const close = svc.commands.since(0).find((c) => c.type === 'closeWindow')!;
    svc.ack(close.seq, true, null);
    await svc.applySnapshot({ windows: [] });
    await expect(svc.removeContext(project.id)).rejects.toThrow(/saved/i);
    await expect(svc.removeContext(project.id, 2)).rejects.toThrow(/saved/i);
    expect(svc.store.listParked(project.id)).toHaveLength(1);
    await svc.removeContext(project.id, 1);
    expect(svc.store.listParked(project.id)).toHaveLength(0);
    expect(svc.commands.since(close.seq)).toHaveLength(0);
  });
});
