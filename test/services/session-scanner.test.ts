import { describe, it, expect, afterAll } from '../support/harness.ts';
import fs from 'node:fs';
import path from 'node:path';
import { setupTestDb, teardownTestDb } from '../helpers.ts';

const tmpDir = setupTestDb();
const projectDir = path.join(process.env.SWITCHYARD_CLAUDE_HOME!, 'projects', 'proj');
fs.mkdirSync(projectDir, { recursive: true });
const { scanSessions } = await import('../../src/services/session-scanner.ts');

afterAll(() => teardownTestDb(tmpDir));

function line(input: number, timestamp = '2026-11-23T10:00:00.000Z'): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp,
    message: { model: 'claude-sonnet-4-5', usage: { input_tokens: input, output_tokens: 1 } },
  }) + '\n';
}

function session(id: string): string {
  return path.join(projectDir, `${id}.jsonl`);
}

async function usageOf(id: string) {
  return (await scanSessions()).sessions.find((s) => s.sessionId === id)!;
}

describe('session scanner', () => {
  it('scan_is_async_and_sums_usage_per_session', async () => {
    fs.writeFileSync(session('a'), line(100) + 'not json\n' + line(200));
    const pending = scanSessions();
    expect(pending instanceof Promise).toBe(true);
    const a = (await pending).sessions.find((s) => s.sessionId === 'a')!;
    expect(a.inputTokens).toBe(300);
    expect(a.messageCount).toBe(2);
  });

  it('appended_lines_are_parsed_without_rereading_old_bytes', async () => {
    const file = session('b');
    fs.writeFileSync(file, line(100));
    await scanSessions();
    // Same-length edit of the old line: an incremental scan never sees it, a full re-parse would.
    fs.writeFileSync(file, line(900) + line(5));
    const b = await usageOf('b');
    expect(b.inputTokens).toBe(105);
    expect(b.messageCount).toBe(2);
  });

  it('a_half_written_last_line_is_counted_once_it_is_complete', async () => {
    const file = session('c');
    const full = line(7);
    fs.writeFileSync(file, line(1) + full.slice(0, 20));
    expect((await usageOf('c')).inputTokens).toBe(1);
    fs.appendFileSync(file, full.slice(20));
    const c = await usageOf('c');
    expect(c.inputTokens).toBe(8);
    expect(c.messageCount).toBe(2);
  });

  it('a_file_that_shrinks_is_parsed_again_from_the_start', async () => {
    const file = session('d');
    fs.writeFileSync(file, line(10) + line(20));
    await scanSessions();
    fs.writeFileSync(file, line(3));
    expect((await usageOf('d')).inputTokens).toBe(3);
  });

  it('concurrent_scans_of_a_growing_file_count_each_line_once', async () => {
    const file = session('e');
    fs.writeFileSync(file, line(1));
    await scanSessions();
    fs.appendFileSync(file, line(2));
    const [first, second] = await Promise.all([scanSessions(), scanSessions()]);
    for (const summary of [first, second]) {
      expect(summary.sessions.find((s) => s.sessionId === 'e')!.inputTokens).toBe(3);
    }
  });

  it('a_huge_hours_value_does_not_throw', async () => {
    const summary = await scanSessions(Number.MAX_SAFE_INTEGER);
    expect(summary.totalSessions > 0).toBe(true);
  });
});

