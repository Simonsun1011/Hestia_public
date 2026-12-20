/**
 * 后台 AI 任务调用模型命令行的唯一入口（价格追踪、东京活动、攻略生成共用）。
 * 主力是 Claude Code CLI；设置页开了备用模型时，Claude 调用失败后改用 Codex CLI 或 Antigravity CLI（Gemini），
 * 三家用同一套返回形状（runModel）。下面是 Claude 的做法，Codex 与 Gemini 的隔离写在各自函数上。
 *
 * 做法沿用 Hestia 的实测结论：
 * - 模型不联网、不读写文件、不执行命令：`--tools ""`，换掉默认系统提示，不加载 MCP、技能与斜杠命令；
 *   `--safe-mode` 不加载 ~/.claude/CLAUDE.md、用户级技能、插件与钩子（那些是给你自己开发会话的指令，每次还多花几百 token）。
 *   页面由脚本抓取、转成纯文本后放进 prompt，模型只做摘录与判断。
 * - 外包一层 macOS `sandbox-exec`，禁止子进程读写本仓库与 home 下的敏感目录，由操作系统强制。
 * - cwd 为每次新建的临时目录，用完即删；子进程环境只有 PATH、HOME、USER、LOGNAME（订阅登录走钥匙串）。
 * - 以独立进程组启动，超时杀整组；本进程退出时也杀掉仍在册的组，不留孤儿进程。
 * - 不留会话（`--no-session-persistence`）；每次调用的 token 记进运行状态目录的账本，Token 统计页一并计入。
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** 单次调用上限。实测一页搜索结果的摘录在 1–3 分钟。 */
export const AI_CALL_TIMEOUT_MS = 300_000;
export const AI_MAX_STDOUT = 1024 * 1024;
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const CHILD_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/** 设置页可选的模型。只给 Haiku 与 Sonnet：朋友是 20 美元订阅，不开放更贵的。 */
export const MODEL_CHOICES = Object.freeze(["haiku", "sonnet"]);

export function isModelChoice(value) {
  return typeof value === "string" && MODEL_CHOICES.includes(value);
}

/** home 下禁止子进程读写的目录与文件（仓库目录另行加入）。 */
export const HOME_DENY = Object.freeze([
  "Documents",
  "Desktop",
  "Downloads",
  "Library/Mobile Documents",
  "Library/Mail",
  "Library/Messages",
  "Pictures",
  ".ssh",
  ".aws",
  ".gnupg",
  ".config",
  ".docker",
  ".kube",
  ".netrc",
  ".npmrc",
  ".zsh_history",
  ".bash_history",
  // 别家 AI 命令行的登录令牌（Codex 的 auth.json 是明文）
  ".codex",
  ".cursor",
  ".gemini",
]);

/** 三家命令行。claude 是主力，codex 与 gemini 只作备用。 */
export const ENGINES = Object.freeze(["claude", "codex", "gemini"]);
export const ENGINE_LABELS = Object.freeze({ claude: "Claude", codex: "Codex", gemini: "Gemini" });
/** 每家自己登录要读的目录：给这一家调用时不禁它，其余两家的照禁。 */
const OWN_DIR = { claude: null, codex: ".codex", gemini: ".gemini" };

const regexEscape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * 生成 sandbox 配置。路径含引号、反斜杠或换行时拒绝（返回 null），不拼接不可控字符。
 * engine 不是 claude 时，另禁 Claude 的 ~/.claude 与 ~/.claude.json*（含备份），放行这一家自己的登录目录。
 */
