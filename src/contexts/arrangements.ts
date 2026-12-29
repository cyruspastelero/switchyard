// Desktops 1–9 have an Option shortcut. Later desktops are still usable and never take a shortcut.
// Remember desktop and layout choices for each display arrangement. Reconnection never drives the mouse.

import type { Db } from '../sqlite.ts';
import type { PatchContextDto } from './dto.ts';
import type { LayoutPresets } from './layouts.ts';
import type { ContextRow, ContextStore } from './store.ts';
import { ContextsError, type DesktopEntry } from './types.ts';

const schema = `
  CREATE TABLE IF NOT EXISTS display_choices (
    setup      TEXT NOT NULL,
    context_id TEXT NOT NULL REFERENCES contexts(id) ON DELETE CASCADE,
    position   INTEGER,
    layout_id  TEXT,
    PRIMARY KEY (setup, context_id)
  );
  CREATE TABLE IF NOT EXISTS display_defaults (
    setup     TEXT PRIMARY KEY,
    layout_id TEXT
  );
`;

function signature(list: readonly DesktopEntry[]): string {
  const screens = new Map<number, string>();
  for (const entry of list) {
    const type = entry.builtin ? 'L' : 'M';
    screens.set(entry.screen, (screens.get(entry.screen) ?? '') + type);
  }
  return [...screens.values()].join('/');
}

function placement(number: number | null) {
  return number !== null && number > 9 ? { key: null, extended_desktop: number } : { key: number, extended_desktop: null };
}

export function positionOf(row: { readonly key: number | null; readonly extended_desktop?: number | null }): number | null {
  return row.key ?? row.extended_desktop ?? null;
}

interface Choice { context_id: string; position: number | null; layout_id: string | null }

export class Arrangements {
  private readonly db: Db;
  private readonly store: ContextStore;
  private readonly layouts: LayoutPresets;
  private active: string | null;

  constructor(db: Db, store: ContextStore, layouts: LayoutPresets) {
    this.db = db;
    this.store = store;
    this.layouts = layouts;
    db.exec(schema);
    const fields = db.prepare('PRAGMA table_info(context_settings)').all() as { name: string }[];
    if (!fields.some((f) => f.name === 'display_setup')) db.exec('ALTER TABLE context_settings ADD COLUMN display_setup TEXT');
    const row = db.prepare('SELECT display_setup FROM context_settings WHERE id = 1').get() as { display_setup: string | null } | undefined;
    this.active = row?.display_setup ?? null;
  }

  next(count: number | null) {
    const key = this.store.nextFreeKey();
    if (key !== null || !count || count <= 10) return placement(key);
    const taken = new Set(this.store.listContexts().map(positionOf));
    for (let n = 10; n < count; n++) if (!taken.has(n)) return placement(n);
    return placement(null);
  }

  patch(before: ContextRow, patch: PatchContextDto, count: number | null): { row: ContextRow; moved: ReadonlySet<string> } {
    const { layoutId, desktop, key, ...rest } = patch;
    if (desktop != null && (count === null || !Number.isInteger(desktop) || desktop < 1 || desktop >= count)) {
      throw new ContextsError(409, 'That desktop is unavailable or shared. Choose another desktop.');
    }
    const from = positionOf(before);
    const to = desktop !== undefined ? desktop : key;
    const moving = to !== undefined && to !== from;
    const holder = moving && to !== null ? this.store.listContexts().find((c) => positionOf(c) === to) : undefined;
    if (layoutId !== undefined) this.layouts.checkContextRef(layoutId);
    const row = this.db.transaction(() => {
      if (layoutId !== undefined) this.layouts.setContextLayout(before.id, layoutId);
      if (holder) {
        this.store.updateContext(before.id, placement(null));
        this.store.updateContext(holder.id, placement(from));
      }
      return this.store.updateContext(before.id, moving ? { ...rest, ...placement(to) } : rest) as ContextRow;
    });
    const moved = new Set(moving ? [before.id] : []);
    if (holder) moved.add(holder.id);
    return { row, moved };
  }

  /** Screen order, built-in vs external and counts matter. Space IDs and which desktop is showing do not. */
  connect(list: readonly DesktopEntry[] | undefined): boolean {
    if (!list?.length) return false;
    const next = signature(list);
    if (next === this.active) return false;
    const previous = this.active;
    this.db.transaction(() => {
      if (previous) this.save(previous);
      this.restore(next, list.length);
      this.db.prepare(`INSERT INTO context_settings (id, display_setup) VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET display_setup = excluded.display_setup`).run(next);
    });
    this.active = next;
    return previous !== null;
  }

  private save(setup: string): void {
    this.db.prepare(`INSERT OR REPLACE INTO display_choices (setup, context_id, position, layout_id)
      SELECT ?, id, COALESCE(key, extended_desktop), layout_id FROM contexts`).run(setup);
    this.db.prepare('INSERT OR REPLACE INTO display_defaults (setup, layout_id) VALUES (?, ?)').run(setup, this.layouts.defaultId());
  }

  private restore(setup: string, count: number): void {
    const settings = this.db.prepare('SELECT layout_id FROM display_defaults WHERE setup = ?').get(setup) as { layout_id: string | null } | undefined;
    if (!settings) return;
    const choices = this.db.prepare('SELECT context_id, position, layout_id FROM display_choices WHERE setup = ?').all(setup) as Choice[];
    const layout = (id: string | null) => id && (id === 'auto' || this.layouts.get(id)) ? id : null;
    const defaults = settings.layout_id;
    this.layouts.setDefault(defaults && this.layouts.get(defaults) ? defaults : null);
    const byId = new Map(choices.map((choice) => [choice.context_id, choice]));
    const current = this.store.listContexts();
    // Release all positions before applying a swap. Projects created away from this setup keep any unused position.
    this.db.exec('UPDATE contexts SET key = NULL, extended_desktop = NULL');
    const used = new Set<number>();
    for (const row of current) {
      const choice = byId.get(row.id);
      if (!choice) continue;
      this.store.updateContext(row.id, placement(choice.position));
      this.layouts.setContextLayout(row.id, layout(choice.layout_id));
      if (choice.position !== null) used.add(choice.position);
    }
    const conflicts: string[] = [];
    for (const row of current) {
      const position = positionOf(row);
      if (byId.has(row.id) || position === null) continue;
      if (used.has(position)) conflicts.push(row.id);
      else this.store.updateContext(row.id, placement(position));
    }
    for (const id of conflicts) this.store.updateContext(id, this.next(count));
  }
}
