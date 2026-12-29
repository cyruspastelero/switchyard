import { describe, it, expect } from '../support/harness.ts';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
type Win = { key: string; app: string; bundleId: string; title: string; name: string };
type Ctx = { id: string; name: string; key: number | null; windows: Win[] };
type Group = { id: string; label: string; windows: { window: Win; from: { id: string; name: string } | null }[] };
type Option = { value: string; label: string };
const logic = require('../../src/dashboard/new-context.js') as {
  windowGroups: (unsorted: Win[], contexts: Ctx[], query: string) => Group[];
  nextFreeKey: (contexts: Ctx[]) => number | null;
  desktopChoice: (contexts: Ctx[], desktopCount: number | null) => { options: Option[]; value: string } | null;
  createdText: (name: string, assigned: number) => string;
};

const w = (key: string, app: string, title: string, name = ''): Win => ({ key, app, bundleId: 'com.x.' + app, title, name });
const unsorted = [w('1', 'Chrome', 'Docs'), w('2', 'Ghostty', 'zsh'), w('3', 'Chrome', 'Mail')];
const contexts: Ctx[] = [
  { id: 'a', name: 'aral', key: 1, windows: [w('4', 'Chrome', 'aral board')] },
  { id: 'b', name: 'devx', key: 3, windows: [] },
];

describe('new context window picker', () => {
  it('lists_unsorted_windows_by_app_then_each_context_s_windows_marked_with_it', () => {
    const groups = logic.windowGroups(unsorted, contexts, '');
    expect(groups.map((g) => g.label)).toEqual(['Chrome', 'Ghostty', 'In aral']);
    expect(groups[0].windows.map((x) => x.window.key)).toEqual(['1', '3']);
    expect(groups[0].windows[0].from).toBe(null);
    expect(groups[2].windows[0].from).toEqual({ id: 'a', name: 'aral' });
  });

  it('search_matches_title_app_or_context_name_and_drops_empty_groups', () => {
    expect(logic.windowGroups(unsorted, contexts, 'mail').map((g) => g.windows.map((x) => x.window.key))).toEqual([['3']]);
    expect(logic.windowGroups(unsorted, contexts, 'ghost').map((g) => g.label)).toEqual(['Ghostty']);
    expect(logic.windowGroups(unsorted, contexts, 'ARAL').map((g) => g.label)).toEqual(['In aral']);
    expect(logic.windowGroups(unsorted, contexts, 'nothing')).toEqual([]);
  });

  it('the_next_free_key_is_the_lowest_one_no_context_holds', () => {
    expect(logic.nextFreeKey(contexts)).toBe(2);
    const full = Array.from({ length: 9 }, (_, i) => ({ id: String(i), name: 'c' + i, key: i + 1, windows: [] }));
    expect(logic.nextFreeKey(full)).toBe(null);
  });

  it('the_desktop_choice_defaults_to_the_next_free_desktop', () => {
    const choice = logic.desktopChoice(contexts, 5)!;
    expect(choice.value).toBe('2');
    expect(choice.options.find((o) => o.value === '2')!.label).toMatch(/next free/);
    expect(choice.options.find((o) => o.value === '1')!.label).toMatch(/aral — swaps/);
    expect(choice.options[choice.options.length - 1].value).toBe('');
  });

  it('with_every_key_taken_the_shared_default_is_not_called_next_free', () => {
    const full = Array.from({ length: 9 }, (_, i) => ({ id: String(i), name: 'c' + i, key: i + 1, windows: [] }));
    const choice = logic.desktopChoice(full, 6)!;
    expect(choice.value).toBe('');
    expect(choice.options.some((o) => /next free/.test(o.label))).toBe(false);
  });

  it('a_free_key_whose_desktop_is_shared_is_kept_but_not_called_next_free', () => {
    // Keys 1-7 taken, 6 desktops: the next key (8) lands on the shared desktop. Create keeps ⌥8 (no PATCH
    // that would drop the shortcut), and the label doesn't promise a free desktop.
    const seven = Array.from({ length: 7 }, (_, i) => ({ id: String(i), name: 'c' + i, key: i + 1, windows: [] }));
    const choice = logic.desktopChoice(seven, 6)!;
    expect(choice.value).toBe('8');
    expect(choice.options.some((o) => /next free/.test(o.label))).toBe(false);
    expect(choice.options.find((o) => o.value === '8')!.label).toMatch(/shared desktop/);
  });

  it('there_is_no_desktop_choice_without_real_desktops', () => {
    expect(logic.desktopChoice(contexts, null)).toBe(null);
  });

  it('says_what_was_created', () => {
    expect(logic.createdText('aral', 0)).toBe('Created aral');
    expect(logic.createdText('aral', 1)).toBe('Created aral with 1 window');
    expect(logic.createdText('aral', 3)).toBe('Created aral with 3 windows');
  });

  it('offers_the_next_available_desktop_after_option_nine', () => {
    const contexts = Array.from({ length: 9 }, (_, i) => ({ id: String(i), name: 'c' + i, key: i + 1, windows: [] }));
    const ten = { id: 'ten', name: 'ten', key: null, desktop: 10, windows: [] };
    const choice = logic.desktopChoice([...contexts, ten], 14)!;
    expect(choice.value).toBe('11');
    expect(choice.options[10].label).toBe('Desktop 11 (next free)');
  });

  it('handles_an_application_name_that_is_also_a_property_name', () => {
    expect(logic.windowGroups([w('w', 'constructor', 'test')], [], '')[0].label).toBe('constructor');
  });
});

it('a_slow_create_freezes_the_form_and_reenables_it_after_a_failure', async () => {
  const source = readFileSync(new URL('../../src/dashboard/new-context.js', import.meta.url), 'utf8');
  const controls: { disabled: boolean }[] = [];
  const listeners = new Map<string, (e: { preventDefault(): void }) => void>();
  let open = false;
  function element(tag: string) {
    const el = {
      value: tag === 'input' ? 'Board' : '', disabled: false, elements: controls,
      showModal() { open = true; }, close() { open = false; }, get open() { return open; },
      appendChild() {}, focus() {}, setAttribute() {},
      addEventListener(type: string, fn: (e: { preventDefault(): void }) => void) { listeners.set(tag + ':' + type, fn); },
    };
    if (tag === 'input' || tag === 'button' || tag === 'select') controls.push(el);
    return el;
  }
  let reject!: (err: Error) => void;
  const request = new Promise((_resolve, fail) => { reject = fail; });
  const start = runInNewContext(source + '\nwindow.MCNewContext', {
    window: { MCContextsLogic: require('../../src/dashboard/contexts-logic.js') }, document: { body: element('body') },
  });
  start({
    h: element, add: (el: unknown) => el, button: () => element('button'), request: () => request,
    data: () => ({ unsorted, contexts, windowControl: true, desktopMode: 'desktops', desktopCount: 5 }),
    appIcon() {},
  }).open();
  const event = { preventDefault() {} };
  listeners.get('form:submit')!(event);
  expect(controls.every((el) => el.disabled)).toBe(true);
  listeners.get('dialog:cancel')!(event);
  expect(open).toBe(true);
  reject(new Error('Create failed'));
  await new Promise<void>((done) => setImmediate(done));
  expect(controls.every((el) => !el.disabled)).toBe(true);
  listeners.get('dialog:cancel')!(event);
  expect(open).toBe(false);
});
