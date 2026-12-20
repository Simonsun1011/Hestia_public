/**
 * Token 统计（实用工具 · Token 统计）：Claude、Codex（GPT）、Gemini 三家，可按家筛选。
 *
 * 来源都只读：
 * 1. Claude Code 本机会话日志 ~/.claude/projects/<项目>/<会话>.jsonl：assistant 行的 message.usage。
 *    同一条消息常被拆成多行、每行带同样的 usage，按 message.id 只计一次（各项取最大值）。
 * 2. Codex 本机会话日志 ~/.codex/sessions/**\/rollout-*.jsonl（含 archived_sessions）：token_count 事件带累计用量，
 *    逐次取差值作为一条；Codex 的 input_tokens 含缓存命中，拆成 input 与 cache_read。
 * 3. Antigravity CLI（Gemini）本机会话 ~/.gemini/antigravity-cli/brain/<会话>/.system_generated/logs/transcript_full.jsonl：
 *    模型的每一步（PLANNER_RESPONSE）一条；input_tokens 不含缓存读，output_tokens 已含思考。工作目录取自 cache/conversation_metadata.json。
 * 4. 工作台后台任务（价格追踪、活动采集、攻略）的调用账本：运行状态/ai-calls/*.jsonl（每行带 engine，旧行缺省为 claude）。
 *    后台任务不留会话（Claude --no-session-persistence、Codex --ephemeral），agy 的会话按工作目录前缀认出来跳过，所以不会和 1–3 重复。
 *
 * 不折算金额（订阅制按额度算，不按金额）。给出最近 5 小时与 7 天的用量，方便看会不会碰到订阅的用量上限（三家的额度各算各的，看时先按家筛选）。
 * 结果按文件 mtime 缓存在内存里，没变的日志不重读。日志逐行流式读：长会话的日志可以有几百 MB，整份读成字符串会报 Invalid string length。
 */
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { AGY_WORKSPACE_PREFIX } from "./ai-runner.mjs";
import { runtimeDir, todayTokyo, addDays } from "./job-runtime.mjs";

const WINDOW_DAYS = 30;
const KINDS = ["input", "output", "cache_read", "cache_write"];
const JOB_LABELS = { prices: "价格追踪", events: "东京活动", guide: "活动攻略" };
export const USAGE_SOURCES = Object.freeze(["claude", "codex", "gemini"]);
const SOURCE_LABELS = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

export function claudeProjectsRoot(env = process.env, home = os.homedir()) {
  return String(env.INFANS_CLAUDE_PROJECTS || "").trim() || path.join(home, ".claude", "projects");
}

export function codexHomeRoot(env = process.env, home = os.homedir()) {
  return String(env.INFANS_CODEX_HOME || "").trim() || path.join(home, ".codex");
}

export function agyDataRoot(env = process.env, home = os.homedir()) {
  return String(env.INFANS_AGY_ROOT || "").trim() || path.join(home, ".gemini", "antigravity-cli");
}

function num(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** 逐行累加一份会话日志。返回 { add(line), result() }。 */
function sessionParser() {
  const messages = new Map();
  let cwd = null;
  const add = (line) => {
    if (!line.trim()) return;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      return;
    }
    if (!cwd && typeof row?.cwd === "string") cwd = row.cwd;
    if (row?.type !== "assistant") return;
    const msg = row.message;
    const usage = msg?.usage;
    const id = typeof msg?.id === "string" ? msg.id : null;
    if (!id || !usage || typeof usage !== "object") return;
    const next = {
      ts: typeof row.timestamp === "string" ? row.timestamp : "",
      model: typeof msg.model === "string" ? msg.model : null,
      input: num(usage.input_tokens),
      output: num(usage.output_tokens),
      cache_read: num(usage.cache_read_input_tokens),
      cache_write: num(usage.cache_creation_input_tokens),
    };
    const prev = messages.get(id);
    if (!prev) messages.set(id, next);
    else for (const kind of KINDS) prev[kind] = Math.max(prev[kind], next[kind]);
  };
  return { add, result: () => ({ cwd, messages }) };
}

/** 一份会话日志 → { cwd, messages: Map<id, {ts, model, input, output, cache_read, cache_write}> }。坏行跳过。 */
export function parseClaudeSession(text) {
  const parser = sessionParser();
  for (const line of String(text).split("\n")) parser.add(line);
  return parser.result();
}

/** 逐行流式读文件，每行交给 onLine。读不了的文件当作空；读到一半出错保留已读到的部分。 */
async function streamLines(file, onLine) {
  try {
    const input = createReadStream(file, { encoding: "utf8" });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    // 读流出错时结束逐行读取，不让错误悬空
    input.on("error", () => lines.close());
    for await (const line of lines) onLine(line);
  } catch {
    /* 保留已读到的部分 */
  }
}

