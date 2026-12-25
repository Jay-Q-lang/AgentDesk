import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import type { AgentCapability, ModelListResult, ModelOption } from "../types.ts";
import type { AdapterEvent, AdapterRunOptions, CliAdapter } from "./types.ts";
import { buildChildEnv, killProcessTree, resolveLaunchSpec } from "./windowsLaunch.ts";

export const DEFAULT_TRAE_BIN = "E:\\Trae CN\\traecli\\traex.exe";
const FALLBACK_TRAE_CMD = "E:\\Trae CN\\traecli\\traecli.cmd";
const MODEL_CACHE_OK_MS = 10 * 60_000;
const MODEL_CACHE_FAIL_MS = 20_000;

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const asStr = (v: unknown): string | null => (typeof v === "string" ? v : null);

export function resolveTraeBinary(preferred?: string): string {
  for (const p of [preferred, DEFAULT_TRAE_BIN, FALLBACK_TRAE_CMD]) {
    if (p && fs.existsSync(p)) return p;
  }
  return "traecli";
}

export function buildTraeArgs(opts: {
  cwd: string;
  capability: AgentCapability;
  model?: string;
  resumeSessionId?: string | null;
}): string[] {
  const args = ["exec", "--json", "--skip-git-repo-check", "-C", opts.cwd];
  if (opts.capability === "chat_only") {
    args.push("-s", "read-only");
  } else {
    args.push("-s", "workspace-write", "--permission-mode", "bypass_permissions");
  }
  if (opts.model && opts.model.trim()) {
    args.push("-m", opts.model.trim());
  }
  if (opts.resumeSessionId && opts.resumeSessionId.trim()) {
    args.push("--session-id", opts.resumeSessionId.trim());
  }
  args.push("-");
  return args;
}

export function parseTraeLine(line: string): AdapterEvent[] {
  const trimmed = line.trim();
  if (!trimmed) return [];
  if (!trimmed.startsWith("{")) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const obj = asObj(parsed);
  if (!obj) return [];

  const events: AdapterEvent[] = [];
  const type = asStr(obj.type) ?? "";

  const sid = asStr(obj.thread_id) ?? asStr(obj.session_id);
  if (sid && (type === "thread.started" || type === "session.started")) {
    events.push({ type: "session", sessionId: sid });
  }

  if (type === "item.delta" || type === "response.output_text.delta" || type === "content_block_delta") {
    const delta = asObj(obj.delta);
    const text = asStr(obj.text) ?? asStr(delta?.text) ?? asStr(obj.delta);
    if (text) events.push({ type: "delta", text });
  }

  if (type === "item.completed") {
    const item = asObj(obj.item);
    const itemType = asStr(item?.type) ?? "";
    const text = asStr(item?.text);
    if (itemType === "agent_message" && text) {
      events.push({ type: "done", finalText: text });
    } else if (itemType === "reasoning" && text) {
      events.push({ type: "thinking", text });
    } else if (itemType === "command_execution" && asStr(item?.command)) {
      events.push({ type: "step", text: `执行命令: ${asStr(item?.command)}` });
    }
  }

  if (type === "turn.completed") {
    const u = asObj(obj.usage);
    if (u) {
      events.push({
        type: "usage",
        usage: {
          inputTokens: typeof u.input_tokens === "number" ? u.input_tokens : undefined,
          cachedInputTokens: typeof u.cached_input_tokens === "number" ? u.cached_input_tokens : undefined,
          outputTokens: typeof u.output_tokens === "number" ? u.output_tokens : undefined,
        },
      });
    }
    events.push({ type: "done" });
  }

  if (type === "turn.failed" || type === "error") {
    const errObj = asObj(obj.error);
    const msg = asStr(errObj?.message) ?? asStr(obj.message) ?? "TRAE CLI 执行失败";
    events.push({ type: "error", message: msg });
  }

  return events;
}

export class TraeAdapter implements CliAdapter {
  readonly id = "trae" as const;
  private readonly binPath: string;
  private modelCache: { value: ModelListResult; expiresAt: number } | null = null;

  constructor(binPath?: string) {
    this.binPath = resolveTraeBinary(binPath);
  }

