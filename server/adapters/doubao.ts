import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { AgentCapability, ModelListResult, ModelOption } from "../types.ts";
import type { AdapterEvent, AdapterRunOptions, CliAdapter, WarmUpOptions } from "./types.ts";
import { buildChildEnv, killProcessTree, resolveLaunchSpec } from "./windowsLaunch.ts";

export const DEFAULT_DOUBAO_BIN = "D:\\work\\openclaw-hub\\tools\\doubao-runtime\\doubao-cli-2.41.1-win-x64\\doubao.exe";
export const DEFAULT_CHAT_SANDBOX = "D:\\work\\openclaw-hub\\data\\hub\\chat-sandbox";
const AUTH_RETRY_RE = /auth_unavailable|无法连接身份验证服务|运行时与共享服务断开连接|cli_input_skills_query_failed|所选权限模式不可用/i;
const MODEL_CACHE_OK_MS = 10 * 60_000;
const MODEL_CACHE_FAIL_MS = 15_000;
const ACP_WARM_IDLE_TTL_MS = 20 * 60_000;
const ACP_HANDSHAKE_TIMEOUT_MS = 25_000;
const ACP_CANCEL_GRACE_MS = 2_000;
const ONE_SHOT_STALL_TIMEOUT_MS = 60_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

export function buildDoubaoAcpArgs(opts: {
  cwd: string;
  capability: AgentCapability;
  model?: string;
  effort?: string;
  sandboxDir: string;
}): string[] {
  const effectiveCwd = opts.capability === "chat_only" ? opts.sandboxDir : opts.cwd;
  // Use "default" (Always Ask) instead of "plan" in chat_only mode:
  // "plan" mode instructs Doubao CLI to write .plans/*.md files and blocks waiting on permission!
  // With "default" + immediate ACP permission rejection + isolated empty sandboxDir, chat_only replies in seconds with zero writes.
  const args = [
    "acp",
    "serve",
    "-C",
    effectiveCwd,
    "--permission-mode",
    opts.capability === "chat_only" ? "default" : "bypass_permissions",
  ];
  if (opts.model) args.push("--model", opts.model);
  if (opts.effort) args.push("--effort", opts.effort);
  return args;
}

export function parseDoubaoAcpUpdate(update: unknown): AdapterEvent[] {
  const u = asObj(update);
  if (!u) return [];
  const kind = asStr(u.sessionUpdate) ?? asStr(u.type);
  if (kind === "agent_message_chunk") {
    const content = asObj(u.content);
    const text = asStr(content?.text);
    return text ? [{ type: "delta", text }] : [];
  }
  if (kind === "agent_thought_chunk") {
    const content = asObj(u.content);
    const text = asStr(content?.text);
    return text ? [{ type: "thinking", text }] : [];
  }
  if (kind === "tool_call") {
    const title = asStr(u.title) ?? asStr(u.name) ?? "工具";
    return [{ type: "step", text: `调用工具：${title}` }];
  }
  return [];
}

interface AcpPendingReq {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface AcpTurnSink {
  onEvent: (ev: AdapterEvent) => void;
  emittedChars: number;
  emittedThinking: boolean;
  emittedToolStep: boolean;
  logStream: fs.WriteStream | null;
}

interface AcpWarmSession {
  key: string;
  child: ChildProcess;
  sessionId: string | null;
  readyPromise: Promise<void>;
  alive: boolean;
  busy: boolean;
  seq: number;
  lineBuf: string;
  stderrTail: string;
  pending: Map<number, AcpPendingReq>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  activeSink: AcpTurnSink | null;
  sendReq: (method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
  sendNotify: (method: string, params: Record<string, unknown>) => void;
  close: (reason?: string) => void;
}

export interface DoubaoAdapterOptions {
  binPath?: string;
  sandboxDir?: string;
  retryDelaysMs?: number[];
  acpCancelGraceMs?: number;
  oneShotStallTimeoutMs?: number;
  spawnFn?: typeof spawn;
  sleepFn?: (ms: number) => Promise<void>;
}

export class DoubaoAdapter implements CliAdapter {
  readonly id = "doubao" as const;
  private readonly binPath: string;
  private readonly sandboxDir: string;
  private readonly retryDelaysMs: number[];
  private readonly acpCancelGraceMs: number;
  private readonly oneShotStallTimeoutMs: number;
  private readonly spawnFn: typeof spawn;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private modelCache: { at: number; ok: boolean; data: ModelListResult } | null = null;
  private readonly acpPool = new Map<string, AcpWarmSession>();