/** 同 parseClaudeSession，但逐行流式读文件，不把整份日志读进内存。读不了的文件当作空。 */
export async function parseClaudeSessionFile(file) {
  const parser = sessionParser();
  await streamLines(file, parser.add);
  return parser.result();
}

/** Codex 会话日志的逐行解析器。返回 { add(line), result() }，result 同 Claude：{ cwd, messages }。 */
function codexParser(fallbackId) {
  let sessionId = fallbackId;
  let cwd = null;
  let model = null;
  let prev = { input: 0, cached: 0, cache_write: 0, output: 0 };
  const messages = new Map();
  let lineNo = 0;
  const add = (line) => {
    lineNo += 1;
    if (!line.trim()) return;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      return;
    }
    const payload = row?.payload ?? {};
    if (row?.type === "session_meta") {
      if (typeof payload.id === "string") sessionId = payload.id;
      if (typeof payload.cwd === "string") cwd = payload.cwd;
      return;
    }
    if (row?.type === "turn_context") {
      if (typeof payload.model === "string") model = payload.model;
      if (typeof payload.cwd === "string" && !cwd) cwd = payload.cwd;
      return;
    }
    if (payload.type !== "token_count") return;
    const total = payload.info?.total_token_usage;
    if (!total || typeof total !== "object") return;
    const cur = { input: num(total.input_tokens), cached: num(total.cached_input_tokens), cache_write: num(total.cache_write_input_tokens), output: num(total.output_tokens) };
    const d = Object.fromEntries(Object.keys(cur).map((key) => [key, Math.max(0, cur[key] - prev[key])]));
    prev = cur;
    if (!d.input && !d.cached && !d.cache_write && !d.output) return;
    const cached = Math.min(d.cached, d.input);
    messages.set(`codex:${sessionId}:${typeof row.ordinal === "number" ? row.ordinal : lineNo}`, {
      ts: typeof row.timestamp === "string" ? row.timestamp : "",
      model,
      input: d.input - cached,
      output: d.output,
      cache_read: cached,
      cache_write: d.cache_write,
    });
  };
  return { add, result: () => ({ cwd, messages }) };
}

/** 一份 Codex 会话日志（文本）→ { cwd, messages }。 */
export function parseCodexSession(text, fallbackId = "codex") {
  const parser = codexParser(fallbackId);
  for (const line of String(text).split("\n")) parser.add(line);
  return parser.result();
}

/** agy 会话记录的逐行解析器：PLANNER_RESPONSE 每步一条。 */
function agyParser(sessionId, cwd) {
  const messages = new Map();
  let lineNo = 0;
  const add = (line) => {
    lineNo += 1;
    if (!line.trim()) return;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      return;
    }
    if (row?.type !== "PLANNER_RESPONSE") return;
    const input = num(row.input_tokens);
    const output = num(row.output_tokens);
    const cacheRead = num(row.cache_read_tokens);
    if (!input && !output && !cacheRead) return;
    messages.set(`agy:${sessionId}:${typeof row.step_index === "number" ? row.step_index : lineNo}`, {
      ts: typeof row.created_at === "string" ? row.created_at : "",
      model: typeof row.model === "string" && row.model ? row.model : null,
      input,
      output,
      cache_read: cacheRead,
      cache_write: 0,
    });
  };
  return { add, result: () => ({ cwd, messages }) };
}

/** 一份 agy 会话记录（文本）→ { cwd, messages }。 */
export function parseAgySession(text, sessionId = "agy", cwd = null) {
  const parser = agyParser(sessionId, cwd);
  for (const line of String(text).split("\n")) parser.add(line);
  return parser.result();
}

