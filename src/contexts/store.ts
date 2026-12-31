// SQLite persistence for contexts. Tables are created against the shared DB handle.

import { TOOL_CALL_SQL } from '../tool-calls.ts';
import type { Db } from '../sqlite.ts';
import type { AssignSource, NameSetBy, SnapshotWindow } from './types.ts';

export interface ContextRow {
  readonly id: string;
  readonly name: string;
  readonly folder: string | null;
  readonly key: number | null;
  readonly extended_desktop?: number | null;
  readonly color: string;
  readonly parked: boolean;
  readonly created_at: string;
  readonly last_active_at: string | null;
}

export interface RuleRow {
  readonly pattern: string;
  readonly context_id: string;
  readonly source: 'learned' | 'manual';
}

export interface NameRow {
  readonly window_key: string;
  readonly name: string;
  readonly set_by: NameSetBy;
  /** The name the window showed when this one was requested; the browser can report it for a while yet. */
  readonly replaced: string | null;
}

export interface ParkedRow {
  readonly id: number;
  readonly context_id: string;
  readonly browser: string;
  readonly name: string | null;
  readonly urls: readonly string[];
  readonly saved_at: string;
}

export interface ParkedInput {
  readonly browser: string;
  readonly name: string | null;
  readonly urls: readonly string[];
}

export interface LatestEvent {
  readonly event_type: string;
  readonly tool_name: string | null;
  readonly tool_input: string | null;
  readonly timestamp: string;
}

