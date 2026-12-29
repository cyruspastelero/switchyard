import { describe, it, expect } from '../support/harness.ts';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = (f: string) => readFileSync(new URL(`../../src/dashboard/${f}`, import.meta.url), 'utf8');
const app = read('app.js');
const usage = read('usage.js');

describe('activity selection', () => {
  it('enter_uses_the_visible_row_even_when_the_first_agent_in_storage_is_hidden', () => {
    const state = { focusedRow: [0], activePanel: 0, agents: [{id: 'hidden'}, {id: 'shown'}], selectedAgentId: '' };
    const target = { click: () => { state.selectedAgentId = 'shown'; } };
    const panel = { querySelectorAll: () => [target], querySelector: () => target };
    const source = app.slice(app.indexOf('function setActivePanel'), app.indexOf('// Tabbing into'));
    runInNewContext(source + '\nselectFocusedRow();', {
      state, panels: [panel], $agentsList: panel, $commandTarget: {}, $commandInput: {},
      renderAgents() {}, setTimelineFilter() {}, fetchUsage() {},
    });
    expect(state.selectedAgentId).toBe('shown');
  });

  it('a_browser_without_notifications_still_starts', () => {
    const source = app.slice(app.indexOf('var notificationsEnabled'), app.indexOf('function notifyAgentIssue'));
    expect(runInNewContext(source + '\nrequestNotificationPermission(); notificationsEnabled;', { window: {} })).toBe(false);
  });

  it('repeated_enter_queues_only_one_instruction_and_preserves_the_next_draft', async () => {
    const input = { value: 'first' };
    const button = { disabled: false };
    const messages: string[] = [];
    const source = app.slice(app.indexOf('var sendingInstruction'), app.indexOf('// ── Keyboard shortcuts'));
    const send = runInNewContext(source + '\nsendInstruction;', {
      $commandInput: input, $commandSend: button, state: { selectedAgentId: 's:main' }, showToast() {},
      fetch: async (_url: string, options: RequestInit) => {
        messages.push(JSON.parse(String(options.body)).message);
        return { ok: true };
      },
    });
    const first = send();
    expect(button.disabled).toBe(true);
    send();
    input.value = 'next';
    await first;
    expect(messages).toEqual(['first']);
    expect(input.value).toBe('next');
    expect(button.disabled).toBe(false);
  });
});

describe('reading the timeline', () => {
  it('new_events_keep_the_readers_place_unless_they_are_already_at_the_bottom', () => {
    const list = { scrollTop: 10, clientHeight: 300, scrollHeight: 900, querySelector: () => null, appendChild() { this.scrollHeight += 40; } };
    const source = usage.slice(usage.indexOf('function renderTimelineAppend'), usage.indexOf('function setTimelineFilter'));
    const append = runInNewContext(source + '\nrenderTimelineAppend;', {
      $timelineList: list, $timelineBadge: {}, eventCount: 3, TIMELINE_LIMIT: 500, state: { timelineFilter: null }, buildTimelineRowEl() { return {}; },
    });
    append({});
    expect(list.scrollTop).toBe(10);
    list.scrollTop = 640;
    append({});
    expect(list.scrollTop).toBeGreaterThan(640);
  });
});