  constructor(opts: DoubaoAdapterOptions = {}) {
    this.binPath = opts.binPath ?? DEFAULT_DOUBAO_BIN;
    this.sandboxDir = opts.sandboxDir ?? DEFAULT_CHAT_SANDBOX;
    this.retryDelaysMs = opts.retryDelaysMs ?? [1500, 3000];
    this.acpCancelGraceMs = opts.acpCancelGraceMs ?? ACP_CANCEL_GRACE_MS;
    this.oneShotStallTimeoutMs = opts.oneShotStallTimeoutMs ?? ONE_SHOT_STALL_TIMEOUT_MS;
    this.spawnFn = opts.spawnFn ?? spawn;
    this.sleepFn = opts.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private acpPoolKey(opts: {
    sessionKey: string;
    capability: AgentCapability;
    cwd?: string;
    model?: string;
    effort?: string;
  }): string {
    const normCwd = opts.capability === "chat_only" ? "" : (opts.cwd ? path.resolve(opts.cwd).toLowerCase() : "");
    return `${opts.sessionKey}:${opts.capability}:${opts.model || "default"}:${opts.effort || "default"}:${normCwd}`;
  }

  hasWarmSession(prefix: string): boolean {
    const match = prefix.endsWith(":") ? prefix : `${prefix}:`;
    for (const [key, sess] of this.acpPool) {
      if (sess.alive && (key.startsWith(match) || key === prefix)) return true;
    }
    return false;
  }

  closeByPrefix(prefix: string): void {
    const match = prefix.endsWith(":") ? prefix : `${prefix}:`;
    for (const [key, sess] of [...this.acpPool.entries()]) {
      if (key.startsWith(match) || key === prefix) {
        this.acpPool.delete(key);
        sess.close("会话目录或配置已变更");
      }
    }
  }

  closeAll(): void {
    for (const sess of [...this.acpPool.values()]) {
      sess.close("服务关闭");
    }
    this.acpPool.clear();
  }

  async warmUp(options: WarmUpOptions): Promise<void> {
    fs.mkdirSync(this.sandboxDir, { recursive: true });
    const key = this.acpPoolKey(options);
    const existing = this.acpPool.get(key);
    if (existing && existing.alive) {
      await existing.readyPromise;
      return;
    }
    const sess = this.spawnAcpSession(key, {
      cwd: options.cwd,
      capability: options.capability,
      model: options.model,
      effort: options.effort,
    });
    await sess.readyPromise;
  }

  private spawnAcpSession(
    key: string,
    opts: { cwd: string; capability: AgentCapability; model?: string; effort?: string }
  ): AcpWarmSession {
    const env = buildChildEnv();
    const cliArgs = buildDoubaoAcpArgs({
      cwd: opts.cwd,
      capability: opts.capability,
      model: opts.model,
      effort: opts.effort,
      sandboxDir: this.sandboxDir,
    });
    const launch = this.spawnFn === spawn ? resolveLaunchSpec(this.binPath, cliArgs) : { cmd: this.binPath, args: cliArgs };
    const effectiveCwd = opts.capability === "chat_only" ? this.sandboxDir : opts.cwd;
    const child = this.spawnFn(launch.cmd, launch.args, {
      cwd: effectiveCwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const sess: AcpWarmSession = {
      key,
      child,
      sessionId: null,
      readyPromise: Promise.resolve(),
      alive: true,
      busy: false,
      seq: 1,
      lineBuf: "",
      stderrTail: "",
      pending: new Map(),
      idleTimer: null,
      activeSink: null,
      sendReq: (method, params, timeoutMs) => {
        if (!sess.alive) return Promise.reject(new Error("豆包 ACP 常驻进程已退出"));
        const id = sess.seq++;
        return new Promise((resolve, reject) => {
          const timer = timeoutMs
            ? setTimeout(() => {
                sess.pending.delete(id);
                reject(new Error(`豆包 ACP ${method} 超时`));
              }, timeoutMs)
            : null;
          timer?.unref?.();
          sess.pending.set(id, { resolve, reject, timer });
          try {
            child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
          } catch (err) {
            if (timer) clearTimeout(timer);
            sess.pending.delete(id);
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      },
      sendNotify: (method, params) => {
        if (!sess.alive) return;
        try {
          child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
        } catch {
          /* ignore */
        }
      },
      close: (reason) => {
        if (!sess.alive) return;
        sess.alive = false;
        if (sess.idleTimer) {
          clearTimeout(sess.idleTimer);
          sess.idleTimer = null;
        }
        if (this.acpPool.get(key) === sess) {
          this.acpPool.delete(key);
        }
        const err = new Error(reason || "豆包 ACP 会话已关闭");
        for (const [id, p] of sess.pending) {
          if (p.timer) clearTimeout(p.timer);
          sess.pending.delete(id);
          p.reject(err);
        }
        try {
          sess.activeSink?.logStream?.end();
        } catch {
          /* ignore */
        }
        sess.activeSink = null;
        sess.busy = false;
        killProcessTree(child);
      },
    };

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      sess.activeSink?.logStream?.write(`${trimmed}\n`);
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      const obj = asObj(parsed);
      if (!obj) return;

      if (typeof obj.id === "number" && sess.pending.has(obj.id)) {
        const p = sess.pending.get(obj.id)!;
        sess.pending.delete(obj.id);
        if (p.timer) clearTimeout(p.timer);
        const errObj = asObj(obj.error);
        if (errObj) {
          p.reject(new Error(asStr(errObj.message) || JSON.stringify(errObj)));
        } else {
          p.resolve(obj.result);
        }
        return;
      }

      // Immediately answer ACP server->client permission requests so Doubao NEVER hangs 300s waiting for approval!
      if (obj.method === "session/request_permission" && (typeof obj.id === "number" || typeof obj.id === "string")) {
        const params = asObj(obj.params);
        const optionsArr = Array.isArray(params?.options) ? params.options : [];
        const wantReject = opts.capability === "chat_only";
        let chosenOptionId: string | null = null;
        for (const rawOpt of optionsArr) {
          const o = asObj(rawOpt);
          const optId = asStr(o?.optionId);
          const kind = asStr(o?.kind) ?? "";
          if (!optId) continue;
          if (wantReject && (kind.startsWith("reject") || optId.includes("reject"))) {
            chosenOptionId = optId;
            break;
          }
          if (!wantReject && (kind.startsWith("allow") || optId.includes("allow"))) {
            chosenOptionId = optId;
            break;
          }
        }
        const reply = {
          jsonrpc: "2.0",
          id: obj.id,
          result: {
            outcome: chosenOptionId
              ? { outcome: "selected", optionId: chosenOptionId }
              : { outcome: "cancelled" },
          },
        };
        try {
          child.stdin?.write(`${JSON.stringify(reply)}\n`);
        } catch {
          /* ignore */
        }
        return;
      }

      if (obj.method === "session/update") {
        const sink = sess.activeSink;
        if (!sink) return;
        const params = asObj(obj.params);
        for (const ev of parseDoubaoAcpUpdate(params?.update)) {
          if (ev.type === "delta") sink.emittedChars += ev.text.length;
          if (ev.type === "thinking") sink.emittedThinking = true;
          if (ev.type === "step") sink.emittedToolStep = true;
          sink.onEvent(ev);
        }
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      sess.lineBuf += chunk;
      const lines = sess.lineBuf.split(/\r?\n/);
      sess.lineBuf = lines.pop() ?? "";
      for (const l of lines) handleLine(l);
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      sess.stderrTail = (sess.stderrTail + chunk).slice(-1200);
      sess.activeSink?.logStream?.write(`[stderr] ${chunk}`);
    });

    child.on("error", (err) => sess.close(`豆包 ACP 启动失败：${err.message}`));
    child.on("close", (code) => {
      if (sess.lineBuf.trim()) handleLine(sess.lineBuf);
      sess.lineBuf = "";
      sess.close(
        code !== 0 && code !== null
          ? `豆包 ACP 异常退出 (${code})${sess.stderrTail.trim() ? `: ${sess.stderrTail.trim().slice(-200)}` : ""}`
          : "豆包 ACP 进程已退出"
      );
    });

    const resetIdle = () => {
      if (sess.idleTimer) clearTimeout(sess.idleTimer);
      sess.idleTimer = setTimeout(() => sess.close("空闲超时释放"), ACP_WARM_IDLE_TTL_MS);
      sess.idleTimer.unref?.();
    };

    this.acpPool.set(key, sess);
    sess.readyPromise = (async () => {
      try {
        await sess.sendReq(
          "initialize",
          {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: "openclaw-hub", version: "2.0.0" },
          },
          ACP_HANDSHAKE_TIMEOUT_MS
        );
        const created = asObj(
          await sess.sendReq("session/new", { cwd: effectiveCwd, mcpServers: [] }, ACP_HANDSHAKE_TIMEOUT_MS)
        );
        const sid = asStr(created?.sessionId);
        if (!sid) throw new Error("豆包 ACP 未返回 sessionId");
        sess.sessionId = sid;
        resetIdle();
      } catch (err) {
        sess.close(err instanceof Error ? err.message : String(err));
        throw err;
      }
    })();

    return sess;
  }

  private async runOnAcpWarm(
    sess: AcpWarmSession,
    options: AdapterRunOptions
  ): Promise<{ ok: boolean; emittedAny: boolean; errorMessage?: string }> {
    if (options.signal.aborted) return { ok: true, emittedAny: false };
    if (sess.idleTimer) {
      clearTimeout(sess.idleTimer);
      sess.idleTimer = null;
    }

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

    const sink: AcpTurnSink = {
      onEvent: (ev) => {
        if (options.signal.aborted) return;
        options.onEvent(ev);
      },
      emittedChars: 0,
      emittedThinking: false,
      emittedToolStep: false,
      logStream,
    };

    let cancelFallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = () => {
      if (sess.alive && sess.sessionId) {
        // Prefer graceful ACP session/cancel so the warm process stays alive (~4ms settle)
        // without tearing down Doubao's shared Windows runtime helper!
        sess.sendNotify("session/cancel", { sessionId: sess.sessionId });
        cancelFallbackTimer = setTimeout(() => {
          cancelFallbackTimer = null;
          sess.close("用户中断超时");
        }, this.acpCancelGraceMs);
        cancelFallbackTimer.unref?.();
      } else {
        sess.close("用户中断");
      }
    };
    options.signal.addEventListener("abort", onAbort, { once: true });

    sess.busy = true;
    sess.activeSink = sink;

    try {
      await sess.readyPromise;
      if (options.signal.aborted) return { ok: true, emittedAny: false };
      if (!sess.sessionId) throw new Error("豆包 ACP 会话未就绪");
      if (options.model) options.onEvent({ type: "model", model: options.model });
      options.onEvent({ type: "session", sessionId: sess.sessionId });

      await sess.sendReq("session/prompt", {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: options.prompt }],
      });

      if (!options.signal.aborted) {
        options.onEvent({ type: "done", finalText: null });
      }
      if (sess.alive) {
        sess.idleTimer = setTimeout(() => sess.close("空闲超时释放"), ACP_WARM_IDLE_TTL_MS);
        sess.idleTimer.unref?.();
      }
      return { ok: true, emittedAny: sink.emittedChars > 0 || sink.emittedThinking || sink.emittedToolStep };
    } catch (err) {
      const emittedAny = sink.emittedChars > 0 || sink.emittedThinking || sink.emittedToolStep;
      if (options.signal.aborted) {
        return { ok: true, emittedAny };
      }
      const msg = err instanceof Error ? err.message : String(err);
      sess.close(msg);
      return { ok: false, emittedAny, errorMessage: msg };
    } finally {
      if (cancelFallbackTimer) {
        clearTimeout(cancelFallbackTimer);
        cancelFallbackTimer = null;
      }
      options.signal.removeEventListener("abort", onAbort);
      if (sess.activeSink === sink) sess.activeSink = null;
      sess.busy = false;
      try {
        logStream?.end();
      } catch {
        /* ignore */
      }
    }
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

    // Use persistent Doubao ACP v1 warm pool when caller supplies a sessionKey!
    if (options.sessionKey) {
      const key = this.acpPoolKey({
        sessionKey: options.sessionKey,
        capability: options.capability,
        cwd: options.cwd,
        model: options.model,
        effort: options.effort,
      });
      for (let acpAttempt = 0; acpAttempt < 2; acpAttempt++) {
        if (options.signal.aborted) return;
        const existing = this.acpPool.get(key);
        let sess: AcpWarmSession | null = null;
        if (existing && existing.alive && !existing.busy) {
          sess = existing;
        } else if (!existing || (!existing.alive && !existing.busy)) {
          sess = this.spawnAcpSession(key, {
            cwd: options.cwd,
            capability: options.capability,
            model: options.model,
            effort: options.effort,
          });
        }
        if (!sess) break;
        const res = await this.runOnAcpWarm(sess, options);
        if (options.signal.aborted || res.ok) return;
        if (res.emittedAny) {
          options.onEvent({ type: "error", message: res.errorMessage || "豆包常驻会话中断" });
          return;
        }
        // Retry ACP once on transient shared-runtime disconnect / auth_unavailable before one-shot fallback
        if (acpAttempt === 0 && (!res.errorMessage || AUTH_RETRY_RE.test(res.errorMessage))) {
          await this.sleepFn(this.retryDelaysMs[0] ?? 1000);
          continue;
        }
        break;
      }
    }

    const env = buildChildEnv();
    const cliArgsBase = {
      prompt: options.prompt,
      cwd: options.cwd,
      capability: options.capability,
      model: options.model,
      effort: options.effort,
      sandboxDir: this.sandboxDir,
    };
    // ACP uses UUID sessionIds which one-shot `doubao -p --resume` rejects (`invalid_arguments`).
    let resumeId: string | null =
      options.resumeSessionId && !UUID_RE.test(options.resumeSessionId) ? options.resumeSessionId : null;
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

      let stalled = false;
      let stallTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
        if (emittedChars === 0 && !emittedThinking && !emittedToolStep && !sentDone && !sentError) {
          stalled = true;
          resultErrorText = "豆包命令行启动超时（可能正在等待运行时更新），已自动中止";
          killProcessTree(child);
        }
      }, this.oneShotStallTimeoutMs);
      stallTimer.unref?.();
      const clearStallTimer = () => {
        if (stallTimer) {
          clearTimeout(stallTimer);
          stallTimer = null;
        }
      };

      const onAbort = () => {
        clearStallTimer();
        killProcessTree(child);
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
      child.stdin?.end();

      const processLine = (rawLine: string) => {
        logStream?.write(`${rawLine}\n`);
        for (const ev of parseDoubaoLine(rawLine)) {
          if (ev.type === "delta") {
            emittedChars += ev.text.length;
            clearStallTimer();
          }
          if (ev.type === "thinking") {
            emittedThinking = true;
            clearStallTimer();
          }
          if (ev.type === "step") {
            emittedToolStep = true;
            clearStallTimer();
          }
          if (ev.type === "error") {
            clearStallTimer();
            resultErrorText = ev.message;
            // Delay emitting error if it's a clean zero-side-effect auth_unavailable that can be retried
            if (emittedChars === 0 && !emittedThinking && !emittedToolStep && AUTH_RETRY_RE.test(ev.message)) {
              continue;
            }
            sentError = true;
          }
          if (ev.type === "done") {
            clearStallTimer();
            sentDone = true;
          }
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
        clearStallTimer();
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
        clearStallTimer();
        options.signal.removeEventListener("abort", onAbort);
        if (lineBuf.trim()) processLine(lineBuf);
        logStream?.end();
        const combinedErr = `${resultErrorText}\n${stderrTail}`.trim();
        const authFailed = stalled || AUTH_RETRY_RE.test(combinedErr);
        const errored = stalled || (code !== 0 && code !== null) || Boolean(resultErrorText);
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
