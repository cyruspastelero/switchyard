/**
 * Session Scanner — reads Claude Code's JSONL session logs for real token usage.
 *
 * Claude Code writes session transcripts to:
 *   ~/.claude/projects/{path-hash}/{session-id}.jsonl
 *   ~/.claude/projects/{path-hash}/{session-id}/subagents/.../agent-{id}.jsonl   (its subagents)
 *
 * Each assistant message contains a `usage` block with actual token counts
 * and model information for estimating costs at standard API rates.
 */

import { open, readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

// Standard USD per million tokens. https://platform.claude.com/docs/en/about-claude/pricing
// Rates are estimates. A log does not tell us about a subscription, discounts or cloud provider.
function rates(model: string, prompt: number): [input: number, read: number] {
  if (/claude-(mythos|fable)-5-2/.test(model)) return [8, 0.2];
  if (/claude-(mythos|fable)-5-1/.test(model)) return [10, 0.25];
  if (/claude-(mythos|fable)-5/.test(model)) return [10, 1];
  if (/claude-opus-5-[56]/.test(model)) return [4, 0.2];
  if (/claude-opus-4-(0|1|20)|claude-3-opus/.test(model)) return [15, 1.5];
  if (model.includes('opus')) return [5, 0.5];
  if (/claude-sonnet-5-[56]/.test(model)) return [2, 0.1];
  if (model.includes('sonnet-5')) return [2, 0.2];
  if (model.includes('haiku-5-5')) return prompt > 100_000 ? [0.5, 0.05] : [0.1, 0.01];
  if (model.includes('haiku-4-5')) return [1, 0.1];
  if (model.includes('haiku')) return [0.8, 0.08];
  return [3, 0.3];
}

interface SessionTokenUsage {
  readonly sessionId: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheCreationTokens: number;
  readonly cacheReadTokens: number;
  readonly totalTokens: number;
  readonly cost: number;
  readonly messageCount: number;
  readonly firstTimestamp: string;
  readonly lastTimestamp: string;
  readonly contextWindowUsed: number;   // last known context usage (tokens)
  readonly contextWindowPercent: number; // 0-100
  readonly isActive: boolean;           // session PID is still running
}

interface DailyTokenUsage {
  readonly date: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheCreationTokens: number;
  readonly cacheReadTokens: number;
  readonly totalTokens: number;
  readonly cost: number;
  readonly messageCount: number;
  readonly sessions: number;
}

interface ModelUsage {
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cost: number;
  readonly messageCount: number;
}

interface TokenSummary {
  readonly sessions: readonly SessionTokenUsage[];
  readonly daily: readonly DailyTokenUsage[];
  readonly models: readonly ModelUsage[];
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCacheCreationTokens: number;
  readonly totalCacheReadTokens: number;
  readonly totalTokens: number;
  readonly totalCost: number;
  readonly totalMessages: number;
  readonly totalSessions: number;
  readonly activeSessions: number;
  readonly cacheHitRate: number;
}

// ---------------------------------------------------------------------------
// Incremental parsing — session logs are append-only, so each request reads only the new bytes
// ---------------------------------------------------------------------------

/** Cache only the timestamp, model and metering numbers. A session may span several periods and models. */
interface UsageEntry {
  /** The API response this usage belongs to, when the log names it. One response spans several lines. */
  readonly key: string | null;
  readonly timestamp: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheCreationTokens: number;
  readonly cacheReadTokens: number;
  readonly cost: number;
}

interface Totals {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  messageCount: number;
  cost: number;
  model: string;
  firstTimestamp: string;
  lastTimestamp: string;
  lastContextUsed: number;
}

interface FileState {
  readonly ino: number;
  readonly size: number;
  readonly mtime: number;
  /** Bytes consumed so far; a trailing half-written line is left for the next read. */
  readonly offset: number;
  readonly entries: readonly UsageEntry[];
}

const fileStates = new Map<string, FileState>();
const readsInFlight = new Map<string, Promise<FileState | null>>();

const READ_CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;
const READ_TOGETHER = 8;
const USAGE_KEY = Buffer.from('"usage"');

function emptyTotals(): Totals {
  return {
    inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, messageCount: 0, cost: 0,
    model: 'unknown', firstTimestamp: '', lastTimestamp: '', lastContextUsed: 0,
  };
}

/** Parses one JSONL line; null when it is not valid JSON. */
function parseLine(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function tokens(value: unknown): number {
  if (value === undefined || value === null) return 0;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : NaN;
}

function readUsage(entries: UsageEntry[], seen: Set<string>, entry: Record<string, unknown>): void {
  if (entry.type !== 'assistant' || typeof entry.timestamp !== 'string') return;
  const time = Date.parse(entry.timestamp);
  const message = record(entry.message);
  // Claude Code writes one line per content block and each repeats the response's usage: count it once.
  const key = typeof message?.id === 'string' && message.id
    ? `${message.id}:${typeof entry.requestId === 'string' ? entry.requestId : ''}` : null;
  if (key !== null && seen.has(key)) return;
  const usage = record(message?.usage);
  const model = message?.model ?? 'unknown';
  if (!usage || !Number.isFinite(time) || typeof model !== 'string' || !model || model.length > 200) return;
  const inputTokens = tokens(usage.input_tokens);
  const outputTokens = tokens(usage.output_tokens);
  const cacheCreationTokens = tokens(usage.cache_creation_input_tokens);
  const cacheReadTokens = tokens(usage.cache_read_input_tokens);
  const longWrites = tokens(record(usage.cache_creation)?.ephemeral_1h_input_tokens);
  const prompt = inputTokens + cacheCreationTokens + cacheReadTokens;
  if (!Number.isSafeInteger(prompt + outputTokens + longWrites) || longWrites > cacheCreationTokens) return;

  const [input, read] = rates(model, prompt);
  // Output costs 5x input. Five-minute cache writes cost 1.25x and one-hour writes 2x.
  const billable = inputTokens + outputTokens * 5 + (cacheCreationTokens - longWrites) * 1.25 + longWrites * 2;
  if (key !== null) seen.add(key);
  entries.push({
    key, timestamp: new Date(time).toISOString(), model, inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens,
    cost: (billable * input + cacheReadTokens * read) / 1_000_000,
  });
}

function addUsage(totals: Totals, entry: UsageEntry): void {
  totals.inputTokens += entry.inputTokens;
  totals.outputTokens += entry.outputTokens;
  totals.cacheCreationTokens += entry.cacheCreationTokens;
  totals.cacheReadTokens += entry.cacheReadTokens;
  totals.cost += entry.cost;
  totals.messageCount++;
  if (!totals.firstTimestamp || entry.timestamp < totals.firstTimestamp) totals.firstTimestamp = entry.timestamp;
  if (entry.timestamp >= totals.lastTimestamp) {
    totals.model = entry.model;
    totals.lastTimestamp = entry.timestamp;
    totals.lastContextUsed = entry.inputTokens + entry.cacheCreationTokens + entry.cacheReadTokens;
  }
}

/**
 * Streams bytes [from, to) of the file into `entries` in chunks, so no file is too big to read.
 * Returns the offset just past the last line consumed.
 */
async function readLines(filePath: string, from: number, to: number, entries: UsageEntry[], seen: Set<string>): Promise<number> {
  const handle = await open(filePath, 'r');
  try {
    let position = from;
    let carry = Buffer.alloc(0);
    while (position < to) {
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, to - position)); // only the bytes read are used
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const data = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
      let lineStart = 0;
      // Most lines are tool output with no usage block: they are skipped without decoding or parsing.
      // `usageAt` is the next usage key at or after the current line, so the chunk is searched only once.
      let usageAt = data.indexOf(USAGE_KEY);
      for (let end = data.indexOf(NEWLINE); end !== -1; end = data.indexOf(NEWLINE, lineStart)) {
        if (usageAt !== -1 && usageAt < lineStart) usageAt = data.indexOf(USAGE_KEY, lineStart);
        if (end - lineStart >= 10 && usageAt !== -1 && usageAt < end) {
          const entry = parseLine(data.toString('utf8', lineStart, end));
          if (entry) readUsage(entries, seen, entry);
        }
        lineStart = end + 1;
      }
      carry = Buffer.from(data.subarray(lineStart));
    }
    // A last line with no newline yet counts only once it is complete JSON; otherwise it is re-read next time.
    const last = carry.length > 0 ? parseLine(carry.toString('utf8')) : null;
    if (last) {
      readUsage(entries, seen, last);
      return position;
    }
    return position - carry.length;
  } finally {
    await handle.close();
  }
}