export function sandboxProfile(repoRoot, home, engine = "claude") {
  const own = OWN_DIR[engine] ?? null;
  const homeItems = [...HOME_DENY.filter((item) => item !== own), ...(engine === "claude" ? [] : [".claude"])];
  const targets = [repoRoot, home, ...homeItems.map((item) => path.join(home, item))];
  if (targets.some((item) => !path.isAbsolute(item) || /["\\\n]/.test(item))) return null;
  const rules = targets.slice(0, 1).concat(targets.slice(2)).map((item) => `(subpath "${item}")`);
  if (engine !== "claude") rules.push(`(regex #"^${regexEscape(path.join(home, ".claude.json"))}")`);
  return `(version 1)(allow default)(deny file-read-data file-write* ${rules.join(" ")})`;
}

function findBin(name, envKey, env, home) {
  const explicit = String(env[envKey] || "").trim();
  if (explicit) return explicit;
  const candidates = [
    path.join(home, ".local", "bin", name),
    "/opt/homebrew/bin/" + name,
    "/usr/local/bin/" + name,
    ...String(env.PATH || "").split(":").filter(Boolean).map((dir) => path.join(dir, name)),
  ];
  return candidates.find((file) => existsSync(file)) || null;
}

/** Claude Code CLI 路径：先看 INFANS_CLAUDE_BIN，再找常见安装位置与 PATH。找不到返回 null。 */
export function claudeBin(env = process.env, home = os.homedir()) {
  return findBin("claude", "INFANS_CLAUDE_BIN", env, home);
}

/** Codex CLI 路径：先看 INFANS_CODEX_BIN。找不到返回 null。 */
export function codexBin(env = process.env, home = os.homedir()) {
  return findBin("codex", "INFANS_CODEX_BIN", env, home);
}

/** Antigravity CLI（agy，走 Google 订阅调 Gemini）路径：先看 INFANS_AGY_BIN。找不到返回 null。 */
export function agyBin(env = process.env, home = os.homedir()) {
  return findBin("agy", "INFANS_AGY_BIN", env, home);
}

export function engineBin(engine, env = process.env, home = os.homedir()) {
  if (engine === "codex") return codexBin(env, home);
  if (engine === "gemini") return agyBin(env, home);
  return claudeBin(env, home);
}

const SYSTEM_PROMPT = "You are a text-processing step inside a script. Follow the user's instructions exactly and output only what they ask for.";

/**
 * thinking 为 false 时压低思考：`--effort low` 加 `alwaysThinkingEnabled: false`。摘录这类低级任务一律这样调。
 * 实测（Claude Code 2.1.302）：Haiku 关不掉思考，设置项只是让它偶尔不想，同一价格搜索页输出 11k token 里思考占 7.9k，
 * 再加 `--effort low` 后降到 3.4k–7.7k；Sonnet 默认思考不多，加上后输出再少约两成。
 */
export function buildClaudeArgs(bin, model, thinking = false) {
  return [
    bin,
    "-p",
    "--model",
    model,
    ...(thinking ? [] : ["--effort", "low", "--settings", '{"alwaysThinkingEnabled":false}']),
    "--output-format",
    "json",
    "--no-session-persistence",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--safe-mode",
    "--tools",
    "",
    "--system-prompt",
    SYSTEM_PROMPT,
  ];
}

/**
 * 额度用尽或限流的判据。Claude Code 用尽时的原话是 `You've hit your limit · resets 4pm`。
 * 只认带 HTTP / status / error 字样的 429：用量 JSON 里的 `"output_tokens": 429` 不算。
 */
export const QUOTA_RE =
  /hit your limit|resource.?exhausted|usage limit|limit reached|limit exceeded|exceeded your|rate.?limit|quota|out of (?:credits|usage)|insufficient (?:credit|balance)|too many requests|(?:http|status|error|code)\D{0,3}429\b|额度|限流/i;
/** 命中的那一行若其实是上下文或输出长度超限（`max_tokens limit exceeded`、`exceeded your context window`），不算额度。 */
export const QUOTA_NOT_RE = /max_(?:output_)?tokens|context[ _-]?(?:window|length)|maximum context/i;

/** 额度用尽或限流的迹象。只看失败的调用（成功的回答里可能谈到 rate limit）。命中后本次运行余下的调用不再发起：再试只会继续失败、继续消耗。 */
export function looksLikeQuota(res) {
  if (res.exitCode === 0 && !res.isError) return false;
  return `${res.stderr}\n${res.stdout}\n${res.text || ""}`
    .split("\n")
    .some((line) => QUOTA_RE.test(line) && !QUOTA_NOT_RE.test(line));
}

/**
 * 解析 `--output-format json` 的结果行。返回 { text, isError, usage, model }；无法解析时 text 为 null。
 * usage 四项：input、output、cache_read、cache_write。
 */
export function parseClaudeOutput(stdout) {
  const line = String(stdout || "").trim().split("\n").filter((item) => item.startsWith("{")).pop();
  let out = null;
  try {
    out = line ? JSON.parse(line) : null;
  } catch {
    out = null;
  }
  if (!out || typeof out.result !== "string") return { text: null, isError: true, usage: null, model: null };
  const n = (key) => (typeof out.usage?.[key] === "number" && out.usage[key] > 0 ? Math.floor(out.usage[key]) : 0);
  const models = out.modelUsage && typeof out.modelUsage === "object" ? Object.keys(out.modelUsage) : [];
  return {
    text: out.result,
    isError: out.is_error === true,
    usage: {
      input: n("input_tokens"),
      output: n("output_tokens"),
      cache_read: n("cache_read_input_tokens"),
      cache_write: n("cache_creation_input_tokens"),
    },
    model: models[0] || null,
  };
}

/** 剥掉 ```json 围栏，取第一个 { 到最后一个 } 之间解析。失败返回 null。 */
export function parseJsonObject(text) {
  const body = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(body.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const liveGroups = new Set();
let exitHooked = false;

export function killGroup(pid) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* 已退出 */
    }
  }
}

/** 本进程退出时杀掉仍在册的模型进程组。 */
export function killAllGroups() {
  for (const pid of liveGroups) killGroup(pid);
  liveGroups.clear();
}

function hookExit() {
  if (exitHooked) return;
  exitHooked = true;
  process.once("exit", killAllGroups);
}

/** 真实子进程。prompt 走 stdin，不受命令行长度限制。 */
export function realSpawn(spec) {
  return new Promise((resolve) => {
    hookExit();
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    if (child.pid) liveGroups.add(child.pid);
    const done = () => {
      if (!child.pid) return;
      killGroup(child.pid);
      liveGroups.delete(child.pid);
    };
    let stdout = "";
    let stderr = "";
    let bytes = 0;
    let timedOut = false;
    let overflow = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killGroup(child.pid);
    }, spec.timeoutMs ?? AI_CALL_TIMEOUT_MS);
    // 按流解码：多字节字符可能被切在两块之间，逐块 toString 会变成乱码（U+FFFD）
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > AI_MAX_STDOUT) {
        overflow = true;
        if (child.pid) killGroup(child.pid);
        return;
      }
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });
    child.stdin.on("error", () => { /* 子进程提前退出时写 stdin 会 EPIPE，结果以 close 为准 */ });
    child.stdin.end(spec.input ?? "");
    child.on("error", (err) => {
      clearTimeout(timer);
      done();
      resolve({ stdout, stderr: `${stderr}${err.message}`, exitCode: null, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done();
      if (overflow) resolve({ stdout: "", stderr: `${stderr}输出超过 1 MB`, exitCode: null, timedOut });
      else resolve({ stdout, stderr, exitCode: code, timedOut });
    });
  });
}

