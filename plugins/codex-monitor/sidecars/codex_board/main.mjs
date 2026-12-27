// Local Sidecar. All mutations go through the delegate CLI.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';

const __dirname = dirname(fileURLToPath(import.meta.url));
const STATE_DIR = process.env.AGY_CODEX_STATE_DIR || join(homedir(), '.local', 'state', 'agy-codex');
const RUNS_DIR = join(STATE_DIR, 'runs');
const BINDINGS_PATH = join(STATE_DIR, 'bindings.json');

const RUN_ID_RE = /^[A-Za-z0-9._-]+$/;
const MAX_RUNS_LIST = 40;
const MAX_CMD_OUTPUT_CHARS = 16000;
const MAX_REPORT_CHARS = 120000;
const MAX_PROMPT_CHARS = 32000;
const REDACT_RE = /(\b(?:password|passwd|token|secret|api[_-]?key|auth(?:orization)?|cookie)["']?\s*[=:]\s*)(?:(["'])(?:\\.|(?!\2)[^\\\r\n])*\2|(?:Bearer[ \t]+)?[^\s,;&"']+)/gi;

const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

// Simple stat-keyed cache so frequent 1s polls do zero redundant disk parsing.
const parsedEventsCache = new Map(); // path -> { key, parsed }
const textCache = new Map();         // path -> { key, text }

function redact(text) {
  if (typeof text !== 'string' || !text) return '';
  return text.replace(REDACT_RE, '$1$2<REDACTED>$2');
}

function safeStat(path) {
  try {
    const s = statSync(path);
    return { exists: true, mtimeMs: Math.trunc(s.mtimeMs), size: s.size, ino: s.ino };
  } catch {
    return { exists: false, mtimeMs: 0, size: 0, ino: 0 };
  }
}

function readTextCached(path, maxBytes = 2 * 1024 * 1024) {
  const s = safeStat(path);
  if (!s.exists) {
    textCache.delete(path);
    return { text: '', stat: s };
  }
  const key = `${s.mtimeMs}:${s.size}:${s.ino}`;
  const hit = textCache.get(path);
  if (hit && hit.key === key) return { text: hit.text, stat: s };
  let text = '';
  try {
    const buf = readFileSync(path);
    if (buf.length > maxBytes) {
      text = buf.subarray(0, maxBytes).toString('utf-8') + '\n\n[... output truncated ...]';
    } else {
      text = buf.toString('utf-8');
    }
  } catch {
    text = '';
  }
  textCache.set(path, { key, text });
  if (textCache.size > 256) textCache.delete(textCache.keys().next().value);
  return { text, stat: s };
}

