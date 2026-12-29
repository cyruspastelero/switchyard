// Real macOS desktops (Spaces): which desktop each context lives on, and which windows sit on the wrong one.
// Pure. Context key N goes to Desktop N; the last desktop is shared by unsorted windows and every key
// that has no desktop of its own (keys 6–9 with six desktops). See docs/superpowers/specs/2026-11-22-contexts-design.md.

import { positionOf } from './arrangements.ts';
import type { Snapshot } from './types.ts';
import type { LayoutSlot } from './layouts.ts';

export interface WindowMove {
  readonly windowKey: string;
  readonly desktop: number;
}

/** The desktop a context key maps to, or null in off-screen mode (fewer than two desktops). */
export function desktopFor(key: number | null, count: number | null): number | null {
  if (count === null || count < 2) return null;
  if (key !== null && key >= 1 && key <= count - 1) return key;
  return count;
}

/** The desktop count when real desktops are in use; null means off-screen hiding for everything. */
export function desktopMode(snapshot: Snapshot | null): number | null {
  const desktops = snapshot?.desktops;
  if (!desktops || desktops.count < 2 || snapshot?.canCarry === false) return null;
  return desktops.count;
}

/** Active desktops change during a switch. Only a change of Space or display invalidates a destination. */
export function desktopOrder(snapshot: Snapshot | null): string {
  return snapshot?.desktops?.list?.map((d) => `${d.builtin ? 'L' : 'M'}${d.screen}/${d.space}`).join(',') ?? '';
}

/** Windows whose known desktop differs from their target. Windows without a target (unsorted) are never moved. */
export function misplaced(
  windows: readonly { readonly key: string; readonly desktop?: number | null }[],
  targets: ReadonlyMap<string, number>,
): readonly WindowMove[] {
  const moves: WindowMove[] = [];
  for (const w of windows) {
    const target = targets.get(w.key);
    if (target === undefined || w.desktop === undefined || w.desktop === null || w.desktop === target) continue;
    moves.push({ windowKey: w.key, desktop: target });
  }
  return moves;
}

/** Why the app hides windows off-screen instead of using desktops; null when desktops are in use or unknown. */
export function offscreenReason(snapshot: Snapshot | null): string | null {
  if (!snapshot || snapshot.desktops === undefined) return null;
  if (snapshot.desktops === null) {
    return 'Real desktops are not available (displays share one set of Spaces), so windows are hidden off-screen instead.';
  }
  if (snapshot.desktops.count < 2) {
    return 'There is only one desktop. Add more in Mission Control to give each context its own; until then windows are hidden off-screen.';
  }
  if (snapshot.canCarry === false) {
    return 'Moving windows between desktops failed, so windows are hidden off-screen instead. Quit and reopen Switchyard to try again.';
  }
  return null;
}

type PlacedWindow = { readonly key: string; readonly desktop?: number | null };

/**
 * Sort's sweep: unsorted windows on a desktop some context owns go to the shared (last) desktop.
 * Windows on the shared desktop, on desktops no context maps to, or with no known desktop stay put.
 */
export function unsortedSweep(
  windows: readonly PlacedWindow[],
  sorted: ReadonlySet<string>,
  ownedDesktops: ReadonlySet<number>,
  shared: number,
): readonly WindowMove[] {
  return windows
    .filter((w) => !sorted.has(w.key) && typeof w.desktop === 'number' && w.desktop !== shared && ownedDesktops.has(w.desktop))
    .map((w) => ({ windowKey: w.key, desktop: shared }));
}

type KeyedRow = { readonly id: string; readonly key: number | null; readonly parked: boolean };
type Assignments = ReadonlyMap<string, { readonly contextId: string }>;

/** Target desktop of every window assigned to a known context. Empty in off-screen mode. */
export function windowTargets(rows: readonly KeyedRow[], assignments: Assignments, count: number | null): Map<string, number> {
  const targets = new Map<string, number>();
  if (count === null) return targets;
  const byId = new Map(rows.map((c) => [c.id, c]));
  for (const [key, a] of assignments) {
    const row = byId.get(a.contextId);
    const desktop = row && !row.parked ? desktopFor(positionOf(row), count) : null;
    if (desktop !== null) targets.set(key, desktop);
  }
  return targets;
}

/** Sort's sweep over the live data: unsorted windows on desktops unparked contexts own go to the shared desktop. */
export function sweepMoves(rows: readonly KeyedRow[], assignments: Assignments, windows: readonly PlacedWindow[], count: number | null): readonly WindowMove[] {
  if (count === null) return [];
  const known = new Set(rows.map((c) => c.id));
  const sorted = new Set([...assignments].filter(([, a]) => known.has(a.contextId)).map(([k]) => k));
  const owned = new Set(rows.filter((c) => !c.parked).map((c) => desktopFor(positionOf(c), count) as number));
  return unsortedSweep(windows, sorted, owned, count);
}

export interface TidyDesktop {
  readonly desktop: number;
  readonly windowKeys: readonly string[];
  /** The owner context's layout preset; absent means auto layout. */
  readonly slots?: readonly LayoutSlot[];
}

/**
 * The windows to lay out on each desktop once `moves` are done: windows whose context maps to that desktop
 * (`targets`), that will be there, and that the last show did not hide. Desktops left with none are dropped.
 */
export function tidyPlan(
  desktops: Iterable<number>,
  windows: readonly PlacedWindow[],
  targets: ReadonlyMap<string, number>,
  moves: readonly WindowMove[],
  hidden: ReadonlySet<string>,
): readonly TidyDesktop[] {
  const moved = new Map(moves.map((m) => [m.windowKey, m.desktop]));
  return [...new Set(desktops)].sort((a, b) => a - b)
    .map((desktop) => ({
      desktop,
      windowKeys: windows
        .filter((w) => targets.get(w.key) === desktop && (moved.get(w.key) ?? w.desktop) === desktop && !hidden.has(w.key))
        .map((w) => w.key),
    }))
    .filter((d) => d.windowKeys.length > 0);
}

/**
 * Manual Tidy: every window on `desktop` now, whatever context it belongs to, minus those the last show hid.
 * Nothing is carried; a minimized or fullscreen window has no desktop and is left out.
 */
export function desktopWindows(desktop: number, windows: readonly PlacedWindow[], hidden: ReadonlySet<string>): readonly TidyDesktop[] {
  const windowKeys = windows.filter((w) => w.desktop === desktop && !hidden.has(w.key)).map((w) => w.key);
  return windowKeys.length > 0 ? [{ desktop, windowKeys }] : [];
}

/** A drag can be undone before either the carry or its next snapshot finishes. A later move supersedes
 * the earlier one, so an old acknowledgement must never erase the new destination. */
export class PendingMoves {
  private readonly moves = new Map<string, { seq: number; desktop: number; until: number; acked: boolean }>();

  queued(seq: number, moves: readonly WindowMove[], now: number): void {
    for (const m of moves) this.moves.set(m.windowKey, { seq, desktop: m.desktop, until: now + 120_000, acked: false });
  }

  ack(seq: number, ok: boolean, failed: readonly string[]): void {
    for (const [key, move] of this.moves) {
      if (move.seq !== seq) continue;
      if (failed.includes(key) || (!ok && !failed.length)) this.moves.delete(key);
      else move.acked = true;
    }
  }

  snapshot(now: number): void {
    for (const [key, move] of this.moves) if (move.acked || now >= move.until) this.moves.delete(key);
  }

  reset(): void { this.moves.clear(); }

  destination(key: string): number | undefined {
    return this.moves.get(key)?.desktop;
  }
}