/**
 * 调一次模型。返回 { ok, text, error, timedOut, quota, usage, model }。
 * error 是给人看的一句话；quota 为真表示疑似额度用尽或限流。
 */
export async function runClaude({ prompt, model, repoRoot, timeoutMs, spawnImpl, home = os.homedir(), bin, thinking = false }) {
  const fail = (error, extra = {}) => ({ ok: false, text: null, error, timedOut: false, quota: false, usage: null, model: null, ...extra });
  if (!isModelChoice(model)) return fail(`模型不在可选范围内：${String(model)}`);
  // 测试注入子进程时不要求本机装了 claude
  const cli = bin ?? claudeBin() ?? (spawnImpl ? "claude" : null);
  if (!cli) return fail("找不到 Claude Code CLI，先安装并登录 claude");
  const profile = sandboxProfile(path.resolve(repoRoot), home);
  if (!profile) return fail("sandbox 配置无法生成");
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "infans-ai-"));
  const user = os.userInfo().username;
  try {
    const res = await (spawnImpl || realSpawn)({
      command: SANDBOX_EXEC,
      args: ["-p", profile, ...buildClaudeArgs(cli, model, thinking)],
      cwd: workspace,
      env: { PATH: CHILD_PATH, HOME: home, USER: user, LOGNAME: user },
      input: prompt,
      timeoutMs: timeoutMs ?? AI_CALL_TIMEOUT_MS,
    });
    if (res.timedOut) return fail("模型调用超时", { timedOut: true });
    const parsed = parseClaudeOutput(res.stdout);
    const quota = looksLikeQuota({ ...res, isError: parsed.isError, text: parsed.text });
    if (quota) return fail("疑似额度用尽或限流", { quota: true, usage: parsed.usage, model: parsed.model });
    if (parsed.text == null) return fail(res.exitCode === 0 ? "模型输出无法解析" : `模型进程退出码 ${String(res.exitCode)}`);
    if (parsed.isError || res.exitCode !== 0) return fail(`模型报错：${parsed.text.slice(0, 120)}`, { usage: parsed.usage, model: parsed.model });
    return { ok: true, text: parsed.text, error: null, timedOut: false, quota: false, usage: parsed.usage, model: parsed.model };
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
}


