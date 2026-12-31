import { describe, it, expect, afterAll, beforeEach } from '../support/harness.ts';
import { setupTestDb, teardownTestDb } from '../helpers.ts';
import { LIMITS } from '../../src/contexts/dto.ts';
import type { SignalSource } from '../../src/contexts/signals.ts';
import type { SnapshotWindow } from '../../src/contexts/types.ts';

const tmpDir = setupTestDb();
const { getDb, getAgents } = await import('../../src/db.ts');
const { ContextsService } = await import('../../src/contexts/service.ts');

const db = getDb();
const signals: SignalSource = { folderRoot: async (cwd) => cwd, patterns: async () => [], sessionTitles: async () => new Map() };
type Service = InstanceType<typeof ContextsService>;

function chrome(key: string, url: string): SnapshotWindow {
  return {
    key, app: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 1, title: 'T', document: null,
    browser: { windowId: key, name: null, tabs: [{ id: 0, url, title: url }] },
  };
}
const openWindows = (svc: Service, after: number) => svc.commands.since(after).filter((c) => c.type === 'openWindow');
const parkedCount = async (svc: Service, id: string) => (await svc.view()).contexts.find((c) => c.id === id)?.parkedWindowCount;

new ContextsService({ db, listAgents: getAgents, signals });
beforeEach(() => {
  db.exec('DELETE FROM context_rules; DELETE FROM window_assignments; DELETE FROM window_unsorted; DELETE FROM window_names; DELETE FROM parked_windows; DELETE FROM window_last_seen; DELETE FROM contexts; DELETE FROM agents; DELETE FROM events;');
});
afterAll(() => teardownTestDb(tmpDir));

async function parkedTopic(svc: Service) {
  const topic = svc.createTopic('topic');
  await svc.applySnapshot({ windows: [chrome('w1', 'https://a.com/one')] });
  svc.assign('w1', topic.id);
  svc.park(topic.id);
  return topic;
}

describe('park and restore are idempotent', () => {
  it('parking_the_active_context_brings_back_the_windows_it_hid', async () => {
    const svc = new ContextsService({ db, listAgents: getAgents, signals });
    const active = svc.createTopic('Research');
    const other = svc.createTopic('Reading');
    await svc.applySnapshot({ windows: [chrome('reading', 'https://example.org')] });
    svc.assign('reading', other.id);
    svc.switchTo(active.id);
    const sequence = svc.commands.lastSeq;
    svc.park(active.id);
    const view = await svc.view();
    expect(view.activeContextId).toBeNull();
    expect(view.contexts.find((c) => c.id === other.id)?.windows[0].hidden).toBe(false);
    expect(svc.commands.since(sequence).map((c) => c.type)).toEqual(['showAll']);
  });

  it('a_failed_restore_releases_hidden_windows_unless_the_owner_has_switched_again', async () => {
    const svc = new ContextsService({ db, listAgents: getAgents, signals });
    const topic = await parkedTopic(svc);
    const other = svc.createTopic('Reading');
    await svc.applySnapshot({ windows: [chrome('reading', 'https://example.org')] });
    svc.assign('reading', other.id);
    for (const changeContext of [false, true]) {
      const before = svc.commands.lastSeq;
      svc.restore(topic.id);
      if (changeContext) svc.switchTo(other.id);
      const sequence = svc.commands.lastSeq;
      svc.ack(openWindows(svc, before)[0].seq, false, 'Chrome timed out');
      expect(svc.commands.since(sequence).map((c) => c.type)).toEqual(changeContext ? [] : ['showAll']);
      expect((await svc.view()).activeContextId).toBe(changeContext ? other.id : null);
    }
  });

  it('a_restore_the_app_never_acked_leaves_no_parked_windows_on_the_unparked_context', async () => {
    const svc = new ContextsService({ db, listAgents: getAgents, signals, autoContextWindowMs: Infinity });
    const topic = await parkedTopic(svc);
    svc.restore(topic.id);
    expect(await parkedCount(svc, topic.id)).toBe(0);
  });

  it('parking_again_after_an_unacked_restore_replaces_the_saved_windows', async () => {
    const svc = new ContextsService({ db, listAgents: getAgents, signals, autoContextWindowMs: Infinity });
    const topic = await parkedTopic(svc);
    svc.restore(topic.id); // the open is never acked (failed, or the server restarted)
    await svc.applySnapshot({ windows: [chrome('w2', 'https://a.com/one')] });
    svc.assign('w2', topic.id);
    svc.park(topic.id);
    expect(svc.store.listParked(topic.id)).toHaveLength(1);
    expect(await parkedCount(svc, topic.id)).toBe(1);
    const before = svc.commands.lastSeq;
    expect(svc.restore(topic.id)).toEqual({ restoredWindows: 1 });
    expect(openWindows(svc, before)).toHaveLength(1);
  });

  it('parking_again_keeps_tabs_a_restore_never_reopened', async () => {
    const svc = new ContextsService({ db, listAgents: getAgents, signals, autoContextWindowMs: Infinity });
    const topic = await parkedTopic(svc);
    await svc.applySnapshot({ windows: [] });
    svc.restore(topic.id); // the app quit before it ran the open
    await svc.applySnapshot({ windows: [chrome('w3', 'https://b.com/new')] });
    svc.assign('w3', topic.id);
    svc.park(topic.id);
    expect(svc.store.listParked(topic.id).map((row) => row.urls[0]).sort()).toEqual(['https://a.com/one', 'https://b.com/new']);
    await svc.applySnapshot({ windows: [] });
    svc.restore(topic.id);
    await svc.applySnapshot({ windows: [] });
    svc.park(topic.id); // nothing is open: the saved tabs are the only copy
    expect(svc.store.listParked(topic.id)).toHaveLength(2);
  });

  it('restoring_a_context_that_is_not_parked_reopens_nothing', async () => {
    const svc = new ContextsService({ db, listAgents: getAgents, signals, autoContextWindowMs: Infinity });
    const topic = await parkedTopic(svc);
    svc.restore(topic.id);
    const before = svc.commands.lastSeq;
    expect(svc.restore(topic.id)).toEqual({ restoredWindows: 0 });
    expect(openWindows(svc, before)).toHaveLength(0);
  });
});

