// Contexts service: auto-creates contexts from agent folders, sorts windows, and
// turns owner actions (switch, park, restore, rename, assign) into app commands.

import type { PatchContextDto } from './dto.ts';
import { Arrangements, positionOf } from './arrangements.ts';
import crypto from 'node:crypto';
import type { Db } from '../sqlite.ts';
import type { Agent } from '../db.ts';
import { CommandQueue, type Command, type CommandBody } from './commands.ts';
import { WindowMoves } from './moving.ts';
import { matchWindow, type MatchableContext, type TitleEntry } from './matcher.ts';
import { ViewNotifier } from './notifier.ts';
import { createSignalSource, type SignalSource } from './signals.ts';
import { createContextStore, type ContextRow, type ContextStore } from './store.ts';
import { agentsByContext, isMainAgent } from './agents.ts';
import { tabSplits, type TabSplit } from './tabsplit.ts';
import {
  desktopFor, desktopMode, desktopOrder, desktopWindows, misplaced, offscreenReason, PendingMoves, tidyPlan, windowTargets,
  type TidyDesktop, type WindowMove,
} from './desktops.ts';
import { buildView, canBeNamed, computeSuggestions, SNAPSHOT_FRESH_MS, suggestionId, type ViewInput } from './view.ts';
import {
  ContextsError, type CommandFailure, type ContextsView, type Snapshot, type SnapshotWindow,
} from './types.ts';
import { readEnv } from '../paths.ts';
import { IconStore } from './icons.ts';
import { pathsFromToolInput, pickWorkFolder } from './workfolder.ts';
import { assignmentChanges, preview, sweep, withLearnedRules } from './sorting.ts';
import { nameChromeWindow } from './naming.ts';
import { BrowserOpens } from './reopen.ts';
import { LayoutPresets } from './layouts.ts';
import { presetSlots, withLayouts } from './layout-plan.ts';
import { desktopsListView, planDesktopAction, type DesktopAction } from './desktop-admin.ts';
import { parkedCountsOf, unopenedRows, windowsToPark } from './parking.ts';

const PALETTE = ['#4f8cff', '#e8833a', '#3fb68b', '#b46bff', '#e5566d', '#d4a72c', '#2fb5c9', '#8c8f99', '#6dbb3f'] as const;

export interface ContextsDeps {
  readonly db: Db;
  readonly listAgents: () => readonly Agent[];
  readonly signals?: SignalSource;
  readonly now?: () => number;
  readonly costPerToolCall?: number;
  /** Only agents seen within this window create new contexts (default 12 h), so old history doesn't take keys 1–9. */
  readonly autoContextWindowMs?: number;
  /** Where uploaded app icons are kept; memory only when absent. */
  readonly iconDir?: string;
}

interface MatchState {
  readonly detected: readonly MatchableContext[];
  readonly matchables: readonly MatchableContext[];
  readonly titles: readonly TitleEntry[];
  readonly agentFolder: ReadonlyMap<string, string>;
}

/** How many of a session's latest tool calls say where it works. */
const WORK_SAMPLE = 300;

const basename = (folder: string): string => folder.split('/').filter(Boolean).pop() ?? folder;

export class ContextsService {
  readonly store: ContextStore;
  private readonly notifier = new ViewNotifier(() => this.view());
  readonly commands = new CommandQueue();
  readonly icons: IconStore;
  readonly layouts: LayoutPresets;
  private readonly arrangements: Arrangements;
  private readonly signals: SignalSource;
  private readonly now: () => number;
  private readonly costPerCall: number;
  private snapshot: Snapshot | null = null;
  private snapshotAt: number | null = null;
  private activeContextId: string | null = null;
  private lastFailure: CommandFailure | null = null;
  private match: MatchState = { detected: [], matchables: [], titles: [], agentFolder: new Map() };
  private refreshing: Promise<void> | null = null;
  /** Work folder per session, valid while the agent has logged nothing new. */
  private readonly workFolders = new Map<string, { seenAt: string; folder: string }>();
  /** Windows the app could not carry to their desktop. They fall back to off-screen hiding where they sit. */
  private readonly carryFailed = new Set<string>();
  /** Windows the last show moved off-screen. */
  private hiddenKeys: ReadonlySet<string> = new Set();
  /** Last report of every window, so one on another desktop stays on its card when the app stops listing it. */
  private readonly lastSeen = new Map<string, SnapshotWindow>();
  /** A Sort waiting on its `splitTabs`: carrying starts once the app acked it and reported the new windows. */
  private splitWait: { readonly seq: number; readonly until: number; readonly acked: boolean; readonly snapshots: number } | null = null;
  /** The desktop a focusWindow goes to. Landing there must not make its context active. */
  private focusDesktop: number | null = null;

  private readonly windowMoves: WindowMoves;
  private readonly pendingMoves = new PendingMoves();
  private readonly deps: ContextsDeps;

