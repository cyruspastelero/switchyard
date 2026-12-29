import { describe, it, expect } from '../support/harness.ts';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const term = { key: 'w', title: 'zsh', app: 'Ghostty' };
const browser = { key: 'b', title: 'pull requests', name: 'Docs', app: 'Chrome' };
const context = { name: 'Atlas', id: 'a', desktop: 2, windows: [term, browser] };
const parked = { name: 'Old', id: 'b', status: 'parked', desktop: 1, windows: [] };
const data = { contexts: [context, parked], unsorted: [{ ...browser, key: 'u', name: 'News' }] };
const logic = require('../../src/dashboard/contexts-logic.js') as {
  search: (data: typeof data, query: string, unsortedOnly: boolean) => typeof data;
  moveItems: (contexts: typeof data.contexts, current: string | null) => {id: string}[];
  selectedKeys: (data: typeof data, keys: string[], target: string | null) => string[];
};

describe('organizing windows', () => {
  it('shows_every_window_for_a_matching_project_and_only_matching_rows_for_an_application_or_title', () => {
    expect(logic.search(data, ' Atlas ', false).contexts).toEqual([context]);
    expect(logic.search(data, 'CHROME', false).contexts[0].windows).toEqual([browser]);
    expect(logic.search(data, 'zsh', false).contexts[0].windows).toEqual([term]);
    expect(logic.search(data, 'Docs', false).contexts[0].windows).toEqual([browser]);
    expect(logic.search(data, 'news', false).unsorted).toEqual(data.unsorted);
    expect(logic.search(data, 'ghostty', true).contexts).toEqual([]);
    expect(context.windows).toHaveLength(2);
  });

  it('only_offers_live_destinations', () => {
    expect(logic.moveItems(data.contexts, null).map((x) => x.id)).toEqual(['a', '__unsorted__']);
  });

  it('keeps_hidden_selections_but_skips_closed_and_already_placed_windows', () => {
    const keys = ['w', 'u', 'closed'];
    expect(logic.selectedKeys(data, keys, 'a')).toEqual(['u']);
    expect(logic.selectedKeys(data, keys, null)).toEqual(['w']);
  });
});
