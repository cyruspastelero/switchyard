import { describe, it, expect, afterAll } from './support/harness.ts';
import { setupTestDb, teardownTestDb } from './helpers.ts';
import { createContextStore } from '../src/contexts/store.ts';

const tmp = setupTestDb();
const db = await import('../src/db.ts');
const store = createContextStore(db.getDb());
afterAll(() => teardownTestDb(tmp));

describe('tool usage across hook phases', () => {
  it('counts_each_attempt_once_in_live_costs_and_after_retention', () => {
    const session = 'usage-phases';
    const agent = session + ':main';
    const now = Date.now();
    const timestamp = new Date(now - 1000).toISOString();
    const phases = ['PreToolUse', 'PermissionRequest', 'PostToolUse', 'PreToolUse', 'PostToolUseFailure', 'pre_tool_use', 'post_tool_use'];
    for (const event_type of phases) {
      db.insertEvent({ agent_id: agent, session_id: session, event_type, tool_name: 'Bash',
        tool_input: JSON.stringify({ file_path: '/tmp/example.ts' }), tool_output: null, mission_id: null, timestamp });
    }
    const all = db.getUsageStats(24, now);
    expect(all.totalEvents).toBe(7);
    expect(all.totalToolCalls).toBe(3);
    expect(all.totalEstimatedCost).toBe(0.009);
    expect(all.sessionCosts[0].tool_calls).toBe(3);
    expect(all.toolUsage[0].count).toBe(3);
    expect(db.getAgentUsageStats(agent, 24).totalToolCalls).toBe(3);
    expect(store.toolCallsSince(agent, timestamp)).toBe(3);
    expect(store.recentToolInputs(session, 10)).toHaveLength(3);
    const later = now + (db.EVENT_RETENTION_DAYS + 1) * 86_400_000;
    db.purgeExpiredData(later);
    expect(db.getUsageStats(0, later).totalToolCalls).toBe(3);
    expect(db.getUsageStats(0, later).totalEvents).toBe(7);
  });
});
