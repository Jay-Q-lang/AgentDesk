import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { AgentCapability, ModelListResult, ModelOption } from "../types.ts";
import type { AdapterEvent, AdapterRunOptions, CliAdapter } from "./types.ts";
import { buildChildEnv, killProcessTree, resolveLaunchSpec } from "./windowsLaunch.ts";

export const DEFAULT_DOUBAO_BIN = "D:\\work\\openclaw-hub\\tools\\doubao-runtime\\doubao-cli-2.41.1-win-x64\\doubao.exe";
export const DEFAULT_CHAT_SANDBOX = "D:\\work\\openclaw-hub\\data\\hub\\chat-sandbox";
const AUTH_RETRY_RE = /auth_unavailable|无法连接身份验证服务|cli_input_skills_query_failed|所选权限模式不可用/i;
const MODEL_CACHE_OK_MS = 10 * 60_000;
const MODEL_CACHE_FAIL_MS = 15_000;

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const asStr = (v: unknown): string | null => (typeof v === "string" ? v : null);

export function parseDoubaoLine(line: string): AdapterEvent[] {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const obj = asObj(parsed);
  if (!obj) return [];

  const type = asStr(obj.type);
  if (type === "system" && obj.subtype === "init") {
    const out: AdapterEvent[] = [];
    const model = asStr(obj.model);
    const sid = asStr(obj.session_id);
    if (model) out.push({ type: "model", model });
    if (sid) out.push({ type: "session", sessionId: sid });
    return out;
  }
  if (type === "stream_event") {
    const ev = asObj(obj.event);
    if (!ev) return [];
    if (ev.type === "content_block_delta") {
      const delta = asObj(ev.delta);
      if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text) {
        return [{ type: "delta", text: delta.text }];
      }
      if (delta?.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
        return [{ type: "thinking", text: delta.thinking }];
      }
      return [];
    }
    if (ev.type === "content_block_start") {
      const block = asObj(ev.content_block);
      if (block?.type === "tool_use" || block?.type === "server_tool_use") {
        const name = asStr(block.name) || "工具";
        return [{ type: "step", text: `调用工具：${name}` }];
      }
    }
    return [];
  }
  if (type === "result") {
    const resObj = asObj(obj.result);
    const sid = asStr(obj.session_id);
    const errorsArr = Array.isArray(obj.errors)
      ? obj.errors.filter((e): e is string => typeof e === "string" && e.trim().length > 0)
      : [];
    const resultText = asStr(obj.result) ?? asStr(resObj?.content) ?? (errorsArr.length > 0 ? errorsArr.join("；") : null);
    const isError = obj.is_error === true || (typeof obj.subtype === "string" && obj.subtype !== "success");
    const evs: AdapterEvent[] = [];
    if (sid) evs.push({ type: "session", sessionId: sid });
    if (isError) {
      evs.push({ type: "error", message: resultText?.trim() || "豆包执行失败" });
    } else {
      evs.push({ type: "done", finalText: resultText?.trim() ? resultText : null });
    }
    return evs;
  }
  return [];
}

export function parseDoubaoModels(stdout: string): ModelListResult {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith("{")) continue;
    try {
      const obj = JSON.parse(lines[i]) as { type?: string; is_error?: boolean; result?: { models?: unknown } };
      if (obj.type !== "result" || obj.is_error === true) continue;
      const list = obj.result?.models;
      if (!Array.isArray(list)) continue;
      const models: ModelOption[] = [];
      let defaultModel: string | undefined;
      for (const raw of list) {
        const m = asObj(raw);
        if (!m || typeof m.id !== "string" || !m.id) continue;
        const efforts = Array.isArray(m.efforts) ? m.efforts.filter((e): e is string => typeof e === "string" && e.length > 0) : [];
        const defaultEffort = typeof m.default_effort === "string" ? m.default_effort : undefined;
        if (m.is_default === true) defaultModel = m.id;
        models.push({
          id: m.id,
          label: typeof m.name === "string" && m.name ? m.name : m.id,
          ...(efforts.length ? { efforts } : {}),
          ...(defaultEffort ? { defaultEffort } : {}),
        });
      }
      if (models.length > 0) {
        return { models, defaultModel, fetchedAt: new Date().toISOString() };
      }
    } catch {
      /* continue */
    }
  }
  return { models: [], note: "未能解析豆包模型列表（可能遇到连接抖动，可重试）", fetchedAt: new Date().toISOString() };
}