describe('window commands need the Mac app', () => {
  it('show_all_and_rename_are_refused_while_the_mac_app_is_not_reporting_windows', async () => {
    let clock = Date.parse('2026-01-01T01:00:00Z');
    const svc = new ContextsService({ db, listAgents: getAgents, signals, now: () => clock, autoContextWindowMs: Infinity });
    await svc.applySnapshot({ windows: [chrome('w1', 'https://a.com/one')] });
    clock += 60_000; // the app went quiet
    const before = svc.commands.lastSeq;
    expect(() => svc.showAll()).toThrow(/Mac app isn't reporting windows/);
    expect(() => svc.renameWindow('w1', 'Docs')).toThrow(/Mac app isn't reporting windows/);
    expect(svc.commands.lastSeq).toBe(before);
    expect(svc.store.getNames().get('w1')).toBeUndefined();
  });
});

describe('background refresh failures', () => {
  it('a_refresh_that_fails_after_a_move_is_logged_with_the_action', async () => {
    let agentsFail = false;
    const listAgents = () => {
      if (agentsFail) throw new Error('database is locked');
      return getAgents();
    };
    const svc = new ContextsService({ db, listAgents, signals, autoContextWindowMs: Infinity });
    const topic = svc.createTopic('topic');
    await svc.applySnapshot({ windows: [chrome('w1', 'https://a.com/one')] });
    const messages: string[] = [];
    const original = console.warn;
    console.warn = (message: unknown) => { messages.push(String(message)); };
    try {
      agentsFail = true; // only the background refresh reads agents
      svc.assign('w1', topic.id);
      await svc.refresh().catch(() => undefined);
      svc.unassign('w1');
      await svc.refresh().catch(() => undefined);
      expect(messages.some((m) => /refresh after assign failed: database is locked/.test(m))).toBe(true);
      expect(messages.some((m) => /refresh after unassign failed: database is locked/.test(m))).toBe(true);
    } finally {
      console.warn = original;
    }
  });
});

describe('safe browser actions', () => {
  const service = () => new ContextsService({ db, listAgents: getAgents, signals, autoContextWindowMs: Infinity });

  it('a_full_snapshot_can_be_parked_and_restored_between_two_mac_polls_without_losing_commands', async () => {
    const svc = service();
    const topic = svc.createTopic('Research');
    const windows = Array.from({ length: LIMITS.windows }, (_, i) => chrome(String(i), 'https://example.org/' + i));
    await svc.applySnapshot({ windows });
    const at = new Date().toISOString();
    for (const w of windows) svc.store.setAssignment(w.key, topic.id, 'owner', at, 'assigned by you');
    const before = svc.commands.lastSeq;
    svc.park(topic.id);
    svc.restore(topic.id);
    const commands = svc.commands.since(before);
    expect(commands.filter((c) => c.type === 'closeWindow').length).toBe(windows.length);
    expect(commands.filter((c) => c.type === 'openWindow').length).toBe(windows.length);
    for (const c of commands) svc.ack(c.seq, true, null);
    expect(svc.store.listParked(topic.id)).toHaveLength(0);
  });

  it('parking_twice_keeps_saved_tabs_after_chrome_has_closed', async () => {
    const svc = service();
    const topic = await parkedTopic(svc);
    await svc.applySnapshot({ windows: [] });
    const before = svc.commands.lastSeq;
    expect(svc.park(topic.id).parkedWindows).toBe(0);
    expect(svc.commands.since(before)).toHaveLength(0);
    expect(svc.store.listParked(topic.id)[0]?.urls).toEqual(['https://a.com/one']);
  });

  it('failed_opens_can_be_retried_without_reopening_successful_or_pending_windows', async () => {
    const svc = service();
    const topic = svc.createTopic('Review');
    const windows = ['one', 'two', 'three'].map((key) => chrome(key, 'https://example.org/' + key));
    await svc.applySnapshot({ windows });
    for (const w of windows) svc.assign(w.key, topic.id);
    svc.park(topic.id);
    await svc.applySnapshot({ windows: [] });
    svc.restore(topic.id);
    const [one, two, three] = openWindows(svc, 0);
    svc.ack(one.seq, true, null);
    svc.ack(two.seq, false, 'Chrome is not running');
    const view = await svc.view();
    expect(view.contexts[0].status).toBe('parked');
    expect(view.activeContextId).toBeNull();
    const before = svc.commands.lastSeq;
    expect(svc.restore(topic.id).restoredWindows).toBe(1);
    const [retry] = openWindows(svc, before);
    expect(retry.urls).toEqual(['https://example.org/two']);
    svc.ack(three.seq, true, null);
    svc.ack(retry.seq, true, null);
    expect(svc.store.listParked(topic.id)).toHaveLength(0);
  });

  it('an_old_failed_open_cannot_park_a_newer_session', async () => {
    const svc = service();
    const topic = await parkedTopic(svc);
    svc.restore(topic.id);
    const [old] = openWindows(svc, 0);
    svc.park(topic.id);
    svc.restore(topic.id);
    svc.ack(old.seq, false, 'Chrome timed out');
    expect((await svc.view()).contexts[0].status).toBe('idle');
  });

  it('never_closes_a_window_with_an_unreadable_or_unrestorable_tab', async () => {
    const svc = service();
    const topic = svc.createTopic('Review');
    for (const url of ['', 'blob:https://example.org/abc', 'chrome-extension://extension/preferences', 'data:text/plain,x']) {
      const win = chrome('mixed', url);
      const browser = { ...win.browser!, tabs: [...win.browser!.tabs, { id: 2, url: 'https://example.org', title: 'OK' }] };
      await svc.applySnapshot({ windows: [{ ...win, browser }] });
      svc.assign(win.key, topic.id);
      const before = svc.commands.lastSeq;
      expect(() => svc.park(topic.id)).toThrow(/tab/i);
      expect(svc.commands.since(before)).toHaveLength(0);
      expect(svc.store.getContext(topic.id)?.parked).toBe(false);
    }
  });

  it('does_not_send_close_or_open_commands_to_read_only_arc', async () => {
    const svc = service();
    const topic = svc.createTopic('Review');
    const arc = { ...chrome('arc', 'https://example.org'), app: 'Arc', bundleId: 'company.thebrowser.Browser' };
    await svc.applySnapshot({ windows: [arc] });
    svc.assign(arc.key, topic.id);
    const before = svc.commands.lastSeq;
    expect(svc.park(topic.id).parkedWindows).toBe(0);
    expect(svc.restore(topic.id).restoredWindows).toBe(0);
    expect(svc.commands.since(before).some((c) => c.type === 'closeWindow' || c.type === 'openWindow')).toBe(false);
  });

  it('recognizes_a_restored_window_when_tabs_arrive_one_snapshot_late', async () => {
    const svc = service();
    const topic = await parkedTopic(svc);
    await svc.applySnapshot({ windows: [] });
    svc.restore(topic.id);
    const [open] = openWindows(svc, 0);
    svc.ack(open.seq, true, null);
    const next = chrome('new', open.urls[0]);
    await svc.applySnapshot({ windows: [{ ...next, browser: null }] });
    await svc.applySnapshot({ windows: [{ ...next, browser: { ...next.browser!, name: open.name } }] });
    expect(svc.store.getAssignments().get('new')?.reason).toBe('reopened in this context');
  });

  it('expiry_and_a_manual_move_both_prevent_a_late_restore_claim', async () => {
    let now = Date.now();
    const svc = new ContextsService({ db, listAgents: getAgents, signals, now: () => now });
    const topic = await parkedTopic(svc);
    const other = svc.createTopic('Other');
    await svc.applySnapshot({ windows: [] });
    svc.restore(topic.id);
    const [open] = openWindows(svc, 0);
    const next = chrome('new', 'https://www.google.com/search?q=receipts');
    const browser = { ...next.browser!, name: open.name };
    await svc.applySnapshot({ windows: [{ ...next, browser: null }] });
    svc.assign('new', other.id);
    await svc.applySnapshot({ windows: [{ ...next, browser }] });
    expect(svc.store.getAssignments().get('new')?.contextId).toBe(other.id);
    now += 180_000;
    await svc.applySnapshot({ windows: [{ ...next, key: 'late', browser }] });
    expect(svc.store.getAssignments().get('late')?.reason).not.toBe('reopened in this context');
  });
});

it('includes_the_saved_urls_in_a_close_so_chrome_can_check_before_closing', async () => {
  const svc = new ContextsService({ db, listAgents: getAgents, signals });
  await parkedTopic(svc);
  const close = svc.commands.since(0).find((c) => c.type === 'closeWindow');
  expect(close).toMatchObject({ windowKey: 'w1', urls: ['https://a.com/one'] });
});

it('a_refused_close_does_not_duplicate_the_window_on_restore', async () => {
  const svc = new ContextsService({ db, listAgents: getAgents, signals });
  const topic = await parkedTopic(svc);
  const close = svc.commands.since(0).find((c) => c.type === 'closeWindow')!;
  svc.ack(close.seq, false, 'The tabs changed. The window was left open.');
  const live = chrome('w1', 'https://a.com/one');
  const tabs = [...live.browser!.tabs, { id: 2, url: 'https://example.org/2', title: 'Another tab' }];
  await svc.applySnapshot({ windows: [{ ...live, browser: { ...live.browser!, tabs } }] });
  const before = svc.commands.lastSeq;
  expect(svc.restore(topic.id)).toEqual({ restoredWindows: 0 });
  expect(openWindows(svc, before)).toHaveLength(0);
  expect(svc.store.getContext(topic.id)?.parked).toBe(false);
});

it('a_failed_close_retains_saved_tabs_if_the_window_actually_disappeared', async () => {
  const svc = new ContextsService({ db, listAgents: getAgents, signals });
  const topic = await parkedTopic(svc);
  const close = svc.commands.since(0).find((c) => c.type === 'closeWindow')!;
  svc.ack(close.seq, false, 'Chrome timed out');
  await svc.applySnapshot({ windows: [] });
  expect(svc.restore(topic.id)).toEqual({ restoredWindows: 1 });
});

it('a_late_close_failure_cannot_remove_a_newer_parked_copy', async () => {
  const svc = new ContextsService({ db, listAgents: getAgents, signals });
  const topic = await parkedTopic(svc);
  const old = svc.commands.since(0).find((c) => c.type === 'closeWindow')!;
  svc.restore(topic.id);
  svc.park(topic.id);
  svc.ack(old.seq, false, 'timeout');
  await svc.applySnapshot({ windows: [chrome('w1', 'https://a.com/one')] });
  expect(svc.store.listParked(topic.id)).toHaveLength(1);
});

it('a_partial_close_restores_only_the_missing_tabs_including_repeated_urls', async () => {
  const svc = new ContextsService({ db, listAgents: getAgents, signals });
  const topic = svc.createTopic('topic');
  const live = chrome('w1', 'https://a.com/one');
  const tab = live.browser!.tabs[0];
  const tabs = [tab, { ...tab, id: 2 }, { ...tab, id: 3, url: 'https://example.org/2' }];
  await svc.applySnapshot({ windows: [{ ...live, browser: { ...live.browser!, tabs } }] });
  svc.assign(live.key, topic.id);
  svc.park(topic.id);
  const close = svc.commands.since(0).find((c) => c.type === 'closeWindow')!;
  svc.ack(close.seq, false, 'Changed window');
  await svc.applySnapshot({ windows: [live] });
  svc.restore(topic.id);
  expect(openWindows(svc, close.seq)[0].urls).toEqual(['https://a.com/one', 'https://example.org/2']);
});

it('retrying_a_partial_restore_still_skips_the_tabs_left_open_in_chrome', async () => {
  const svc = new ContextsService({ db, listAgents: getAgents, signals });
  const topic = svc.createTopic('research');
  const live = chrome('research', 'https://example.com/still-here');
  const missing = { id: 2, url: 'https://example.com/missing', title: 'Missing' };
  const tabs = [...live.browser!.tabs, missing];
  await svc.applySnapshot({ windows: [{ ...live, browser: { ...live.browser!, tabs } }] });
  svc.assign(live.key, topic.id);
  svc.park(topic.id);
  const close = svc.commands.since(0).find((c) => c.type === 'closeWindow')!;
  svc.ack(close.seq, false, 'Changed window');
  await svc.applySnapshot({ windows: [live] });
  svc.restore(topic.id);
  const [open] = openWindows(svc, close.seq);
  expect(open.urls).toEqual([missing.url]);
  svc.ack(open.seq, false, 'Chrome timed out');
  svc.restore(topic.id);
  const [retry] = openWindows(svc, open.seq);
  expect(retry.urls).toEqual([missing.url]);
  svc.ack(retry.seq, true, null);
  expect(svc.store.listParked(topic.id)).toHaveLength(0);
});
