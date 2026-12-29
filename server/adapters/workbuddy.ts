import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { AgentCapability, ModelListResult, ModelOption } from "../types.ts";
import type { AdapterEvent, AdapterRunOptions, CliAdapter, WarmUpOptions } from "./types.ts";
import { buildChildEnv, killProcessTree, resolveLaunchSpec } from "./windowsLaunch.ts";

export const DEFAULT_WORKBUDDY_BIN = "D:\\work\\openclaw-hub\\tools\\npm-global\\codebuddy.cmd";
export const DEFAULT_CHAT_SANDBOX = "D:\\work\\openclaw-hub\\data\\hub\\chat-sandbox";
const MODEL_CACHE_OK_MS = 10 * 60_000;
const MODEL_CACHE_FAIL_MS = 15_000;
const WARM_IDLE_TTL_MS = 15 * 60_000;

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const asStr = (v: unknown): string | null => (typeof v === "string" ? v : null);
const asNum = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Strip leaked raw `<tool_calls:...>` / `<tool_call:...>` XML blocks emitted occasionally when tools are disabled. */
export function stripLeakedToolCalls(text: string): string {
  return text
    .replace(/<tool_calls:[^>]*>[\s\S]*?<\/tool_calls:[^>]*>/gi, "")
    .replace(/<tool_calls:[^>]*>[\s\S]*$/gi, "")
    .replace(/<tool_call:[^>]*>[\s\S]*?<\/tool_call:[^>]*>/gi, "")
    .replace(/<tool_call:[^>]*>[\s\S]*$/gi, "")
    .replace(/<\/?(?:tool_calls|tool_call|arg_key|arg_value):[^>]*>/gi, "")
    .trim();
}

/** Stateful streaming filter that suppresses raw `<tool_calls:...>` blocks as chunks arrive. */
export function createToolCallStreamFilter() {
  let pending = "";
  let inBlockedTag = false;
  let closeTagRe: RegExp | null = null;

  return {
    push(chunk: string): string {
      if (!chunk) return "";
      let buf = pending + chunk;
      pending = "";
      let out = "";

      while (buf.length > 0) {
        if (inBlockedTag) {
          const endMatch = closeTagRe?.exec(buf);
          if (endMatch) {
            buf = buf.slice(endMatch.index + endMatch[0].length);
            inBlockedTag = false;
            closeTagRe = null;
          } else {
            pending = buf.slice(-40);
            buf = "";
          }
          continue;
        }

        const startMatch = /<tool_calls?:[^>]*>/i.exec(buf);
        if (startMatch) {
          out += buf.slice(0, startMatch.index);
          const tagName = startMatch[0].toLowerCase().startsWith("<tool_calls:") ? "tool_calls" : "tool_call";
          inBlockedTag = true;
          closeTagRe = new RegExp(`</${tagName}:[^>]*>`, "i");
          buf = buf.slice(startMatch.index + startMatch[0].length);
          continue;
        }

        const lastLt = buf.lastIndexOf("<");
        if (lastLt >= 0) {
          const tail = buf.slice(lastLt);
          if (
            tail.length < 28 &&
            (/^<tool_calls?(:[^>]*)?$/i.test(tail) || "<tool_calls:".startsWith(tail.toLowerCase()))
          ) {
            out += buf.slice(0, lastLt);
            pending = tail;
            buf = "";
            continue;
          }
        }

        out += buf;
        buf = "";
      }
      return out;
    },
    flush(): string {
      const rem = inBlockedTag ? "" : stripLeakedToolCalls(pending);
      pending = "";
      inBlockedTag = false;
      closeTagRe = null;
      return rem;
    },
  };
}

