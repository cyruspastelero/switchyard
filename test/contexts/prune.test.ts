import { afterAll, beforeEach, describe, expect, it } from '../support/harness.ts';
import { setupTestDb, teardownTestDb } from '../helpers.ts';
import type { SnapshotWindow } from '../../src/contexts/types.ts';

const tmp = setupTestDb();
const { getDb } = await import('../../src/db.ts');
const { ContextsService } = await import('../../src/contexts/service.ts');
const db = getDb();
const DAY = 86_400_000;
let now = Date.parse('2026-12-01T00:00:00.000Z');
const make = () => new ContextsService({ db, listAgents: () => [], now: () => now });
make();

beforeEach(() => {
  db.exec(`DELETE FROM window_assignments; DELETE FROM window_unsorted; DELETE FROM window_names;
    DELETE FROM window_last_seen; DELETE FROM window_gone; DELETE FROM contexts;`);
});
afterAll(() => teardownTestDb(tmp));

const win = (key: string): SnapshotWindow => ({
  key, desktop: 1, title: key, pid: 23, app: 'Ghostty', bundleId: 'com.mitchellh.ghostty', browser: null, document: null,
});
const numbered = win('com.mitchellh.ghostty|w23.501');
const titled = win('com.mitchellh.ghostty|notes|');
const other = win('com.mitchellh.ghostty|w23.777');
const assigned = () => (db.prepare('SELECT window_key FROM window_assignments ORDER BY window_key').all() as { window_key: string }[]).map((r) => r.window_key);

async function closeBoth() {
  const svc = make();
  const ctx = svc.createTopic('alpha');
  await svc.applySnapshot({ windows: [numbered, titled, other] });
  svc.assign(numbered.key, ctx.id);
  svc.assign(titled.key, ctx.id);
  await svc.applySnapshot({ windows: [other] }); // both closed
  return svc;
}

describe('rows of closed windows', () => {
  it('are_kept_for_a_week_in_case_the_window_was_only_missing_from_a_snapshot', async () => {
    const svc = await closeBoth();
    now += 6 * DAY;
    await svc.applySnapshot({ windows: [{ ...other, title: 'changed' }] });
    expect(assigned()).toEqual([numbered.key, titled.key].sort());
  });

  it('are_removed_after_a_week_when_the_key_can_never_come_back', async () => {
    const svc = await closeBoth();
    now += 8 * DAY;
    await svc.applySnapshot({ windows: [{ ...other, title: 'changed' }] });
    // A key made from a window number dies with its window. One made from a title returns when the document reopens.
    expect(assigned()).toEqual([titled.key]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM window_gone').get()).toMatchObject({ n: 0 });
  });

  it('a_window_that_comes_back_within_the_week_is_not_removed_later', async () => {
    const svc = await closeBoth();
    now += DAY;
    await svc.applySnapshot({ windows: [other, numbered] });
    now += 10 * DAY;
    await svc.applySnapshot({ windows: [{ ...other, title: 'changed' }, numbered] });
    expect(assigned()).toContain(numbered.key);
  });

  it('left_by_an_older_version_are_marked_when_the_store_opens', async () => {
    const svc = make();
    const ctx = svc.createTopic('alpha');
    db.prepare("INSERT INTO window_assignments (window_key, context_id, source, assigned_at, reason) VALUES ('b|w1.2', ?, 'auto', 'x', 'r')").run(ctx.id);
    make();
    expect(db.prepare("SELECT COUNT(*) AS n FROM window_gone WHERE window_key = 'b|w1.2'").get()).toMatchObject({ n: 1 });
  });
});

describe('a context removed while a snapshot is being sorted', () => {
  it('an_assignment_to_it_is_dropped_instead_of_failing_the_snapshot', () => {
    const svc = make();
    expect(() => svc.store.setAssignment('k', 'no-such-context', 'auto', new Date(now).toISOString(), 'r')).not.toThrow();
    expect(assigned()).toEqual([]);
  });
});
