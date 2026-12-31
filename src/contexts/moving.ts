// Keep only the most recent manual move, in memory. Undo restores each source desktop and its
// assignment independently, including windows that originally had no project.
import { randomUUID } from 'node:crypto';
import type { CommandQueue } from './commands.ts';
import type { PendingMoves, WindowMove } from './desktops.ts';
import { learnPattern, matchUrl, type MatchableContext } from './matcher.ts';
import { nameChromeWindow } from './naming.ts';
import type { ContextStore, Placement } from './store.ts';
import { ContextsError, type SnapshotWindow } from './types.ts';

interface Receipt {
  id: string;
  expires: number;
  before: Placement[];
  rules: Map<string, string | null>;
  sources: Map<string, number>;
}

function changesFor(
  windows: readonly SnapshotWindow[], projects: readonly MatchableContext[], contextId: string | null,
  before: readonly Placement[], learned: ReadonlyMap<string, string>,
): Map<string, string | null> {
  const changes = new Map<string, string | null>();
  windows.forEach((w, index) => {
    const tabs = w.browser?.tabs ?? [];
    const patterns = new Set(tabs.map((t) => learnPattern(t.url)).filter((p): p is string => p !== null));
    if (!contextId) {
      for (const p of patterns) {
        if (learned.has(p) && learned.get(p) === before[index].assignment?.contextId) changes.set(p, null);
      }
    } else if (patterns.size === 1 && !tabs.some((t) => matchUrl(t.url, projects))) {
      for (const p of patterns) changes.set(p, contextId);
    }
  });
  return changes;
}

export class WindowMoves {
  private receipt: Receipt | null = null;
  private readonly store: ContextStore;
  private readonly commands: CommandQueue;
  private readonly pending: PendingMoves;

  constructor(store: ContextStore, commands: CommandQueue, pending: PendingMoves) {
    this.store = store;
    this.commands = commands;
    this.pending = pending;
  }

  clear(): void { this.receipt = null; }

  move(windows: readonly SnapshotWindow[], contextId: string | null, desktop: number | null,
       projects: readonly MatchableContext[], now: number) {
    const assignments = this.store.getAssignments();
    const unsorted = this.store.ownerUnsorted();
    const names = this.store.getNames();
    const learned = new Map(this.store.listRules().filter((r) => r.source === 'learned').map((r) => [r.pattern, r.context_id]));
    const before = windows.map(({ key }) => ({
      key, assignment: assignments.get(key), unsorted: unsorted.has(key), name: names.get(key) ?? null,
    }));
    const changes = changesFor(windows, projects, contextId, before, learned);
    const rules = new Map([...changes.keys()].map((p) => [p, learned.get(p) ?? null]));
    const sources = new Map<string, number>();
    const moves: WindowMove[] = [];
    for (const w of windows) {
      const from = this.pending.destination(w.key) ?? w.desktop;
      if (!from || !desktop || from === desktop) continue;
      sources.set(w.key, from);
      moves.push({ windowKey: w.key, desktop });
    }
    const assignment = contextId ? { contextId, source: 'owner' as const, reason: 'assigned by you' } : undefined;
    const after = windows.map(({ key }) => ({ key, assignment, unsorted: !contextId }));
    this.store.place(after, changes, new Date(now).toISOString());
    if (contextId) for (const w of windows) nameChromeWindow(this.store, this.commands, w, contextId);
    this.receipt = { id: randomUUID(), expires: now + 30_000, before, rules, sources };
    return { moves, undoId: this.receipt.id };
  }

  undo(id: string, findWindow: (key: string) => SnapshotWindow | null, now: number): WindowMove[] {
    const last = this.receipt;
    if (!last || last.id !== id || now >= last.expires) throw new ContextsError(409, 'Undo expired or a newer move took its place.');
    const names = this.store.getNames();
    const moves: WindowMove[] = [];
    // A window closed since the move is skipped; the rest still go back.
    const before = last.before.filter((entry) => findWindow(entry.key) !== null).map((entry) => {
      const w = findWindow(entry.key)!;
      const desktop = last.sources.get(w.key);
      if (desktop && desktop !== (this.pending.destination(w.key) ?? w.desktop)) moves.push({ windowKey: w.key, desktop });
      // A name typed by the owner, even after the move, always wins.
      return names.get(w.key)?.set_by === 'owner' ? { ...entry, name: undefined } : entry;
    });
    this.store.place(before, last.rules, new Date(now).toISOString());
    for (const { key, name } of before) {
      const current = names.get(key);
      if (name !== undefined && current?.set_by === 'switchyard' && current.name !== name?.name) {
        this.commands.enqueue({ type: 'nameWindow', windowKey: key, name: name?.name ?? '' });
      }
    }
    this.clear();
    return moves;
  }
}
