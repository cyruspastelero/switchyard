import { describe, it, expect, afterAll, beforeEach } from '../support/harness.ts';
import { setupTestDb, teardownTestDb } from '../helpers.ts';
import { parsePatchContext } from '../../src/contexts/dto.ts';
import type { Snapshot, SnapshotWindow } from '../../src/contexts/types.ts';

const tmp = setupTestDb();
const { getDb } = await import('../../src/db.ts');
const { ContextsService } = await import('../../src/contexts/service.ts');
const db = getDb();
const service = () => new ContextsService({ db, listAgents: () => [] });
service();
beforeEach(() => {
  db.exec('DELETE FROM contexts; DELETE FROM context_settings; DELETE FROM window_last_seen; DELETE FROM layout_presets;');
});
afterAll(() => teardownTestDb(tmp));

const win = (key: string, desktop: number): SnapshotWindow => ({
  key, desktop, app: 'Ghostty', bundleId: 'com.mitchellh.ghostty', pid: 2, title: 'zsh', document: null, browser: null,
});
function display(laptop: number, monitor = 0, windows: SnapshotWindow[] = []): Snapshot {
  const count = laptop + monitor;
  const list = Array.from({ length: count }, (_, i) => ({
    number: i + 1, space: i + 11, screen: i < laptop ? 1 : 2, builtin: i < laptop, showing: i === 0 || i === laptop,
  }));
  return { windows, desktops: { count, active: 1, list }, canCarry: true };
}
const preset = { name: 'Desk', slots: [{ app: 'Chrome', bundleId: 'com.google.Chrome',
  screen: { uuid: 'Monitor', builtin: false }, frame: { x: 0, y: 0, w: 1, h: 1 } }] };

describe('project desktops', () => {
  it('connecting_a_display_returns_windows_hidden_by_the_previous_arrangement', async () => {
    const svc = service();
    const windows = [win('a', 1), win('b', 1)];
    await svc.applySnapshot(display(1, 0, windows));
    const first = svc.createTopic('First');
    const second = svc.createTopic('Second');
    svc.assign('a', first.id);
    svc.assign('b', second.id);
    svc.switchTo(first.id);
    expect((await svc.view()).contexts[1].windows[0].hidden).toBe(true);
    const sequence = svc.commands.lastSeq;
    await svc.applySnapshot(display(1, 2, windows));
    expect((await svc.view()).contexts[1].windows[0].hidden).toBe(false);
    expect(svc.commands.since(sequence).map((c) => c.type)).toEqual(['showAll']);
  });

  it('accepts_a_desktop_without_inventing_an_option_shortcut', () => {
    expect(parsePatchContext({ desktop: 12 })).toEqual({ ok: true, value: { desktop: 12 } });
    expect(parsePatchContext({ desktop: null }).ok).toBe(true);
    for (const invalid of [{ key: 10 }, { key: 1, desktop: 2 }, { desktop: 0 }, { desktop: 16 }, { desktop: 1.5 }, { desktop: '2' }]) {
      expect(parsePatchContext(invalid).ok).toBe(false);
    }
  });

  it('swaps_desktop_12_with_desktop_1_including_carry_switch_tidy_and_close_guard', async () => {
    const svc = service();
    await svc.applySnapshot(display(11, 5, [win('a', 1), win('b', 12)]));
    const a = svc.createTopic('First');
    const b = svc.createTopic('Second');
    svc.patchContext(b.id, { desktop: 12 });
    svc.assign('a', a.id);
    svc.assign('b', b.id);
    const before = svc.commands.lastSeq;
    svc.patchContext(a.id, { desktop: 12 });
    const view = await svc.view();
    expect(view.contexts[0]).toMatchObject({ key: null, desktop: 12, desktopShared: false });
    expect(view.contexts[1]).toMatchObject({ key: 1, desktop: 1 });
    expect(view.desktopList?.desktops[11].owners[0]?.id).toBe(a.id);
    expect(view.desktopList?.desktops[11].closeBlocked).toMatch(/First/);
    expect(svc.commands.since(before).filter((c) => c.type === 'moveWindows')).toMatchObject([
      { moves: [{ windowKey: 'a', desktop: 12 }, { windowKey: 'b', desktop: 1 }] },
    ]);
    expect(svc.switchTo(a.id)).toMatchObject({ desktop: 12 });
    expect(svc.tidy({ contextId: a.id })).toMatchObject({ desktop: 12 });
    expect(() => svc.patchContext(a.id, { desktop: 16 })).toThrow(/desktop/i);
    svc.patchContext(a.id, { key: null });
    expect((await svc.view()).contexts[0]).toMatchObject({ desktop: 16, desktopShared: true });
  });

  it('uses_a_free_monitor_desktop_for_a_tenth_project_but_reserves_the_last_one', async () => {
    const svc = service();
    await svc.applySnapshot(display(7, 4));
    for (let i = 1; i <= 11; i++) svc.createTopic('Project ' + i);
    const view = await svc.view();
    expect(view.contexts[9]).toMatchObject({ desktop: 10, key: null, desktopShared: false });
    expect(view.contexts[10]).toMatchObject({ desktop: 11, key: null, desktopShared: true });
  });

  it('reports_the_last_desktop_and_allows_adding_another_in_offscreen_mode', async () => {
    const svc = service();
    await svc.applySnapshot(display(1));
    const view = await svc.view();
    expect(view.desktopMode).toBe('offscreen');
    expect(view.desktopList?.desktops).toHaveLength(1);
    expect(view.desktopList?.desktops[0].closeBlocked).toMatch(/only desktop/);
    svc.desktopAction({ type: 'add', screen: 1 });
    expect(svc.commands.since(0).at(-1)).toMatchObject({ type: 'addDesktop', screen: 1 });
  });
});

