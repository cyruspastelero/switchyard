import { describe, it, expect } from '../support/harness.ts';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = (f: string) => readFileSync(new URL(`../../src/dashboard/${f}`, import.meta.url), 'utf8');
const app = read('app.js');
const activity = read('activity.js');
const usage = read('usage.js');
const indexHtml = read('index.html');

/** A top-level function declaration from a dashboard script, as source text. */
function fn(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`${name} not found`);
  return source.slice(start, source.indexOf('\n}\n', start) + 2);
}

type Key = { key: string; tag?: string; id?: string; view?: 'contexts' | 'overview'; shiftKey?: boolean; dialog?: 'help' | 'security' | 'native' };

/** Runs app.js's document keydown listener for one key press and records what it did. */
function press({ key, tag = 'BODY', id, view = 'overview', shiftKey = false, dialog }: Key) {
  const start = app.indexOf("document.addEventListener('keydown', function (e) {");
  const source = app.slice(start, app.indexOf('\n});\n', start) + 4);
  let handler: (e: unknown) => void = () => { throw new Error('no keydown listener'); };
  const did = { prevented: false, cycled: [] as number[], selected: false, rows: [] as number[], help: false, security: false, cleared: false };
  runInNewContext(source, {
    document: {
      addEventListener: (_: string, h: (e: unknown) => void) => { handler = h; },
      querySelector: (selector: string) => selector === 'dialog[open]' && dialog === 'native',
      body: { classList: { contains: (c: string) => c === `view-${view}` } },
    },
    $commandInput: { tagName: 'INPUT' },
    $kbdHelp: { classList: { contains: () => dialog !== 'help' } },
    $securityOverlay: { classList: { contains: () => dialog !== 'security' } },
    $securityBtn: { click: () => { did.security = true; } },
    state: { timelineFilter: 'agent', selectedAgentId: 'agent' },
    sendInstruction: () => {},
    cyclePanels: (d: number) => { did.cycled.push(d); },
    navigateRows: (d: number) => { did.rows.push(d); },
    selectFocusedRow: () => { did.selected = true; },
    toggleHelp: () => { did.help = true; },
    setTimelineFilter: () => { did.cleared = true; },
  });
  handler({ key, shiftKey, target: { tagName: tag, id }, preventDefault: () => { did.prevented = true; } });
  return did;
}

describe('Activity keyboard', () => {
  it('scrolling_usage_or_timeline_keeps_focus_in_the_panel', () => {
    for (const id of ['usage-list', 'timeline-list']) {
      for (const key of ['ArrowUp', 'ArrowDown']) {
        const result = press({ key, tag: 'DIV', id });
        expect(result.prevented).toBe(false);
        expect(result.rows).toEqual([]);
      }
      expect(press({ key: 'j', tag: 'DIV', id }).rows).toEqual([1]);
      expect(indexHtml).toMatch(new RegExp('id="' + id + '"[^>]*tabindex="0"'));
    }
  });

  it('security_shortcut_is_available_in_both_views_and_leaves_text_fields_alone', () => {
    expect(press({ key: 's' }).security).toBe(true);
    expect(press({ key: 's', view: 'contexts' }).security).toBe(true);
    expect(press({ key: 's', tag: 'INPUT' }).security).toBe(false);
  });

  it('dismissing_a_dialog_never_clears_the_agent_or_controls_the_board_under_it', () => {
    for (const dialog of ['help', 'native', 'security'] as const) {
      expect(press({ key: 'Escape', dialog }).cleared).toBe(false);
      expect(press({ key: 'j', dialog }).rows).toEqual([]);
      expect(press({ key: ']', dialog }).cycled).toEqual([]);
    }
    expect(press({ key: 'Escape', dialog: 'help' }).help).toBe(true);
    expect(press({ key: 'Escape', view: 'contexts' }).cleared).toBe(false);
    expect(press({ key: 'Escape' }).cleared).toBe(true);
  });

  it('tab_in_the_activity_view_is_left_to_the_browser', () => {
    const did = press({ key: 'Tab' });
    expect(did.prevented).toBe(false);
    expect(did.cycled).toEqual([]);
  });

  it('square_brackets_switch_the_focused_panel', () => {
    expect(press({ key: ']' }).cycled).toEqual([1]);
    expect(press({ key: '[' }).cycled).toEqual([-1]);
  });

  it('j_k_and_enter_still_drive_rows_when_nothing_is_focused', () => {
    expect(press({ key: 'j' }).rows).toEqual([1]);
    expect(press({ key: 'k' }).rows).toEqual([-1]);
    expect(press({ key: 'Enter' }).selected).toBe(true);
  });

  it('enter_on_a_focused_button_is_left_to_the_button', () => {
    const did = press({ key: 'Enter', tag: 'BUTTON' });
    expect(did.selected).toBe(false);
    expect(did.prevented).toBe(false);
  });
});