async function refreshFile(filePath: string): Promise<FileState | null> {
  let info;
  try {
    info = await stat(filePath);
  } catch {
    return null;
  }
  const previous = fileStates.get(filePath);
  if (previous && previous.ino === info.ino && previous.size === info.size && previous.mtime === info.mtimeMs) {
    return previous;
  }
  // Grown in place: read only the new bytes. Anything else (new, shrunk, replaced) starts over.
  const appended = previous !== undefined && previous.ino === info.ino && info.size > previous.size;
  const added: UsageEntry[] = [];
  const seen = new Set<string>();
  if (appended) for (const entry of previous.entries) if (entry.key !== null) seen.add(entry.key);
  let offset: number;
  try {
    offset = await readLines(filePath, appended ? previous.offset : 0, info.size, added, seen);
  } catch (err) {
    console.warn(JSON.stringify({ level: 'warn', operation: 'read_session_log', code: (err as NodeJS.ErrnoException).code }));
    return previous ?? null;
  }
  const entries = appended ? previous.entries.concat(added) : added;
  const next: FileState = { ino: info.ino, size: info.size, mtime: info.mtimeMs, offset, entries };
  fileStates.set(filePath, next);
  return next;
}

/** One read per file at a time, so concurrent requests never double-count appended lines. */
function refreshFileOnce(filePath: string): Promise<FileState | null> {
  const inFlight = readsInFlight.get(filePath);
  if (inFlight) return inFlight;
  const read = refreshFile(filePath).finally(() => readsInFlight.delete(filePath));
  readsInFlight.set(filePath, read);
  return read;
}

