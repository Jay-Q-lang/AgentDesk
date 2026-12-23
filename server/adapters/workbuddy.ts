import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { AgentCapability, ModelListResult, ModelOption } from "../types.ts";
import type { AdapterEvent, AdapterRunOptions, CliAdapter } from "./types.ts";
import { buildChildEnv, killProcessTree, resolveLaunchSpec } from "./windowsLaunch.ts";

export const DEFAULT_WORKBUDDY_BIN = "D:\\work\\openclaw-hub\\tools\\npm-global\\codebuddy.cmd";
export const DEFAULT_CHAT_SANDBOX = "D:\\work\\openclaw-hub\\data\\hub\\chat-sandbox";
const MODEL_CACHE_OK_MS = 10 * 60_000;
const MODEL_CACHE_FAIL_MS = 15_000;

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const asStr = (v: unknown): string | null => (typeof v === "string" ? v : null);
const asNum = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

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
    const model = asStr(obj.model);
    return model ? [{ type: "model", model }] : [];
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
        out.push({ type: "delta", text: b.text });
      } else if (b.type === "tool_use") {
        const name = asStr(b.name) || "工具";
        out.push({ type: "step", text: `调用工具：${name}` });
      }
    }
    return out;
  }

  if (type === "result") {
    const out: AdapterEvent[] = [];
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
      out.push({ type: "done", finalText: resultText?.trim() ? resultText : null });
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
}): string[] {
  const args = ["-p", opts.prompt, "--output-format", "stream-json", "--include-partial-messages"];
  if (opts.model) args.push("--model", opts.model);
  if (opts.effort) args.push("--effort", opts.effort);

  if (opts.capability === "work_chat") {
    args.push("-y");
    const dirs = [opts.cwd];
    if (opts.uploadDir && opts.uploadDir !== opts.cwd) dirs.push(opts.uploadDir);
    args.push("--add-dir", ...dirs);
  } else {
    // Pure chat mode: physically disable write/exec tools at CLI level
    if (opts.uploadDir) {
      args.push("--tools", "Read", "--permission-mode", "plan", "--add-dir", opts.uploadDir);
    } else {
      args.push("--tools", "");
    }
  }
  return args;
}

export class WorkbuddyAdapter implements CliAdapter {
  readonly id = "workbuddy" as const;
  private readonly binPath: string;
  private readonly sandboxDir: string;
  private modelCache: { at: number; ok: boolean; data: ModelListResult } | null = null;

  constructor(binPath: string = DEFAULT_WORKBUDDY_BIN, sandboxDir: string = DEFAULT_CHAT_SANDBOX) {
    this.binPath = binPath;
    this.sandboxDir = sandboxDir;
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
      let sentDone = false;
      let sentError = false;
      let stderrTail = "";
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
        child = spawn(cmd, args, { cwd: effectiveCwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      } catch (err) {
        logStream?.end();
        options.onEvent({ type: "error", message: err instanceof Error ? err.message : String(err) });
        resolve();
        return;
      }

      const onAbort = () => {
        killProcessTree(child);
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
      child.stdin?.end();

      const processLine = (rawLine: string) => {
        logStream?.write(`${rawLine}\n`);
        const isStreamEvent = rawLine.trim().includes('"type":"stream_event"') || rawLine.trim().includes('"type": "stream_event"');
        for (const ev of parseWorkbuddyLine(rawLine, { hasStreamedDelta, hasStreamedThinking })) {
          if (ev.type === "delta" && isStreamEvent) hasStreamedDelta = true;
          if (ev.type === "thinking" && isStreamEvent) hasStreamedThinking = true;
          if (ev.type === "done") sentDone = true;
          if (ev.type === "error") sentError = true;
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
        if (!sentError && !options.signal.aborted) {
          options.onEvent({ type: "error", message: err.message });
        }
        resolve();
      });

      child.on("close", (code) => {
        options.signal.removeEventListener("abort", onAbort);
        if (lineBuf.trim()) processLine(lineBuf);
        logStream?.end();
        if (!options.signal.aborted) {
          if (code !== 0 && code !== null && !sentError) {
            const tail = stderrTail.trim().split(/\r?\n/).slice(-1)[0];
            options.onEvent({ type: "error", message: tail || `WorkBuddy 退出码 ${code}` });
          } else if (!sentDone && !sentError) {
            options.onEvent({ type: "done", finalText: null });
          }
        }
        resolve();
      });
    });
  }
}
