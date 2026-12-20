import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export async function tempRoot() {
  return fs.mkdtemp(path.join(os.tmpdir(), "infans-test-"));
}

export async function writeFile(root, rel, text) {
  const file = path.join(root, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, "utf8");
  return file;
}

/** 假的 claude 子进程：按顺序返回给定文本（或错误）。记录收到的 prompt。 */
export function fakeClaude(replies) {
  const calls = [];
  const spawnImpl = async (spec) => {
    calls.push(spec);
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (reply && typeof reply === "object" && "raw" in reply) return { stdout: reply.raw, stderr: reply.stderr ?? "", exitCode: reply.exitCode ?? 0, timedOut: Boolean(reply.timedOut) };
    const result = typeof reply === "string" ? reply : JSON.stringify(reply);
    return {
      stdout: JSON.stringify({ type: "result", is_error: false, result, usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: { "claude-haiku-4-5": {} } }),
      stderr: "",
      exitCode: 0,
      timedOut: false,
    };
  };
  return { spawnImpl, calls };
}

/** 假的 fetch：按 URL 返回 HTML。 */
export function fakeFetch(pages) {
  return async (url) => {
    const html = pages[url];
    if (html == null) return new Response("not found", { status: 404 });
    return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
  };
}

/** 子进程参数 → 哪一家（Codex 带 exec，agy 带 --agent，其余为 Claude）。 */
export function engineOf(args) {
  if (args.includes("exec") && args.includes("--ephemeral")) return "codex";
  if (args.includes("--agent")) return "gemini";
  return "claude";
}

/** Codex 成功时的 JSONL 输出。 */
export function codexStdout(text, usage = { input_tokens: 300, cached_input_tokens: 100, output_tokens: 30 }) {
  return [
    JSON.stringify({ type: "thread.started", thread_id: "t1" }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }),
    JSON.stringify({ type: "turn.completed", usage }),
  ].join("\n");
}

/** agy 成功时的 JSON 输出。 */
export function agyStdout(text, usage = { input_tokens: 200, output_tokens: 40, thinking_tokens: 10, cache_read_tokens: 50 }) {
  return JSON.stringify({ conversation_id: "c1", status: "SUCCESS", response: text, usage });
}

/**
 * 假的三家子进程：replies 按家给，每家按顺序返回（用完重复最后一项）。
 * 一项可以是字符串（成功的回答）或 { raw, stderr, exitCode, timedOut }。记录每次调用与它是哪一家。
 */
export function fakeEngines(replies) {
  const calls = [];
  const counts = { claude: 0, codex: 0, gemini: 0 };
  const spawnImpl = async (spec) => {
    const engine = engineOf(spec.args);
    calls.push({ ...spec, engine });
    const list = replies[engine] ?? ["{}"];
    const reply = list[Math.min(counts[engine], list.length - 1)];
    counts[engine] += 1;
    if (reply && typeof reply === "object") return { stdout: reply.raw ?? "", stderr: reply.stderr ?? "", exitCode: reply.exitCode ?? 0, timedOut: Boolean(reply.timedOut) };
    const stdout = engine === "codex" ? codexStdout(reply) : engine === "gemini" ? agyStdout(reply)
      : JSON.stringify({ type: "result", is_error: false, result: reply, usage: { input_tokens: 100, output_tokens: 20 }, modelUsage: { "claude-haiku-5-5": {} } });
    return { stdout, stderr: "", exitCode: 0, timedOut: false };
  };
  return { spawnImpl, calls };
}