describe('scoped usage', () => {
  it('shows_call_counts_while_one_shared_transcript_read_is_still_pending', async () => {
    const views: unknown[] = [];
    const source = usage.slice(usage.indexOf('var tokenData'), usage.indexOf('function formatCost'));
    let finish: () => void = () => {};
    const waiting = new Promise<void>((resolve) => { finish = resolve; });
    let scans = 0;
    const load = runInNewContext(source + '\nfunction renderUsage() { views.push([usageData.totalToolCalls, tokenData?.totalTokens]); }\nfetchUsage;', {
      state: { selectedAgentId: '' }, views, usageData: null, usagePeriodHours: 24,
      document: { body: { classList: { contains: () => false } } },
      fetch: async (url: string) => {
        const tokens = url.startsWith('/api/tokens');
        if (tokens) { scans++; await waiting; }
        return { ok: true, json: async () => tokens ? { totalTokens: 42 } : { totalToolCalls: 6 } };
      },
    });
    const first = load();
    await new Promise((resolve) => setImmediate(resolve));
    expect(views).toEqual([[6, undefined]]);
    const refresh = load();
    finish();
    await Promise.all([first, refresh]);
    expect(scans).toBe(1);
    expect(views.at(-1)).toEqual([6, 42]);
  });

  it('organizing_windows_does_not_start_background_history_or_transcript_scans', async () => {
    const requests: string[] = [];
    const source = usage.slice(usage.indexOf('var tokenData'), usage.indexOf('function formatCost'));
    const load = runInNewContext(source + '\nfunction renderUsage() {}\nfetchUsage;', {
      document: { body: { classList: { contains: (name: string) => name === 'view-contexts' } } },
      state: { selectedAgentId: '' }, usagePeriodHours: 24,
      fetch: async (url: string) => {
        requests.push(url);
        return { ok: true, json: async () => ({}) };
      },
    });
    await load();
    expect(requests).toEqual([]);
  });

  it('a_late_global_response_cannot_replace_a_selected_agents_usage', async () => {
    const state = { selectedAgentId: '' };
    const requests: string[] = [];
    const views: unknown[] = [];
    const source = usage.slice(usage.indexOf('var tokenData'), usage.indexOf('function formatCost'));
    let finish: () => void = () => {};
    const waiting = new Promise<void>((resolve) => { finish = resolve; });
    const load = runInNewContext(source + '\nfunction renderUsage() { views.push([usageData.totalToolCalls, tokenData]); }\nfetchUsage;', {
      state, views, usageData: null, usagePeriodHours: 24, showToast() {},
      document: { body: { classList: { contains: () => false } } },
      fetch: async (url: string) => {
        requests.push(url);
        const scoped = url.includes('&agent=');
        if (!scoped) await waiting;
        return { ok: true, json: async () => scoped ? { totalToolCalls: 3 } : { totalToolCalls: 80, totalCost: 2 } };
      },
    });
    const initial = load();
    state.selectedAgentId = 'second:main';
    const selected = load();
    finish();
    await Promise.all([initial, selected]);
    await new Promise((r) => setImmediate(r));
    expect(requests.filter((url) => url.startsWith('/api/tokens'))).toHaveLength(1);
    expect(requests).toContain('/api/usage?hours=24&agent=second%3Amain');
    expect(views).toEqual([[3, null]]);
  });
});

describe('sign in', () => {
  it('pressing_enter_while_the_sixth_digit_is_being_checked_does_not_spend_another_attempt', async () => {
    let attempts = 0;
    const form = { addEventListener(_name: string, fn: () => void) { submit = fn; } };
    let submit: (e: unknown) => void = () => {};
    const input = { value: '123456', addEventListener() {}, focus() {} };
    const context = {
      document: { getElementById: (id: string) => id === 'login-form' ? form : id === 'code-input' ? input : {style: {}} },
      fetch: async (url: string) => {
        if (url === '/api/auth') attempts++;
        return { ok: false, status: 401, json: async () => ({}) };
      },
    };
    runInNewContext(read('login.js'), context);
    submit({preventDefault() {}});
    submit({preventDefault() {}});
    await new Promise((r) => setImmediate(r));
    expect(attempts).toBe(1);
    input.value = '654321';
    submit({preventDefault() {}});
    expect(attempts).toBe(2);
  });
});