// A tiny DOM element: enough for buildTimelineRowEl.
class El {
  tag: string; className = ''; textContent = ''; title = ''; tabIndex = -1;
  style: Record<string, string> = {}; children: El[] = []; attrs: Record<string, string> = {};
  listeners: Record<string, (e?: unknown) => void> = {};
  scrolled = false;
  classList = { add: (c: string) => { this.className += ' ' + c; }, remove: (c: string) => { this.className = this.className.replace(' ' + c, ''); } };
  constructor(tag: string) { this.tag = tag; }
  appendChild(c: El): El { this.children.push(c); return c; }
  setAttribute(k: string, v: string): void { this.attrs[k] = String(v); }
  getAttribute(k: string): string | null { return this.attrs[k] ?? null; }
  addEventListener(type: string, f: (e?: unknown) => void): void { this.listeners[type] = f; }
  querySelector(sel: string): El | null { return this.children.find((c) => c.className === sel.slice(1)) ?? null; }
  remove(): void { /* detached by the test's querySelector filter below */ }
  scrollIntoView(): void { this.scrolled = true; }
}

function timelineRow(evt: unknown, agents: unknown[]) {
  const source = [
    fn(activity, 'isMainAgentId'), fn(activity, 'agentDisplayName'), fn(activity, 'agentLabelFor'),
    fn(read('core.js'), 'toolPhase'), fn(usage, 'getEventDetail'), fn(usage, 'getExpandedDetail'), fn(usage, 'buildTimelineRowEl'),
    'buildTimelineRowEl(evt)',
  ].join('\n');
  const createEl = (tag: string, attrs: Record<string, unknown> = {}, kids: El[] = []) => {
    const el = new El(tag);
    for (const k of Object.keys(attrs)) {
      if (k.startsWith('data-') || k === 'style') el.setAttribute(k, String(attrs[k]));
      else (el as unknown as Record<string, unknown>)[k] = attrs[k];
    }
    kids.forEach((c) => c && el.appendChild(c));
    return el;
  };
  return runInNewContext(source, {
    evt, createEl, state: { agents, timelineFilter: null },
    getAgentColor: () => '#fff', formatTime: () => '17:51:44',
  }) as El;
}

describe('timeline rows', () => {
  const agents = [{ id: 'sess-1:main', session_id: 'sess-1', agent_id: 'sess-1:main', name: 'switchyard — India' }];
  const evt = { agent_id: 'sess-1:main', tool_name: 'Bash', tool_input: { command: 'npm test' }, timestamp: 't' };

  it('an_expandable_row_is_a_focusable_button_that_enter_expands', () => {
    const row = timelineRow(evt, agents);
    expect(row.attrs.role).toBe('button');
    expect(row.tabIndex).toBe(0);
    expect(row.attrs['aria-expanded']).toBe('false');
    let prevented = false;
    row.listeners.keydown({ key: 'Enter', preventDefault: () => { prevented = true; }, stopPropagation: () => {} });
    expect(prevented).toBe(true);
    expect(row.attrs['aria-expanded']).toBe('true');
    expect(row.children.some((c) => c.className === 'timeline-expanded')).toBe(true);
  });

  it('distinguishes_attempts_completions_and_failures_in_the_timeline', () => {
    const cells = (event_type: string) => timelineRow({ ...evt, event_type }, agents).children.map((c) => c.textContent).join(' ');
    expect(cells('PreToolUse')).toMatch(/started/i);
    expect(cells('PostToolUse')).toMatch(/finished/i);
    expect(cells('PostToolUseFailure')).toMatch(/failed/i);
  });

  it('an_unknown_event_type_does_not_break_the_timeline', () => {
    expect(timelineRow({ ...evt, event_type: 'constructor' }, agents).children[2].textContent).toBe('Bash');
  });

  it('rows_without_a_saved_detail_do_not_offer_an_empty_expander', () => {
    expect(timelineRow({ ...evt, tool_input: {} }, agents).attrs.role).toBe(undefined);
  });

  it('the_agent_column_shows_the_agent_name_with_the_raw_id_as_title', () => {
    const agentCell = timelineRow(evt, agents).children[1];
    expect(agentCell.textContent).toBe('switchyard — India');
    expect(agentCell.title).toBe('sess-1:main');
  });

  it('an_unknown_agent_keeps_its_raw_id', () => {
    const agentCell = timelineRow({ ...evt, agent_id: 'gone:main' }, agents).children[1];
    expect(agentCell.textContent).toBe('gone:main');
  });
});

describe('mission copy', () => {
  it('nothing_promises_a_new_mission_shortcut_that_does_not_exist', () => {
    expect(activity).not.toMatch(/press n\b/);
    expect(indexHtml).not.toMatch(/<kbd>n<\/kbd>/);
    expect(indexHtml).not.toMatch(/<kbd>Tab<\/kbd><span class="kbd-desc">Cycle panels/);
  });
});