describe('changing displays', () => {
  it('remembers_each_setup_across_restarts_without_moving_windows_on_connect', async () => {
    const svc = service();
    await svc.applySnapshot(display(4, 8));
    const a = svc.createTopic('Editor');
    const b = svc.createTopic('Docs');
    const layout = svc.layouts.create(preset);
    svc.patchContext(a.id, { desktop: 10, layoutId: layout.id });
    svc.setSettings({ defaultLayoutId: layout.id });
    await svc.applySnapshot(display(4));
    svc.patchContext(a.id, { key: 2, layoutId: 'auto' });
    svc.setSettings({ defaultLayoutId: null });
    const laptop = (await svc.view()).contexts.map((c) => [c.id, c.key, c.layoutId]);
    const restarted = service();
    await restarted.applySnapshot(display(4, 8, [win('orphan', 1)]));
    const desk = await restarted.view();
    expect(desk.contexts[0]).toMatchObject({ id: a.id, desktop: 10, key: null, layoutId: layout.id });
    expect(desk.contexts[1]).toMatchObject({ id: b.id, key: 2 });
    expect(desk.defaultLayoutId).toBe(layout.id);
    expect(restarted.commands.since(0)).toHaveLength(0);
    await restarted.applySnapshot(display(4));
    expect((await restarted.view()).contexts.map((c) => [c.id, c.key, c.layoutId])).toEqual(laptop);
    expect((await restarted.view()).defaultLayoutId).toBeNull();
  });

  it('keeps_new_projects_and_ignores_deleted_presets_on_return', async () => {
    const svc = service();
    await svc.applySnapshot(display(3, 3));
    const a = svc.createTopic('Alpha');
    const layout = svc.layouts.create(preset);
    svc.patchContext(a.id, { layoutId: layout.id });
    svc.setSettings({ defaultLayoutId: layout.id });
    await svc.applySnapshot(display(3));
    svc.layouts.remove(layout.id);
    svc.patchContext(a.id, { key: null });
    const b = svc.createTopic('Beta');
    expect(b.key).toBe(1);
    await svc.applySnapshot(display(3, 3));
    const view = await svc.view();
    expect(view.contexts).toHaveLength(2);
    expect(view.contexts[0]).toMatchObject({ id: a.id, key: 1, layoutId: null });
    expect(view.contexts[1].key).not.toBe(1);
    expect(view.defaultLayoutId).toBeNull();
  });
});

it('the_first_report_uses_its_own_display_count_for_automatically_discovered_projects', async () => {
  const agents = Array.from({ length: 11 }, (_, n) => {
    const id = 'agent-' + n;
    const at = new Date(Date.now() - (11 - n) * 1000).toISOString();
    return { id, agent_id: 'main', name: id, session_id: id, status: 'active', cwd: '/work/' + id,
      model: null, current_mission_id: null, first_seen_at: at, last_seen_at: at };
  });
  const signals = { folderRoot: async (cwd: string) => cwd, patterns: async () => [], sessionTitles: async () => new Map() };
  const svc = new ContextsService({ db, signals, listAgents: () => agents });
  await svc.applySnapshot(display(7, 4));
  const contexts = (await svc.view()).contexts;
  expect(contexts.filter((c) => !c.desktopShared)).toHaveLength(10);
  expect(contexts.find((c) => c.folder === '/work/agent-9')).toMatchObject({ key: null, desktop: 10 });
});

describe('desktop identity', () => {
  const swap = (s: Snapshot): Snapshot => ({
    ...s, desktops: { ...s.desktops!, list: s.desktops!.list!.map((d, i) => ({ ...d, space: i < 2 ? 12 - i : d.space })) },
  });

  it('reordering_spaces_requires_review_even_when_the_desktop_numbers_match', async () => {
    const svc = service();
    const snapshot = display(4, 0, [win('stray', 1)]);
    await svc.applySnapshot(snapshot);
    svc.createTopic('Work');
    const plan = (await svc.view()).sortPlan!;
    expect(plan.moves).toHaveLength(1);
    await svc.applySnapshot(swap(snapshot));
    await expect(svc.sort(plan.revision)).rejects.toThrow(/changed/i);
    expect(svc.commands.since(0)).toHaveLength(0);
  });

  it('reordering_spaces_cancels_pending_moves_and_undo_but_keeps_assignments', async () => {
    const svc = service();
    const snapshot = display(4, 0, [win('editor', 2)]);
    await svc.applySnapshot(snapshot);
    const project = svc.createTopic('Work');
    const { undoId } = svc.moveWindows(['editor'], project.id);
    await svc.applySnapshot(swap(snapshot));
    expect(() => svc.undoMove(undoId)).toThrow(/undo/i);
    expect((await svc.view()).sortPlan?.moves).toMatchObject([{ windowKey: 'editor', desktop: 1 }]);
  });

  it('switching_to_another_desktop_keeps_review_and_undo_usable', async () => {
    const svc = service();
    const snapshot = display(4, 0, [win('editor', 2)]);
    await svc.applySnapshot(snapshot);
    const project = svc.createTopic('Work');
    const { undoId } = svc.moveWindows(['editor'], project.id);
    const plan = (await svc.view()).sortPlan!;
    const { list } = snapshot.desktops!;
    await svc.applySnapshot({ ...snapshot, desktops: { count: 4, active: 2,
      list: list!.map((d) => ({ ...d, showing: d.number === 2 })) } });
    expect((await svc.view()).sortPlan!.revision).toBe(plan.revision);
    svc.undoMove(undoId);
    expect(svc.store.getAssignments().has('editor')).toBe(false);
  });
});