function toUsage(sessionId: string, t: Totals): SessionTokenUsage {
  const contextWindow = /\[1m\]|(opus|sonnet)-5/i.test(t.model) ? 1_000_000 : 200_000;
  return {
    sessionId,
    model: t.model,
    inputTokens: t.inputTokens,
    outputTokens: t.outputTokens,
    cacheCreationTokens: t.cacheCreationTokens,
    cacheReadTokens: t.cacheReadTokens,
    totalTokens: t.inputTokens + t.outputTokens + t.cacheCreationTokens + t.cacheReadTokens,
    cost: parseFloat(t.cost.toFixed(6)),
    messageCount: t.messageCount,
    firstTimestamp: t.firstTimestamp,
    lastTimestamp: t.lastTimestamp,
    contextWindowUsed: t.lastContextUsed,
    contextWindowPercent: Math.min(100, parseFloat((t.lastContextUsed / contextWindow * 100).toFixed(1))),
    isActive: false, // Set by scanner after checking PIDs
  };
}

// SWITCHYARD_CLAUDE_HOME lets tests (and unusual setups) point at a different Claude config dir.
const CLAUDE_HOME = process.env.SWITCHYARD_CLAUDE_HOME || join(homedir(), '.claude');
const CLAUDE_DIR = join(CLAUDE_HOME, 'projects');
const SESSIONS_DIR = join(CLAUDE_HOME, 'sessions');

/** Directory entries, or none when the folder is missing or not a folder. */
async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

/**
 * Get active session IDs by reading ~/.claude/sessions/*.json
 * and checking if the PID is still running.
 */
async function getActiveSessionIds(): Promise<Set<string>> {
  const active = new Set<string>();
  const files = (await listDir(SESSIONS_DIR)).filter((f) => f.endsWith('.json'));
  for (const file of files) {
    try {
      const meta = JSON.parse(await readFile(join(SESSIONS_DIR, file), 'utf-8')) as { pid?: number; sessionId?: string };
      if (meta.pid && meta.sessionId) {
        try {
          process.kill(meta.pid, 0); // Signal 0 = test existence
          active.add(meta.sessionId);
        } catch {
          // PID not running — session is dead
        }
      }
    } catch {
      continue;
    }
  }
  return active;
}

interface SessionFile {
  readonly sessionId: string;
  readonly filePath: string;
}

/** Every `.jsonl` under a session's `subagents` folder, however deep (workflows nest theirs). */
async function listSubagentLogs(dir: string, depth = 0): Promise<string[]> {
  if (depth > 4) return [];
  const found: string[] = [];
  for (const name of await listDir(dir)) {
    if (name.endsWith('.jsonl')) found.push(join(dir, name));
    else found.push(...await listSubagentLogs(join(dir, name), depth + 1));
  }
  return found;
}

/** Every session log with its session id, optionally limited to one project folder. Subagent logs carry their parent's id. */
async function listSessionFiles(projectFilter?: string): Promise<SessionFile[]> {
  let projectDirs = await listDir(CLAUDE_DIR);
  if (projectFilter) projectDirs = projectDirs.filter((d) => d === projectFilter);
  const found: SessionFile[] = [];
  for (const projectDir of projectDirs) {
    const projectPath = join(CLAUDE_DIR, projectDir);
    for (const file of await listDir(projectPath)) {
      if (file.endsWith('.jsonl')) {
        found.push({ sessionId: file.slice(0, -'.jsonl'.length), filePath: join(projectPath, file) });
        continue;
      }
      for (const filePath of await listSubagentLogs(join(projectPath, file, 'subagents'))) {
        found.push({ sessionId: file, filePath });
      }
    }
  }
  return found;
}

