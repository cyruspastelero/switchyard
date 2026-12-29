import { describe, it, expect } from '../support/harness.ts';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const core = readFileSync(new URL('../../src/dashboard/core.js', import.meta.url), 'utf8');

describe('page-wide listeners', () => {
  it('a_capturing_listener_on_the_document_survives_the_document_as_target', () => {
    // Capture-phase mouseenter on document also fires for the document itself, which has no closest().
    const start = core.indexOf('function closestIn(');
    expect(start).toBeGreaterThan(-1);
    const closestIn = runInNewContext(`(${core.slice(start, core.indexOf('\n}', start) + 2)})`) as (n: unknown, s: string) => unknown;
    expect(closestIn({ nodeType: 9 }, '[data-tooltip]')).toBeNull();
    expect(closestIn({ closest: () => 'hit' }, '[data-tooltip]')).toBe('hit');
    expect(core).not.toMatch(/addEventListener\('mouse(enter|leave)', function \(e\) \{\n\s+var target = e\.target\.closest/);
  });
});

describe('activity alerts', () => {
  it('a_stop_clears_alerts_and_replaying_the_same_history_does_not_add_counts', () => {
    const tracking = core.slice(core.indexOf('var STUCK_THRESHOLD_MS'), core.indexOf('var STATUS_DOTS'));
    const tracker = runInNewContext(tracking + '\n({replayActivity,trackAgentActivity,trackAgentPatterns,hasErrorBurst,getAgentDiffStats,hasCorrectionSpiral})');
    const agent_id = 'session:main';
    const edit = { event_type: 'PreToolUse', agent_id, tool_name: 'Write', tool_input: { file_path: 'a', added_lines: 4 } };
    const history = [edit, ...Array(5).fill({ event_type: 'PostToolUse', agent_id, tool_output: { stderr: 'debug line' } })];
    tracker.replayActivity(history);
    tracker.replayActivity(history);
    expect(tracker.getAgentDiffStats(agent_id).added).toBe(4);
    expect(tracker.hasErrorBurst(agent_id)).toBe(false);
    tracker.replayActivity([...Array(5).fill({ event_type: 'PostToolUseFailure', agent_id }), ...Array(5).fill(edit)]);
    expect(tracker.hasErrorBurst(agent_id)).toBe(true);
    expect(tracker.hasCorrectionSpiral(agent_id)).toBe(true);
    const stop = { event_type: 'Stop', agent_id };
    tracker.trackAgentActivity(stop);
    tracker.trackAgentPatterns(stop);
    expect(tracker.hasErrorBurst(agent_id)).toBe(false);
    expect(tracker.hasCorrectionSpiral(agent_id)).toBe(false);
  });

  it('paired_hooks_do_not_double_edit_totals_or_trigger_false_loop_alerts', () => {
    const tracking = core.slice(core.indexOf('var STUCK_THRESHOLD_MS'), core.indexOf('var STATUS_DOTS'));
    const tracker = runInNewContext(tracking + '\n({trackAgentActivity,trackAgentPatterns,isAgentLooping,getAgentDiffStats,hasCorrectionSpiral,hasErrorBurst})');
    const aid = 's:main';
    const record = (event_type: string) => {
      const e = { agent_id: aid, event_type, tool_name: 'Edit', tool_input: { file_path: 'main.ts', added_lines: 3 } };
      tracker.trackAgentActivity(e);
      tracker.trackAgentPatterns(e);
    };
    for (const type of ['PreToolUse', 'PostToolUse', 'PreToolUse', 'PostToolUseFailure']) record(type);
    expect(tracker.getAgentDiffStats(aid).added).toBe(6);
    expect(tracker.isAgentLooping(aid)).toBe(false);
    expect(tracker.hasCorrectionSpiral(aid)).toBe(false);
    record('PreToolUse');
    expect(tracker.isAgentLooping(aid)).toBe(true);
    for (let n = 0; n < 4; n++) record('PostToolUseFailure');
    expect(tracker.hasErrorBurst(aid)).toBe(true);
  });
});

describe('reconnects and live updates', () => {
  function client() {
    const source = core.slice(core.indexOf('var wsFailCount'), core.indexOf('function renderConnectionStatus'));
    const location = { protocol: 'http:', host: 'localhost', href: '/' };
    const urls: string[] = [];
    const state = { agents: [{ id: 'left' }], selectedAgentId: 'left' as string | null, connected: false };
    const calls = runInNewContext(source + '\n({connectWebSocket,handleMessage,socket:()=>ws})', {
      state, location, window: { location }, reconnectTimer: null, RECONNECT_DELAY: 2000, usageData: null, tokenData: null,
      WebSocket: class {}, setTimeout() { return 1; }, clearTimeout() {},
      renderConnectionStatus() {}, renderAgents() {}, updateHeaderStats() {}, clearAgentTracking() {},
      isMobile: () => false, setTimelineFilter: (id: string | null) => { state.selectedAgentId = id; },
      fetch: async (url: string) => { urls.push(url); return { status: 503, ok: false, json: async () => [] }; },
    });
    calls.connectWebSocket();
    return { ...calls, location, urls, state };
  }

  it('an_offline_server_retries_without_losing_the_dashboard_or_redirecting_to_login', () => {
    const { socket, location } = client();
    for (let i = 0; i < 6; i++) socket().onclose({ code: 1006 });
    expect(location.href).toBe('/');
    socket().onclose({ code: 1008 });
    expect(location.href).toBe('/login');
  });

  it('connecting_does_not_race_the_initial_lists_against_duplicate_http_requests', () => {
    const { socket, urls } = client();
    socket().onopen();
    expect(urls).toEqual([]);
  });

  it('the_instruction_target_clears_when_the_selected_agent_disappears', () => {
    const { handleMessage, state } = client();
    handleMessage({ type: 'agents', data: [{ id: 'left' }] });
    expect(state.selectedAgentId).toBe('left');
    handleMessage({ type: 'agents', data: [{ id: 'different' }] });
    expect(state.selectedAgentId).toBeNull();
  });
});

it('a_subagent_that_has_stopped_no_longer_shows_active_alerts', () => {
  const source = core.slice(core.indexOf('var STUCK_THRESHOLD_MS'), core.indexOf('var STATUS_DOTS'));
  const tracker = runInNewContext(source + '\n({replayActivity,hasErrorBurst,isAgentStuck})');
  const agent_id = 'group:worker';
  const failures = Array(5).fill({ event_type: 'PostToolUseFailure', agent_id, tool_name: 'Bash' });
  for (const event_type of ['SubagentStop', 'subagent_stop']) {
    tracker.replayActivity([...failures, { event_type, agent_id, timestamp: '2026-01-01T12:00:00Z' }]);
    expect(tracker.hasErrorBurst(agent_id)).toBe(false);
    expect(tracker.isAgentStuck(agent_id)).toBe(false);
  }
});