export function parseWorkbuddyLine(line: string, opts: { hasStreamedDelta?: boolean; hasStreamedThinking?: boolean } = {}): AdapterEvent[] {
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

  // Real-time token streaming via --include-partial-messages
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
      if (block?.type === "tool_use") {
        const name = asStr(block.name) || "工具";
        return [{ type: "step", text: `调用工具：${name}` }];
      }
    }
    return [];
  }

  if (type === "assistant") {
    const message = asObj(obj.message);
    const out: AdapterEvent[] = [];
    const model = asStr(message?.model);
    if (model) out.push({ type: "model", model });
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const raw of content) {
      const b = asObj(raw);
      if (!b) continue;
      if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking && !opts.hasStreamedThinking) {
        out.push({ type: "thinking", text: b.thinking });
      } else if (b.type === "text" && typeof b.text === "string" && b.text && !opts.hasStreamedDelta) {
        const cleanText = stripLeakedToolCalls(b.text);
        if (cleanText) out.push({ type: "delta", text: cleanText });
      } else if (b.type === "tool_use") {
        const name = asStr(b.name) || "工具";
        out.push({ type: "step", text: `调用工具：${name}` });
      }
    }
    return out;
  }

  if (type === "result") {
    const out: AdapterEvent[] = [];
    const sid = asStr(obj.session_id);
    if (sid) out.push({ type: "session", sessionId: sid });
    const usage = asObj(obj.usage);
    if (usage) {
      const inputTokens =
        (asNum(usage.input_tokens) ?? 0) +
        (asNum(usage.cache_creation_input_tokens) ?? 0) +
        (asNum(usage.cache_read_input_tokens) ?? 0);
      const outputTokens = asNum(usage.output_tokens);
      const cachedInputTokens = asNum(usage.cache_read_input_tokens);
      const costUsd = asNum(obj.total_cost_usd);
      out.push({
        type: "usage",
        usage: {
          inputTokens: inputTokens > 0 ? inputTokens : undefined,
          outputTokens,
          cachedInputTokens,
          costUsd,
        },
      });
    }
    const resultText = asStr(obj.result);
    const isError = obj.is_error === true || (typeof obj.subtype === "string" && obj.subtype !== "success");
    const errors = Array.isArray(obj.errors) ? obj.errors.filter((e): e is string => typeof e === "string") : [];
    if (isError) {
      out.push({ type: "error", message: resultText?.trim() || errors.join("\n") || "WorkBuddy 执行失败" });
    } else {
      const cleaned = resultText ? stripLeakedToolCalls(resultText) : "";
      out.push({ type: "done", finalText: cleaned || null });
    }
    return out;
  }

  return [];
}

export function parseWorkbuddyModels(helpOutput: string): ModelListResult {
  const clean = helpOutput.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
  const m = /--model <model>[\s\S]*?Currently supported:\s*\(([^)]+)\)/i.exec(clean);
  const models: ModelOption[] = [];
  if (m) {
    const efforts = ["minimal", "low", "medium", "high", "xhigh", "max"];
    for (const raw of m[1].split(",")) {
      const id = raw.trim();
      if (!id || !/^[A-Za-z0-9._:-]+$/.test(id) || models.some((x) => x.id === id)) continue;
      const free = /free/i.test(id);
      models.push({
        id,
        label: free ? `${id} (免费)` : id,
        efforts,
        ...(free ? { free: true } : {}),
      });
    }
  }
  return models.length > 0
    ? { models, fetchedAt: new Date().toISOString() }
    : { models: [], note: "未能从 WorkBuddy 帮助信息中解析模型列表", fetchedAt: new Date().toISOString() };
}

export function buildWorkbuddyArgs(opts: {
  prompt: string;
  cwd: string;
  capability: AgentCapability;
  model?: string;
  effort?: string;
  uploadDir?: string;
  warmStreamJson?: boolean;
}): string[] {
  const args = opts.warmStreamJson
    ? ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--include-partial-messages"]
    : ["-p", opts.prompt, "--output-format", "stream-json", "--include-partial-messages"];
  if (opts.model) args.push("--model", opts.model);
  if (opts.effort) args.push("--effort", opts.effort);

  if (opts.capability === "work_chat") {
    args.push("-y");
    const dirs = [opts.cwd];
    if (opts.uploadDir && opts.uploadDir !== opts.cwd) dirs.push(opts.uploadDir);
    args.push("--add-dir", ...dirs);
  } else {
    // Pure chat mode: physically disable write/exec tools at CLI level & skip slow MCP loads
    if (opts.uploadDir) {
      args.push("--tools", "Read", "--permission-mode", "plan", "--add-dir", opts.uploadDir, "--strict-mcp-config");
    } else {
      args.push("--tools", "", "--strict-mcp-config");
    }
  }
  return args;
}

interface WarmTurn {
  options: AdapterRunOptions;
  hasStreamedDelta: boolean;
  hasStreamedThinking: boolean;
  accRaw: string;
  streamFilter: ReturnType<typeof createToolCallStreamFilter>;
  resolve: () => void;
  onAbort: () => void;
}

interface WarmProcess {
  key: string;
  child: ChildProcess;
  lineBuf: string;
  stderrTail: string;
  logStream: fs.WriteStream | null;
  busy: boolean;
  alive: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  currentTurn: WarmTurn | null;
  close: (reason?: string) => void;
}