  constructor(deps: ContextsDeps) {
    this.deps = deps;
    this.store = createContextStore(deps.db);
    this.windowMoves = new WindowMoves(this.store, this.commands, this.pendingMoves);
    this.layouts = new LayoutPresets(deps.db, () => this.scheduleEmit(), deps.now);
    this.arrangements = new Arrangements(deps.db, this.store, this.layouts);
    this.icons = new IconStore(deps.iconDir ?? null);
    for (const w of this.store.lastSeenWindows()) this.lastSeen.set(w.key, w);
    this.signals = deps.signals ?? createSignalSource();
    this.now = deps.now ?? Date.now;
    this.commands.onEnqueue((c) => {
      if (c.type === 'moveWindows') this.pendingMoves.queued(c.seq, c.moves, this.now());
    });
    this.costPerCall = deps.costPerToolCall ?? parseFloat(readEnv("COST_PER_TOOL_CALL") || '0.003');
  }

  // --- Lifecycle ----------------------------------------------------------

  start(): void {
    this.notifier.start();
  }

  stop(): void {
    this.notifier.stop();
  }

  subscribe(fn: (view: ContextsView) => void): () => void {
    return this.notifier.subscribe(fn);
  }

  scheduleEmit(): void {
    this.notifier.schedule();
  }

  // --- Refresh: contexts, patterns, session titles ---------------------------

