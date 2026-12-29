// Copyright 2026 Cyrus David Pastelero. Apache-2.0 License.
//
// The Mac app acknowledges browser commands separately from its window snapshots. A Chrome window can
// appear in Accessibility before its tabs appear. Compare keys with the time of the request, not the last poll.

import type { Command, CommandBody, CommandQueue } from './commands.ts';
import type { ContextStore, ParkedRow } from './store.ts';
import { ContextsError, type SnapshotWindow } from './types.ts';

type OpenWindow = Extract<CommandBody, { type: 'openWindow' }>;
type CloseTab = Extract<CommandBody, { type: 'closeTab' }>;
type ExpectedOpen = OpenWindow & { readonly known: ReadonlySet<string>; readonly until: number };
const EXPECT_OPEN_MS = 120_000;

function fits(open: ExpectedOpen, w: SnapshotWindow): boolean {
  if (!w.browser || w.app !== open.browser || open.known.has(w.key)) return false;
  if (open.name) return w.browser.name === open.name;
  return w.browser.tabs.some((t) => open.urls.includes(t.url));
}

function stillHere(close: CloseTab, windows: readonly SnapshotWindow[]): boolean {
  const source = windows.find((w) => w.key === close.windowKey);
  return !!source?.browser?.tabs.some((tab) => tab.id === close.tabId && tab.url === close.url);
}

// Chrome may refuse a close after a tab changes. Count repeated URLs separately.
function missingTabs(saved: ParkedRow, live: SnapshotWindow | undefined): ParkedRow {
  if (live?.app !== saved.browser || !live.browser) return saved;
  const counts = new Map<string, number>();
  for (const { url } of live.browser.tabs) counts.set(url, (counts.get(url) ?? 0) + 1);
  const urls = saved.urls.filter((url) => {
    const count = counts.get(url) ?? 0;
    if (!count) return true;
    counts.set(url, count - 1);
    return false;
  });
  return { ...saved, urls };
}

export class BrowserOpens {
  private readonly closes = new Map<number, { seq: number; key: string; failed: boolean }>();
  private readonly expected = new Map<number, ExpectedOpen>();
  private readonly restoring = new Map<number, number>();
  private readonly moving = new Map<number, { close: CloseTab; until: number }>();

  forget(rows: readonly ParkedRow[]): void {
    const removed = new Set(rows.map((row) => row.id));
    for (const id of removed) this.closes.delete(id);
    for (const [seq, id] of this.restoring) {
      if (!removed.has(id)) continue;
      this.restoring.delete(seq);
      this.expected.delete(seq);
    }
  }

  closing(seq: number, row: number, key: string): void {
    this.closes.set(row, { seq, key, failed: false });
  }

  toRestore(id: string, store: ContextStore, windows: readonly SnapshotWindow[]): ParkedRow[] {
    const pending = new Set(this.restoring.values());
    const saved: ParkedRow[] = [];
    for (const row of store.listParked(id)) {
      if (pending.has(row.id)) continue;
      const close = this.closes.get(row.id);
      const item = close?.failed ? missingTabs(row, windows.find((w) => w.key === close.key)) : row;
      if (item.urls.length) saved.push(item);
      else {
        store.deleteParked(row.id);
        this.closes.delete(row.id);
      }
    }
    return saved;
  }

  expect(seq: number, body: OpenWindow, windows: readonly SnapshotWindow[], now: number, parkedId?: number): void {
    this.expected.set(seq, { ...body, known: new Set(windows.map((w) => w.key)), until: now + EXPECT_OPEN_MS });
    if (parkedId !== undefined) this.restoring.set(seq, parkedId);
  }

  claim(windows: readonly SnapshotWindow[], store: ContextStore, now: number): void {
    for (const [seq, move] of this.moving) {
      if (now > move.until || !stillHere(move.close, windows)) this.moving.delete(seq);
    }
    if (!this.expected.size) return;
    const assignments = store.getAssignments();
    const excluded = new Set(store.ownerUnsorted());
    for (const [key, a] of assignments) if (a.source === 'owner') excluded.add(key);
    for (const [seq, open] of this.expected) {
      if (now > open.until) {
        this.expected.delete(seq);
        continue;
      }
      const w = windows.find((candidate) => !excluded.has(candidate.key) && fits(open, candidate));
      if (!w) continue;
      this.expected.delete(seq);
      excluded.add(w.key);
      if (store.getContext(open.contextId)) {
        store.setAssignment(w.key, open.contextId, 'owner', new Date(now).toISOString(), 'reopened in this context');
      }
    }
  }

  moveTab(close: CloseTab, open: () => Command, now: number): void {
    for (const move of this.moving.values()) {
      if (move.close.windowKey === close.windowKey && move.close.tabId === close.tabId && now <= move.until) {
        throw new ContextsError(409, 'This tab is already moving.');
      }
    }
    this.moving.set(open().seq, { close, until: now + EXPECT_OPEN_MS });
  }

  // Only an explicit failure of a current saved row should return the project to Parked.
  ack(command: Command, ok: boolean, windows: readonly SnapshotWindow[], commands: CommandQueue, store: ContextStore): string | null {
    const seq = command.seq;
    if (command.type === 'closeWindow') {
      for (const [row, close] of this.closes) {
        if (close.seq !== seq) continue;
        if (ok) this.closes.delete(row);
        else close.failed = true;
        break;
      }
      return null;
    }
    if (!ok) this.expected.delete(seq);
    const move = this.moving.get(seq);
    if (move) {
      this.moving.delete(seq);
      if (ok && command.type !== 'closeTab' && stillHere(move.close, windows)) {
        this.moving.set(commands.enqueue(move.close).seq, move);
      }
    }
    const row = this.restoring.get(seq);
    if (row === undefined || command.type !== 'openWindow') return null;
    this.restoring.delete(seq);
    if (ok) {
      store.deleteParked(row);
      this.closes.delete(row);
    } else if (store.listParked(command.contextId).some((p) => p.id === row)) {
      store.updateContext(command.contextId, { parked: true });
      return command.contextId;
    }
    return null;
  }
}
