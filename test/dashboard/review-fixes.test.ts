import { describe, it, expect } from '../support/harness.ts';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = (f: string) => readFileSync(new URL(`../../src/dashboard/${f}`, import.meta.url), 'utf8');
const app = read('app.js');
const core = read('core.js');
const contexts = read('contexts.js');
const security = read('security.js');

const classList = () => ({ add() {}, remove() {}, toggle() {}, contains: () => false });

describe('phone tabs', () => {
  it('a_tab_opened_from_contexts_stays_selected_after_the_view_switch', () => {
    const source = app.slice(app.indexOf("var mobileActiveTab = 'contexts'"), app.indexOf('// Tab click handlers'));
    const window: Record<string, unknown> = { innerWidth: 400 };
    // The Contexts panel names the phone tab itself when it leaves its view (contexts.js setView).
    window.MCContexts = { setView: (name: string) => (window.MCSetMobileTabName as (n: string) => void)(name === 'contexts' ? 'contexts' : 'agents') };
    const column = { classList: classList() };
    const panels = [0, 1, 2, 3].map(() => ({ style: {} }));
    const active = runInNewContext(source + "\nsetMobileTab('usage'); mobileActiveTab;", {
      window, document: { querySelectorAll: () => [] }, $leftCol: column, $rightCol: column, panels, scrollTimelineToBottom() {},
    });
    expect(active).toBe('usage');
  });

  it('opening_the_timeline_tab_scrolls_it_to_the_newest_event', () => {
    const source = app.slice(app.indexOf("var mobileActiveTab = 'contexts'"), app.indexOf('// Tab click handlers'));
    const column = { classList: classList() };
    let scrolled = 0;
    runInNewContext(source + "\nsetMobileTab('timeline');", {
      window: { innerWidth: 400 }, document: { querySelectorAll: () => [] }, $leftCol: column, $rightCol: column,
      panels: [0, 1, 2, 3].map(() => ({ style: {} })), scrollTimelineToBottom: () => { scrolled++; },
    });
    expect(scrolled).toBe(1);
  });
});

describe('security scan', () => {
  function scanner() {
    const count = { textContent: '' };
    const toolCall = core.slice(core.indexOf('function toolPhase('), core.indexOf('function eventTime('));
    const window = { Switchyard: {} as { scanToolEvent?: (e: unknown) => void } };
    const document = { getElementById: (id: string) => (id === 'security-count' ? count : null), addEventListener() {} };
    runInNewContext(toolCall + security, { window, document, console });
    return { scan: window.Switchyard.scanToolEvent!, count };
  }
  const chmod = (id: number, event_type: string) => ({ id, event_type, tool_name: 'Bash', tool_input: { command: 'chmod 777 run.sh' } });

  it('one_tool_call_is_reported_once_across_its_start_and_result_events', () => {
    const { scan, count } = scanner();
    scan(chmod(1, 'PreToolUse'));
    scan(chmod(2, 'PostToolUse'));
    expect(count.textContent).toBe(1);
  });

  it('replaying_history_after_a_reconnect_does_not_report_the_same_event_again', () => {
    const { scan, count } = scanner();
    scan(chmod(1, 'PreToolUse'));
    scan(chmod(1, 'PreToolUse'));
    scan(chmod(3, 'PreToolUse'));
    expect(count.textContent).toBe(2);
  });
});

describe('context action notices', () => {
  it('a_finished_action_cancels_the_earlier_notice_timer_so_a_new_undo_keeps_its_time', async () => {
    const source = contexts.slice(contexts.indexOf('var noticeTimer = null;'), contexts.indexOf('function updateBadges('));
    const live = new Set<number>();
    let next = 0;
    const st = { busy: {} as Record<string, boolean>, actionError: '', notice: '', followUp: null, data: null, dirty: false, renaming: null, newTopicFor: null, form: null };
    const act = runInNewContext(source + '\nact;', {
      st, Promise,
      logic: { doneText: () => 'Done.', editorAfter: () => ({ renaming: null, newTopicFor: null }) },
      isEditing: () => false, render() {}, feedback() {}, load: () => Promise.resolve(),
      setTimeout: () => { live.add(++next); return next; },
      clearTimeout: (id: number) => { live.delete(id); },
    }) as (key: string, fn: () => unknown) => Promise<void>;
    await Promise.all([act('tidy', () => ({})), act('move:1', () => ({ followUp: { label: 'Undo' } }))]);
    expect(live.size).toBe(1);
  });

  it('ending_a_drag_keeps_an_open_rename_form', () => {
    const start = contexts.indexOf('editing: function (on)');
    const editing = runInNewContext(`(function (st, isEditing, endEdit) { return { ${contexts.slice(start, contexts.indexOf('\n', start)).replace(/ \};$/, '')} }; })`) as
      (st: object, isEditing: () => boolean, endEdit: () => void) => { editing(on: boolean): void };
    let ended = 0;
    const st = { picking: 'drag', dirty: true, form: { isConnected: true } };
    editing(st, () => st.picking !== null || st.form.isConnected, () => { ended++; }).editing(false);
    expect(ended).toBe(0);
    st.form.isConnected = false;
    editing(st, () => st.picking !== null || st.form.isConnected, () => { ended++; }).editing(false);
    expect(ended).toBe(1);
  });
});
