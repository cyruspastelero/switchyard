import { describe, it, expect, beforeEach, afterAll } from '../support/harness.ts';
import { setupTestDb, teardownTestDb } from '../helpers.ts';
import type { SnapshotWindow } from '../../src/contexts/types.ts';

const tmp = setupTestDb();
const { getDb } = await import('../../src/db.ts');
const { ContextsService } = await import('../../src/contexts/service.ts');
const db = getDb();
const service = () => new ContextsService({ db, listAgents: () => [] });
service();
beforeEach(() => {
  db.exec(`DELETE FROM context_rules; DELETE FROM window_assignments; DELETE FROM window_unsorted;
    DELETE FROM window_names; DELETE FROM window_last_seen; DELETE FROM contexts;`);
});
afterAll(() => teardownTestDb(tmp));

const term = (key: string, desktop: number): SnapshotWindow => ({
  key, desktop, title: key, pid: 23, app: 'Ghostty', bundleId: 'com.mitchellh.ghostty', browser: null, document: null,
});
const chrome: SnapshotWindow = {
  ...term('notes', 3), bundleId: 'com.google.Chrome', app: 'Google Chrome',
  browser: { windowId: 99, name: null, tabs: [{ id: 12, title: 'notes', url: 'https://notion.so/meeting/view' }] },
};
const snapshot = { windows: [term('alpha', 1), term('zsh', 4), chrome], desktops: { count: 6, active: 1 }, canCarry: true };
async function setup() {
  const svc = service();
  const alpha = svc.createTopic('alpha');
  const beta = svc.createTopic('beta');
  await svc.applySnapshot(snapshot);
  return { svc, alpha, beta };
}

describe('moving a group of windows', () => {
  it('queues_one_carry_and_tidy_and_undo_restores_each_original_desktop_and_rule', async () => {
    const { svc, beta } = await setup();
    const keys = snapshot.windows.map((w) => w.key);
    const before = svc.commands.lastSeq;
    const move = svc.moveWindows(keys, beta.id);
    expect(move).toMatchObject({ desktop: 2, moving: true });
    expect(svc.commands.since(before).filter((c) => c.type === 'moveWindows')).toHaveLength(1);
    expect(svc.commands.since(before).filter((c) => c.type === 'tidy')).toHaveLength(1);
    expect(svc.store.listRules()).toHaveLength(1);
    const last = svc.commands.lastSeq;
    svc.undoMove(move.undoId);
    expect(svc.commands.since(last).find((c) => c.type === 'moveWindows')?.moves).toEqual([
      { windowKey: 'alpha', desktop: 1 }, { windowKey: 'zsh', desktop: 4 }, { windowKey: 'notes', desktop: 3 },
    ]);
    expect(svc.store.getAssignments().get('alpha')?.source).toBe('auto');
    expect(svc.store.getAssignments().get('notes')).toBeUndefined();
    expect(svc.store.getNames().get('notes')).toBeUndefined();
    expect(svc.store.ownerUnsorted().has('zsh')).toBe(false);
    expect(svc.store.listRules()).toHaveLength(0);
    expect(() => svc.undoMove(move.undoId)).toThrow(/undo/i);
  });

  it('does_not_change_any_window_when_one_in_the_group_has_closed', async () => {
    const { svc, beta } = await setup();
    const before = svc.commands.lastSeq;
    expect(() => svc.moveWindows(['notes', 'closed'], beta.id)).toThrow(/not found/i);
    expect(svc.store.listRules()).toHaveLength(0);
    expect(svc.store.getAssignments().has('notes')).toBe(false);
    expect(svc.commands.since(before)).toHaveLength(0);
  });

  it('rejects_stale_undo_and_preserves_an_explicit_unsorted_choice', async () => {
    const { svc, beta } = await setup();
    const a = svc.moveWindows(['alpha'], null);
    const b = svc.moveWindows(['alpha'], beta.id);
    expect(() => svc.undoMove(a.undoId)).toThrow(/undo/i);
    svc.undoMove(b.undoId);
    expect(svc.store.ownerUnsorted().has('alpha')).toBe(true);
  });

  it('a_display_change_cancels_undo_instead_of_sending_windows_to_reused_numbers', async () => {
    const { svc, beta } = await setup();
    const move = svc.moveWindows(['notes'], beta.id);
    await svc.applySnapshot({ ...snapshot, desktops: { count: 2, active: 1 } });
    expect(() => svc.undoMove(move.undoId)).toThrow(/undo/i);
  });

  it('moving_a_mixed_browser_window_does_not_teach_unrelated_sites_to_the_project', async () => {
    const { svc, beta } = await setup();
    const mixed = { ...chrome, browser: { ...chrome.browser!, tabs: [
      ...chrome.browser!.tabs, { id: 13, title: 'Unrelated', url: 'https://github.com/other/project' },
    ] } };
    await svc.applySnapshot({ ...snapshot, windows: [mixed] });
    svc.moveWindows(['notes'], beta.id);
    expect(svc.store.listRules()).toHaveLength(0);
  });

  it('undo_expires_even_if_the_app_keeps_reporting', async () => {
    let now = Date.now();
    const svc = new ContextsService({ db, listAgents: () => [], now: () => now });
    const beta = svc.createTopic('beta');
    await svc.applySnapshot(snapshot);
    const move = svc.moveWindows(['zsh'], beta.id);
    now += 31_000;
    await svc.applySnapshot(snapshot);
    expect(() => svc.undoMove(move.undoId)).toThrow(/undo/i);
  });
});