describe('usage periods and model breakdowns', () => {
  function project(name: string, log: string) {
    const folder = path.join(projectDir, '..', name);
    fs.mkdirSync(folder);
    const file = path.join(folder, 'session.jsonl');
    fs.writeFileSync(file, log);
    return file;
  }

  it('a_session_that_started_before_the_selected_period_only_counts_recent_messages', async () => {
    const now = Date.now();
    const old = new Date(now - 25 * 3_600_000).toISOString();
    const recent = new Date(now - 5 * 60_000).toISOString();
    const file = project('recent', line(100, old) + line(3, recent));
    const today = await scanSessions(24, 'recent');
    expect(today.totalInputTokens).toBe(3);
    expect(today.totalMessages).toBe(1);
    expect(today.sessions[0].firstTimestamp).toBe(recent);
    fs.appendFileSync(file, line(7, new Date(now).toISOString()));
    const [day, week] = await Promise.all([scanSessions(24, 'recent'), scanSessions(168, 'recent')]);
    expect(day.totalInputTokens).toBe(10);
    expect(week.totalInputTokens).toBe(110);
    expect(week.totalSessions).toBe(1);
  });

  it('attributes_usage_to_the_actual_date_and_model_even_if_the_session_changes_models', async () => {
    const next = line(103, '2026-11-24T00:00:01Z').replace('sonnet-4-5', 'opus-4-6');
    project('split', line(1) + next + line(2));
    const result = await scanSessions(0, 'split');
    expect(result.daily.map((d) => [d.date, d.sessions, d.inputTokens, d.messageCount])).toEqual([
      ['2026-11-23', 1, 3, 2], ['2026-11-24', 1, 103, 1],
    ]);
    expect(result.models.map((m) => [m.model, m.inputTokens])).toEqual([['claude-opus-4-6', 103], ['claude-sonnet-4-5', 3]]);
    expect(result.sessions[0]).toMatchObject({ model: 'claude-opus-4-6', contextWindowUsed: 103 });
  });

  it('uses_the_models_list_rate_and_counts_cache_tokens_once', async () => {
    const log = (model: string) => JSON.stringify({
      type: 'assistant', timestamp: '2026-12-05T12:34:00Z', message: { model, usage: {
        input_tokens: 1000, output_tokens: 1000, cache_creation_input_tokens: 1000, cache_read_input_tokens: 1000,
        cache_creation: { ephemeral_1h_input_tokens: 500, ephemeral_5m_input_tokens: 500 },
      } },
    }) + '\n';
    project('pricing', log('claude-opus-4-6') + log('claude-haiku-4-5-20251001'));
    const result = await scanSessions(0, 'pricing');
    expect(result.models.map((m) => [m.totalTokens, m.cost])).toEqual([[4000, 0.038625], [4000, 0.007725]]);
    expect(result.totalCost).toBe(0.04635);
    expect(result.totalTokens).toBe(8000);
  });

  it('malformed_entries_cannot_replace_valid_totals_or_break_other_files', async () => {
    const malformed = [
      line(30).replace('30,', '"30",'), line(-10), line(0, 'not a time'),
      line(2).replace('"claude-sonnet-4-5"', '123'), line(2).replace('1}}', '1.5}}'),
    ];
    project('invalid', [line(4), ...malformed, line(8)].join(''));
    const result = await scanSessions(0, 'invalid');
    expect(result.totalInputTokens).toBe(12);
    expect(result.totalMessages).toBe(2);
  });
});

it('uses_the_latest_session_model_for_the_displayed_context_window', async () => {
  const entry = line(100000).replace('sonnet-4-5', 'sonnet-4-5[1m]');
  fs.writeFileSync(session('large-window'), entry);
  expect((await usageOf('large-window')).contextWindowPercent).toBe(10);
});

it('applies_distinct_rates_to_recent_and_legacy_models', async () => {
  const folder = path.join(projectDir, '..', 'tiers');
  fs.mkdirSync(folder);
  const models = ['opus-4-1', 'opus-5-6', 'sonnet-5-6', 'haiku-5-5', 'fable-5-2'];
  const lines = models.map((model) => line(1000).replace('sonnet-4-5', model).replace('output_tokens":1', 'output_tokens":0'));
  fs.writeFileSync(path.join(folder, 'models.jsonl'), lines.join(''));
  const usage = await scanSessions(0, 'tiers');
  expect(usage.models.map((m) => m.cost)).toEqual([0.015, 0.008, 0.004, 0.002, 0.0001]);
});

describe('one count per API response', () => {
  function response(id: string, input: number): string {
    return JSON.stringify({
      type: 'assistant', timestamp: '2026-11-23T10:00:00.000Z', requestId: `req_${id}`,
      message: { id: `msg_${id}`, model: 'claude-sonnet-4-5', usage: { input_tokens: input, output_tokens: 1 } },
    }) + '\n';
  }

  it('a_response_written_as_several_lines_is_counted_once', async () => {
    // Claude Code writes one line per content block, each repeating the response's usage.
    fs.writeFileSync(session('dup'), response('1', 100) + response('1', 100) + response('1', 100) + response('2', 50));
    const dup = await usageOf('dup');
    expect(dup.inputTokens).toBe(150);
    expect(dup.messageCount).toBe(2);
  });

  it('a_repeated_line_appended_later_is_still_counted_once', async () => {
    fs.writeFileSync(session('dup-append'), response('3', 100));
    await scanSessions();
    fs.appendFileSync(session('dup-append'), response('3', 100) + response('4', 7));
    expect((await usageOf('dup-append')).inputTokens).toBe(107);
  });

  it('history_copied_into_a_resumed_session_is_not_counted_twice', async () => {
    fs.writeFileSync(session('first'), response('5', 100));
    fs.writeFileSync(session('resumed'), response('5', 100) + response('6', 20));
    const { sessions } = await scanSessions();
    const total = ['first', 'resumed'].reduce((sum, id) => sum + (sessions.find((s) => s.sessionId === id)?.inputTokens ?? 0), 0);
    expect(total).toBe(120);
  });

  it('subagent_logs_count_toward_their_parent_session', async () => {
    fs.writeFileSync(session('parent'), response('7', 100));
    const nested = path.join(projectDir, 'parent', 'subagents', 'workflows', 'wf_1');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'parent', 'subagents', 'agent-a.jsonl'), response('8', 30));
    fs.writeFileSync(path.join(nested, 'agent-b.jsonl'), response('9', 5));
    const summary = await scanSessions();
    const parents = summary.sessions.filter((s) => s.sessionId === 'parent');
    expect(parents.length).toBe(1);
    expect(parents[0].inputTokens).toBe(135);
    expect(parents[0].messageCount).toBe(3);
  });
});
