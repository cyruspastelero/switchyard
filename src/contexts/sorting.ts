// Sort and its preview use the same decisions. A snapshot may update assignments but never initiates a carry.
import { createHash } from 'node:crypto';
import type { TabSplit } from './tabsplit.ts';
import { isBrowserBundle, matchWindow, ruleIsSpecific, type MatchableContext, type TitleEntry } from './matcher.ts';
import { misplaced, sweepMoves, windowTargets, type WindowMove } from './desktops.ts';
import type { Assignment, ContextRow, RuleRow } from './store.ts';
import type { SnapshotWindow } from './types.ts';

const SYSTEM_APPS = ['com.apple.finder', 'com.apple.systempreferences', 'ph.pastelero.switchyard'];
const utility = (w: SnapshotWindow) => SYSTEM_APPS.some((id) => w.bundleId === id || w.bundleId.startsWith(id + '.'));

/** A live server or git remote takes precedence over an old rule learned by moving a window. */
export function withLearnedRules(projects: readonly MatchableContext[], rules: readonly RuleRow[]): MatchableContext[] {
  const live = new Set(projects.flatMap((p) => p.patterns).map((p) => p.toLowerCase()));
  const usable = rules.filter((r) => ruleIsSpecific(r.pattern) && !live.has(r.pattern.toLowerCase()));
  return projects.map((project) => ({
    ...project, patterns: [...project.patterns, ...usable.filter((r) => r.context_id === project.id).map((r) => r.pattern)],
  }));
}

interface Signals {
  readonly matchables: readonly MatchableContext[];
  readonly titles: readonly TitleEntry[];
}

function stillMatches(w: SnapshotWindow, project: MatchableContext): boolean {
  if (!w.browser?.tabs.length) return true; // unreadable tabs are no evidence of a change
  if (matchWindow(w, [project], [])) return true;
  // A title-only match still counts on a background tab. Avoid matching an automatic window name.
  return w.browser.tabs.some((tab) => !!matchWindow({ ...w, title: tab.title, browser: null }, [project], []));
}

/** Missing entries stay as they are. A null entry removes an obsolete automatic assignment. */
export function assignmentChanges(
  windows: readonly SnapshotWindow[], assignments: ReadonlyMap<string, Assignment>, unsorted: ReadonlySet<string>,
  signals: Signals, parked: ReadonlySet<string>, onlyNew: boolean,
): Map<string, Assignment | null> {
  const changes = new Map<string, Assignment | null>();
  const projects = signals.matchables.filter((p) => !parked.has(p.id));
  for (const w of windows) {
    const old = assignments.get(w.key);
    if (old?.source === 'owner' || unsorted.has(w.key) || utility(w) || (old && parked.has(old.contextId))) continue;
    const browser = !!w.browser || isBrowserBundle(w.bundleId);
    const match = matchWindow(w, projects, signals.titles);
    if (old && old.contextId !== match?.contextId) {
      if (browser) {
        const own = projects.find((p) => p.id === old.contextId);
        if (own && (onlyNew || !match?.strong) && stillMatches(w, own)) continue;
        if (onlyNew && !w.browser?.tabs.length) continue;
        if (!match) changes.set(w.key, null);
      } else if (onlyNew && !match?.strong) continue;
    }
    if (match && (old?.contextId !== match.contextId || old.reason !== match.reason)) {
      changes.set(w.key, { contextId: match.contextId, reason: match.reason, source: 'auto' });
    }
  }
  return changes;
}

export function sweep(
  rows: readonly ContextRow[], assignments: ReadonlyMap<string, Assignment>, windows: readonly SnapshotWindow[],
  count: number | null, unsorted: ReadonlySet<string>,
): readonly WindowMove[] {
  const eligible = windows.filter((w) => !utility(w) && !unsorted.has(w.key));
  return sweepMoves(rows, assignments, eligible, count);
}

export interface SortPlan {
  readonly revision: string;
  readonly moves: readonly (WindowMove & { readonly from?: number | null; readonly contextId: string | null; readonly reason: string | null })[];
  readonly splitting: number;
}

export function preview(
  rows: readonly ContextRow[], current: ReadonlyMap<string, Assignment>, changes: ReadonlyMap<string, Assignment | null>,
  windows: readonly SnapshotWindow[], count: number, unsorted: ReadonlySet<string>, splits: readonly TabSplit[], order: string,
): SortPlan {
  const planned = new Map(current);
  for (const [key, next] of changes) {
    if (next) planned.set(key, next);
    else planned.delete(key);
  }
  const projects = misplaced(windows, windowTargets(rows, planned, count));
  const unplaced = sweep(rows, planned, windows, count, unsorted);
  const from = new Map(windows.map((w) => [w.key, w.desktop]));
  const moves = [...projects, ...unplaced].map((m) => {
    const a = planned.get(m.windowKey);
    return { ...m, from: from.get(m.windowKey), contextId: a?.contextId ?? null, reason: a?.reason ?? null };
  });
  // A newer snapshot can arrive while the review dialog is open. Confirm only the moves the owner saw.
  const byWindow = (a: { windowKey: string }, b: { windowKey: string }) => a.windowKey.localeCompare(b.windowKey);
  const intent = [count, order, [...moves].sort(byWindow), [...splits].sort(byWindow)];
  const revision = createHash('sha256').update(JSON.stringify(intent)).digest('hex');
  return { moves, revision, splitting: splits.reduce((n, split) => n + split.tabs.length, 0) };
}