export class WorkbuddyAdapter implements CliAdapter {
  readonly id = "workbuddy" as const;
  private readonly binPath: string;
  private readonly sandboxDir: string;
  private modelCache: { at: number; ok: boolean; data: ModelListResult } | null = null;
  private readonly warmPool = new Map<string, WarmProcess>();

  constructor(binPath: string = DEFAULT_WORKBUDDY_BIN, sandboxDir: string = DEFAULT_CHAT_SANDBOX) {
    this.binPath = binPath;
    this.sandboxDir = sandboxDir;
  }

  /** Report whether a warm persistent process is currently alive for a given conversation prefix. */
  hasWarmSession(prefix: string): boolean {
    const match = prefix.endsWith(":") ? prefix : `${prefix}:`;
    for (const [key, wp] of this.warmPool) {
      if (wp.alive && (key.startsWith(match) || key === prefix)) return true;
    }
    return false;
  }

  closeByPrefix(prefix: string): void {
    const match = prefix.endsWith(":") ? prefix : `${prefix}:`;
    for (const [key, wp] of [...this.warmPool.entries()]) {
      if (key.startsWith(match) || key === prefix) {
        this.warmPool.delete(key);
        wp.close("会话目录或配置已变更");
      }
    }
  }

  private buildPoolKey(opts: {
    sessionKey: string;
    capability: AgentCapability;
    cwd?: string;
    model?: string;
    effort?: string;
    uploadDir?: string;
  }): string {
    const normCwd = opts.capability === "chat_only" ? "" : (opts.cwd ? path.resolve(opts.cwd).toLowerCase() : "");
    return `${opts.sessionKey}:${opts.capability}:${opts.model || "default"}:${opts.effort || "default"}:${normCwd}:${opts.uploadDir || ""}`;
  }

  async warmUp(options: WarmUpOptions): Promise<void> {
    fs.mkdirSync(this.sandboxDir, { recursive: true });
    const poolKey = this.buildPoolKey(options);
    const existing = this.warmPool.get(poolKey);
    if (existing && existing.alive) return;
    const wp = this.spawnWarmProcess(poolKey, {
      prompt: "",
      cwd: options.cwd,
      capability: options.capability,
      model: options.model,
      effort: options.effort,
      sessionKey: options.sessionKey,
      signal: new AbortController().signal,
      onEvent: () => {},
    });
    // Keep alive for normal idle TTL right after prewarm
    wp.idleTimer = setTimeout(() => wp.close(), WARM_IDLE_TTL_MS);
    wp.idleTimer.unref?.();
  }

  closeAll(): void {
    for (const wp of [...this.warmPool.values()]) {
      wp.close("服务关闭");
    }
    this.warmPool.clear();
  }