it('swapping_projects_twice_before_the_first_snapshot_sends_both_windows_home', async () => {
  const { svc, alpha } = await setup();
  svc.patchContext(alpha.id, { key: 2 });
  const seq = svc.commands.lastSeq;
  svc.patchContext(alpha.id, { key: 1 });
  expect(svc.commands.since(seq).find((c) => c.type === 'moveWindows')?.moves).toEqual([{ windowKey: 'alpha', desktop: 1 }]);
});

it('correcting_a_previous_manual_browser_move_teaches_the_new_project_even_after_refresh', async () => {
  const {svc, alpha, beta} = await setup();
  svc.assign(chrome.key, alpha.id);
  await svc.view();
  const second = svc.moveWindows([chrome.key], beta.id);
  expect(svc.store.listRules().map((r) => r.context_id)).toEqual([beta.id]);
  await svc.applySnapshot({ ...snapshot, windows: [chrome, { ...chrome, key: 'next' }] });
  expect(svc.store.getAssignments().get('next')?.contextId).toBe(beta.id);
  svc.undoMove(second.undoId);
  expect(svc.store.listRules().map((r) => r.context_id)).toEqual([alpha.id]);
});

it('a_live_project_rule_is_never_overwritten_by_one_manual_exception', async () => {
  const agent = { id: 'a', agent_id: 'main', session_id: 'a', name: null, status: 'active', cwd: '/projects/work',
    first_seen_at: new Date().toISOString(), last_seen_at: new Date().toISOString(), model: null, current_mission_id: null };
  const signals = { folderRoot: async (cwd: string) => cwd, patterns: async () => ['notion.so/meeting'], sessionTitles: async () => new Map() };
  const svc = new ContextsService({db, signals, listAgents: () => [agent]});
  await svc.applySnapshot(snapshot);
  const [work] = (await svc.view()).contexts;
  const other = svc.createTopic('Other');
  svc.assign(chrome.key, other.id);
  await svc.applySnapshot({ ...snapshot, windows: [chrome, { ...chrome, key: 'next' }] });
  expect(svc.store.listRules()).toEqual([]);
  expect(svc.store.getAssignments().get(chrome.key)?.contextId).toBe(other.id);
  expect(svc.store.getAssignments().get('next')?.contextId).toBe(work.id);
});