  refresh(count = this.desktopCount()): Promise<void> {
    this.refreshing ??= this.doRefresh(count).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  /** A refresh nobody waits for; a failure is logged with the action that started it. */
  private refreshInBackground(action: string): void {
    this.refresh().catch((err: unknown) => {
      console.warn(`[contexts] refresh after ${action} failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private async doRefresh(count: number | null): Promise<void> {
    const cutoff = this.now() - (this.deps.autoContextWindowMs ?? 12 * 3600_000);
    const agents = this.deps.listAgents()
      .filter((a) => a.cwd && isMainAgent(a.agent_id) && (a.status !== 'disconnected' || Date.parse(a.last_seen_at) >= cutoff))
      .sort((a, b) => a.first_seen_at.localeCompare(b.first_seen_at));
    const recent = agents.map((a) => Date.parse(a.last_seen_at) >= cutoff);
    const roots = await Promise.all(agents.map((a, i) => (recent[i] ? this.workFolder(a) : this.signals.folderRoot(a.cwd as string))));
    const agentFolder = new Map(agents.map((a, i) => [a.id, roots[i]]));
    // Agents are oldest first. The last session for each folder decides whether to recreate it.
    const recentRoots = new Map<string, number>();
    roots.forEach((root, i) => { if (recent[i]) recentRoots.set(root, Date.parse(agents[i].first_seen_at)); });
    this.ensureContexts(recentRoots, count);
    const rows = this.store.listContexts();
    const rules = this.store.listRules();
    const matchables = await Promise.all(
      rows.map(async (row): Promise<MatchableContext> => {
        const signalPatterns = row.folder ? await this.signals.patterns(row.folder) : [];
        const aliases = row.folder ? ((await this.signals.aliases?.(row.folder)) ?? []) : [];
        return { id: row.id, name: row.name, folder: row.folder, patterns: signalPatterns, aliases };
      }),
    );
    const titles = await this.loadTitles(agents, agentFolder, rows);
    this.match = { detected: matchables, matchables: withLearnedRules(matchables, rules), titles, agentFolder };
  }

  /**
   * The project a session belongs to: the root of the folder it runs in, or a project nested inside it
   * when that is where its tools (subagents included) do most of their work. Sessions are often started
   * in a parent folder of many repositories; without this they would all land in the parent's context.
   */
  private async workFolder(agent: Agent): Promise<string> {
    const base = await this.signals.folderRoot(agent.cwd as string);
    if (!isMainAgent(agent.agent_id) || !agent.session_id) return base;
    const cached = this.workFolders.get(agent.id);
    if (cached?.seenAt === agent.last_seen_at) return cached.folder;
    const paths = this.store.recentToolInputs(agent.session_id, WORK_SAMPLE).flatMap(pathsFromToolInput);
    const touched = await Promise.all(paths.map((p) => this.signals.folderRoot(p, base)));
    const folder = pickWorkFolder(base, touched);
    this.workFolders.set(agent.id, { seenAt: agent.last_seen_at, folder });
    return folder;
  }

  private ensureContexts(folders: ReadonlyMap<string, number>, desktopCount: number | null): void {
    for (const [folder, started] of folders) {
      if (this.store.getContextByFolder(folder)) continue;
      const removed = this.store.removedAt(folder);
      if (removed !== null && !(started > removed)) continue;
      const count = this.store.listContexts().length;
      this.store.insertContext({
        id: crypto.randomUUID(), name: basename(folder), folder, ...this.arrangements.next(desktopCount),
        color: PALETTE[count % PALETTE.length], parked: false,
        created_at: new Date(this.now()).toISOString(), last_active_at: null,
      });
    }
  }

  private async loadTitles(
    agents: readonly Agent[],
    folders: ReadonlyMap<string, string>,
    rows: readonly ContextRow[],
  ): Promise<readonly TitleEntry[]> {
    const mains = agents.filter((a) => isMainAgent(a.agent_id) && a.session_id);
    let titles: ReadonlyMap<string, string>;
    try {
      titles = await this.signals.sessionTitles(mains.map((a) => a.session_id));
    } catch (err) {
      console.warn(`[contexts] reading Claude session titles failed: ${(err as Error).message}`);
      return [];
    }
    const entries: TitleEntry[] = [];
    for (const a of mains) {
      const title = titles.get(a.session_id);
      const ctx = rows.find((r) => r.folder === folders.get(a.id));
      if (title && ctx) entries.push({ title, contextId: ctx.id });
    }
    return entries;
  }

  // --- View --------------------------------------------------------------------

  private viewInput(): ViewInput {
    const rows = this.store.listContexts();
    return {
      contexts: rows, snapshot: this.snapshot,
      agentsByContext: agentsByContext(rows, this.deps.listAgents(), this.store, this.match.agentFolder, this.now(), this.costPerCall),
      hiddenKeys: this.hiddenKeys,
      snapshotAt: this.snapshotAt, assignments: this.store.getAssignments(), names: this.store.getNames(),
      parkedCounts: parkedCountsOf(rows, this.store.parkedCounts()), matchables: this.match.matchables,
      activeContextId: this.activeContextId, lastFailure: this.lastFailure, nowMs: this.now(),
      desktops: this.desktopCount() === null ? null : (this.snapshot?.desktops ?? null),
      desktopNote: offscreenReason(this.snapshot), autoTidy: this.store.autoTidy(),
      desktopList: this.snapshot?.desktops?.list && (this.desktopCount() !== null || this.snapshot.desktops.count === 1)
        ? desktopsListView(this.snapshot.desktops.list, rows, this.snapshot.windows, this.snapshot.desktops.count) : null,
    };
  }

  async view(): Promise<ContextsView> {
    await this.refresh();
    const view = withLayouts(buildView(this.viewInput()), this.layouts);
    if (!view.windowControl || !view.desktops) return view;
    const sortPlan = this.sortPlan(view.desktops.count);
    const unsortedToMove = sortPlan.moves.filter((m) => m.contextId === null).length;
    return { ...view, sortPlan, toSort: sortPlan.moves.length - unsortedToMove, unsortedToMove };
  }

  private sortPlan(count: number) {
    const rows = this.store.listContexts();
    const current = this.store.getAssignments();
    const unsorted = this.store.ownerUnsorted();
    const parked = new Set(rows.filter((r) => r.parked).map((r) => r.id));
    const changes = assignmentChanges(this.snapshot?.windows ?? [], current, unsorted, this.match, parked, false);
    return preview(rows, current, changes, this.projectedWindows(), count, unsorted, this.tabSplitsNow(), desktopOrder(this.snapshot));
  }

  private projectedWindows(): readonly SnapshotWindow[] {
    return (this.snapshot?.windows ?? []).map((w) => {
      const desktop = this.pendingMoves.destination(w.key);
      return desktop === undefined ? w : { ...w, desktop };
    });
  }

  // --- Snapshot + sorting --------------------------------------------------------

  /**
   * The last report of each window, so a Move or focus right after a snapshot still finds it. The app lists every
   * window on every desktop, so a window it stops listing was closed and is forgotten.
   */
  private rememberWindows(snapshot: Snapshot): void {
    const listed = new Set(snapshot.windows.map((w) => w.key));
    const drop = [...this.lastSeen.keys()].filter((key) => !listed.has(key));
    const save = snapshot.windows.filter((w) => {
      const before = this.lastSeen.get(w.key);
      return !before || before.title !== w.title || before.pid !== w.pid || (before.desktop ?? null) !== (w.desktop ?? null);
    });
    for (const key of drop) this.lastSeen.delete(key);
    for (const w of snapshot.windows) this.lastSeen.set(w.key, w);
    this.store.rememberWindows(save, drop, new Date(this.now()).toISOString());
  }

  async applySnapshot(snapshot: Snapshot): Promise<void> {
    await this.refresh(desktopMode(snapshot));
    const changedSetup = this.arrangements.connect(snapshot.desktops?.list);
    const changedDisplays = changedSetup || (!!this.snapshot &&
      (this.desktopCount() !== desktopMode(snapshot) || desktopOrder(this.snapshot) !== desktopOrder(snapshot)));
    if (changedDisplays) {
      this.windowMoves.clear();
      this.releaseActive();
      this.focusDesktop = null;
      this.splitWait = null;
      this.pendingMoves.reset();
    }
    const previousActive = changedDisplays || this.desktopCount() === null ? null : (this.snapshot?.desktops?.active ?? null);
    this.rememberWindows(snapshot);
    this.snapshot = snapshot;
    this.notifier.snapshotReceived(SNAPSHOT_FRESH_MS, !this.appConnected());
    this.snapshotAt = this.now();
    this.pendingMoves.snapshot(this.snapshotAt);
    this.opens.claim(snapshot.windows, this.store, this.now());
    const changed = this.sortWindows(snapshot.windows, { onlyNew: true });
    this.followDesktop(previousActive);
    if (changed > 0 && !changedDisplays) this.reshowActive();
    this.resumeSortAfterSplit();
  }

  /**
   * After the app split tabs: carry as soon as a snapshot shows no mixed window left, or after two snapshots
   * (a split that failed is not tried again, and the rest of the Sort still happens).
   */
  private resumeSortAfterSplit(): void {
    if (this.splitWait && this.now() > this.splitWait.until) this.splitWait = null;
    if (!this.splitWait?.acked) return;
    const snapshots = this.splitWait.snapshots + 1;
    if (this.tabSplitsNow().length > 0 && snapshots < 2) {
      this.splitWait = { ...this.splitWait, snapshots };
      return;
    }
    this.splitWait = null;
    this.sortWindows(this.snapshot?.windows ?? [], { onlyNew: false });
    this.carrySorted();
  }

  /** Terminal windows whose tabs belong to different contexts. Owner choices are never split. */
  private tabSplitsNow(): readonly TabSplit[] {
    if (this.desktopCount() === null) return [];
    const assignments = this.store.getAssignments();
    const keptUnsorted = this.store.ownerUnsorted();
    const known = new Set(this.store.listContexts().filter((c) => !c.parked).map((c) => c.id));
    const projects = this.match.matchables.filter((project) => known.has(project.id));
    const candidates = (this.snapshot?.windows ?? []).filter((w) => (w.tabTitles?.length ?? 0) > 1).map((w) => {
      const a = assignments.get(w.key);
      return {
        key: w.key, tabTitles: w.tabTitles ?? [], current: a && known.has(a.contextId) ? a.contextId : null,
        ownerChoice: a?.source === 'owner' || (!!a && !known.has(a.contextId)) || keptUnsorted.has(w.key),
      };
    });
    const byKey = new Map((this.snapshot?.windows ?? []).map((w) => [w.key, w]));
    return tabSplits(candidates, (key, title) => {
      const w = byKey.get(key);
      return w ? (matchWindow({ ...w, title }, projects, this.match.titles)?.contextId ?? null) : null;
    });
  }

  /**
   * Assigns as before. With real desktops it then queues one `moveWindows` for every sorted window on the
   * wrong desktop. New windows are only ever carried here, on request: a carry takes the screen away.
   */
  async sort(revision?: string): Promise<{ sorted: number; toMove: number; splitting: number }> {
    this.requireApp();
    await this.refresh();
    if (this.splitWait && this.now() <= this.splitWait.until) {
      throw new ContextsError(409, 'Switchyard is still separating terminal tabs. Wait for the Mac to finish.');
    }
    if (revision !== undefined) {
      const count = this.desktopCount();
      if (!count || this.sortPlan(count).revision !== revision) {
        throw new ContextsError(409, 'The windows changed. Review the new moves before sorting.');
      }
    }
    const sorted = this.sortWindows(this.snapshot?.windows ?? [], { onlyNew: false });
    const splits = this.tabSplitsNow();
    if (splits.length > 0) {
      const command = this.commands.enqueue({ type: 'splitTabs', splits });
      this.splitWait = { seq: command.seq, until: this.now() + 120_000, acked: false, snapshots: 0 };
      this.scheduleEmit();
      return { sorted, toMove: 0, splitting: splits.length };
    }
    return { sorted, toMove: this.carrySorted(), splitting: 0 };
  }

  /** Project moves first, then unsorted windows off project desktops (the app's carry cap keeps that order). */
  private carrySorted(): number {
    const moves = [...this.moves(), ...this.sweep()];
    if (moves.length > 0) this.commands.enqueue({ type: 'moveWindows', moves });
    this.reshowActive();
    this.tidyChanged(moves);
    this.scheduleEmit();
    return moves.length;
  }

  /** "Move here": carries one context's windows from other desktops to its own. The screen stays where it is. */
  async gather(contextId: string): Promise<{ toMove: number }> {
    this.requireApp();
    this.requireContext(contextId);
    await this.refresh();
    const toMove = this.carryContexts(new Set([contextId]));
    this.scheduleEmit();
    return { toMove };
  }

  /** Sort's carry for some contexts only: their windows on the wrong desktop, then a tidy of what changed. */
  private carryContexts(ids: ReadonlySet<string>): number {
    const assignments = this.store.getAssignments();
    const moves = this.moves().filter((m) => ids.has(assignments.get(m.windowKey)?.contextId ?? ''));
    if (moves.length > 0) this.commands.enqueue({ type: 'moveWindows', moves });
    this.tidyChanged(moves);
    return moves.length;
  }

  // --- Real desktops ----------------------------------------------------------------

  private desktopCount(): number | null {
    return desktopMode(this.snapshot);
  }

  private contextDesktop(row: ContextRow | undefined): number | null {
    return row ? desktopFor(positionOf(row), this.desktopCount()) : null;
  }

  /** Target desktop of every window assigned to a known context. Empty in off-screen mode. */
  private desktopTargets(): Map<string, number> {
    return windowTargets(this.store.listContexts(), this.store.getAssignments(), this.desktopCount());
  }

  private moves(): readonly WindowMove[] {
    return misplaced(this.projectedWindows(), this.desktopTargets());
  }

  /** Unsorted windows on a desktop an unparked context owns; Sort carries them to the shared desktop. */
  private sweep(): readonly WindowMove[] {
    return sweep(this.store.listContexts(), this.store.getAssignments(), this.projectedWindows(), this.desktopCount(), this.store.ownerUnsorted());
  }

  /** After a Sort or Move: lay out the desktops the moves leave or reach, when the owner has autoTidy on. */
  private tidyChanged(moves: readonly WindowMove[]): void {
    if (moves.length === 0 || !this.store.autoTidy()) return;
    const windows = this.snapshot?.windows ?? [];
    const from = moves.map((m) => windows.find((w) => w.key === m.windowKey)?.desktop).filter((d): d is number => typeof d === 'number');
    const desktops = tidyPlan([...from, ...moves.map((m) => m.desktop)], windows, this.desktopTargets(), moves, this.hiddenKeys);
    if (desktops.length > 0) this.commands.enqueue({ type: 'tidy', desktops: this.withPresets(desktops), force: false });
  }

  /** The desktop a Tidy or Undo acts on: the context's, the one given, or the one on screen. */
  private tidyTarget(target: { contextId?: string; desktop?: number }): number {
    const ctx = target.contextId === undefined ? undefined : this.requireContext(target.contextId);
    this.requireApp();
    const count = this.desktopCount();
    if (count === null) throw new ContextsError(409, 'Tidy needs real desktops. Add a second desktop in Mission Control.');
    const desktop = ctx ? this.contextDesktop(ctx) : (target.desktop ?? this.snapshot?.desktops?.active ?? null);
    if (desktop === null) throw new ContextsError(409, 'The desktop on screen is not known (a fullscreen app?). Name a desktop to tidy.');
    if (desktop > count) throw new ContextsError(400, `There are only ${count} desktops`);
    return desktop;
  }

  /** Explicit Tidy: lays out every window on the desktop now, even if it was tidied with the same windows before. */
  tidy(target: { contextId?: string; desktop?: number }): { desktop: number; windows: number } {
    const desktop = this.tidyTarget(target);
    const desktops = desktopWindows(desktop, this.snapshot?.windows ?? [], this.hiddenKeys);
    if (desktops.length > 0) this.commands.enqueue({ type: 'tidy', desktops: this.withPresets(desktops), force: true });
    return { desktop, windows: desktops[0]?.windowKeys.length ?? 0 };
  }

  undoTidy(target: { desktop?: number }): { desktop: number } {
    const desktop = this.tidyTarget(target);
    this.commands.enqueue({ type: 'undoTidy', desktop });
    return { desktop };
  }

  private withPresets = (d: readonly TidyDesktop[]) => presetSlots(d, this.store.listContexts(), this.desktopCount(), this.activeContextId, this.layouts);

  /** Desktops list: go to, add or close a desktop. The rules (and the refusals) are in desktop-admin.ts. */
  desktopAction(action: DesktopAction): void {
    this.requireApp();
    this.commands.enqueue(planDesktopAction(action, this.snapshot, this.store.listContexts(), this.desktopCount() ?? (this.snapshot?.desktops?.count === 1 ? 1 : null)));
    this.scheduleEmit();
  }

  /** Asks the app to save the windows on the desktop on screen as a preset. */
  captureLayout(dto: { name?: string }): { name: string } {
    this.requireApp();
    const name = dto.name ?? this.layouts.nextName();
    this.commands.enqueue({ type: 'captureLayout', name });
    return { name };
  }

  setSettings(settings: { autoTidy?: boolean; defaultLayoutId?: string | null }): { autoTidy: boolean; defaultLayoutId: string | null } {
    if (settings.defaultLayoutId !== undefined) this.layouts.setDefault(settings.defaultLayoutId);
    if (settings.autoTidy !== undefined) this.store.setAutoTidy(settings.autoTidy);
    this.scheduleEmit();
    return { autoTidy: this.store.autoTidy(), defaultLayoutId: this.layouts.defaultId() };
  }

  /** The owner swiped to another desktop: the context that alone owns it becomes active. No window moves. */
  private followDesktop(previousActive: number | null): void {
    const count = this.desktopCount();
    const active = this.snapshot?.desktops?.active ?? null;
    if (count === null || active === null || active === previousActive) return;
    const focused = active === this.focusDesktop;
    this.focusDesktop = null;
    if (focused) return;
    const owners = this.store.listContexts().filter((c) => !c.parked && desktopFor(positionOf(c), count) === active);
    if (owners.length === 1) this.activeContextId = owners[0].id;
  }

  private sortWindows(windows: readonly SnapshotWindow[], opts: { onlyNew: boolean }): number {
    const assignments = this.store.getAssignments();
    const parked = new Set(this.store.listContexts().filter((r) => r.parked).map((r) => r.id));
    const changes = assignmentChanges(windows, assignments, this.store.ownerUnsorted(), this.match, parked, opts.onlyNew);
    const at = new Date(this.now()).toISOString();
    let changed = 0;
    for (const w of windows) {
      const old = assignments.get(w.key);
      const next = changes.get(w.key);
      if (next === null) {
        this.store.clearAssignment(w.key);
        changed++; // Reapply visibility so a newly unsorted browser window is no longer hidden.
        continue;
      }
      if (next) {
        this.store.setAssignment(w.key, next.contextId, 'auto', at, next.reason!);
        if (old?.contextId !== next.contextId) changed++;
      }
      const id = next?.contextId ?? old?.contextId;
      if (id && !parked.has(id) && (next || old?.source === 'owner')) nameChromeWindow(this.store, this.commands, w, id);
    }
    return changed;
  }

  /** Re-applies the active context after sorting changed. Never takes focus: the owner may be typing. */
  private reshowActive(): void {
    if (this.activeContextId && this.store.getContext(this.activeContextId)) this.enqueueShow(this.activeContextId, false);
  }

  private enqueueShow(contextId: string, focus: boolean): Command {
    const assignments = this.store.getAssignments();
    const known = new Set(this.store.listContexts().map((c) => c.id));
    const rows = new Map(this.store.listContexts().map((c) => [c.id, c]));
    const desktop = this.contextDesktop(rows.get(contextId));
    const windowKeys: string[] = [];
    const hideKeys: string[] = [];
    const strayKeys: string[] = [];
    for (const w of this.snapshot?.windows ?? []) {
      const owner = assignments.get(w.key)?.contextId;
      // Raising a window on another desktop makes macOS follow it there: the switch would bounce back.
      if (owner === contextId) (desktop === null || w.desktop === desktop ? windowKeys : strayKeys).push(w.key);
      else if (!owner || !known.has(owner)) continue; // unsorted windows are left alone
      // With real desktops only contexts sharing the target's desktop are hidden, plus windows that could not
      // be carried away from it.
      else if (desktop === null || this.contextDesktop(rows.get(owner)) === desktop
        || (this.carryFailed.has(w.key) && w.desktop === desktop)) hideKeys.push(w.key);
    }
    this.hiddenKeys = new Set(hideKeys);
    if (desktop === null) return this.commands.enqueue({ type: 'show', contextId, windowKeys, hideKeys, focus });
    return this.commands.enqueue({ type: 'show', contextId, windowKeys, hideKeys, focus, desktop, strayKeys });
  }

  // --- Owner actions ----------------------------------------------------------------

  /**
   * Window actions need the Mac app. Without a recent snapshot a queued command would never run
   * (the app starts from "now" when it connects), so say so instead of pretending it worked.
   */
  private appConnected(): boolean {
    return this.snapshotAt !== null && this.now() - this.snapshotAt < SNAPSHOT_FRESH_MS;
  }

  private requireApp(): void {
    if (this.appConnected()) return;
    throw new ContextsError(
      409,
      "The Switchyard Mac app isn't reporting windows. Open it from the menu bar and allow it under Privacy & Security › Accessibility.",
    );
  }

  private readonly findWindow = (key: string): SnapshotWindow | null => { this.requireApp(); return this.snapshot?.windows.find((w) => w.key === key) ?? null; };
  private requireWindow(key: string): SnapshotWindow {
    const win = this.findWindow(key);
    if (!win) throw new ContextsError(404, 'Window not found. It may have closed.');
    return win;
  }

  private requireContext(id: string): ContextRow {
    const ctx = this.store.getContext(id);
    if (!ctx) throw new ContextsError(404, `Context not found: ${id}`);
    return ctx;
  }

  createTopic(name: string): ContextRow {
    const row = this.store.insertContext({
      id: crypto.randomUUID(), name, folder: null, ...this.arrangements.next(this.desktopCount()),
      color: PALETTE[this.store.listContexts().length % PALETTE.length], parked: false,
      created_at: new Date(this.now()).toISOString(), last_active_at: null,
    });
    this.scheduleEmit();
    return row;
  }

  async removeContext(id: string, discardParked = 0): Promise<void> {
    await this.refresh();
    const row = this.requireContext(id);
    const saved = this.store.listParked(id);
    if ((row.parked ? saved.length : 0) !== discardParked) {
      throw new ContextsError(409, 'The saved Chrome windows changed. Review them before removing this context.');
    }
    this.store.removeContext(row, this.now());
    this.windowMoves.clear();
    this.opens.forget(saved);
    if (this.activeContextId === id) this.releaseActive(this.appConnected());
    else if (this.appConnected()) this.reshowActive();
    this.scheduleEmit();
  }

  /** Carry just the changed projects, including the other half of a swap. */
  patchContext(id: string, patch: PatchContextDto): ContextRow {
    const { row, moved } = this.arrangements.patch(this.requireContext(id), patch, this.desktopCount());
    if (moved.size) this.windowMoves.clear();
    if (moved.size && this.appConnected()) {
      this.carryContexts(moved);
      this.reshowActive();
    }
    this.scheduleEmit();
    return row;
  }

  switchTo(id: string): Command {
    const ctx = this.requireContext(id);
    if (ctx.parked) throw new ContextsError(409, 'Context is parked; restore it first');
    this.requireApp();
    this.store.updateContext(id, { last_active_at: new Date(this.now()).toISOString() });
    this.activeContextId = id;
    const command = this.enqueueShow(id, true);
    this.scheduleEmit();
    return command;
  }

  private releaseActive(showWindows = this.hiddenKeys.size > 0): void {
    this.activeContextId = null;
    this.hiddenKeys = new Set();
    if (showWindows) this.commands.enqueue({ type: 'showAll' });
  }

  showAll(): Command {
    this.requireApp();
    this.releaseActive(false);
    const command = this.commands.enqueue({ type: 'showAll' });
    this.scheduleEmit();
    return command;
  }

  /** Saves every browser window's tabs first; only then are close commands queued. */
  park(id: string): { parkedWindows: number } {
    const ctx = this.requireContext(id);
    this.requireApp();
    if (ctx.parked) return { parkedWindows: 0 };
    const { windows, saved } = windowsToPark(this.snapshot?.windows ?? [], id, this.store.getAssignments(), this.store.getNames());
    this.windowMoves.clear();
    const previous = this.store.listParked(id);
    const rows = this.store.saveParked(id, [...saved, ...unopenedRows(previous, saved)], new Date(this.now()).toISOString());
    this.opens.forget(previous);
    this.store.updateContext(id, { parked: true });
    if (this.activeContextId === id) this.releaseActive();
    this.store.rememberWindows([], windows.map((w) => w.key));
    for (const [index, w] of windows.entries()) {
      this.lastSeen.delete(w.key);
      const close = this.commands.enqueue({ type: 'closeWindow', windowKey: w.key, urls: saved[index].urls });
      this.opens.closing(close.seq, rows[index], w.key);
    }
    this.scheduleEmit();
    return { parkedWindows: windows.length };
  }

  /**
   * Reopens saved windows. Saved rows are cleared when already open or after an ack; rows left by an open that
   * never acked belong to an unparked context and are not reopened; the next park keeps those still not open.
   */
  restore(id: string): { restoredWindows: number } {
    const ctx = this.requireContext(id);
    this.requireApp();
    if (!ctx.parked) return { restoredWindows: 0 };
    const saved = this.opens.toRestore(id, this.store, this.snapshot?.windows ?? []);
    this.store.updateContext(id, { parked: false });
    // With real desktops, go to the context's desktop first so the windows open there. No carry.
    const desktopFirst = this.desktopCount() !== null;
    if (desktopFirst) this.switchTo(id);
    for (const p of saved) {
      this.enqueueOpenWindow({
        type: 'openWindow', browser: p.browser, name: p.name, urls: p.urls, contextId: id,
      }, p.id);
    }
    if (!desktopFirst) this.switchTo(id);
    return { restoredWindows: saved.length };
  }

  private readonly opens = new BrowserOpens();

  private enqueueOpenWindow(body: Extract<CommandBody, { type: 'openWindow' }>, parkedId?: number): Command {
    const command = this.commands.enqueue(body);
    this.opens.expect(command.seq, body, this.snapshot?.windows ?? [], this.now(), parkedId);
    return command;
  }

  ack(seq: number, ok: boolean, error: string | null, failedKeys: readonly string[] = []): void {
    const command = this.commands.find(seq);
    if (!command) throw new ContextsError(404, `Unknown command: ${seq}`);
    if (command.type === 'moveWindows') {
      this.pendingMoves.ack(seq, ok, failedKeys);
      this.noteCarries(command.moves.map((m) => m.windowKey), failedKeys);
    }
    if (command.type === 'splitTabs' && this.splitWait?.seq === seq) this.splitWait = { ...this.splitWait, acked: true };
    const parked = this.opens.ack(command, ok, this.snapshot?.windows ?? [], this.commands, this.store);
    if (parked && parked === this.activeContextId) this.releaseActive();
    if (!ok) {
      console.warn(`[contexts] app failed command ${seq} (${command.type}): ${error ?? 'no detail'}`);
      this.lastFailure = { action: command.type, error: error ?? 'no detail', at: new Date(this.now()).toISOString() };
      this.scheduleEmit();
      return;
    }
    if (this.lastFailure?.action === command.type) {
      this.lastFailure = null;
      this.scheduleEmit();
    }
    if (command.type === 'openWindow') this.scheduleEmit();
  }

  /** Failed windows are hidden off-screen from now on; the active context is re-applied so that happens now. */
  private noteCarries(attempted: readonly string[], failed: readonly string[]): void {
    for (const key of attempted) this.carryFailed.delete(key);
    for (const key of failed) this.carryFailed.add(key);
    if (failed.length > 0) this.reshowActive();
  }

  assign(windowKey: string, contextId: string) {
    const { moving, desktop } = this.moveWindows([windowKey], contextId);
    return { moving, desktop };
  }

  unassign(windowKey: string) {
    const { moving, desktop } = this.moveWindows([windowKey], null);
    return { moving, desktop };
  }

  moveWindows(keys: readonly string[], contextId: string | null) {
    const ctx = contextId === null ? null : this.requireContext(contextId);
    if (ctx?.parked) throw new ContextsError(409, 'This context is parked. Restore it before moving windows.');
    const windows = keys.map((key) => this.requireWindow(key));
    const desktop = ctx ? this.contextDesktop(ctx) : this.desktopCount();
    const { moves, undoId } = this.windowMoves.move(windows, contextId, desktop, this.match.detected, this.now());
    this.afterMove(moves, contextId ? 'assign' : 'unassign');
    return { moving: moves.length > 0, desktop, undoId };
  }

  undoMove(undoId: string) {
    const moves = this.windowMoves.undo(undoId, this.findWindow, this.now());
    this.afterMove(moves, 'undo');
    return { moving: moves.length > 0 };
  }

  private afterMove(moves: readonly WindowMove[], action: string): void {
    if (moves.length) this.commands.enqueue({ type: 'moveWindows', moves });
    this.reshowActive();
    this.tidyChanged(moves);
    this.refreshInBackground(action);
    this.scheduleEmit();
  }

  /** Brings one window to the front. Hides nothing and leaves the active context as it is. */
  focusWindow(windowKey: string): void {
    this.requireApp();
    const win = this.lastSeen.get(windowKey);
    if (!win) throw new ContextsError(404, 'Window not found. Is the Switchyard Mac app running?');
    const active = this.snapshot?.desktops?.active ?? null;
    this.focusDesktop = this.desktopCount() !== null && typeof win.desktop === 'number' && win.desktop !== active ? win.desktop : null;
    this.hiddenKeys = new Set([...this.hiddenKeys].filter((k) => k !== windowKey));
    this.commands.enqueue({ type: 'focusWindow', windowKey });
    this.scheduleEmit();
  }

  renameWindow(windowKey: string, name: string): void {
    const win = this.requireWindow(windowKey);
    if (!canBeNamed(win.bundleId)) throw new ContextsError(400, `Only Chrome windows can be renamed; this is ${win.app}`);
    this.store.setName(windowKey, name, 'owner');
    this.commands.enqueue({ type: 'nameWindow', windowKey, name });
    this.scheduleEmit();
  }

  async acceptSuggestion(id: string): Promise<void> {
    this.requireApp();
    await this.refresh();
    const suggestion = computeSuggestions(this.viewInput()).find((s) => s.id === id);
    if (!suggestion) throw new ContextsError(404, `Suggestion not found: ${id}`);
    const source = this.snapshot?.windows.find((w) => w.key === suggestion.fromWindowKey);
    const tab = source?.browser?.tabs.find((t) => suggestionId(suggestion.fromWindowKey, t.id, suggestion.toContextId) === id); // not by URL: duplicates
    if (!source?.browser || !tab) throw new ContextsError(409, 'Source tab is gone');
    const assignments = this.store.getAssignments();
    const target = (this.snapshot?.windows ?? []).find(
      (w) => w.browser && w.bundleId === source.bundleId && assignments.get(w.key)?.contextId === suggestion.toContextId,
    );
    const ctx = this.requireContext(suggestion.toContextId);
    const open: CommandBody = target
      ? { type: 'openTab', windowKey: target.key, url: tab.url }
      : { type: 'openWindow', browser: source.app, name: ctx.name, urls: [tab.url], contextId: ctx.id };
    // The source tab closes only once the app acks the open: a failed open must not lose the tab.
    this.opens.moveTab({ type: 'closeTab', windowKey: source.key, tabId: tab.id, url: tab.url },
      () => open.type === 'openWindow' ? this.enqueueOpenWindow(open) : this.commands.enqueue(open), this.now());
    this.scheduleEmit();
  }
}
