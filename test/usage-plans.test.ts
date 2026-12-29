import { mock } from 'node:test';
import { afterAll, expect, it } from './support/harness.ts';
import { setupTestDb, teardownTestDb } from './helpers.ts';

const dir = setupTestDb();
const { getDb } = await import('../src/db-connection.ts');
const db = getDb();
afterAll(() => { db.close(); teardownTestDb(dir); });

it('global_usage_reads_only_the_selected_time_range_without_loading_event_payloads', async () => {
  // Observe the real statements and ask SQLite how it would execute them.
  const prepare = mock.method(db, 'prepare');
  try {
    const { getUsageStats } = await import('../src/usage-stats.ts');
    getUsageStats(24);
    const queries = prepare.mock.calls.map((call) => call.arguments[0])
      .filter((sql) => sql.includes('FROM events') && sql.includes('@since'));
    expect(queries.length).toBeGreaterThan(0);
    for (const sql of queries) {
      const steps = db.prepare('EXPLAIN QUERY PLAN ' + sql).all({ since: '2026-01-01' }) as { detail: string }[];
      const reads = steps.filter(({ detail }) => /^(SCAN|SEARCH) events/.test(detail));
      expect(reads.map(({ detail }) => /SEARCH events USING COVERING INDEX .*\(timestamp>/.test(detail)), sql).toEqual([true]);
    }
  } finally {
    prepare.mock.restore();
  }
});