export function buildDoubaoArgs(opts: {
  prompt: string;
  cwd: string;
  capability: AgentCapability;
  model?: string;
  effort?: string;
  resumeSessionId?: string | null;
  sandboxDir: string;
}): string[] {
  // In chat_only mode, isolate cwd to the empty sandboxDir (avoiding --permission-mode ask_always which fails in headless -p mode!)
  const effectiveCwd = opts.capability === "chat_only" ? opts.sandboxDir : opts.cwd;
  const args: string[] = [];
  if (opts.resumeSessionId && /^[A-Za-z0-9._:-]+$/.test(opts.resumeSessionId)) {
    args.push("--resume", opts.resumeSessionId);
  }
  args.push("-p", opts.prompt, "--output-format", "stream-json", "-C", effectiveCwd);
  if (opts.model) args.push("--model", opts.model);
  if (opts.effort) args.push("--effort", opts.effort);
  return args;
}

export interface DoubaoAdapterOptions {
  binPath?: string;
  sandboxDir?: string;
  retryDelaysMs?: number[];
  spawnFn?: typeof spawn;
  sleepFn?: (ms: number) => Promise<void>;
}

export class DoubaoAdapter implements CliAdapter {
  readonly id = "doubao" as const;
  private readonly binPath: string;
  private readonly sandboxDir: string;
  private readonly retryDelaysMs: number[];
  private readonly spawnFn: typeof spawn;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private modelCache: { at: number; ok: boolean; data: ModelListResult } | null = null;

