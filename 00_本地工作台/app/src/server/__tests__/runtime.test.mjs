import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  agyAgentMarkdown, buildAgyArgs, buildClaudeArgs, buildCodexArgs, looksLikeQuota, parseAgyOutput, parseClaudeOutput, parseCodexOutput,
  parseJsonObject, realSpawn, runClaude, runModel, sandboxProfile,
} from "../ai-runner.mjs";
import { createAiSession, engineChain, tokenSummary } from "../job-ai.mjs";
import {
  acquireLock, allRunning, claimPending, liveLock, readQuotaHold, releaseLock, runState, runtimeDir,
} from "../job-runtime.mjs";
import { dueSlot, nextSlot, normalizeSettings, readSettings, validateSettingsInput, writeSettings, DEFAULT_SETTINGS } from "../workbench-settings.mjs";
import { readSettingsPage, runNow, saveSettings, schedulerTick, startGuide } from "../workbench-jobs-api.mjs";
import { agyStdout, codexStdout, fakeClaude, fakeEngines, tempRoot } from "./helpers.mjs";

describe("ai-runner", () => {
  it("不给模型任何工具、换掉系统提示", () => {
    const args = buildClaudeArgs("/bin/claude", "haiku");
    expect(args).toContain("--no-session-persistence");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args).toContain("--system-prompt");
    expect(args[args.indexOf("--model") + 1]).toBe("haiku");
    expect(args[args.indexOf("--settings") + 1]).toContain('"alwaysThinkingEnabled":false');
    expect(args[args.indexOf("--effort") + 1]).toBe("low");
    expect(args).toContain("--safe-mode");
    const thinking = buildClaudeArgs("/bin/claude", "sonnet", true);
    expect(thinking).not.toContain("--settings");
    expect(thinking).not.toContain("--effort");
    expect(thinking).toContain("--safe-mode");
  });

  it("sandbox 拒绝含引号的路径", () => {
    expect(sandboxProfile('/tmp/a"b', "/Users/x")).toBeNull();
    expect(sandboxProfile("/tmp/repo", "/Users/x")).toContain('(subpath "/Users/x/.ssh")');
    expect(sandboxProfile("/tmp/repo", "/Users/x")).toContain('(subpath "/Users/x/.codex")');
  });

  it("解析结果与 token", () => {
    const out = parseClaudeOutput(JSON.stringify({ result: "hi", is_error: false, usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 1, cache_creation_input_tokens: 3 }, modelUsage: { "claude-haiku-4-5": {} } }));
    expect(out).toMatchObject({ text: "hi", isError: false, usage: { input: 5, output: 2, cache_read: 1, cache_write: 3 }, model: "claude-haiku-4-5" });
    expect(parseClaudeOutput("garbage").text).toBeNull();
  });

  it("JSON 围栏与前后文字", () => {
    expect(parseJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonObject("说明 {\"a\":2} 结束")).toEqual({ a: 2 });
    expect(parseJsonObject("[1,2]")).toBeNull();
  });

  it("识别额度用尽", () => {
    expect(looksLikeQuota({ exitCode: 1, stdout: "", stderr: "Claude usage limit reached" })).toBe(true);
    expect(looksLikeQuota({ exitCode: 1, stdout: "", stderr: "", text: "You've hit your limit · resets 4pm", isError: true })).toBe(true);
    expect(looksLikeQuota({ exitCode: 1, stdout: "", stderr: "API Error: status 429 Too Many Requests" })).toBe(true);
    expect(looksLikeQuota({ exitCode: 0, stdout: "ok", stderr: "" })).toBe(false);
  });

  it("用量数字 429、上下文超长不算额度", () => {
    expect(looksLikeQuota({ exitCode: 1, stdout: '{"usage":{"output_tokens": 429}}', stderr: "" })).toBe(false);
    expect(looksLikeQuota({ exitCode: 1, stdout: "", stderr: "max_tokens limit exceeded" })).toBe(false);
    expect(looksLikeQuota({ exitCode: 1, stdout: "", stderr: "prompt exceeded your context window" })).toBe(false);
  });

  it("子进程输出按流解码，多字节字符跨块不乱码", async () => {
    // 「価格」的第一个字节单独先写、隔一会儿再写余下字节，逐块 toString 会把它变成 U+FFFD
    const script = "const b=Buffer.from('価格','utf8');process.stdout.write(b.subarray(0,1));setTimeout(()=>process.stdout.write(b.subarray(1)),50);";
    const res = await realSpawn({ command: process.execPath, args: ["-e", script], cwd: process.cwd(), env: process.env, input: "", timeoutMs: 10_000 });
    expect(res.stdout).toBe("価格");
  });

  it("模型不在可选范围内直接拒绝，不起进程", async () => {
    const { spawnImpl, calls } = fakeClaude(["{}"]);
    const res = await runClaude({ prompt: "x", model: "opus", repoRoot: "/tmp/r", spawnImpl });
    expect(res.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("prompt 走 stdin", async () => {
    const { spawnImpl, calls } = fakeClaude(['{"ok":true}']);
    const res = await runClaude({ prompt: "页面文字", model: "haiku", repoRoot: "/tmp/r", spawnImpl });
    expect(res.ok).toBe(true);
    expect(calls[0].input).toBe("页面文字");
    expect(calls[0].args).not.toContain("页面文字");
  });
});

describe("备用模型的命令行", () => {
  it("Codex：不读用户配置、不落会话、关掉连接器与命令工具，prompt 走 stdin", () => {
    const args = buildCodexArgs("/bin/codex", "gpt-6-luna");
    for (const flag of ["exec", "--json", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check"]) expect(args).toContain(flag);
    expect(args.join(" ")).toContain("--disable apps");
    expect(args.join(" ")).toContain("--disable shell_tool");
    expect(args).toContain('web_search="disabled"');
    expect(args).toContain('model_reasoning_effort="low"');
    expect(buildCodexArgs("/bin/codex", "gpt-6-luna", true)).toContain('model_reasoning_effort="medium"');
    expect(args.at(-1)).toBe("-");
  });

  it("Codex：解析回答与用量（input 含缓存命中，拆开）", () => {
    expect(parseCodexOutput(codexStdout("好的"))).toEqual({ text: "好的", isError: false, usage: { input: 200, output: 30, cache_read: 100, cache_write: 0 } });
    const failed = parseCodexOutput(JSON.stringify({ type: "turn.failed", error: { message: "You've hit your usage limit" } }));
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain("usage limit");
  });

  it("Gemini：agent 只开 finish，settings 拒绝文件、网址、命令与 MCP", () => {
    expect(agyAgentMarkdown("sys")).toContain("tools:\n  - finish\n---");
    const args = buildAgyArgs("/bin/agy", "gemini-4-neon-low", "提示", 120_000);
    expect(args[args.indexOf("--agent") + 1]).toBe("infans-text");
    expect(args[args.indexOf("--settings") + 1]).toContain("command(*)");
    expect(args[args.indexOf("--print-timeout") + 1]).toBe("120s");
  });

  it("Gemini：解析回答、用量与额度报错", () => {
    expect(parseAgyOutput(agyStdout("好的"))).toEqual({ text: "好的", isError: false, usage: { input: 200, output: 40, cache_read: 50, cache_write: 0 } });
    const raw = JSON.stringify({ status: "ERROR", response: "", error: "Individual quota reached. Resets in 10h2m52s.", usage: { input_tokens: 0 } });
    const parsed = parseAgyOutput(raw);
    expect(parsed.isError).toBe(true);
    expect(looksLikeQuota({ exitCode: 3, stdout: raw, stderr: "", isError: true, text: parsed.text })).toBe(true);
  });

  it("沙箱：各家放行自己的登录目录，禁另外两家", () => {
    const codex = sandboxProfile("/tmp/repo", "/Users/x", "codex");
    expect(codex).not.toContain('"/Users/x/.codex"');
    expect(codex).toContain('(subpath "/Users/x/.claude")');
    expect(codex).toContain('.claude\\.json');
    expect(codex).toContain('(subpath "/Users/x/.gemini")');
    const gemini = sandboxProfile("/tmp/repo", "/Users/x", "gemini");
    expect(gemini).not.toContain('"/Users/x/.gemini"');
    expect(gemini).toContain('(subpath "/Users/x/.codex")');
    expect(sandboxProfile("/tmp/repo", "/Users/x")).not.toContain('"/Users/x/.claude"');
  });

  it("runModel 按家分派，返回形状一致", async () => {
    const fake = fakeEngines({ codex: ['{"a":1}'], gemini: ['{"b":2}'] });
    const codex = await runModel({ engine: "codex", model: "gpt-6-luna", prompt: "页面", repoRoot: "/tmp/r", spawnImpl: fake.spawnImpl });
    expect(codex).toMatchObject({ ok: true, text: '{"a":1}', engine: "codex", model: "gpt-6-luna" });
    expect(fake.calls[0].input).toContain("页面");
    const gemini = await runModel({ engine: "gemini", model: "gemini-4-neon-low", prompt: "页面", repoRoot: "/tmp/r", spawnImpl: fake.spawnImpl });
    expect(gemini).toMatchObject({ ok: true, text: '{"b":2}', engine: "gemini" });
    expect((await runModel({ engine: "codex", model: "haiku", prompt: "x", repoRoot: "/tmp/r", spawnImpl: fake.spawnImpl })).ok).toBe(false);
  });
});

describe("job-ai 会话：备用模型", () => {
  const session = async (replies, fallbacks, extra = {}) => {
    const root = await tempRoot();
    const fake = fakeEngines(replies);
    const ai = createAiSession({ root, job: "prices", runDir: path.join(root, "run"), maxCalls: 8, deadline: Date.now() + 60_000, spawnImpl: fake.spawnImpl, sleep: async () => {}, fallbacks, ...extra });
    return { root, ai, fake };
  };
  const quota = { raw: "", stderr: "You've hit your limit · resets 4pm", exitCode: 1 };

  it("Claude 额度用尽：这一次改用 Codex 重发，余下调用直接用 Codex，不暂停定时任务", async () => {
    const { root, ai, fake } = await session({ claude: [quota], codex: ['{"ok":1}'] }, [{ engine: "codex", model: "gpt-6-luna" }]);
    expect(await ai.call("a", "p", "haiku")).toEqual({ ok: 1 });
    expect(await ai.call("b", "p", "haiku")).toEqual({ ok: 1 });
    expect(fake.calls.map((call) => call.engine)).toEqual(["claude", "codex", "codex"]);
    expect(await readQuotaHold(root)).toBeNull();
    expect(ai.state.switches).toEqual(["Claude额度，改用 Codex · gpt-6-luna"]);
    expect(tokenSummary(ai.state.tokens, ai.state.switches)).toContain("改用 Codex");
    expect(ai.currentModel("haiku")).toBe("codex:gpt-6-luna");
  });

  it("按设置的先后换：Codex 超时再换 Gemini", async () => {
    const { ai, fake } = await session(
      { claude: [{ raw: "", timedOut: true, exitCode: null }], codex: [{ raw: "", timedOut: true, exitCode: null }], gemini: ['{"g":1}'] },
      [{ engine: "codex", model: "gpt-6-luna" }, { engine: "gemini", model: "gemini-4-neon-low" }],
    );
    expect(await ai.call("a", "p", "haiku")).toEqual({ g: 1 });
    expect(fake.calls.map((call) => call.engine)).toEqual(["claude", "codex", "gemini"]);
    expect(ai.state.switches).toHaveLength(2);
  });

  it("全部额度用尽才停下并暂停定时任务", async () => {
    const { root, ai, fake } = await session({ claude: [quota], gemini: [{ raw: JSON.stringify({ status: "ERROR", error: "Individual quota reached" }), exitCode: 3 }] }, [{ engine: "gemini", model: "gemini-4-neon-low" }]);
    expect(await ai.call("a", "p", "haiku")).toBeNull();
    expect(await ai.call("b", "p", "haiku")).toBeNull();
    expect(fake.calls).toHaveLength(2);
    expect(ai.state.quotaHit).toBe(true);
    expect(await readQuotaHold(root)).not.toBeNull();
  });

  it("输出不是 JSON 不换模型，同一家重试一次", async () => {
    const { ai, fake } = await session({ claude: ["not json", '{"ok":2}'] }, [{ engine: "codex", model: "gpt-6-luna" }]);
    expect(await ai.call("a", "p", "haiku")).toEqual({ ok: 2 });
    expect(fake.calls.map((call) => call.engine)).toEqual(["claude", "claude"]);
  });

  it("备用模型的用量记账时带 engine", async () => {
    const { root, ai } = await session({ claude: [quota], codex: ['{"ok":1}'] }, [{ engine: "codex", model: "gpt-6-luna" }]);
    await ai.call("a", "p", "haiku");
    const dir = path.join(runtimeDir(root), "ai-calls");
    const [file] = await fs.readdir(dir);
    const rows = (await fs.readFile(path.join(dir, file), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(rows.at(-1)).toMatchObject({ engine: "codex", model: "gpt-6-luna", input: 200, cache_read: 100, output: 30 });
  });

  it("没装命令行的备用模型不进模型链", () => {
    const chain = engineChain([{ engine: "codex", model: "gpt-6-luna" }, { engine: "gemini", model: "gemini-4-neon-low" }], { findBin: (engine) => (engine === "gemini" ? "/bin/agy" : null) });
    expect(chain.map((link) => link.engine)).toEqual(["claude", "gemini"]);
  });
});

describe("job-ai 会话", () => {
  const base = async (replies, extra = {}) => {
    const root = await tempRoot();
    const fake = fakeClaude(replies);
    const ai = createAiSession({ root, job: "prices", runDir: path.join(root, "run"), maxCalls: 5, deadline: Date.now() + 60_000, spawnImpl: fake.spawnImpl, sleep: async () => {}, ...extra });
    return { root, ai, fake };
  };

  it("输出不是 JSON 才重试一次", async () => {
    const { ai, fake } = await base(["not json", '{"ok":1}']);
    expect(await ai.call("x", "p", "haiku")).toEqual({ ok: 1 });
    expect(fake.calls).toHaveLength(2);
  });

  it("超时不重试", async () => {
    const { ai, fake } = await base([{ raw: "", timedOut: true, exitCode: null }]);
    expect(await ai.call("x", "p", "haiku")).toBeNull();
    expect(ai.state.lastError).toBe("模型调用超时");
    expect(fake.calls).toHaveLength(1);
  });

  it("额度用尽：余下调用不再发起，并暂停定时任务", async () => {
    const { root, ai, fake } = await base([{ raw: "", stderr: "rate limit exceeded", exitCode: 1 }]);
    expect(await ai.call("a", "p", "haiku")).toBeNull();
    expect(await ai.call("b", "p", "haiku")).toBeNull();
    expect(fake.calls).toHaveLength(1);
    expect(await readQuotaHold(root)).not.toBeNull();
  });

  it("达到次数上限即停", async () => {
    const { ai, fake } = await base(['{"a":1}'], { maxCalls: 2 });
    await ai.call("a", "p", "haiku");
    await ai.call("b", "p", "haiku");
    expect(await ai.call("c", "p", "haiku")).toBeNull();
    expect(fake.calls).toHaveLength(2);
    expect(ai.state.stopReason).toContain("上限");
  });

  it("记 token 账本", async () => {
    const { root, ai } = await base(['{"a":1}']);
    await ai.call("a", "p", "haiku");
    const dir = path.join(runtimeDir(root), "ai-calls");
    const [file] = await fs.readdir(dir);
    const row = JSON.parse((await fs.readFile(path.join(dir, file), "utf8")).trim());
    expect(row).toMatchObject({ job: "prices", input: 100, output: 20, ok: true });
  });
});

describe("锁与防重复提交", () => {
  it("O_EXCL 占位：同时两次只有一次成功", async () => {
    const root = await tempRoot();
    const results = await Promise.all([claimPending(root, "prices"), claimPending(root, "prices")]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await runState(root, "prices")).running).toBe(true);
  });

  it("过期占位可以重新发起", async () => {
    const root = await tempRoot();
    await claimPending(root, "events");
    const later = new Date(Date.now() + 120_000);
    expect(await claimPending(root, "events", later)).toBe(true);
  });

  it("锁：进程还在时拒绝，进程不在视为残留", async () => {
    const root = await tempRoot();
    expect(await acquireLock(root, "prices")).toBe(true);
    expect(await acquireLock(root, "prices")).toBe(false);
    await fs.writeFile(path.join(runtimeDir(root), "jobs", "prices.lock"), "999999\n2026-01-01T00:00:00+09:00\n");
    expect(await liveLock(root, "prices")).toBeNull();
    expect(await acquireLock(root, "prices")).toBe(true);
    await releaseLock(root, "prices");
    expect(await allRunning(root)).toEqual({});
  });

  it("立即运行：重复点击返回 409，只起一个进程", async () => {
    const root = await tempRoot();
    const spawned = [];
    const spawn = async (_root, job, args) => { spawned.push(args); };
    const first = await runNow(root, { job: "prices" }, new Date(), spawn);
    const second = await runNow(root, { job: "prices" }, new Date(), spawn);
    expect(first.status).toBe(202);
    expect(second.status).toBe(409);
    expect(spawned).toHaveLength(1);
    expect((await runNow(root, { job: "rm -rf" }, new Date(), spawn)).status).toBe(400);
    expect((await runNow(root, { job: "prices", scope: "../x" }, new Date(), spawn)).status).toBe(400);
  });

  it("单份搜索在全量运行时被拒", async () => {
    const root = await tempRoot();
    const spawn = async () => {};
    await runNow(root, { job: "prices" }, new Date(), spawn);
    const res = await runNow(root, { job: "prices", scope: "items/item-1" }, new Date(), spawn);
    expect(res.status).toBe(409);
  });

  it("攻略：不在清单里的活动不生成", async () => {
    const root = await tempRoot();
    await fs.mkdir(path.join(root, "80_生活事务", "出行攻略"), { recursive: true });
    await fs.writeFile(path.join(root, "80_生活事务", "出行攻略", "日本活动.md"), "<!-- INFANS_JAPAN_ACTIVITIES_JSON_START -->\n```json\n{\"activities\":[]}\n```\n<!-- INFANS_JAPAN_ACTIVITIES_JSON_END -->\n");
    const res = await startGuide(root, { activityId: "nope" }, new Date(), async () => {});
    expect(res.status).toBe(404);
  });
});

describe("设置与定时", () => {
  it("备用模型：每家一项、模型名按家校验", () => {
    expect(normalizeSettings({}).fallbacks).toEqual([]);
    expect(normalizeSettings({ fallbacks: [{ engine: "gemini", model: "gemini-4-neon-low" }, { engine: "gemini", model: "gemini-x" }, { engine: "codex", model: "sonnet" }, { engine: "cursor", model: "gpt-6" }] }).fallbacks)
      .toEqual([{ engine: "gemini", model: "gemini-4-neon-low" }]);
    const base = structuredClone(DEFAULT_SETTINGS);
    expect(validateSettingsInput({ ...base, fallbacks: [{ engine: "codex", model: "gpt-6-luna" }] })).toEqual([]);
    expect(validateSettingsInput({ ...base, fallbacks: [{ engine: "codex", model: "gemini-4" }] })[0]).toContain("gpt-");
    expect(validateSettingsInput({ ...base, fallbacks: [{ engine: "codex", model: "gpt-6" }, { engine: "codex", model: "gpt-7" }] })[0]).toContain("重复");
  });

  const at = (iso) => new Date(iso);

  it("每天：取今天已过的最后一个时刻", () => {
    const job = { mode: "daily", weekday: "mon", times: ["09:00", "21:00"] };
    expect(dueSlot(at("2026-10-10T08:00:00+09:00"), job)).toBeNull();
    expect(dueSlot(at("2026-10-10T10:00:00+09:00"), job)).toBe("2026-10-10 09:00");
    expect(nextSlot(at("2026-10-10T10:00:00+09:00"), job)).toBe("2026-10-10 21:00");
  });

  it("每周：往回找最近的那一天", () => {
    const job = { mode: "weekly", weekday: "mon", times: ["07:00"] };
    // 2026-10-10 是星期六，最近的星期一是 10-05
    expect(dueSlot(at("2026-10-10T12:00:00+09:00"), job)).toBe("2026-10-05 07:00");
    expect(nextSlot(at("2026-10-10T12:00:00+09:00"), job)).toBe("2026-10-12 07:00");
    // 星期一但时刻未到：取上周一
    expect(dueSlot(at("2026-10-12T06:00:00+09:00"), job)).toBe("2026-10-05 07:00");
  });

  it("写设置：版本令牌防覆盖，非法值拒绝", async () => {
    const root = await tempRoot();
    const { settings, version } = await readSettings(root);
    expect(version).toBeNull();
    expect((await writeSettings(root, { ...settings, models: { extract: "opus", judge: "haiku" } }, null)).status).toBe(400);
    const ok = await writeSettings(root, { ...settings, pausedAll: true }, null);
    expect(ok.ok).toBe(true);
    expect((await writeSettings(root, settings, null)).status).toBe(409);
    expect((await readSettings(root)).settings.pausedAll).toBe(true);
  });

  it("定时器：第一次不补跑；到点发起一次；同一时刻不重复", async () => {
    const root = await tempRoot();
    const spawned = [];
    const spawn = async (_root, job) => { spawned.push(job); };
    const now = at("2026-10-10T10:00:00+09:00");
    expect(await schedulerTick(root, now, spawn)).toEqual([]);
    const later = at("2026-10-11T10:00:00+09:00");
    expect(await schedulerTick(root, later, spawn)).toEqual(["prices"]);
    // 子进程还没起来（占位仍在）时再检查：同一时刻不再发起
    expect(await schedulerTick(root, later, spawn)).toEqual([]);
    expect(spawned).toEqual(["prices"]);
  });

  it("全部暂停时不发起", async () => {
    const root = await tempRoot();
    const spawn = async () => { throw new Error("不该发起"); };
    await writeSettings(root, { ...structuredClone(DEFAULT_SETTINGS), pausedAll: true }, null);
    expect(await schedulerTick(root, new Date(), spawn)).toEqual([]);
  });

  it("改时刻后不立刻补跑", async () => {
    const root = await tempRoot();
    const spawned = [];
    const spawn = async (_root, job) => { spawned.push(job); };
    const now = at("2026-10-10T10:00:00+09:00");
    await schedulerTick(root, now, spawn);
    const probe = async () => ({ codex: { found: false, models: [] }, gemini: { found: false, models: [] } });
    const page = await readSettingsPage(root, now, probe);
    const next = structuredClone(page.settings);
    next.jobs.prices.times = ["09:30"];
    const saved = await saveSettings(root, { settings: next, version: page.version }, now, probe);
    expect(saved.ok).toBe(true);
    expect(await schedulerTick(root, at("2026-10-10T10:01:00+09:00"), spawn)).toEqual([]);
  });
});
