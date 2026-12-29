import { mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { describe, it, expect, afterAll } from '../support/harness.ts';
import { setupTestDb, teardownTestDb } from '../helpers.ts';
import { SNAPSHOT_FRESH_MS } from '../../src/contexts/view.ts';

const tmp = setupTestDb();
const { getDb } = await import('../../src/db.ts');
const { ContextsService } = await import('../../src/contexts/service.ts');
afterAll(() => teardownTestDb(tmp));

async function watch(run: (service: InstanceType<typeof ContextsService>, seen: boolean[]) => Promise<void>) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const service = new ContextsService({ db: getDb(), listAgents: () => [] });
  const seen: boolean[] = [];
  service.subscribe((view) => seen.push(view.windowControl));
  try {
    await service.applySnapshot({ windows: [] });
    await advance(300);
    await run(service, seen);
  } finally {
    service.stop();
    mock.timers.reset();
  }
}

async function advance(ms: number) {
  mock.timers.tick(ms);
  await setImmediate();
}

describe('Mac connection state', () => {
  it('reports_offline_at_the_deadline_of_the_last_snapshot_only', () => watch(async (service, seen) => {
    await advance(5000);
    await service.applySnapshot({ windows: [] });
    await advance(SNAPSHOT_FRESH_MS - 1000);
    expect(seen).toEqual([true]);
    await advance(1000);
    await advance(300);
    expect(seen).toEqual([true, false]);
    await service.applySnapshot({ windows: [] });
    await advance(300);
    expect(seen).toEqual([true, false, true]);
  }));

  it('a_client_that_saw_offline_can_reconnect_before_the_next_broadcast', () => watch(async (service, seen) => {
    await advance(SNAPSHOT_FRESH_MS - 300);
    expect((await service.view()).windowControl).toBe(false);
    const connected: boolean[] = [];
    service.subscribe((view) => connected.push(view.windowControl));
    await service.applySnapshot({ windows: [] });
    await advance(300);
    expect(connected).toEqual([true]);
    expect(seen.at(-1)).toBe(true);
  }));
});