function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function stripShellWrapper(cmd) {
  if (typeof cmd !== 'string') return '';
  const trimmed = cmd.trim();
  const m = trimmed.match(/^(?:\/bin\/(?:zsh|bash|sh)\s+-lc\s+)(['"])([\s\S]*)\1$/);
  if (m) return m[2];
  return trimmed;
}

function oneLineCommand(cmd) {
  if (typeof cmd !== 'string') return '';
  return cmd
    .replace(/\/Library\/Developer\/CommandLineTools\/Library\/Frameworks\/Python3\.framework\/Versions\/[\d.]+\/bin\/python3\b/g, 'python3')
    .replace(/\/(?:opt\/homebrew|usr\/local|usr)\/bin\/(python3|node|rg|git|ssh|curl|jq|sqlite3)\b/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function unquoteSimple(s) {
  if (!s) return '';
  const t = s.trim();
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
    return t.slice(1, -1);
  }
  return t;
}

function classifyCommand(cmd, exitCode) {
  const oneLine = oneLineCommand(cmd);
  if (typeof exitCode === 'number' && exitCode !== 0) {
    return {
      displayKind: 'error_cmd',
      category: 'cmd',
      shortLabel: `命令执行失败（${oneLine}）`,
    };
  }

  const unquoted = cmd.replace(/'[^']*'|"[^"]*"/g, '');
  const hasCompound = /&&|\|\||;|\||\n/.test(unquoted);
  if (!hasCompound) {
    // Simple file read: cat / head / tail / sed -n / nl
    const catMatch = oneLine.match(/^(?:cat|nl)\s+(?:-[A-Za-z]+\s+)*([^\s-][^\s]*)$/);
    if (catMatch) {
      const target = unquoteSimple(catMatch[1]);
      return { displayKind: 'read', category: 'read', shortLabel: `已读取 ${basename(target) || target}` };
    }
    const sedMatch = oneLine.match(/^sed\s+-n\s+(?:'[^']*'|"[^"]*"|\S+)\s+([^\s-][^\s]*)$/);
    if (sedMatch) {
      const target = unquoteSimple(sedMatch[1]);
      return { displayKind: 'read', category: 'read', shortLabel: `已读取 ${basename(target) || target}` };
    }
    const htMatch = oneLine.match(/^(?:head|tail)\s+(?:-(?:n|c)\s*\d+\s+|-\d+\s+)*([^\s-][^\s]*)$/);
    if (htMatch) {
      const target = unquoteSimple(htMatch[1]);
      return { displayKind: 'read', category: 'read', shortLabel: `已读取 ${basename(target) || target}` };
    }

    // Simple rg / grep search
    const rgMatch = oneLine.match(/^(?:rg|grep)\s+(?:-[A-Za-z0-9]+(?:\s+\d+)?\s+)*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[^\s-]+)(?:\s+([^\s-][^\s]*))?$/);
    if (rgMatch) {
      const pat = unquoteSimple(rgMatch[1]);
      const target = rgMatch[2] ? unquoteSimple(rgMatch[2]) : '';
      const targetName = target && target !== '.' ? basename(target) : '';
      const label = targetName
        ? `已在 ${targetName} 中搜索“${pat}”`
        : `搜索“${pat}”`;
      return { displayKind: 'search', category: 'search', shortLabel: label };
    }
  }

  return {
    displayKind: 'command',
    category: 'cmd',
    shortLabel: oneLine,
  };
}

function readItemTimes(runDir) {
  const p = join(runDir, 'item_times.json');
  const { text, stat } = readTextCached(p);
  if (!text) return { statKey: 'none', map: {} };
  try {
    const parsed = JSON.parse(text);
    return {
      statKey: `${stat.mtimeMs}:${stat.size}`,
      map: parsed && typeof parsed === 'object' ? parsed : {},
    };
  } catch {
    return { statKey: 'invalid', map: {} };
  }
}

function truncateText(text, maxChars) {
  if (typeof text !== 'string') return { text: '', truncated: false, totalChars: 0 };
  if (text.length <= maxChars) return { text, truncated: false, totalChars: text.length };
  return {
    text: text.slice(0, maxChars),
    truncated: true,
    totalChars: text.length,
  };
}

function parseEventsFile(eventsPath) {
  const s = safeStat(eventsPath);
  if (!s.exists) {
    parsedEventsCache.delete(eventsPath);
    return {
      statKey: 'missing',
      items: [],
      usage: null,
      threadId: null,
      stepCount: 0,
      cmdCount: 0,
      fileCount: 0,
      searchCount: 0,
      mcpCount: 0,
      errors: [],
    };
  }
  const key = `${s.mtimeMs}:${s.size}:${s.ino}`;
  const hit = parsedEventsCache.get(eventsPath);
  if (hit && hit.key === key) return hit.parsed;

  const itemsById = new Map();
  const order = [];
  let usage = null;
  let threadId = null;
  const errors = [];
  let anonSeq = 0;

  let raw = '';
  try {
    raw = readFileSync(eventsPath, 'utf-8');
  } catch {
    raw = '';
  }

  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }

    const evType = ev.type;
    if (evType === 'thread.started' && typeof ev.thread_id === 'string') {
      threadId = ev.thread_id;
    } else if (evType === 'turn.completed' && ev.usage && typeof ev.usage === 'object') {
      usage = ev.usage;
    } else if (evType === 'turn.failed' || evType === 'error') {
      const msg = ev.message || ev.error?.message || '';
      if (msg && !msg.includes('Under-development features enabled')) {
        errors.push(redact(String(msg)));
      }
    } else if ((evType === 'item.started' || evType === 'item.completed') && ev.item && typeof ev.item === 'object') {
      const it = ev.item;
      const itype = it.type || 'unknown';

      if (itype === 'error') {
        const msg = String(it.message || '');
        if (msg.includes('Under-development features enabled')) continue;
      }

      const id = typeof it.id === 'string' && it.id ? it.id : `anon_${++anonSeq}`;
      const existing = itemsById.get(id);
      const status = it.status || (evType === 'item.completed' ? 'completed' : 'in_progress');

      let normalized = existing ? { ...existing, status } : { id, kind: itype, status };

      if (itype === 'agent_message') {
        normalized.text = redact(String(it.text || ''));
        normalized.status = 'completed';
      } else if (itype === 'reasoning') {
        normalized.text = redact(String(it.text || ''));
      } else if (itype === 'command_execution') {
        const rawCmd = redact(String(it.command || ''));
        normalized.command = stripShellWrapper(rawCmd);
        normalized.rawCommand = rawCmd;
        normalized.exitCode = typeof it.exit_code === 'number' ? it.exit_code : null;
        const cls = classifyCommand(normalized.command, normalized.exitCode);
        normalized.displayKind = cls.displayKind;
        normalized.category = cls.category;
        normalized.shortLabel = cls.shortLabel;
        const out = truncateText(redact(String(it.aggregated_output || '')), MAX_CMD_OUTPUT_CHARS);
        normalized.output = out.text;
        normalized.outputTruncated = out.truncated;
        normalized.outputTotalChars = out.totalChars;
      } else if (itype === 'file_change') {
        const changes = Array.isArray(it.changes) ? it.changes : [];
        normalized.changes = changes.map((c) => ({
          path: String(c?.path || ''),
          name: basename(String(c?.path || '')),
          kind: String(c?.kind || 'update'),
        }));
        const names = normalized.changes.map((c) => c.name || c.path).filter(Boolean);
        normalized.displayKind = 'file_change';
        normalized.category = 'file';
        normalized.shortLabel = names.length ? `已修改 ${names.join(', ')}` : '已修改文件';
      } else if (itype === 'web_search') {
        normalized.query = redact(String(it.query || ''));
        const action = it.action && typeof it.action === 'object' ? it.action : {};
        normalized.actionType = String(action.type || '');
        normalized.url = String(action.url || '');
        normalized.pattern = String(action.pattern || '');
        normalized.resultCount = Array.isArray(it.results) ? it.results.length : 0;
        normalized.displayKind = 'web_search';
        normalized.category = 'search';
        normalized.shortLabel = normalized.query
          ? `联网检索：${normalized.query}`
          : (normalized.url ? `查看网页：${normalized.url}` : '联网检索');
      } else if (itype === 'mcp_tool_call') {
        normalized.server = String(it.server || '');
        normalized.tool = String(it.tool || '');
        const argsStr = it.arguments ? JSON.stringify(it.arguments, null, 2) : '';
        normalized.arguments = truncateText(redact(argsStr), 4000).text;
        const resStr = it.result ? JSON.stringify(it.result, null, 2) : '';
        normalized.result = truncateText(redact(resStr), 6000).text;
        normalized.error = it.error ? redact(String(typeof it.error === 'string' ? it.error : JSON.stringify(it.error))) : '';
        normalized.displayKind = 'mcp_tool_call';
        normalized.category = 'mcp';
        normalized.shortLabel = `调用工具 ${normalized.server}.${normalized.tool}`;
      } else if (itype === 'error') {
        normalized.message = redact(String(it.message || ''));
        normalized.status = 'error';
        normalized.displayKind = 'error';
        normalized.category = 'error';
        normalized.shortLabel = normalized.message;
      } else {
        normalized.raw = truncateText(redact(JSON.stringify(it)), 2000).text;
      }

      if (!existing) order.push(id);
      itemsById.set(id, normalized);
    }
  }

  const items = order.map((id, idx) => ({ seq: idx + 1, ...itemsById.get(id) }));
  let cmdCount = 0;
  let fileCount = 0;
  let searchCount = 0;
  let mcpCount = 0;
  for (const item of items) {
    if (item.kind === 'command_execution') cmdCount++;
    else if (item.kind === 'file_change') fileCount++;
    else if (item.kind === 'web_search') searchCount++;
    else if (item.kind === 'mcp_tool_call') mcpCount++;
  }

  const parsed = {
    statKey: key,
    items,
    usage,
    threadId,
    stepCount: items.length,
    cmdCount,
    fileCount,
    searchCount,
    mcpCount,
    errors,
  };
  parsedEventsCache.set(eventsPath, { key, parsed });
  if (parsedEventsCache.size > 128) parsedEventsCache.delete(parsedEventsCache.keys().next().value);
  return parsed;
}

function readBindingsIndex() {
  const { text, stat } = readTextCached(BINDINGS_PATH);
  if (!text) return { statKey: 'empty', bindings: {}, threads: {} };
  try {
    const parsed = JSON.parse(text);
    return {
      statKey: `${stat.mtimeMs}:${stat.size}:${stat.ino}`,
      bindings: parsed.bindings && typeof parsed.bindings === 'object' ? parsed.bindings : {},
      threads: parsed.threads && typeof parsed.threads === 'object' ? parsed.threads : {},
    };
  } catch {
    return { statKey: 'invalid', bindings: {}, threads: {} };
  }
}

function scanRuns() {
  if (!existsSync(RUNS_DIR)) return [];
  let dirs = [];
  try {
    dirs = readdirSync(RUNS_DIR).filter((name) => RUN_ID_RE.test(name)).sort().reverse();
  } catch {
    return [];
  }

  const runs = [];
  for (const runId of dirs.slice(0, 80)) {
    const runDir = join(RUNS_DIR, runId);
    const metaPath = join(runDir, 'meta.json');
    const { text: metaText, stat: metaStat } = readTextCached(metaPath);
    if (!metaText) continue;
    let meta;
    try {
      meta = JSON.parse(metaText);
    } catch {
      continue;
    }

    let liveStatus = meta.status || 'unknown';
    if (liveStatus === 'running') {
      const alive = isPidAlive(meta.wrapper_pid) || isPidAlive(meta.codex_pid);
      if (!alive) liveStatus = 'stale';
    }

    const eventsPath = join(runDir, 'events.jsonl');
    const evStat = safeStat(eventsPath);
    const reportPath = join(runDir, 'report.md');
    const repStat = safeStat(reportPath);

    runs.push({
      runId,
      runDir,
      meta,
      liveStatus,
      metaStatKey: `${metaStat.mtimeMs}:${metaStat.size}`,
      eventsStatKey: `${evStat.mtimeMs}:${evStat.size}`,
      reportStatKey: `${repStat.mtimeMs}:${repStat.size}`,
      eventsBytes: evStat.size,
      reportBytes: repStat.size,
    });
  }
  return runs;
}

function summarizeRun(entry) {
  const m = entry.meta;
  return {
    runId: entry.runId,
    health: entry.health,
    status: entry.liveStatus,
    mode: m.mode || 'run',
    conversationId: m.conversation_id || '',
    slot: m.slot || 'main',
    cwd: m.cwd || '',
    cwdName: m.cwd ? basename(m.cwd) : '',
    sandbox: m.sandbox || 'read-only',
    model: m.model || '',
    effort: m.effort || '',
    modelSource: m.model_source || '',
    effortSource: m.effort_source || '',
    threadId: m.thread_id || m.expected_thread_id || '',
    title: m.title || '',
    summary: m.summary || '',
    startedAt: m.started_at || '',
    endedAt: m.ended_at || '',
    durationS: typeof m.duration_s === 'number' ? m.duration_s : null,
    exitCode: typeof m.exit_code === 'number' ? m.exit_code : null,
    lastActivity: m.last_activity || '',
    usage: m.usage || null,
    codexPid: m.codex_pid || null,
    eventsBytes: entry.eventsBytes,
    reportBytes: entry.reportBytes,
  };
}

function buildRunDetail(entry) {
  if (!entry) return null;
  const eventsPath = join(entry.runDir, 'events.jsonl');
  const reportPath = join(entry.runDir, 'report.md');
  const promptPath = join(entry.runDir, 'prompt.md');
  const stderrPath = join(entry.runDir, 'stderr.log');

  const parsed = parseEventsFile(eventsPath);
  const itemTimes = readItemTimes(entry.runDir).map;
  const enrichedItems = parsed.items.map((it) => {
    const t = itemTimes[it.id];
    if (!t || typeof t !== 'object') return it;
    const startMs = typeof t.start_ms === 'number' ? t.start_ms : null;
    const endMs = typeof t.end_ms === 'number' ? t.end_ms : null;
    const durationMs = startMs !== null && endMs !== null ? Math.max(0, endMs - startMs) : null;
    return { ...it, startMs, endMs, durationMs };
  });

  const { text: reportRaw } = readTextCached(reportPath);
  const { text: promptRaw } = readTextCached(promptPath);
  const { text: stderrRaw } = readTextCached(stderrPath, 128 * 1024);

  const report = truncateText(redact(reportRaw), MAX_REPORT_CHARS);
  const prompt = truncateText(redact(promptRaw), MAX_PROMPT_CHARS);
  const stderrLines = stderrRaw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.includes('Under-development features enabled'))
    .slice(-40);

  const summary = summarizeRun(entry);
  if (!summary.threadId && parsed.threadId) summary.threadId = parsed.threadId;
  if (!summary.usage && parsed.usage) summary.usage = parsed.usage;

  return {
    ...summary,
    stepCount: parsed.stepCount,
    cmdCount: parsed.cmdCount,
    fileCount: parsed.fileCount,
    searchCount: parsed.searchCount,
    mcpCount: parsed.mcpCount,
    errors: parsed.errors,
    items: enrichedItems,
    report: report.text,
    reportTruncated: report.truncated,
    prompt: prompt.text,
    promptTruncated: prompt.truncated,
    stderrTail: redact(stderrLines.join('\n')),
    paths: {
      report: reportPath,
      events: eventsPath,
      prompt: promptPath,
    },
  };
}

function buildThreadsList(bindingsIndex, currentConvId) {
  const boundSlotsByThread = new Map();
  for (const rec of Object.values(bindingsIndex.bindings)) {
    if (!rec || !rec.thread_id) continue;
    if (currentConvId && rec.conversation_id === currentConvId) {
      const slots = boundSlotsByThread.get(rec.thread_id) || [];
      slots.push(rec.slot || 'main');
      boundSlotsByThread.set(rec.thread_id, slots);
    }
  }

  const list = Object.values(bindingsIndex.threads)
    .filter((t) => t && t.thread_id)
    .map((t) => ({
      threadId: t.thread_id,
      cwd: t.cwd || '',
      cwdName: t.cwd ? basename(t.cwd) : '',
      title: t.title || '',
      summary: t.summary || '',
      lastSandbox: t.last_sandbox || 'read-only',
      lastModel: t.last_model || '',
      lastEffort: t.last_effort || '',
      lastRunId: t.last_run_id || '',
      lastConversationId: t.last_conversation_id || '',
      lastSlot: t.last_slot || 'main',
      turns: typeof t.turns === 'number' ? t.turns : 0,
      updatedAt: t.updated_at || '',
      createdAt: t.created_at || '',
      lastUsage: t.last_usage || null,
      boundSlots: boundSlotsByThread.get(t.thread_id) || [],
      boundToCurrent: boundSlotsByThread.has(t.thread_id),
    }))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

  return list.slice(0, 40);
}

const app = new SidecarApp();

for (const [route, [file, contentType]] of Object.entries(STATIC_FILES)) {
  app.page(route, () => new Response(readFileSync(join(__dirname, file)), {
    contentType,
    headers: { 'Cache-Control': 'no-cache' },
  }));
}

const delegate = join(homedir(), '.gemini/config/skills/codex-delegate/scripts/codex-delegate');
const invoke = promisify(execFile);
const callDelegate = (args) => invoke('/usr/bin/python3', [delegate, ...args, '--state-dir', STATE_DIR],
  { timeout: 6500, maxBuffer: 256 * 1024, env: { ...process.env, PATH: process.env.PATH + ':/opt/homebrew/bin:/usr/local/bin' } });

let cached = { quota: {}, health: {} };
let expires = 0, pending;
async function snapshot(refresh = false) {
  if (refresh && pending) await pending;
  if (pending) return pending;
  if (!refresh && Date.now() < expires) return cached;
  pending = callDelegate(['_monitor']).then(({ stdout }) => {
    cached = JSON.parse(stdout);
    expires = Date.now() + 60000;
    return cached;
  }).catch(() => {
    expires = Date.now() + 5000;
    return cached;
  }).finally(() => { pending = null; });
  return pending;
}

let statsCache;
function dailyStats() {
  const now = new Date();
  if (statsCache?.day === now.toDateString() && Date.now() < statsCache.until) return statsCache.today;
  const today = { runs: 0, input: 0, cached: 0, output: 0, cachePct: 0 };
  try {
    // Independent of the history display cap and the selected AGY conversation.
    for (const id of readdirSync(RUNS_DIR)) {
      if (!RUN_ID_RE.test(id)) continue;
      try {
        const meta = JSON.parse(readTextCached(join(RUNS_DIR, id, 'meta.json')).text);
        if (new Date(meta.started_at).toDateString() !== now.toDateString()) continue;
        today.runs++;
        today.input += Number(meta.usage?.input_tokens) || 0;
        today.cached += Number(meta.usage?.cached_input_tokens) || 0;
        today.output += Number(meta.usage?.output_tokens) || 0;
      } catch { /* incomplete run */ }
    }
  } catch { /* no runs */ }
  today.cachePct = today.input ? Math.round(today.cached * 100 / today.input) : 0;
  statsCache = { day: now.toDateString(), until: Date.now() + 5000, today };
  return today;
}

app.api('/api/cancel', async ({ runId }) => {
  if (typeof runId !== 'string' || !/^\d{8}-\d{6}-[a-f0-9]{6}$/.test(runId)) return { ok: false };
  try {
    await callDelegate(['cancel', '--run', runId]);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}, 'POST');

app.api('/api/config', async ({ model, effort }) => {
  if (![model, effort].every(value => value === null || typeof value === 'string')) return { ok: false };
  try {
    await callDelegate(['config', 'set', `--model=${model || 'follow'}`, `--effort=${effort || 'follow'}`, '--json']);
    const { delegateConfig } = await snapshot(true);
    return { ok: true, delegateConfig };
  } catch {
    return { ok: false };
  }
}, 'POST');

app.api('/api/refresh', async () => {
  statsCache = null;
  await snapshot(true);
  return { ok: true };
}, 'POST');

app.api('/api/state', async (data) => {
  const { quota, health, delegateConfig, catalog } = await snapshot();
  const today = dailyStats();
  const currentConv = String(data.conversationId || app.config.conversationId || '').trim();
  const requestedScope = data.scope === 'all' ? 'all' : (data.scope === 'conv' ? 'conv' : 'auto');
  const requestedRunId = typeof data.runId === 'string' && RUN_ID_RE.test(data.runId) ? data.runId : '';

  const allRuns = scanRuns();
  const convRuns = currentConv
    ? allRuns.filter((r) => r.meta.conversation_id === currentConv)
    : [];

  const activeAll = allRuns.filter((r) => r.liveStatus === 'running');
  const activeConv = convRuns.filter((r) => r.liveStatus === 'running');

  // Auto scope: show current conversation when it has runs; otherwise stay in conv or offer all.
  const effectiveScope = requestedScope === 'auto'
    ? (currentConv && convRuns.length > 0 ? 'conv' : (currentConv ? 'conv' : 'all'))
    : requestedScope;

  const scopedRuns = (effectiveScope === 'conv' && currentConv ? convRuns : allRuns).slice(0, MAX_RUNS_LIST);

  let selected = null;
  if (requestedRunId) {
    selected = allRuns.find((r) => r.runId === requestedRunId) || null;
  }
  if (!selected && scopedRuns.length > 0) {
    selected = scopedRuns.find((r) => r.liveStatus === 'running') || scopedRuns[0];
  }

  const bindingsIndex = readBindingsIndex();

  for (const run of allRuns) {
    const live = health[run.meta.thread_id];
    run.health = live?.health_hint ? live : run.meta.health?.health_hint ? run.meta.health : live || run.meta.health || {};
  }
  const threads = buildThreadsList(bindingsIndex, currentConv).map(t => ({
    ...t, health: health[t.threadId] || allRuns.find(r => r.runId === t.lastRunId)?.health || {},
  }));
  const fingerprintParts = [
    JSON.stringify([quota, today, health, delegateConfig, catalog]),
    currentConv,
    effectiveScope,
    selected ? `${selected.runId}:${selected.liveStatus}:${selected.metaStatKey}:${selected.eventsStatKey}:${selected.reportStatKey}` : 'none',
    bindingsIndex.statKey,
    ...scopedRuns.slice(0, 15).map((r) => `${r.runId}:${r.liveStatus}:${r.metaStatKey}`),
    `activeAll:${activeAll.map((r) => r.runId).join(',')}`,
  ];
  const etag = createHash('sha256').update(fingerprintParts.join('|')).digest('hex').slice(0, 32);

  if (data.etag && data.etag === etag) {
    return { unchanged: true, etag, activeCount: activeAll.length, convActiveCount: activeConv.length };
  }

  return {
    unchanged: false,
    etag,
    now: new Date().toISOString(),
    conversationId: currentConv,
    scope: effectiveScope,
    hasConvRuns: convRuns.length > 0,
    totalRunsCount: allRuns.length,
    convRunsCount: convRuns.length,
    activeCount: activeAll.length,
    convActiveCount: activeConv.length,
    activeRunIds: activeAll.map((r) => r.runId),
    runs: scopedRuns.map(summarizeRun),
    selectedRunId: selected ? selected.runId : '',
    detail: buildRunDetail(selected),
    threads, quota, today, health, delegateConfig, catalog,
  };
}, 'GET');

app.run();