  constructor(opts: DoubaoAdapterOptions = {}) {
    this.binPath = opts.binPath ?? DEFAULT_DOUBAO_BIN;
    this.sandboxDir = opts.sandboxDir ?? DEFAULT_CHAT_SANDBOX;
    this.retryDelaysMs = opts.retryDelaysMs ?? [1500, 3000];
    this.spawnFn = opts.spawnFn ?? spawn;
    this.sleepFn = opts.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async listModels(cwd: string, forceRefresh = false): Promise<ModelListResult> {
    const now = Date.now();
    if (!forceRefresh && this.modelCache) {
      const ttl = this.modelCache.ok ? MODEL_CACHE_OK_MS : MODEL_CACHE_FAIL_MS;
      if (now - this.modelCache.at < ttl) return this.modelCache.data;
    }

    const env = buildChildEnv();
    const { cmd, args } = resolveLaunchSpec(this.binPath, ["model", "list", "--json"]);
    let lastResult: ModelListResult = { models: [], note: "查询豆包模型列表失败", fetchedAt: new Date().toISOString() };

    for (let attempt = 0; attempt <= 2; attempt++) {
      const out = await new Promise<{ stdout: string; stderr: string; code: number }>((resolve) => {
        const child = execFile(cmd, args, { cwd, env, timeout: 25_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
          resolve({
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
            code: err && typeof err.code === "number" ? err.code : err ? 1 : 0,
          });
        });
        child.stdin?.end();
      });

      const parsed = parseDoubaoModels(out.stdout);
      if (parsed.models.length > 0) {
        this.modelCache = { at: Date.now(), ok: true, data: parsed };
        return parsed;
      }
      lastResult = parsed;
      if (AUTH_RETRY_RE.test(out.stderr + out.stdout) && attempt < 2) {
        await this.sleepFn(this.retryDelaysMs[attempt] ?? 1500);
        continue;
      }
      break;
    }

    this.modelCache = { at: Date.now(), ok: false, data: lastResult };
    return lastResult;
  }

  async run(options: AdapterRunOptions): Promise<void> {
    fs.mkdirSync(this.sandboxDir, { recursive: true });
    const env = buildChildEnv();
    const cliArgsBase = {
      prompt: options.prompt,
      cwd: options.cwd,
      capability: options.capability,
      model: options.model,
      effort: options.effort,
      sandboxDir: this.sandboxDir,
    };
    let resumeId: string | null = options.resumeSessionId ?? null;
    const effectiveCwd = options.capability === "chat_only" ? this.sandboxDir : options.cwd;

    let attempt = 0;
    for (;;) {
      attempt += 1;
      if (options.signal.aborted) return;

      const cliArgs = buildDoubaoArgs({ ...cliArgsBase, resumeSessionId: resumeId });
      const launch = this.spawnFn === spawn ? resolveLaunchSpec(this.binPath, cliArgs) : { cmd: this.binPath, args: cliArgs };
      const outcome = await this.runSingleAttempt(launch.cmd, launch.args, effectiveCwd, env, options);
      if (options.signal.aborted) return;

      // If resuming a stale session failed before any output, fall back cleanly once to a fresh session
      if (
        resumeId &&
        outcome.errored &&
        outcome.emittedChars === 0 &&
        !outcome.emittedToolStep &&
        !outcome.sentDone &&
        attempt <= this.retryDelaysMs.length
      ) {
        resumeId = null;
        continue;
      }

      // Critical invariant: ONLY retry on auth_unavailable when ZERO text, thinking, tool side-effects, or done occurred!
      if (
        outcome.authFailed &&
        outcome.emittedChars === 0 &&
        !outcome.emittedThinking &&
        !outcome.emittedToolStep &&
        !outcome.sentDone &&
        attempt <= this.retryDelaysMs.length
      ) {
        const delay = this.retryDelaysMs[attempt - 1];
        options.onEvent({ type: "retrying", attempt, reason: "豆包连接抖动，正在自动重连…" });
        await this.sleepFn(delay);
        continue;
      }

      if (outcome.errored && !outcome.sentError) {
        options.onEvent({ type: "error", message: outcome.errorMessage || "豆包执行异常退出" });
      } else if (!outcome.errored && !outcome.sentDone) {
        options.onEvent({ type: "done", finalText: null });
      }
      return;
    }
  }

  private runSingleAttempt(
    cmd: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    options: AdapterRunOptions
  ): Promise<{
    emittedChars: number;
    emittedThinking: boolean;
    emittedToolStep: boolean;
    authFailed: boolean;
    errored: boolean;
    sentError: boolean;
    sentDone: boolean;
    errorMessage: string;
  }> {
    return new Promise((resolve) => {
      let emittedChars = 0;
      let emittedThinking = false;
      let emittedToolStep = false;
      let sentError = false;
      let sentDone = false;
      let stderrTail = "";
      let resultErrorText = "";
      let lineBuf = "";
      let logStream: fs.WriteStream | null = null;
      if (options.logFile) {
        try {
          fs.mkdirSync(path.dirname(options.logFile), { recursive: true });
          logStream = fs.createWriteStream(options.logFile, { flags: "a" });
          logStream.on("error", () => {
            logStream = null;
          });
        } catch {
          logStream = null;
        }
      }

      let child: ChildProcess;
      try {
        child = this.spawnFn(cmd, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      } catch (err) {
        logStream?.end();
        resolve({
          emittedChars: 0,
          emittedThinking: false,
          emittedToolStep: false,
          authFailed: false,
          errored: true,
          sentError: false,
          sentDone: false,
          errorMessage: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      const onAbort = () => {
        killProcessTree(child);
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
      child.stdin?.end();

      const processLine = (rawLine: string) => {
        logStream?.write(`${rawLine}\n`);
        for (const ev of parseDoubaoLine(rawLine)) {
          if (ev.type === "delta") emittedChars += ev.text.length;
          if (ev.type === "thinking") emittedThinking = true;
          if (ev.type === "step") emittedToolStep = true;
          if (ev.type === "error") {
            resultErrorText = ev.message;
            // Delay emitting error if it's a clean zero-side-effect auth_unavailable that can be retried
            if (emittedChars === 0 && !emittedThinking && !emittedToolStep && AUTH_RETRY_RE.test(ev.message)) {
              continue;
            }
            sentError = true;
          }
          if (ev.type === "done") sentDone = true;
          options.onEvent(ev);
        }
      };

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        lineBuf += chunk;
        let idx: number;
        while ((idx = lineBuf.indexOf("\n")) >= 0) {
          const line = lineBuf.slice(0, idx);
          lineBuf = lineBuf.slice(idx + 1);
          processLine(line);
        }
      });

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        logStream?.write(`[stderr] ${chunk}`);
        stderrTail = (stderrTail + chunk).slice(-1500);
      });

      child.on("error", (err) => {
        options.signal.removeEventListener("abort", onAbort);
        logStream?.end();
        resolve({
          emittedChars,
          emittedThinking,
          emittedToolStep,
          authFailed: false,
          errored: true,
          sentError,
          sentDone,
          errorMessage: err.message,
        });
      });

      child.on("close", (code) => {
        options.signal.removeEventListener("abort", onAbort);
        if (lineBuf.trim()) processLine(lineBuf);
        logStream?.end();
        const combinedErr = `${resultErrorText}\n${stderrTail}`.trim();
        const authFailed = AUTH_RETRY_RE.test(combinedErr);
        const errored = (code !== 0 && code !== null) || Boolean(resultErrorText);
        resolve({
          emittedChars,
          emittedThinking,
          emittedToolStep,
          authFailed,
          errored,
          sentError,
          sentDone,
          errorMessage: resultErrorText || stderrTail.trim().split(/\r?\n/).slice(-1)[0] || `退出码 ${code}`,
        });
      });
    });
  }
}