describe('mission cleanup', () => {
  async function cleanup(confirm: boolean, button = 'clear-all-missions') {
    const missions = [{id: 'live', status: 'queued'}, {id: 'done', status: 'completed'}, {id: 'retry', status: 'failed'}];
    const requests: string[] = [], notices: string[] = [];
    const handlers = new Map<string, () => Promise<void>>();
    const activity = read('activity.js');
    const deletion = activity.slice(activity.indexOf('function deleteMission'), activity.indexOf('function buildMissionActions'));
    const clear = activity.slice(activity.indexOf('var $clearDone'));
    const state = { missions };
    runInNewContext(deletion + '\n' + clear, {
      document: {getElementById: (id: string) => ({ addEventListener: (_event: string, fn: () => Promise<void>) => handlers.set(id, fn) })},
      state, expandedMissionId: null, window: {confirm: () => confirm}, renderMissions() {}, updateHeaderStats() {},
      showToast: (s: string) => notices.push(s),
      fetch: async (url: string) => {
        const id = url.split('/').at(-1)!;
        requests.push(id);
        return { ok: id !== 'live', status: 409, json: async () => ({error: 'Dependent mission'}) };
      },
    });
    await handlers.get(button)!();
    await new Promise((r) => setImmediate(r));
    return { requests, notices, remaining: state.missions.map((m) => m.id) };
  }

  it('cancelling_a_bulk_delete_preserves_every_mission', async () => {
    expect((await cleanup(false)).requests).toEqual([]);
  });

  it('reports_one_result_and_keeps_the_mission_the_server_would_not_delete', async () => {
    const result = await cleanup(true);
    expect(result.remaining).toEqual(['live']);
    expect(result.notices).toHaveLength(1);
    expect(result.notices[0]).toMatch(/2.*1.*Dependent mission/);
  });

  it('clear_done_keeps_failed_missions_in_the_open_list', async () => {
    const result = await cleanup(true, 'clear-done-missions');
    expect(result.requests).toEqual(['done']);
    expect(result.remaining).toEqual(['live', 'retry']);
  });
});

it('copying_on_a_browser_without_clipboard_access_does_not_claim_success', async () => {
  const activity = read('activity.js');
  const start = activity.indexOf('function copyAgentValue');
  const notices: string[] = [];
  const document = {
    body: { appendChild() {} }, createElement: () => ({ style: {}, select() {}, remove() {} }), execCommand: () => false,
  };
  const copy = runInNewContext(activity.slice(start, activity.indexOf('\n}', start) + 2) + '\ncopyAgentValue', {
    navigator: {}, document, showToast: (s: string) => notices.push(s),
  });
  await copy('sample', 'Copied session ID');
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatch(/could not copy/i);
});

it('the_panel_title_is_operable_as_a_button_and_reports_the_collapsed_state', () => {
  const source = app.slice(app.indexOf('function applyCollapsedState('), app.indexOf('saveCollapsedState(collapsedPanels);') + 'saveCollapsedState(collapsedPanels);\n});'.length);
  let collapsed = false;
  let expanded: string | null = null;
  let press: (evt: unknown) => void = () => {};
  const button = { setAttribute(key: string, value: string) { if (key === 'aria-expanded') expanded = value; } };
  const panel = {
    classList: { contains: () => collapsed, toggle: () => { collapsed = !collapsed; return collapsed; } },
    getAttribute: () => 'agents',
    querySelector: () => button,
  };
  const header = { closest: () => panel };
  const target = { closest: (selector: string) => selector === '.panel-header' ? header : selector.includes('button') || selector.includes('.panel-title') ? button : null };
  const document = { addEventListener: (_event: string, fn: (evt: unknown) => void) => { press = fn; } };
  runInNewContext(source, { document, collapsedPanels: {}, saveCollapsedState() {} });
  press({ target });
  expect(collapsed).toBe(true);
  expect(expanded).toBe('false');
  press({ target });
  expect(expanded).toBe('true');
});

it('a_successful_sign_in_stays_locked_until_the_dashboard_opens', async () => {
  let attempts = 0;
  let submit: (e: unknown) => void = () => {};
  const form = { addEventListener(_name: string, fn: () => void) { submit = fn; } };
  const input = { value: '123456', addEventListener() {}, focus() {} };
  runInNewContext(read('login.js'), {
    window: { location: { replace() {} } },
    document: { getElementById: (id: string) => id === 'login-form' ? form : id === 'code-input' ? input : {style: {}} },
    fetch: async (url: string) => {
      if (url === '/api/auth') attempts++;
      return { ok: url === '/api/auth' };
    },
  });
  submit({preventDefault() {}});
  await new Promise((r) => setImmediate(r));
  submit({preventDefault() {}});
  expect(attempts).toBe(1);
});