// —— 备用模型：Codex 与 Gemini ——

/** 备用模型名：Codex 用 gpt- 开头的，Gemini 用 gemini- 开头的（都以各自命令行列出的为准）。 */
export const CODEX_MODEL_RE = /^gpt-[a-z0-9][a-z0-9.-]{0,60}$/;
export const GEMINI_MODEL_RE = /^gemini-[a-z0-9][a-z0-9.-]{0,70}$/;

export function isFallbackModel(engine, model) {
  if (typeof model !== "string") return false;
  if (engine === "codex") return CODEX_MODEL_RE.test(model);
  if (engine === "gemini") return GEMINI_MODEL_RE.test(model);
  return false;
}

/** Codex 能用的模型：读 Codex 自己的模型缓存 ~/.codex/models_cache.json，只取 gpt- 开头的；读不到为空。 */
export async function listCodexModels(home = os.homedir()) {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(home, ".codex", "models_cache.json"), "utf8"));
    return [...new Set((raw.models ?? []).map((item) => item?.slug).filter((slug) => typeof slug === "string" && CODEX_MODEL_RE.test(slug)))];
  } catch {
    return [];
  }
}

let geminiModelsCache = null;

/** Gemini 能用的模型：`agy models` 列出的 gemini- 开头的名字（名字里带思考档位，如 -low、-high）。不花额度；结果缓存 10 分钟。 */
export async function listGeminiModels(bin = agyBin(), now = Date.now()) {
  if (!bin) return [];
  if (geminiModelsCache && geminiModelsCache.bin === bin && now - geminiModelsCache.at < 600_000) return geminiModelsCache.models;
  const text = await new Promise((resolve) => {
    execFile(bin, ["models"], { timeout: 20_000, maxBuffer: 256 * 1024, cwd: os.tmpdir(), env: { PATH: CHILD_PATH, HOME: os.homedir(), USER: os.userInfo().username } }, (err, stdout) => resolve(err ? "" : String(stdout)));
  });
  const models = [...new Set(text.split("\n").map((line) => line.trim().split(/\s+/)[0]).filter((name) => GEMINI_MODEL_RE.test(name)))];
  if (models.length) geminiModelsCache = { bin, at: now, models };
  return models;
}

const usageNum = (value) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);

/**
 * Codex CLI 参数（Hestia 实测，Codex 0.162）：非交互 exec，不读用户配置（不加载插件与钩子），不落会话文件（--ephemeral），
 * 命令一律只读；关掉账号级连接器（--disable apps，约 160 个工具：GitHub、Gmail 等）、出图、命令工具与网页搜索。
 * prompt 走 stdin（参数写 `-`）。没有替换系统提示的参数，规则放在提示最前面。
 * thinking 为 false 时推理强度 low，判断类任务 medium。
 */
export function buildCodexArgs(bin, model, thinking = false) {
  return [
    bin,
    "exec",
    "--json",
    "--ignore-user-config",
    "--skip-git-repo-check",
    "--ephemeral",
    "--sandbox",
    "read-only",
    "--color",
    "never",
    "--disable",
    "apps",
    "--disable",
    "image_generation",
    "--disable",
    "shell_tool",
    "-c",
    'web_search="disabled"',
    "-m",
    model,
    "-c",
    `model_reasoning_effort="${thinking ? "medium" : "low"}"`,
    "-",
  ];
}

/**
 * `codex exec --json` 的 stdout 是 JSONL 事件：回答在最后一条 item.completed 的 agent_message，用量在 turn.completed，
 * 失败是 error / turn.failed。usage 换成与 Claude 相同的四项：Codex 的 input_tokens 含缓存命中，拆成 input 与 cache_read。
 */