export type ContextPatch = Partial<Pick<ContextRow, 'name' | 'color' | 'key' | 'extended_desktop' | 'parked' | 'last_active_at'>>;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS contexts (
    id             TEXT PRIMARY KEY,
    name           TEXT NOT NULL,
    folder         TEXT UNIQUE,
    key            INTEGER CHECK (key IS NULL OR (key >= 1 AND key <= 9)),
    color          TEXT NOT NULL,
    parked         INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL,
    last_active_at TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_contexts_key ON contexts(key) WHERE key IS NOT NULL;

  -- Only a new session may recreate a folder the owner removed.
  CREATE TABLE IF NOT EXISTS removed_folders (
    folder TEXT PRIMARY KEY,
    removed_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS context_rules (
    pattern    TEXT NOT NULL,
    context_id TEXT NOT NULL REFERENCES contexts(id) ON DELETE CASCADE,
    source     TEXT NOT NULL CHECK (source IN ('learned','manual')),
    PRIMARY KEY (pattern, context_id)
  );

  CREATE TABLE IF NOT EXISTS window_assignments (
    window_key  TEXT PRIMARY KEY,
    context_id  TEXT NOT NULL REFERENCES contexts(id) ON DELETE CASCADE,
    source      TEXT NOT NULL CHECK (source IN ('auto','owner')),
    assigned_at TEXT NOT NULL
  );

  -- Windows the owner moved to Unsorted: auto-sort leaves them there until the owner assigns them again.
  CREATE TABLE IF NOT EXISTS window_unsorted (
    window_key  TEXT PRIMARY KEY,
    unsorted_at TEXT NOT NULL
  );

  -- When a window stopped being reported. Its rows are removed a week later (see rememberWindows).
  CREATE TABLE IF NOT EXISTS window_gone (
    window_key TEXT PRIMARY KEY,
    gone_at    TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS window_names (
    window_key TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    set_by     TEXT NOT NULL CHECK (set_by IN ('owner','switchyard')),
    replaced   TEXT
  );

  -- Last report of each window, so a card still lists windows on other desktops after a restart. No tab URLs.
  CREATE TABLE IF NOT EXISTS window_last_seen (
    window_key TEXT PRIMARY KEY,
    app        TEXT NOT NULL,
    bundle_id  TEXT NOT NULL,
    pid        INTEGER NOT NULL,
    title      TEXT NOT NULL,
    desktop    INTEGER
  );

  -- One row of owner settings for arranging windows.
  CREATE TABLE IF NOT EXISTS context_settings (
    id        INTEGER PRIMARY KEY CHECK (id = 1),
    auto_tidy INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS parked_windows (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    context_id TEXT NOT NULL REFERENCES contexts(id) ON DELETE CASCADE,
    browser    TEXT NOT NULL,
    name       TEXT,
    urls       TEXT NOT NULL,
    saved_at   TEXT NOT NULL
  );
`;

type Raw = Omit<ContextRow, 'parked'> & { parked: number };
const toContext = (r: Raw): ContextRow => ({ ...r, parked: r.parked === 1 });

/** Databases created before windows carried a matched-by reason gain the column here. */
function migrate(db: Db): void {
  const contexts = db.prepare('PRAGMA table_info(contexts)').all() as { name: string }[];
  if (!contexts.some((c) => c.name === 'extended_desktop')) {
    db.exec('ALTER TABLE contexts ADD COLUMN extended_desktop INTEGER CHECK (extended_desktop BETWEEN 10 AND 15)');
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_contexts_extended ON contexts(extended_desktop) WHERE extended_desktop IS NOT NULL');
  const columns = db.prepare('PRAGMA table_info(window_assignments)').all() as { name: string }[];
  if (!columns.some((c) => c.name === 'reason')) db.exec('ALTER TABLE window_assignments ADD COLUMN reason TEXT');
  const names = db.prepare('PRAGMA table_info(window_names)').all() as { name: string }[];
  if (!names.some((c) => c.name === 'replaced')) db.exec('ALTER TABLE window_names ADD COLUMN replaced TEXT');
}

export interface Assignment {
  readonly contextId: string;
  readonly source: AssignSource;
  /** Why the window is in this context; null for automatic assignments made before reasons were recorded. */
  readonly reason: string | null;
}

export interface Placement {
  readonly key: string;
  readonly assignment: Assignment | undefined;
  readonly unsorted: boolean;
  readonly name?: NameRow | null;
}

const WINDOW_TABLES = ['window_assignments', 'window_unsorted', 'window_names'] as const;
/** "bundle|w<pid>.<window number>": the window server's number, never reused while the app runs. */
const NUMBERED_KEY = /\|w\d+\.\d+(#\d+)?$/;
const KEEP_GONE_MS = 7 * 86_400_000;

/** Rows of windows that closed before closing was recorded start their week now. */
function markUnseenGone(db: Db): void {
  const at = new Date().toISOString();
  for (const table of WINDOW_TABLES) {
    db.prepare(
      `INSERT OR IGNORE INTO window_gone (window_key, gone_at)
       SELECT window_key, ? FROM ${table}
       WHERE window_key NOT IN (SELECT window_key FROM window_last_seen) AND window_key GLOB '*|w[0-9]*.[0-9]*'`,
    ).run(at);
  }
}

export function createContextStore(db: Db) {
  db.exec(SCHEMA);
  migrate(db);
  markUnseenGone(db);

  const q = {
    contexts: db.prepare('SELECT * FROM contexts ORDER BY created_at, rowid'),
    context: db.prepare('SELECT * FROM contexts WHERE id = ?'),
    byFolder: db.prepare('SELECT * FROM contexts WHERE folder = ?'),
    removedFolder: db.prepare('SELECT removed_at FROM removed_folders WHERE folder = ?'),
    usedKeys: db.prepare('SELECT key FROM contexts WHERE key IS NOT NULL'),
    insert: db.prepare(
      `INSERT INTO contexts (id, name, folder, key, extended_desktop, color, parked, created_at, last_active_at)
       VALUES (@id, @name, @folder, @key, @extended_desktop, @color, @parked, @created_at, @last_active_at)`,
    ),
    rules: db.prepare('SELECT * FROM context_rules'),
    dropRule: db.prepare("DELETE FROM context_rules WHERE pattern = ? AND source = 'learned'"),
    forgetRule: db.prepare("DELETE FROM context_rules WHERE pattern = ? AND context_id = ? AND source = 'learned'"),
    addRule: db.prepare('INSERT OR REPLACE INTO context_rules (pattern, context_id, source) VALUES (?, ?, ?)'),
    assignments: db.prepare('SELECT window_key, context_id, source, reason FROM window_assignments'),
    setAssignment: db.prepare(
      // SELECT ... WHERE EXISTS: a context removed while its windows were being sorted is skipped, not a foreign-key error.
      `INSERT INTO window_assignments (window_key, context_id, source, assigned_at, reason)
       SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM contexts WHERE id = ?2)
       ON CONFLICT(window_key) DO UPDATE SET context_id = excluded.context_id, source = excluded.source,
         assigned_at = excluded.assigned_at, reason = excluded.reason`,
    ),
    dropAssignment: db.prepare('DELETE FROM window_assignments WHERE window_key = ?'),
    unsorted: db.prepare('SELECT window_key FROM window_unsorted'),
    autoTidy: db.prepare('SELECT auto_tidy FROM context_settings WHERE id = 1'),
    setAutoTidy: db.prepare('INSERT INTO context_settings (id, auto_tidy) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET auto_tidy = excluded.auto_tidy'),
    markUnsorted: db.prepare('INSERT OR REPLACE INTO window_unsorted (window_key, unsorted_at) VALUES (?, ?)'),
    clearUnsorted: db.prepare('DELETE FROM window_unsorted WHERE window_key = ?'),
    seen: db.prepare('SELECT * FROM window_last_seen'),
    saveSeen: db.prepare('INSERT OR REPLACE INTO window_last_seen (window_key, app, bundle_id, pid, title, desktop) VALUES (?, ?, ?, ?, ?, ?)'),
    dropSeen: db.prepare('DELETE FROM window_last_seen WHERE window_key = ?'),
    markGone: db.prepare('INSERT OR REPLACE INTO window_gone (window_key, gone_at) VALUES (?, ?)'),
    clearGone: db.prepare('DELETE FROM window_gone WHERE window_key = ?'),
    pruneGone: [...WINDOW_TABLES, 'window_gone'].map((table) => db.prepare(
      `DELETE FROM ${table} WHERE window_key IN (SELECT window_key FROM window_gone WHERE gone_at < ?)`)),
    dropName: db.prepare('DELETE FROM window_names WHERE window_key = ?'),
    names: db.prepare('SELECT * FROM window_names'),
    setName: db.prepare(
      `INSERT INTO window_names (window_key, name, set_by, replaced) VALUES (?, ?, ?, ?)
       ON CONFLICT(window_key) DO UPDATE SET name = excluded.name, set_by = excluded.set_by,
         replaced = COALESCE(excluded.replaced, window_names.name)`,
    ),
    parked: db.prepare('SELECT * FROM parked_windows WHERE context_id = ? ORDER BY id'),
    parkedCount: db.prepare('SELECT context_id, COUNT(*) AS n FROM parked_windows GROUP BY context_id'),
    addParked: db.prepare('INSERT INTO parked_windows (context_id, browser, name, urls, saved_at) VALUES (?, ?, ?, ?, ?)'),
    dropParked: db.prepare('DELETE FROM parked_windows WHERE id = ?'),
    clearParked: db.prepare('DELETE FROM parked_windows WHERE context_id = ?'),
    latestEvent: db.prepare(
      'SELECT event_type, tool_name, tool_input, timestamp FROM events WHERE agent_id = ? ORDER BY id DESC LIMIT 1',
    ),
    eventBefore: db.prepare(
      "SELECT event_type FROM events WHERE agent_id = ? AND event_type != 'Notification' ORDER BY id DESC LIMIT 1",
    ),
    sessionInputs: db.prepare(
      `SELECT tool_input FROM events WHERE session_id = ? AND ${TOOL_CALL_SQL} AND tool_input IS NOT NULL ORDER BY id DESC LIMIT ?`,
    ),
    toolCalls: db.prepare(
      `SELECT COUNT(*) AS n FROM events WHERE agent_id = ? AND timestamp >= ? AND ${TOOL_CALL_SQL}`,
    ),
  };

  return {
    listContexts: (): readonly ContextRow[] => (q.contexts.all() as Raw[]).map(toContext),

    getContext(id: string): ContextRow | undefined {
      const r = q.context.get(id) as Raw | undefined;
      return r ? toContext(r) : undefined;
    },

    getContextByFolder(folder: string): ContextRow | undefined {
      const r = q.byFolder.get(folder) as Raw | undefined;
      return r ? toContext(r) : undefined;
    },

    removedAt(folder: string): number | null {
      const row = q.removedFolder.get(folder) as { removed_at: number } | undefined;
      return row?.removed_at ?? null;
    },

    removeContext(row: ContextRow, now: number): void {
      db.transaction(() => {
        if (row.folder) db.prepare('INSERT OR REPLACE INTO removed_folders VALUES (?, ?)').run(row.folder, now);
        db.prepare(`INSERT OR REPLACE INTO window_unsorted (window_key, unsorted_at)
          SELECT window_key, ? FROM window_assignments WHERE context_id = ?`).run(new Date(now).toISOString(), row.id);
        db.prepare('DELETE FROM contexts WHERE id = ?').run(row.id);
      });
    },

    /** Lowest free key 1-9, or null when all nine are taken. */
    nextFreeKey(): number | null {
      const used = new Set((q.usedKeys.all() as { key: number }[]).map((r) => r.key));
      for (let k = 1; k <= 9; k++) if (!used.has(k)) return k;
      return null;
    },

    insertContext(row: ContextRow): ContextRow {
      q.insert.run({ extended_desktop: null, ...row, parked: row.parked ? 1 : 0 });
      return row;
    },

    updateContext(id: string, patch: ContextPatch): ContextRow | undefined {
      const current = this.getContext(id);
      if (!current) return undefined;
      const next: ContextRow = { ...current, ...patch };
      db.prepare('UPDATE contexts SET name = ?, color = ?, key = ?, extended_desktop = ?, parked = ?, last_active_at = ? WHERE id = ?').run(
        next.name, next.color, next.key, next.extended_desktop ?? null, next.parked ? 1 : 0, next.last_active_at, id,
      );
      return next;
    },

    listRules: (): readonly RuleRow[] => q.rules.all() as RuleRow[],

    /** A learned pattern belongs to one context: relearning moves it. */
    learnRule(pattern: string, contextId: string): void {
      db.transaction(() => {
        q.dropRule.run(pattern);
        q.addRule.run(pattern, contextId, 'learned');
      });
    },

    getAssignments(): ReadonlyMap<string, Assignment> {
      const rows = q.assignments.all() as { window_key: string; context_id: string; source: AssignSource; reason: string | null }[];
      // Hand assignments made before reasons were recorded still have an obvious one.
      const reason = (r: (typeof rows)[number]): string | null => r.reason ?? (r.source === 'owner' ? 'assigned by you' : null);
      return new Map(rows.map((r) => [r.window_key, { contextId: r.context_id, source: r.source, reason: reason(r) }]));
    },

    /** A move and its learned rules either all take effect or none do. */
    place(entries: readonly Placement[], rules: ReadonlyMap<string, string | null>, at: string): void {
      db.transaction(() => {
        for (const { key, assignment, unsorted, name } of entries) {
          if (assignment) q.setAssignment.run(key, assignment.contextId, assignment.source, at, assignment.reason);
          else q.dropAssignment.run(key);
          if (unsorted) q.markUnsorted.run(key, at);
          else q.clearUnsorted.run(key);
          if (name === null) q.dropName.run(key);
          else if (name) q.setName.run(key, name.name, name.set_by, null);
        }
        for (const [pattern, id] of rules) {
          q.dropRule.run(pattern);
          if (id) q.addRule.run(pattern, id, 'learned');
        }
      });
    },

    /** Any assignment ends an earlier "leave it unsorted" choice. */
    setAssignment(windowKey: string, contextId: string, source: AssignSource, at: string, reason: string): void {
      db.transaction(() => {
        q.clearUnsorted.run(windowKey);
        q.setAssignment.run(windowKey, contextId, source, at, reason);
      });
    },

    /** Auto-sort found nothing for the window any more: it goes back to Unsorted (auto-sort may pick it up later). */
    clearAssignment(windowKey: string): void {
      q.dropAssignment.run(windowKey);
    },

    /** The owner moved the window to Unsorted: drop its assignment and the rules it taught that context. */
    unsortWindow(windowKey: string, at: string, forget: readonly { pattern: string; contextId: string }[]): void {
      db.transaction(() => {
        q.dropAssignment.run(windowKey);
        for (const r of forget) q.forgetRule.run(r.pattern, r.contextId);
        q.markUnsorted.run(windowKey, at);
      });
    },

    /** Tidy after Sort and Move. On unless the owner turned it off. */
    autoTidy(): boolean {
      return (q.autoTidy.get() as { auto_tidy: number } | undefined)?.auto_tidy !== 0;
    },

    setAutoTidy(on: boolean): void {
      q.setAutoTidy.run(on ? 1 : 0);
    },

    ownerUnsorted(): ReadonlySet<string> {
      return new Set((q.unsorted.all() as { window_key: string }[]).map((r) => r.window_key));
    },

    getNames(): ReadonlyMap<string, NameRow> {
      return new Map((q.names.all() as NameRow[]).map((r) => [r.window_key, r]));
    },

    setName(windowKey: string, name: string, setBy: NameSetBy, replaced: string | null = null): void {
      q.setName.run(windowKey, name, setBy, replaced);
    },

    /** Windows as last reported, without their tabs. */
    lastSeenWindows(): readonly SnapshotWindow[] {
      const rows = q.seen.all() as { window_key: string; app: string; bundle_id: string; pid: number; title: string; desktop: number | null }[];
      return rows.map((r) => ({
        key: r.window_key, app: r.app, bundleId: r.bundle_id, pid: r.pid, title: r.title, document: null, browser: null, desktop: r.desktop,
      }));
    },

    /** Replaces the remembered windows in one transaction. */
    /**
     * A window no longer reported is noted with the time, and its assignment, name and unsorted choice are
     * removed a week later: long enough for a window that was only missing from a snapshot to return.
     * Only keys made from a window number are removed. A key made from a title returns with its document.
     */
    rememberWindows(save: readonly SnapshotWindow[], drop: readonly string[], at = new Date().toISOString()): void {
      if (save.length === 0 && drop.length === 0) return;
      db.transaction(() => {
        for (const key of drop) {
          q.dropSeen.run(key);
          if (NUMBERED_KEY.test(key)) q.markGone.run(key, at);
        }
        for (const w of save) {
          q.saveSeen.run(w.key, w.app, w.bundleId, w.pid, w.title, w.desktop ?? null);
          q.clearGone.run(w.key);
        }
        const cutoff = new Date(Date.parse(at) - KEEP_GONE_MS).toISOString();
        for (const prune of q.pruneGone) prune.run(cutoff);
      });
    },

    listParked(contextId: string): readonly ParkedRow[] {
      const rows = q.parked.all(contextId) as (Omit<ParkedRow, 'urls'> & { urls: string })[];
      return rows.map((r) => ({ ...r, urls: JSON.parse(r.urls) as string[] }));
    },

    parkedCounts(): ReadonlyMap<string, number> {
      const rows = q.parkedCount.all() as { context_id: string; n: number }[];
      return new Map(rows.map((r) => [r.context_id, r.n]));
    },

    /**
     * Replaces the context's saved windows in one transaction. The caller passes along rows a restore never
     * reopened (see unopenedRows), so nothing is reopened twice or lost. Callers close windows only after this returns.
     */
    saveParked(contextId: string, windows: readonly ParkedInput[], at: string): readonly number[] {
      return db.transaction(() => {
        q.clearParked.run(contextId);
        return windows.map((w) => q.addParked.run(contextId, w.browser, w.name, JSON.stringify(w.urls), at).lastInsertRowid);
      });
    },

    deleteParked(id: number): void {
      q.dropParked.run(id);
    },

    latestEvent: (agentId: string): LatestEvent | undefined => q.latestEvent.get(agentId) as LatestEvent | undefined,

    /** Type of the agent's latest event that is not a Notification: tells a prompt from the idle reminder. */
    eventBeforeNotification: (agentId: string): string | null =>
      (q.eventBefore.get(agentId) as { event_type: string } | undefined)?.event_type ?? null,

    /** Tool inputs of a session's latest tool calls, subagents included, newest first. */
    recentToolInputs: (sessionId: string, limit: number): readonly string[] =>
      (q.sessionInputs.all(sessionId, limit) as { tool_input: string }[]).map((r) => r.tool_input),

    toolCallsSince: (agentId: string, sinceIso: string): number =>
      (q.toolCalls.get(agentId, sinceIso) as { n: number }).n,
  };
}

export type ContextStore = ReturnType<typeof createContextStore>;
