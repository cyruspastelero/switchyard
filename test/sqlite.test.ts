import { join } from 'node:path';
import { describe, it, expect, afterAll } from './support/harness.ts';
import { setupTestDb, teardownTestDb } from './helpers.ts';
import { openSqlite, requireUnknownNamedParameters } from '../src/sqlite.ts';

const tmpDir = setupTestDb();
afterAll(() => teardownTestDb(tmpDir));

describe('sqlite connection', () => {
  it('waits_for_a_busy_database_instead_of_failing_at_once', () => {
    const db = openSqlite(join(tmpDir, 'busy.db'));
    try {
      expect((db.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout).toBe(5000);
    } finally {
      db.close();
    }
  });
});

describe('node version support', () => {
  it('a_node_without_unknown_named_parameters_is_refused_with_the_versions_to_use', () => {
    expect(() => requireUnknownNamedParameters({})).toThrow(/Node\.js 22\.18 or newer.*not 23/);
  });

  it('a_supported_node_is_accepted', () => {
    expect(() => requireUnknownNamedParameters({ setAllowUnknownNamedParameters() {} })).not.toThrow();
  });
});