export function parseCodexOutput(stdout) {
  let reply = null;
  let usage = null;
  let failure = null;
  for (const line of String(stdout || "").split("\n")) {
    const text = line.trim();
    if (!text.startsWith("{")) continue;
    let event;
    try {
      event = JSON.parse(text);
    } catch {
      continue;
    }
    if (!event || typeof event !== "object") continue;
    if (event.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") reply = event.item.text;
    else if (event.type === "turn.completed" && event.usage) usage = event.usage;
    else if (event.type === "error" && typeof event.message === "string") failure = event.message;
    else if (event.type === "turn.failed") failure = typeof event.error?.message === "string" ? event.error.message : JSON.stringify(event.error ?? event);
  }
  const cached = usage ? Math.min(usageNum(usage.cached_input_tokens), usageNum(usage.input_tokens)) : 0;
  return {
    text: reply ?? failure,
    isError: reply === null || reply.trim() === "",
    usage: usage
      ? { input: usageNum(usage.input_tokens) - cached, output: usageNum(usage.output_tokens), cache_read: cached, cache_write: usageNum(usage.cache_write_input_tokens) }
      : null,
  };
}

/** agy 临时目录里的 agent 名；工作目录名前缀（Token 统计据此认出后台任务自己的 agy 会话，不和账本重复计）。 */
export const AGY_AGENT = "infans-text";
export const AGY_WORKSPACE_PREFIX = "infans-ai-agy-";
/** 第二层隔离：拒绝读写文件、网址、命令与 MCP（光靠这一层拦不住 search_web，靠 agent.md 的 tools 只列 finish）。 */
export const AGY_SETTINGS = Object.freeze({ permissions: { deny: ["read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "command(*)", "mcp(*)"] }, agentMode: "", toolPermission: "strict" });
/** agy 自己的超时比我们杀进程早这么久，先让它自己收尾、给出 JSON。 */
const AGY_KILL_SLACK_MS = 15_000;
/** 用户提示走命令行参数：过长就拒绝，不撞系统参数上限。 */
const AGY_MAX_PROMPT_BYTES = 600 * 1024;

/**
 * agent.md：frontmatter 的 tools 只列 finish，正文是系统提示。Hestia 实测：这样模型只看得到无害工具，search_web 也不可用；
 * tools 写成 [] 会让输出格式失效，写错工具名会让进程挂住，所以只写 finish。
 */
export function agyAgentMarkdown(system) {
  return ["---", `name: ${AGY_AGENT}`, "description: Single-turn text worker without tools", "mainAgent: true", "tools:", "  - finish", "---", system.trim(), ""].join("\n");
}

export function buildAgyArgs(bin, model, prompt, timeoutMs) {
  return [
    bin,
    "-p",
    prompt,
    "--agent",
    AGY_AGENT,
    "--model",
    model,
    "--output-format",
    "json",
    "--disable-slash-commands",
    "--settings",
    JSON.stringify(AGY_SETTINGS),
    "--print-timeout",
    `${Math.max(10, Math.floor(timeoutMs / 1000))}s`,
  ];
}

/**
 * agy 的 stdout 是单个 JSON：status、response、error、usage（input_tokens 不含缓存读，output_tokens 已含思考）。
 * 失败时 text 为错误原文（供额度识别）。
 */
export function parseAgyOutput(stdout) {
  const whole = String(stdout || "").trim();
  let out = null;
  for (const candidate of [whole, ...whole.split("\n").reverse()]) {
    if (!candidate.trim().startsWith("{")) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) { out = parsed; break; }
    } catch {
      /* 试下一行 */
    }
  }
  if (!out) return { text: null, isError: true, usage: null };
  const usage = out.usage && typeof out.usage === "object"
    ? { input: usageNum(out.usage.input_tokens), output: usageNum(out.usage.output_tokens), cache_read: usageNum(out.usage.cache_read_tokens), cache_write: 0 }
    : null;
  const error = typeof out.error === "string" && out.error.trim() ? out.error.trim() : null;
  if (out.status !== "SUCCESS" || error) return { text: error ?? `status ${String(out.status)}`, isError: true, usage };
  const text = typeof out.response === "string" ? out.response : "";
  return { text, isError: text.trim() === "", usage };
}

/** 统一的结果判定：超时、额度、无法解析、报错、成功。 */
function settle(engine, res, parsed, model, fail) {
  if (res.timedOut) return fail("模型调用超时", { timedOut: true });
  const quota = looksLikeQuota({ ...res, isError: parsed.isError, text: parsed.text });
  if (quota) return fail("疑似额度用尽或限流", { quota: true, usage: parsed.usage, model });
  if (parsed.text == null) return fail(res.exitCode === 0 ? "模型输出无法解析" : `${ENGINE_LABELS[engine]} 进程退出码 ${String(res.exitCode)}`);
  if (parsed.isError || res.exitCode !== 0) return fail(`模型报错：${parsed.text.slice(0, 120)}`, { usage: parsed.usage, model });
  return { ok: true, text: parsed.text, error: null, timedOut: false, quota: false, usage: parsed.usage, model, engine };
}

/** 调一次 Codex。在 sandbox-exec 里跑：放行 ~/.codex（它的登录），禁 Claude 与 Gemini 的目录。 */
export async function runCodex({ prompt, model, repoRoot, timeoutMs, spawnImpl, home = os.homedir(), bin, thinking = false }) {
  const fail = (error, extra = {}) => ({ ok: false, text: null, error, timedOut: false, quota: false, usage: null, model: null, engine: "codex", ...extra });
  if (!isFallbackModel("codex", model)) return fail(`Codex 模型名不合法：${String(model)}`);
  const cli = bin ?? codexBin() ?? (spawnImpl ? "codex" : null);
  if (!cli) return fail("找不到 Codex CLI");
  const profile = sandboxProfile(path.resolve(repoRoot), home, "codex");
  if (!profile) return fail("sandbox 配置无法生成");
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "infans-ai-"));
  const user = os.userInfo().username;
  try {
    const res = await (spawnImpl || realSpawn)({
      command: SANDBOX_EXEC,
      args: ["-p", profile, ...buildCodexArgs(cli, model, thinking)],
      cwd: workspace,
      env: { PATH: CHILD_PATH, HOME: home, USER: user, LOGNAME: user },
      input: `${SYSTEM_PROMPT}\n\n---\n\n${prompt}`,
      timeoutMs: timeoutMs ?? AI_CALL_TIMEOUT_MS,
    });
    const parsed = res.exitCode === 0 || res.stdout ? parseCodexOutput(res.stdout) : { text: null, isError: true, usage: null };
    // 退出码非 0 而 stdout 里没有错误事件时，错误原文在 stderr，额度识别照样看得到
    return settle("codex", res, parsed, model, fail);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
}

/**
 * 调一次 Gemini（Antigravity CLI）。隔离两层，缺一不可：临时目录里的 agent.md 只开 finish 一个工具；
 * `--settings` 拒绝读写文件、网址、命令与 MCP。另外在 sandbox-exec 里跑：放行 ~/.gemini（它的登录），禁 Claude 与 Codex 的目录。
 */
export async function runGemini({ prompt, model, repoRoot, timeoutMs, spawnImpl, home = os.homedir(), bin }) {
  const fail = (error, extra = {}) => ({ ok: false, text: null, error, timedOut: false, quota: false, usage: null, model: null, engine: "gemini", ...extra });
  if (!isFallbackModel("gemini", model)) return fail(`Gemini 模型名不合法：${String(model)}`);
  if (Buffer.byteLength(prompt) > AGY_MAX_PROMPT_BYTES) return fail("提示过长（超过 600 KB）");
  const cli = bin ?? agyBin() ?? (spawnImpl ? "agy" : null);
  if (!cli) return fail("找不到 Antigravity CLI（agy）");
  const profile = sandboxProfile(path.resolve(repoRoot), home, "gemini");
  if (!profile) return fail("sandbox 配置无法生成");
  const workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), AGY_WORKSPACE_PREFIX)));
  const user = os.userInfo().username;
  const limit = timeoutMs ?? AI_CALL_TIMEOUT_MS;
  try {
    const agentDir = path.join(workspace, ".agents", "agents", AGY_AGENT);
    await fs.mkdir(agentDir, { recursive: true });
    await fs.writeFile(path.join(agentDir, "agent.md"), agyAgentMarkdown(SYSTEM_PROMPT), "utf8");
    const res = await (spawnImpl || realSpawn)({
      command: SANDBOX_EXEC,
      args: ["-p", profile, ...buildAgyArgs(cli, model, prompt, limit)],
      cwd: workspace,
      env: { PATH: CHILD_PATH, HOME: home, USER: user, LOGNAME: user },
      input: "",
      timeoutMs: limit + AGY_KILL_SLACK_MS,
    });
    return settle("gemini", res, parseAgyOutput(res.stdout), model, fail);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
}

/**
 * 按 engine 调一次模型，返回形状统一：{ ok, text, error, timedOut, quota, usage, model, engine }。
 * claude 的 model 是 haiku / sonnet；codex 与 gemini 的 model 是设置页选定的模型名。
 */
export async function runModel(opts) {
  if (opts.engine === "codex") return runCodex(opts);
  if (opts.engine === "gemini") return runGemini(opts);
  return { ...(await runClaude(opts)), engine: "claude" };
}
