// Parked windows: what a park saves, and which saved rows count for the view.

import type { Assignment, ContextRow, NameRow, ParkedInput } from './store.ts';
import { ContextsError, type SnapshotWindow } from './types.ts';

// Keep in sync with BrowserURL.sanitize in the Mac app. Never save a partial set of tabs.
export function canReopen(url: string): boolean {
  return /^(?:https?|file|chrome|about):/i.test(url) && URL.canParse(url);
}

/** Saved windows per context, for parked contexts only: rows an unacked restore left behind are not "parked". */
export function parkedCountsOf(rows: readonly ContextRow[], counts: ReadonlyMap<string, number>): ReadonlyMap<string, number> {
  const parked = new Set(rows.filter((r) => r.parked).map((r) => r.id));
  return new Map([...counts].filter(([id]) => parked.has(id)));
}

/**
 * Saved windows a restore never reopened (the app quit, or the open failed). They are the only copy of those
 * tabs, so the next park keeps them. A row with a tab that is open again was restored and is saved afresh.
 */
export function unopenedRows(previous: readonly ParkedInput[], saved: readonly ParkedInput[]): readonly ParkedInput[] {
  const open = new Set(saved.flatMap((w) => w.urls));
  return previous.filter((row) => !row.urls.some((url) => open.has(url)))
    .map(({ browser, name, urls }) => ({ browser, name, urls }));
}

/** The context's browser windows and what to save for each before they close. */
export function windowsToPark(
  windows: readonly SnapshotWindow[],
  contextId: string,
  assignments: ReadonlyMap<string, Assignment>,
  names: ReadonlyMap<string, NameRow>,
): { readonly windows: readonly SnapshotWindow[]; readonly saved: readonly ParkedInput[] } {
  const parked = windows.filter((w) => w.bundleId === 'com.google.Chrome' && assignments.get(w.key)?.contextId === contextId);
  for (const w of parked) {
    if (!w.browser?.tabs.length || w.browser.tabs.some((t) => !canReopen(t.url))) {
      throw new ContextsError(409, 'Switchyard can’t reopen every Chrome tab. Check Automation access or move unsupported tabs out of this context.');
    }
  }
  return {
    windows: parked,
    saved: parked.map((w) => ({
      browser: w.app,
      name: names.get(w.key)?.name ?? w.browser?.name ?? null,
      urls: (w.browser?.tabs ?? []).map((t) => t.url),
    })),
  };
}