it('clear_old_needs_confirmation_and_leaves_rows_intact_on_a_server_error', async () => {
  const activity = read('activity.js');
  const source = activity.slice(activity.indexOf('var $agentFilters'), activity.indexOf('function isMainAgentId'));
  const calls: string[] = [], notices: string[] = [];
  let approved = false;
  let handler!: () => void;
  const state = { agents: [{ id: 's', status: 'disconnected' }] };
  runInNewContext(source, {
    state, document: { getElementById: () => ({
      addEventListener: (_name: string, fn: (e: unknown) => void) => {
        handler = () => fn({ stopPropagation() {}, target: { closest: () => ({}) } });
      },
    }) },
    window: { confirm: () => approved }, showToast: (text: string) => notices.push(text),
    fetch: async (url: string) => { calls.push(url); return { ok: false, status: 500, json: async () => ({ error: 'Could not clear' }) }; },
  });
  handler();
  expect(calls).toHaveLength(0);
  approved = true;
  handler();
  handler();
  await new Promise<void>((done) => setImmediate(done));
  expect(calls).toEqual(['/api/agents/disconnected']);
  expect(notices.at(-1)).toMatch(/failed|could not/i);
  expect(state.agents).toHaveLength(1);
});

describe('timeline history', () => {
  function timeline() {
    type Entry = { id: number; agent_id: string };
    const state = { timelineFilter: 'quiet:main', events: [{ id: 8, agent_id: 'busy:main' }] };
    const rows: number[] = [];
    const badge = { textContent: 0 };
    const list = {
      get childElementCount() { return rows.length; },
      get scrollHeight() { return rows.length * 40; },
      get firstElementChild() { return { remove: () => rows.shift() }; },
      clientHeight: 300, scrollTop: 0, querySelector: () => null,
      appendChild(id: number) { if (id) rows.push(id); },
      prepend(...ids: number[]) { rows.unshift(...ids); },
    };
    const requested: string[] = [];
    const history = [{ id: 9, agent_id: 'quiet:main' }, { id: 2, agent_id: 'quiet:main' }, { id: 1, agent_id: 'quiet:main' }];
    const source = usage.slice(usage.indexOf('function renderTimeline()'), usage.indexOf('function setTimelineFilter'));
    const tools = runInNewContext(source + '\n({renderTimeline,renderTimelineAppend})', {
      state, eventCount: 1, TIMELINE_LIMIT: 500, timelineRequest: 0, $timelineBadge: badge, $timelineList: list,
      clearElement() { rows.length = 0; }, emptyState() {}, createEl() {},
      buildTimelineRowEl: (e: Entry) => state.timelineFilter === e.agent_id ? e.id : null,
      fetch: async (url: string) => { requested.push(url); return { ok: true, json: async () => history }; },
    });
    return { state, rows, badge, requested, ...tools };
  }

  it('selecting_a_quiet_agent_fetches_its_history_and_keeps_events_arriving_during_the_request', async () => {
    const panel = timeline();
    const pending = panel.renderTimeline();
    const event = { id: 9, agent_id: 'quiet:main' };
    panel.state.events.push(event);
    panel.renderTimelineAppend(event);
    await pending;
    expect(panel.requested[0]).toMatch(/agent_id=quiet%3Amain/);
    expect(panel.rows).toEqual([1, 2, 9]);
    expect(Number(panel.badge.textContent)).toBe(3);
  });

  it('switching_to_another_agent_discards_the_old_request', async () => {
    const panel = timeline();
    const pending = panel.renderTimeline();
    panel.state.timelineFilter = 'busy:main';
    await panel.renderTimeline();
    await pending;
    expect(panel.rows).toEqual([8]);
  });

  it('long_sessions_keep_a_bounded_live_list', () => {
    const panel = timeline();
    for (let id = 1; id <= 550; id++) panel.renderTimelineAppend({ id, agent_id: 'quiet:main' });
    expect(panel.rows).toHaveLength(500);
    expect(panel.rows[0]).toBe(51);
    expect(panel.rows.at(-1)).toBe(550);
  });
});
