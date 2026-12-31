#!/usr/bin/env node
'use strict';

/**
 * Claude Code Hook Script — Switchyard
 *
 * Runs inside Claude Code's hook system on tool, prompt, Notification and Stop events.
 * Plain JavaScript, no dependencies, uses only Node.js built-ins.
 *
 * Behavior:
 *   1. Reads JSON from stdin
 *   2. POSTs the event to the Switchyard server (fire-and-forget, 2s timeout)
 *   3. On PreToolUse: GETs pending instructions and returns them as additional context
 *   4. NEVER crashes, NEVER blocks Claude Code — all errors are silently caught
 *   5. Always exits 0
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const SERVER_HOST = process.env.SWITCHYARD_HOST || process.env.CLAUDE_MC_HOST || '127.0.0.1'; // the server binds IPv4 loopback; `localhost` can resolve to ::1, where another process may listen
const SERVER_PORT = parseInt(process.env.SWITCHYARD_PORT || process.env.CLAUDE_MC_PORT || '4280', 10);
const TIMEOUT_MS = 2000;

// Read hook token from file (written by server on startup)
let HOOK_TOKEN = '';
try {
  const explicit = process.env.SWITCHYARD_DATA_DIR || process.env.MC_DATA_DIR;
  const dirs = explicit
    ? [explicit]
    : [path.join(os.homedir(), '.switchyard'), path.join(os.homedir(), '.claude-mission-control')];
  for (const dir of dirs) {
    try {
      HOOK_TOKEN = fs.readFileSync(path.join(dir, 'hook-token'), 'utf-8').trim();
      break;
    } catch {
      // try the next location
    }
  }
} catch {
  // Token file not found — server may not be running
}

/**
 * Make an HTTP request with a timeout. Returns parsed JSON or null on failure.
 */
function httpRequest(method, path, body) {
  return new Promise((resolve) => {
    try {
      const options = {
        hostname: SERVER_HOST,
        port: SERVER_PORT,
        path,
        method,
        headers: {},
        timeout: TIMEOUT_MS,
      };

      // Authenticate with hook token
      if (HOOK_TOKEN) {
        options.headers['Authorization'] = 'Bearer ' + HOOK_TOKEN;
      }

      let payload = null;
      if (body != null) {
        payload = JSON.stringify(body);
        options.headers['Content-Type'] = 'application/json';
        options.headers['Content-Length'] = Buffer.byteLength(payload);
      }

      const req = http.request(options, (res) => {
        res.on('error', () => resolve(null));
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          resolve(null);
          return;
        }
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          try {
            const raw = Buffer.concat(chunks).toString('utf-8');
            resolve(raw.length > 0 ? JSON.parse(raw) : null);
          } catch {
            resolve(null);
          }
        });
      });

      req.on('error', () => resolve(null));
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });

      if (payload != null) {
        req.write(payload);
      }
      req.end();
    } catch {
      resolve(null);
    }
  });
}

/**
 * Read all of stdin as a string.
 */
function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    process.stdin.on('error', () => resolve(''));
    // If stdin is already ended (no pipe), resolve immediately
    if (process.stdin.readableEnded) {
      resolve('');
    }
  });
}

// Keep only fields the server can redact and summarize. It needs a little extra text to redact across the preview cut.
function toolResult(input, eventType) {
  const response = input.tool_response ?? input.tool_output;
  if (eventType === 'PostToolUseFailure') {
    const error = input.error || response?.error;
    return { is_error: true, error: typeof error === 'string' ? error.slice(0, 800) : undefined };
  }
  if (typeof response === 'string') return response.slice(0, 800);
  if (!response || typeof response !== 'object') return null;
  const result = {};
  for (const key of ['error', 'stderr', 'preview', 'stdout', 'content', 'output', 'result', 'text']) {
    if (typeof response[key] === 'string') result[key] = response[key].slice(0, 800);
  }
  if (response.is_error === true || response.error === true) result.is_error = true;
  return result;
}

const MAX_FIELD_CHARS = 2000;
const lines = (text) => text.split('\n').length;

/**
 * The tool input as sent: file contents and edit text become line counts (the server stores only those),
 * and long values are cut. Without this a large Write exceeds the server's 1 MB body limit and the whole
 * event is dropped; it also keeps file contents from leaving this process.
 */
function slimToolInput(input) {
  if (typeof input === 'string') return input.slice(0, MAX_FIELD_CHARS);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const slim = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === 'old_string' && typeof value === 'string') slim.removed_lines = lines(value);
    else if ((key === 'new_string' || key === 'content') && typeof value === 'string') slim.added_lines = lines(value);
    else if (typeof value === 'string') slim[key] = value.slice(0, MAX_FIELD_CHARS);
    else if (value === null || typeof value !== 'object') slim[key] = value;
    else if (JSON.stringify(value).length <= MAX_FIELD_CHARS) slim[key] = value;
  }
  return slim;
}

async function main() {
  // 1. Read JSON from stdin
  let stdinData = {};
  try {
    const raw = await readStdin();
    if (raw.length > 0) {
      stdinData = JSON.parse(raw);
    }
  } catch {
    // Invalid JSON on stdin — proceed with empty object
  }

  // 2. Determine event context from environment + stdin
  const eventType = process.env.CLAUDE_HOOK_EVENT_NAME || stdinData.hook_event_name || 'unknown';
  const sessionId = process.env.CLAUDE_SESSION_ID || stdinData.session_id || process.ppid?.toString() || 'unknown';
  const model = process.env.CLAUDE_MODEL || stdinData.model || null;
  const cwd = typeof stdinData.cwd === 'string' && path.isAbsolute(stdinData.cwd) ? stdinData.cwd : process.cwd();

  // 3. Extract agent_id from stdin JSON (default 'main')
  const agentId = stdinData.agent_id || 'main';
  const compositeId = `${sessionId}:${agentId}`;

  // 4. Build the event payload. A Notification has no tool input; its message and type are kept there
  //    so the server can tell a permission prompt from the "waiting for your input" idle reminder.
  let toolInput = stdinData.tool_input ? slimToolInput(stdinData.tool_input) : null;
  if (!toolInput && eventType === 'Notification' && (stdinData.message || stdinData.notification_type)) {
    toolInput = {
      message: typeof stdinData.message === 'string' ? stdinData.message.slice(0, 500) : null,
      notification_type: typeof stdinData.notification_type === 'string' ? stdinData.notification_type : null,
    };
  }
  const event = {
    session_id: sessionId,
    agent_id: agentId,
    event_type: eventType,
    tool_name: stdinData.tool_name || null,
    tool_input: toolInput,
    tool_output: toolResult(stdinData, eventType),
    cwd,
    model,
  };

  // Register the agent before looking for queued instructions.
  await httpRequest('POST', '/api/events', event);
  if (eventType !== 'PreToolUse') return;
  const instructions = await httpRequest('GET', `/api/instructions/${encodeURIComponent(compositeId)}`, null);
  if (!Array.isArray(instructions)) return;
  const additionalContext = instructions
    .filter((item) => typeof item?.message === 'string' && item.message.trim())
    .map((item) => `[Switchyard] ${item.message}`)
    .join('\n');
  if (additionalContext) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext },
    }) + '\n');
  }
}

// Monitoring failures must never block a tool. Let stdout flush on a normal exit.
main().catch(() => { process.exitCode = 0; });