async function walkJsonl(dir, cutoffMs) {
  const out = [];
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walkJsonl(full, cutoffMs)));
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      const stat = await fs.stat(full).catch(() => null);
      if (stat && stat.mtimeMs >= cutoffMs) out.push({ file: full, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
  return out;
}

const cache = new Map();

/** 读一批日志文件（按 mtime 与大小缓存），合并成消息表；同一 id 只计一次（各项取最大值）。 */
async function collectMessages(files, parseFile, source) {
  const all = new Map();
  for (const item of files) {
    const key = `${source}:${item.file}`;
    let entry = cache.get(key);
    if (!entry || entry.size !== item.size || entry.mtimeMs !== item.mtimeMs) {
      entry = { size: item.size, mtimeMs: item.mtimeMs, ...(await parseFile(item)) };
      cache.set(key, entry);
    }
    for (const [id, message] of entry.messages) {
      // 续接的会话会把旧消息带进新文件：全局按 id 去重
      const prev = all.get(id);
      if (!prev) all.set(id, { ...message, cwd: entry.cwd, source });
      else for (const kind of KINDS) prev[kind] = Math.max(prev[kind], message[kind]);
    }
  }
  return { files, rows: [...all.values()] };
}

async function claudeMessages(projectsRoot, cutoffMs) {
  return collectMessages(await walkJsonl(projectsRoot, cutoffMs), (item) => parseClaudeSessionFile(item.file), "claude");
}

async function codexMessages(codexHome, cutoffMs) {
  const files = [];
  for (const sub of ["sessions", "archived_sessions"]) files.push(...(await walkJsonl(path.join(codexHome, sub), cutoffMs)));
  return collectMessages(files, async (item) => {
    const parser = codexParser(path.basename(item.file, ".jsonl"));
    await streamLines(item.file, parser.add);
    return parser.result();
  }, "codex");
}

/** agy 会话 id → 工作目录（cache/conversation_metadata.json 里各会话 summary.WorkspaceURIs 的首项）。读不出返回空表。 */
async function agyCwdMap(agyRoot) {
  const out = new Map();
  try {
    const doc = JSON.parse(await fs.readFile(path.join(agyRoot, "cache", "conversation_metadata.json"), "utf8"));
    for (const [id, value] of Object.entries(doc.conversations ?? {})) {
      const uri = Array.isArray(value?.summary?.WorkspaceURIs) ? value.summary.WorkspaceURIs[0] : null;
      if (typeof uri !== "string" || !uri.startsWith("file://")) continue;
      try {
        out.set(id, decodeURIComponent(uri.slice("file://".length)));
      } catch {
        /* 编码坏的跳过 */
      }
    }
  } catch {
    /* 没有这份缓存 */
  }
  return out;
}

async function agyMessages(agyRoot, cutoffMs) {
  const brain = path.join(agyRoot, "brain");
  let ids = [];
  try {
    ids = (await fs.readdir(brain, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return { files: [], rows: [] };
  }
  const cwds = await agyCwdMap(agyRoot);
  const files = [];
  for (const id of ids) {
    const cwd = cwds.get(id) ?? null;
    // 工作台后台任务自己的 agy 调用已记在账本里，这里跳过
    if (cwd && path.basename(cwd).startsWith(AGY_WORKSPACE_PREFIX)) continue;
    const file = path.join(brain, id, ".system_generated", "logs", "transcript_full.jsonl");
    const stat = await fs.stat(file).catch(() => null);
    if (stat && stat.mtimeMs >= cutoffMs) files.push({ file, size: stat.size, mtimeMs: stat.mtimeMs, id, cwd });
  }
  return collectMessages(files, async (item) => {
    const parser = agyParser(item.id, item.cwd);
    await streamLines(item.file, parser.add);
    return parser.result();
  }, "gemini");
}

async function jobCalls(root, months) {
  const out = [];
  for (const month of months) {
    const text = await fs.readFile(path.join(runtimeDir(root), "ai-calls", `${month}.jsonl`), "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        const source = USAGE_SOURCES.includes(row.engine) ? row.engine : "claude";
        out.push({ ts: String(row.ts || ""), source, model: row.model || row.requested || null, job: String(row.job || ""), input: num(row.input), output: num(row.output), cache_read: num(row.cache_read), cache_write: num(row.cache_write) });
      } catch {
        /* 坏行跳过 */
      }
    }
  }
  return out;
}

function empty() {
  return { input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0, messages: 0 };
}

function add(bucket, row) {
  for (const kind of KINDS) bucket[kind] += row[kind];
  bucket.total += row.input + row.output + row.cache_read + row.cache_write;
  bucket.messages += 1;
}

/** 模型 id → 简短的家族名（claude-haiku-4-5-20251001 → Haiku）。 */
export function modelFamily(model) {
  const text = String(model || "").toLowerCase();
  for (const family of ["fable", "opus", "sonnet", "haiku"]) if (text.includes(family)) return family[0].toUpperCase() + family.slice(1);
  return model ? String(model) : "未知";
}

/** 系统临时目录（脚本与命令行调用常在这里起会话，每次目录名都不同）归成一项。 */
const TEMP_DIRS = ["/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/"];

function projectLabel(cwd, root) {
  if (!cwd) return "未知";
  if (path.resolve(cwd).startsWith(path.resolve(root))) return "Infans 工作台";
  const resolved = `${path.resolve(cwd)}/`;
  if (TEMP_DIRS.some((dir) => resolved.startsWith(dir)) || resolved.startsWith(`${path.resolve(os.tmpdir())}/`)) return "临时目录";
  return path.basename(cwd) || cwd;
}

const exists = (dir) => fs.stat(dir).then(() => true, () => false);

/**
 * @param {{ projectsRoot?: string, codexHome?: string, agyRoot?: string, source?: string }} [opts]
 *   source 为 claude / codex / gemini 时只统计那一家（「按家」一表始终是三家合计）；缺省或 all 为全部。
 */
export async function readUsage(root, now = new Date(), opts = {}) {
  const roots = {
    claude: opts.projectsRoot ?? claudeProjectsRoot(),
    codex: opts.codexHome ?? codexHomeRoot(),
    gemini: opts.agyRoot ?? agyDataRoot(),
  };
  const source = USAGE_SOURCES.includes(opts.source) ? opts.source : "all";
  const today = todayTokyo(now);
  const startDay = addDays(today, -(WINDOW_DAYS - 1));
  const cutoffMs = Date.parse(`${startDay}T00:00:00+09:00`);
  const found = { claude: await exists(roots.claude), codex: await exists(roots.codex), gemini: await exists(roots.gemini) };
  const fileCutoff = cutoffMs - 86400000;
  const empties = { files: [], rows: [] };
  const [claude, codex, gemini] = await Promise.all([
    found.claude ? claudeMessages(roots.claude, fileCutoff) : empties,
    found.codex ? codexMessages(roots.codex, fileCutoff) : empties,
    found.gemini ? agyMessages(roots.gemini, fileCutoff) : empties,
  ]);
  // 不再出现的文件从缓存里去掉
  const live = new Set([["claude", claude], ["codex", codex], ["gemini", gemini]].flatMap(([name, got]) => got.files.map((item) => `${name}:${item.file}`)));
  for (const key of cache.keys()) if (!live.has(key)) cache.delete(key);
  const months = [...new Set([startDay.slice(0, 7), today.slice(0, 7)])];
  const jobs = await jobCalls(root, months);
  const allRows = [
    ...[...claude.rows, ...codex.rows, ...gemini.rows].map((row) => ({ ...row, project: projectLabel(row.cwd, root), job: null })),
    ...jobs.map((row) => ({ ...row, project: "Infans 后台任务", job: row.job })),
  ].filter((row) => {
    const ms = Date.parse(row.ts);
    return Number.isFinite(ms) && ms >= cutoffMs && ms <= now.getTime() + 60_000;
  });
  const rows = source === "all" ? allRows : allRows.filter((row) => row.source === source);

  const daily = new Map();
  for (let i = 0; i < WINDOW_DAYS; i++) daily.set(addDays(startDay, i), empty());
  const windows = { last5h: empty(), today: empty(), last7d: empty(), last30d: empty() };
  const byModel = new Map();
  const byProject = new Map();
  const byJob = new Map();
  const bySource = new Map();
  const nowMs = now.getTime();
  for (const row of allRows) {
    const label = SOURCE_LABELS[row.source];
    if (!bySource.has(label)) bySource.set(label, empty());
    add(bySource.get(label), row);
  }
  for (const row of rows) {
    const ms = Date.parse(row.ts);
    const day = todayTokyo(new Date(ms));
    if (daily.has(day)) add(daily.get(day), row);
    add(windows.last30d, row);
    if (nowMs - ms <= 7 * 86400000) add(windows.last7d, row);
    if (nowMs - ms <= 5 * 3600000) add(windows.last5h, row);
    if (day === today) add(windows.today, row);
    const family = modelFamily(row.model);
    if (!byModel.has(family)) byModel.set(family, empty());
    add(byModel.get(family), row);
    if (!byProject.has(row.project)) byProject.set(row.project, empty());
    add(byProject.get(row.project), row);
    if (row.job) {
      const label = JOB_LABELS[row.job] || row.job;
      if (!byJob.has(label)) byJob.set(label, empty());
      add(byJob.get(label), row);
    }
  }
  const sorted = (map, key) => [...map].map(([name, bucket]) => ({ [key]: name, ...bucket })).filter((row) => row.total > 0).sort((a, b) => b.total - a.total);
  return {
    generatedAt: now.toISOString(),
    windowDays: WINDOW_DAYS,
    source,
    sourceFound: source === "all" ? found.claude || found.codex || found.gemini : found[source],
    sourcesFound: found,
    windows,
    daily: [...daily].map(([date, bucket]) => ({ date, ...bucket })),
    bySource: sorted(bySource, "source"),
    byModel: sorted(byModel, "model").slice(0, 12),
    byProject: sorted(byProject, "project").slice(0, 12),
    byJob: sorted(byJob, "job"),
  };
}