  async listModels(cwd: string, forceRefresh = false): Promise<ModelListResult> {
    if (!forceRefresh && this.modelCache && Date.now() < this.modelCache.expiresAt) {
      return this.modelCache.value;
    }
    const spec = resolveLaunchSpec(this.binPath, ["models"]);
    return new Promise((resolve) => {
      execFile(
        spec.cmd,
        spec.args,
        { cwd, env: buildChildEnv(), timeout: 12_000, windowsHide: true },
        (err, stdout) => {
          const models: ModelOption[] = [];
          const lines = String(stdout ?? "")
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          for (const line of lines) {
            if (/^[-=]+$/.test(line) || /^(MODEL|ID|NAME|Available)/i.test(line)) continue;
            const id = line.split(/\s+/)[0]?.replace(/^[*•-]\s*/, "").trim();
            if (id && /^[a-z0-9._:/-]+$/i.test(id) && !models.some((m) => m.id === id)) {
              models.push({ id, label: line });
            }
          }
          const result: ModelListResult = {
            models,
            note:
              models.length > 0
                ? "来自本机 traecli 账号模型列表（需 TRAE 会员额度方可执行）"
                : err
                  ? "未获取到 traecli 模型列表（可能未开会员或登录态过期）"
                  : "使用 traecli 默认模型（已接入备用，需 TRAE 会员后开启电源使用）",
            fetchedAt: new Date().toISOString(),
          };
          this.modelCache = {
            value: result,
            expiresAt: Date.now() + (models.length > 0 ? MODEL_CACHE_OK_MS : MODEL_CACHE_FAIL_MS),
          };
          resolve(result);
        }
      );
    });
  }

  async run(options: AdapterRunOptions): Promise<void> {
    const args = buildTraeArgs({
      cwd: options.cwd,
      capability: options.capability,
      model: options.model,
      resumeSessionId: options.resumeSessionId,
    });
    const spec = resolveLaunchSpec(this.binPath, args);
    const logStream = options.logFile ? fs.createWriteStream(options.logFile, { flags: "a" }) : null;

    await new Promise<void>((resolve) => {
      const child = spawn(spec.cmd, spec.args, {
        cwd: options.cwd,
        env: buildChildEnv(),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      let buf = "";
      let stderrText = "";
      let emittedText = false;
      let sawError = false;
      let sawDone = false;

      const onAbort = () => {
        killProcessTree(child);
      };
      options.signal.addEventListener("abort", onAbort, { once: true });

      const handleLine = (line: string) => {
        logStream?.write(`${line}\n`);
        const evs = parseTraeLine(line);
        for (const ev of evs) {
          if (ev.type === "delta") emittedText = true;
          if (ev.type === "done" && ev.finalText) {
            if (!emittedText) {
              options.onEvent({ type: "delta", text: ev.finalText });
              emittedText = true;
            }
            sawDone = true;
            options.onEvent(ev);
            continue;
          }
          if (ev.type === "done") sawDone = true;
          if (ev.type === "error") sawError = true;
          options.onEvent(ev);
        }
      };

      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let idx = buf.indexOf("\n");
        while (idx >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          handleLine(line);
          idx = buf.indexOf("\n");
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        const s = chunk.toString("utf8");
        stderrText += s;
        logStream?.write(`[stderr] ${s}`);
      });

      child.on("error", (err) => {
        options.signal.removeEventListener("abort", onAbort);
        logStream?.end();
        options.onEvent({ type: "error", message: `启动 traecli 失败：${err.message}` });
        resolve();
      });

      child.on("close", (code) => {
        if (buf.trim()) handleLine(buf);
        options.signal.removeEventListener("abort", onAbort);
        logStream?.end();
        if (options.signal.aborted) {
          resolve();
          return;
        }
        if (!sawError && !sawDone) {
          if (code && code !== 0) {
            const detail = stderrText.trim().slice(0, 260) || `退出码 ${code}`;
            options.onEvent({
              type: "error",
              message: `TRAE CLI 执行失败（若为免费账号，traecli 需开通会员后可用）：${detail}`,
            });
          } else {
            options.onEvent({ type: "done" });
          }
        }
        resolve();
      });

      child.stdin.write(options.prompt);
      child.stdin.end();
    });
  }
}
