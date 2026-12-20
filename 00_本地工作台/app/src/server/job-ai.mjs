/**
 * 一次任务运行内的模型调用管家：限次数、限总时长、额度用尽即停、超时不重试、记账、留中间文件。
 *
 * 规则（Hestia 的经验）：
 * - 输出不是合格 JSON 才重试，且只重试一次；超时不重试（再等一次多半还是超时，白耗额度）。
 * - 疑似额度用尽或限流：本次余下的调用一律不发起，并让定时任务暂停 5 小时。
 * - 设置页开了备用模型（Codex、Gemini）时：Claude 额度用尽、超时或进程出错，本次运行余下的调用改用下一个备用模型
 *   （这一次也换它重发）；全部用完才算额度用尽。输出不是 JSON 不换模型，照旧在同一家重试一次。
 * - 每次运行有调用次数上限与总时长上限，触顶即停，已完成的部分照常保存。
 * - 两次调用之间稍作停顿，避免短时间突发请求。
 */
import fs from "node:fs/promises";
import path from "node:path";

import { ENGINE_LABELS, engineBin, parseJsonObject, runModel } from "./ai-runner.mjs";
import { recordAiCall, setQuotaHold } from "./job-runtime.mjs";

export class AiBudgetStop extends Error {}

/**
 * 本次运行能用的模型链：Claude 在前，后面是设置里开着、命令行装了的备用模型（按设置的先后）。
 * 测试注入了 spawnImpl 时不查命令行装没装。
 */
export function engineChain(fallbacks = [], { spawnImpl, findBin = engineBin } = {}) {
  const backups = (Array.isArray(fallbacks) ? fallbacks : []).filter((item) => item && (item.engine === "codex" || item.engine === "gemini") && (spawnImpl || findBin(item.engine)));
  return [{ engine: "claude", model: null }, ...backups.map((item) => ({ engine: item.engine, model: item.model }))];
}

const failKind = (res) => (res.quota ? "额度" : res.timedOut ? "超时" : "出错");

/**
 * @param {{ root: string, job: string, runDir: string, maxCalls: number, deadline: number,
 *   fallbacks?: Array<{ engine: "codex" | "gemini", model: string }>,
 *   spawnImpl?: Function, sleep?: (ms: number) => Promise<void>, now?: () => Date, gapMs?: number }} opts
 */
export function createAiSession(opts) {
  const clock = opts.now ?? (() => new Date());
  const sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const gapMs = opts.gapMs ?? 2000;
  const chain = engineChain(opts.fallbacks, { spawnImpl: opts.spawnImpl });
  /** engine：当前用到模型链的第几个；switches：换模型的记录（回执里显示）。 */
  const state = { calls: 0, quotaHit: false, stopReason: null, lastError: null, lastText: "", engine: 0, switches: [], tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 } };

  const note = async (name, body) => {
    try {
      await fs.mkdir(opts.runDir, { recursive: true });
      await fs.writeFile(path.join(opts.runDir, name), body, "utf8");
    } catch {
      /* 中间文件只为排障，写不进去不影响任务 */
    }
  };

  /** 本次运行是否已经不能再调模型。 */
  const stopped = () => {
    if (state.quotaHit) state.stopReason = "疑似额度用尽或限流，余下各项未调用模型";
    else if (state.calls >= opts.maxCalls) state.stopReason = `本次已调用模型 ${opts.maxCalls} 次，达到上限`;
    else if (clock().getTime() > opts.deadline) state.stopReason = "超出本次运行的总时长";
    else return false;
    return true;
  };

  /**
   * 调一次模型并解析 JSON。失败返回 null，原因在 state.lastError。
   * @param {string} name 中间文件名前缀
   * @param {string} prompt
   * @param {"haiku"|"sonnet"} model Claude 用的档位；换成备用模型后用设置里给它选的模型
   * @param {{ json?: boolean, timeoutMs?: number, thinking?: boolean }} [options] json 默认 true；false 时返回原文。
   *   thinking 默认 false（低级任务不思考，省输出 token）；判断类任务传 true。
   */
  const call = async (name, prompt, model, options = {}) => {
    const wantJson = options.json !== false;
    state.lastText = "";
    let tries = 0;
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (stopped()) {
        state.lastError = state.stopReason;
        return null;
      }
      if (state.calls > 0) await sleep(gapMs + Math.floor(Math.random() * gapMs));
      state.calls += 1;
      tries += 1;
      const link = chain[state.engine];
      const useModel = link.engine === "claude" ? model : link.model;
      const res = await runModel({ engine: link.engine, prompt, model: useModel, repoRoot: opts.root, timeoutMs: options.timeoutMs, spawnImpl: opts.spawnImpl, thinking: options.thinking === true });
      await recordAiCall(opts.root, { job: opts.job, engine: link.engine, requested: useModel, model: res.model, ok: res.ok, usage: res.usage, at: clock() }).catch(() => {});
      if (res.usage) for (const key of Object.keys(state.tokens)) state.tokens[key] += res.usage[key] ?? 0;
      await note(`${name}.try${tries}.${link.engine}.txt`, res.ok ? res.text : `ERROR ${res.error}`);
      // 额度、超时、进程出错：还有备用模型就换下一个，这一次也用它重发（不占「输出不是 JSON」的那一次重试）
      if (!res.ok && state.engine < chain.length - 1) {
        const next = chain[state.engine + 1];
        state.switches.push(`${ENGINE_LABELS[link.engine]}${failKind(res)}，改用 ${ENGINE_LABELS[next.engine]} · ${next.model}`);
        state.engine += 1;
        attempt -= 1;
        continue;
      }
      if (res.quota) {
        state.quotaHit = true;
        state.lastError = "疑似额度用尽或限流";
        await setQuotaHold(opts.root, opts.job, clock()).catch(() => {});
        return null;
      }
      if (res.timedOut) {
        state.lastError = "模型调用超时";
        return null;
      }
      if (!res.ok) {
        state.lastError = res.error;
        continue;
      }
      state.lastText = res.text;
      if (!wantJson) return res.text;
      const parsed = parseJsonObject(res.text);
      if (parsed) return parsed;
      state.lastError = "模型输出不是 JSON";
    }
    return null;
  };

  /** 实际在用的模型（写进产物）：还在用 Claude 时是传入的档位，换成备用模型后写成「codex:gpt-…」这样。 */
  const currentModel = (model) => {
    const link = chain[state.engine];
    return link.engine === "claude" ? model : `${link.engine}:${link.model}`;
  };

  return { call, note, state, stopped, currentModel };
}

/** 回执里的 token 摘要；本次换过备用模型的，一并写上。 */
export function tokenSummary(tokens, switches = []) {
  const total = tokens.input + tokens.output + tokens.cache_read + tokens.cache_write;
  return [total ? `用 token ${total.toLocaleString("en-US")}` : "", ...switches].filter(Boolean).join("；");
}