  async listModels(cwd: string, forceRefresh = false): Promise<ModelListResult> {
    const now = Date.now();
    if (!forceRefresh && this.modelCache) {
      const ttl = this.modelCache.ok ? MODEL_CACHE_OK_MS : MODEL_CACHE_FAIL_MS;
      if (now - this.modelCache.at < ttl) return this.modelCache.data;
    }

    const env = buildChildEnv();
    const { cmd, args } = resolveLaunchSpec(this.binPath, ["--help"]);
    const out = await new Promise<string>((resolve) => {
      const child = execFile(cmd, args, { cwd, env, timeout: 15_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (_err, stdout) => {
        resolve(String(stdout ?? ""));
      });
      child.stdin?.end();
    });

    const parsed = parseWorkbuddyModels(out);
    this.modelCache = { at: Date.now(), ok: parsed.models.length > 0, data: parsed };
    return parsed;
  }

  async run(options: AdapterRunOptions): Promise<void> {
    fs.mkdirSync(this.sandboxDir, { recursive: true });
    // Use persistent warm stream-json process when caller supplies a sessionKey!
    if (options.sessionKey) {
      const poolKey = this.buildPoolKey({ ...options, sessionKey: options.sessionKey });
      const existing = this.warmPool.get(poolKey);
      if (existing && existing.alive && !existing.busy) {
        return this.runOnWarmProcess(existing, options);
      }
      if (!existing || (!existing.alive && !existing.busy)) {
        const wp = this.spawnWarmProcess(poolKey, options);
        return this.runOnWarmProcess(wp, options);
      }
    }
    return this.runOneShot(options);
  }

  private spawnWarmProcess(key: string, options: AdapterRunOptions): WarmProcess {
    const env = buildChildEnv();
    const cliArgs = buildWorkbuddyArgs({
      prompt: "",
      cwd: options.cwd,
      capability: options.capability,
      model: options.model,
      effort: options.effort,
      uploadDir: options.uploadDir,
      warmStreamJson: true,
    });
    const { cmd, args } = resolveLaunchSpec(this.binPath, cliArgs);
    const effectiveCwd = options.capability === "chat_only" ? this.sandboxDir : options.cwd;
    const child = spawn(cmd, args, {
      cwd: effectiveCwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const wp: WarmProcess = {
      key,
      child,
      lineBuf: "",
      stderrTail: "",
      logStream: null,
      busy: false,
      alive: true,
      idleTimer: null,
      currentTurn: null,
      close: (reason) => {
        if (!wp.alive) return;
        wp.alive = false;
        if (wp.idleTimer) {
          clearTimeout(wp.idleTimer);
          wp.idleTimer = null;
        }
        if (this.warmPool.get(key) === wp) {
          this.warmPool.delete(key);
        }
        const turn = wp.currentTurn;
        wp.currentTurn = null;
        wp.busy = false;
        killProcessTree(child);
        if (turn) {
          turn.options.signal.removeEventListener("abort", turn.onAbort);
          if (!turn.options.signal.aborted && reason) {
            turn.options.onEvent({ type: "error", message: reason });
          }
          turn.resolve();
        }
        try {
          wp.logStream?.end();
        } catch {
          /* ignore */
        }
      },
    };

    const handleLine = (line: string) => {
      const turn = wp.currentTurn;
      if (!turn) return;
      try {
        wp.logStream?.write(line + "\n");
      } catch {
        /* ignore */
      }
      const events = parseWorkbuddyLine(line, {
        hasStreamedDelta: turn.hasStreamedDelta,
        hasStreamedThinking: turn.hasStreamedThinking,
      });
      for (const ev of events) {
        if (ev.type === "delta") {
          turn.hasStreamedDelta = true;
          turn.accRaw += ev.text;
          const safeDelta = turn.streamFilter.push(ev.text);
          if (safeDelta) turn.options.onEvent({ type: "delta", text: safeDelta });
          continue;
        }
        if (ev.type === "thinking") turn.hasStreamedThinking = true;
        if (ev.type === "done") {
          const rem = turn.streamFilter.flush();
          if (rem) turn.options.onEvent({ type: "delta", text: rem });
          const finalClean =
            typeof ev.finalText === "string" ? stripLeakedToolCalls(ev.finalText) : stripLeakedToolCalls(turn.accRaw);
          wp.currentTurn = null;
          wp.busy = false;
          turn.options.signal.removeEventListener("abort", turn.onAbort);
          wp.idleTimer = setTimeout(() => wp.close(), WARM_IDLE_TTL_MS);
          wp.idleTimer.unref?.();
          turn.options.onEvent({
            type: "done",
            finalText: finalClean || (/<tool_calls?:/i.test(turn.accRaw) ? "（已完成只读审阅，当前无需修改文件。）" : null),
          });
          turn.resolve();
          return;
        }
        if (ev.type === "error") {
          wp.currentTurn = null;
          wp.busy = false;
          turn.options.signal.removeEventListener("abort", turn.onAbort);
          wp.idleTimer = setTimeout(() => wp.close(), WARM_IDLE_TTL_MS);
          wp.idleTimer.unref?.();
          turn.options.onEvent(ev);
          turn.resolve();
          return;
        }
        turn.options.onEvent(ev);
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      wp.lineBuf += chunk.toString("utf8");
      const lines = wp.lineBuf.split(/\r?\n/);
      wp.lineBuf = lines.pop() ?? "";
      for (const l of lines) handleLine(l);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const s = chunk.toString("utf8");
      wp.stderrTail = (wp.stderrTail + s).slice(-1200);
      try {
        wp.logStream?.write("[stderr] " + s);
      } catch {
        /* ignore */
      }
    });

    child.on("error", (err) => wp.close(`WorkBuddy 热会话启动失败：${err.message}`));
    child.on("close", (code) => {
      if (wp.lineBuf.trim()) handleLine(wp.lineBuf);
      wp.lineBuf = "";
      const errMsg =
        code !== 0
          ? wp.stderrTail.trim()
            ? `WorkBuddy 异常退出 (${code}): ${wp.stderrTail.trim().slice(-240)}`
            : `WorkBuddy 异常退出 (${code})`
          : undefined;
      wp.close(errMsg);
    });

    this.warmPool.set(key, wp);
    return wp;
  }

  private runOnWarmProcess(wp: WarmProcess, options: AdapterRunOptions): Promise<void> {
    if (options.signal.aborted) return Promise.resolve();
    if (wp.idleTimer) {
      clearTimeout(wp.idleTimer);
      wp.idleTimer = null;
    }
    if (options.logFile) {
      try {
        fs.mkdirSync(path.dirname(options.logFile), { recursive: true });
        wp.logStream?.end();
        wp.logStream = fs.createWriteStream(options.logFile, { flags: "a" });
      } catch {
        wp.logStream = null;
      }
    }

    return new Promise((resolve) => {
      const onAbort = () => {
        wp.close();
      };
      const turn: WarmTurn = {
        options,
        hasStreamedDelta: false,
        hasStreamedThinking: false,
        accRaw: "",
        streamFilter: createToolCallStreamFilter(),
        resolve,
        onAbort,
      };
      wp.busy = true;
      wp.currentTurn = turn;
      options.signal.addEventListener("abort", onAbort, { once: true });
      try {
        const payload =
          JSON.stringify({
            type: "user",
            message: { role: "user", content: options.prompt },
          }) + "\n";
        wp.child.stdin?.write(payload);
      } catch (err) {
        wp.close(`WorkBuddy 写入失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  private runOneShot(options: AdapterRunOptions): Promise<void> {
    const env = buildChildEnv();
    const cliArgs = buildWorkbuddyArgs({
      prompt: options.prompt,
      cwd: options.cwd,
      capability: options.capability,
      model: options.model,
      effort: options.effort,
      uploadDir: options.uploadDir,
    });
    const { cmd, args } = resolveLaunchSpec(this.binPath, cliArgs);
    const effectiveCwd = options.capability === "chat_only" ? this.sandboxDir : options.cwd;

    return new Promise((resolve) => {
      let hasStreamedDelta = false;
      let hasStreamedThinking = false;
      let accRaw = "";
      const streamFilter = createToolCallStreamFilter();
      let sentDone = false;
      let sentError = false;
      let stderrTail = "";
      let lineBuf = "";
      let logStream: fs.WriteStream | null = null;
      if (options.logFile) {
        fs.mkdirSync(path.dirname(options.logFile), { recursive: true });
        logStream = fs.createWriteStream(options.logFile, { flags: "a" });
      }

      const child: ChildProcess = spawn(cmd, args, {
        cwd: effectiveCwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      const onAbort = () => {
        killProcessTree(child);
      };
      options.signal.addEventListener("abort", onAbort, { once: true });

      const handleLine = (line: string) => {
        logStream?.write(line + "\n");
        const events = parseWorkbuddyLine(line, { hasStreamedDelta, hasStreamedThinking });
        for (const ev of events) {
          if (ev.type === "delta") {
            hasStreamedDelta = true;
            accRaw += ev.text;
            const safeDelta = streamFilter.push(ev.text);
            if (safeDelta) options.onEvent({ type: "delta", text: safeDelta });
            continue;
          }
          if (ev.type === "thinking") hasStreamedThinking = true;
          if (ev.type === "done") {
            sentDone = true;
            const rem = streamFilter.flush();
            if (rem) options.onEvent({ type: "delta", text: rem });
            const finalClean =
              typeof ev.finalText === "string" ? stripLeakedToolCalls(ev.finalText) : stripLeakedToolCalls(accRaw);
            options.onEvent({
              type: "done",
              finalText: finalClean || (/<tool_calls?:/i.test(accRaw) ? "（已完成只读审阅，当前无需修改文件。）" : null),
            });
            continue;
          }
          if (ev.type === "error") sentError = true;
          options.onEvent(ev);
        }
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        lineBuf += chunk.toString("utf8");
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() ?? "";
        for (const l of lines) handleLine(l);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        const s = chunk.toString("utf8");
        stderrTail = (stderrTail + s).slice(-1200);
        logStream?.write("[stderr] " + s);
      });

      child.on("error", (err) => {
        options.signal.removeEventListener("abort", onAbort);
        logStream?.end();
        if (!options.signal.aborted) {
          options.onEvent({ type: "error", message: `启动 WorkBuddy 失败：${err.message}` });
        }
        resolve();
      });

      child.on("close", (code) => {
        if (lineBuf.trim()) handleLine(lineBuf);
        options.signal.removeEventListener("abort", onAbort);
        logStream?.end();
        if (!sentDone && !sentError && !options.signal.aborted) {
          if (code !== 0) {
            options.onEvent({
              type: "error",
              message: stderrTail.trim()
                ? `WorkBuddy 异常退出 (${code}): ${stderrTail.trim().slice(-300)}`
                : `WorkBuddy 异常退出 (${code})`,
            });
          } else {
            options.onEvent({ type: "done", finalText: null });
          }
        }
        resolve();
      });
    });
  }
}