interface Buckets {
  readonly days: Map<string, Totals & { ids: Set<string> }>;
  readonly models: Map<string, Totals>;
  readonly all: Totals;
}

/** Adds one log's entries to its session's totals. `counted` holds responses already seen in another log. */
function summarize(sessionId: string, session: Totals, entries: readonly UsageEntry[], since: string, buckets: Buckets, counted: Set<string>): void {
  for (const entry of entries) {
    if (entry.timestamp < since) continue;
    // A resumed session copies its history into a new log.
    if (entry.key !== null) {
      if (counted.has(entry.key)) continue;
      counted.add(entry.key);
    }
    const date = entry.timestamp.slice(0, 10);
    const day = buckets.days.get(date) ?? { ...emptyTotals(), ids: new Set<string>() };
    const model = buckets.models.get(entry.model) ?? emptyTotals();
    addUsage(session, entry);
    addUsage(day, entry);
    addUsage(model, entry);
    addUsage(buckets.all, entry);
    day.ids.add(sessionId);
    buckets.days.set(date, day);
    buckets.models.set(entry.model, model);
  }
}

function breakdown(t: Totals) {
  return {
    inputTokens: t.inputTokens, outputTokens: t.outputTokens,
    totalTokens: t.inputTokens + t.outputTokens + t.cacheCreationTokens + t.cacheReadTokens,
    cost: Number(t.cost.toFixed(6)), messageCount: t.messageCount,
  };
}

function summary(sessions: SessionTokenUsage[], buckets: Buckets): TokenSummary {
  const { all } = buckets;
  const totalInput = all.inputTokens + all.cacheCreationTokens + all.cacheReadTokens;
  const daily = [...buckets.days].map(([date, day]) => ({
    date, ...breakdown(day), sessions: day.ids.size,
    cacheCreationTokens: day.cacheCreationTokens, cacheReadTokens: day.cacheReadTokens,
  })).sort((a, b) => a.date.localeCompare(b.date));
  const models = [...buckets.models].map(([model, totals]) => ({ model, ...breakdown(totals) }))
    .sort((a, b) => b.cost - a.cost);
  return {
    sessions: sessions.slice(0, 20), daily, models,
    totalInputTokens: all.inputTokens, totalOutputTokens: all.outputTokens,
    totalCacheCreationTokens: all.cacheCreationTokens, totalCacheReadTokens: all.cacheReadTokens,
    totalTokens: totalInput + all.outputTokens, totalCost: Number(all.cost.toFixed(6)),
    totalMessages: all.messageCount, totalSessions: sessions.length,
    activeSessions: sessions.filter((s) => s.isActive).length,
    cacheHitRate: totalInput > 0 ? Number((all.cacheReadTokens / totalInput * 100).toFixed(1)) : 0,
  };
}

/** Zero hours includes all entries. Apply the period to each message, even in a resumed session. */
export async function scanSessions(hoursBack = 0, projectFilter?: string): Promise<TokenSummary> {
  const sinceMs = Date.now() - hoursBack * 3_600_000;
  const since = hoursBack > 0 && sinceMs > 0 ? new Date(sinceMs).toISOString() : '';
  const activeIds = await getActiveSessionIds();
  const files = await listSessionFiles(projectFilter);
  if (!projectFilter) {
    const present = new Set(files.map((f) => f.filePath));
    for (const cached of fileStates.keys()) if (!present.has(cached)) fileStates.delete(cached);
  }
  const buckets: Buckets = { days: new Map(), models: new Map(), all: emptyTotals() };
  const totals = new Map<string, Totals>();
  const counted = new Set<string>();
  // A few logs are read at a time: subagent logs make this gigabytes on a first scan, and the disk is the limit.
  for (let start = 0; start < files.length; start += READ_TOGETHER) {
    const batch = files.slice(start, start + READ_TOGETHER);
    const states = await Promise.all(batch.map((file) => refreshFileOnce(file.filePath)));
    for (const [index, state] of states.entries()) {
      if (!state) continue;
      const { sessionId } = batch[index];
      const session = totals.get(sessionId) ?? emptyTotals();
      totals.set(sessionId, session);
      summarize(sessionId, session, state.entries, since, buckets, counted);
    }
  }
  const sessions: SessionTokenUsage[] = [];
  for (const [sessionId, session] of totals) {
    if (!session.messageCount) continue;
    const usage = toUsage(sessionId, session);
    sessions.push(activeIds.has(sessionId) ? { ...usage, isActive: true } : usage);
  }
  sessions.sort((a, b) => b.lastTimestamp.localeCompare(a.lastTimestamp));
  return summary(sessions, buckets);
}
