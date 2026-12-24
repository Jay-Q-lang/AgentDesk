import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { AdapterEvent, AdapterRunOptions, CliAdapter } from "./adapters/types.ts";
import type { EventBus } from "./events.ts";
import type { AgentId, BrowserBridgeStatus, ModelListResult } from "./types.ts";
import { acceptWebSocketUpgrade, type SimpleWsSocket } from "./wsServer.ts";

export const BROWSER_BRIDGE_AGENTS: readonly AgentId[] = ["chatgpt", "claude", "gemini", "grok"];

interface PendingJob {
  id: string;
  provider: AgentId;
  onEvent: (ev: AdapterEvent) => void;
  resolve: () => void;
  signal: AbortSignal;
  onAbort: () => void;
}

function isBridgeAgent(v: unknown): v is AgentId {
  return typeof v === "string" && (BROWSER_BRIDGE_AGENTS as readonly string[]).includes(v);
}

function safeTokenEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export class BrowserBridgeHub {
  private socket: SimpleWsSocket | null = null;
  private extensionVersion: string | null = null;
  private openProviders = new Set<AgentId>();
  private lastSeenAt: string | null = null;
  private readonly pending = new Map<string, PendingJob>();
  private readonly events: EventBus;
  private readonly getToken: () => string;

  constructor(events: EventBus, getToken: () => string) {
    this.events = events;
    this.getToken = getToken;
  }

  getStatus(): BrowserBridgeStatus {
    return {
      connected: Boolean(this.socket?.isOpen),
      extensionVersion: this.extensionVersion,
      openProviders: [...this.openProviders],
      lastSeenAt: this.lastSeenAt,
    };
  }

  private emitStatus(): void {
    this.events.publish({ type: "bridge.changed", status: this.getStatus() });
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const url = new URL(req.url ?? "/", `http://${req.headers.host || "127.0.0.1"}`);
    if (url.pathname !== "/api/bridge/ws") return false;

    const remote = req.socket.remoteAddress ?? "";
    const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    const expected = this.getToken();
    const provided = url.searchParams.get("token") ?? "";
    if (!isLoopback || !expected || !provided || !safeTokenEqual(provided, expected)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return true;
    }

    if (this.socket) {
      const old = this.socket;
      this.socket = null;
      old.close(1000, "Replaced by newer bridge connection");
    }

    const ws = acceptWebSocketUpgrade(req, socket, head, {
      onMessage: (text) => this.handleIncoming(text),
      onClose: () => {
        if (this.socket === ws) {
          this.socket = null;
          this.openProviders.clear();
          this.failAllPending("浏览器扩展桥连接已断开，请确认 Edge/Chrome 中的 AI 协作室扩展已开启。");
          this.emitStatus();
        }
      },
    });
    if (ws) {
      this.socket = ws;
      this.lastSeenAt = new Date().toISOString();
      this.emitStatus();
    }
    return true;
  }

  private handleIncoming(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    this.lastSeenAt = new Date().toISOString();
    const type = typeof msg.type === "string" ? msg.type : "";

    if (type === "bridge:hello" || type === "bridge:ping" || type === "bridge:tabs") {
      if (typeof msg.version === "string") this.extensionVersion = msg.version;
      if (Array.isArray(msg.openProviders)) {
        const next = new Set<AgentId>();
        for (const p of msg.openProviders) {
          if (isBridgeAgent(p)) next.add(p);
        }
        const changed =
          next.size !== this.openProviders.size || [...next].some((id) => !this.openProviders.has(id));
        this.openProviders = next;
        if (changed || type === "bridge:hello") this.emitStatus();
      } else if (type === "bridge:hello") {
        this.emitStatus();
      }
      return;
    }

    if (type === "bridge:status" && isBridgeAgent(msg.provider)) {
      if (!this.openProviders.has(msg.provider)) {
        this.openProviders.add(msg.provider);
        this.emitStatus();
      }
      return;
    }

    const jobId = typeof msg.id === "string" ? msg.id : "";
    const job = jobId ? this.pending.get(jobId) : undefined;
    if (!job) return;

    if (type === "bridge:chunk" && typeof msg.text === "string" && msg.text) {
      job.onEvent({ type: "delta", text: msg.text });
    } else if (type === "bridge:complete") {
      this.finishJob(job);
      const finalText = typeof msg.text === "string" && msg.text.trim() ? msg.text : null;
      job.onEvent({ type: "done", finalText });
      job.resolve();
    } else if (type === "bridge:error" || type === "bridge:busy") {
      this.finishJob(job);
      const errMsg = typeof msg.message === "string" && msg.message.trim() ? msg.message : "浏览器网页标签执行失败";
      job.onEvent({ type: "error", message: errMsg });
      job.resolve();
    }
  }

  private finishJob(job: PendingJob): void {
    this.pending.delete(job.id);
    job.signal.removeEventListener("abort", job.onAbort);
  }

  private failAllPending(reason: string): void {
    for (const job of [...this.pending.values()]) {
      this.finishJob(job);
      job.onEvent({ type: "error", message: reason });
      job.resolve();
    }
  }

  runProvider(provider: AgentId, options: AdapterRunOptions): Promise<void> {
    if (!this.socket?.isOpen) {
      options.onEvent({
        type: "error",
        message: "尚未连接浏览器扩展桥：请在 Edge/Chrome 加载扩展（D:\\work\\openclaw-hub\\hub\\browser-bridge）并粘贴设置页里的桥接令牌。",
      });
      return Promise.resolve();
    }
    if (options.signal.aborted) return Promise.resolve();

    return new Promise((resolve) => {
      const id = crypto.randomUUID();
      const onAbort = () => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          this.socket?.sendText(JSON.stringify({ type: "bridge:cancel", id, provider }));
          resolve();
        }
      };
      const job: PendingJob = {
        id,
        provider,
        onEvent: options.onEvent,
        resolve,
        signal: options.signal,
        onAbort,
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, job);
      options.onEvent({ type: "model", model: "网页免费会话" });
      this.socket!.sendText(JSON.stringify({ type: "bridge:run", id, provider, prompt: options.prompt }));
    });
  }

  createAdapter(id: AgentId): CliAdapter {
    return {
      id,
      listModels: async (): Promise<ModelListResult> => ({
        models: [{ id: "web-session", label: "网页端当前免费会话模型", free: true }],
        defaultModel: "web-session",
        note: "直接复用浏览器对应标签页中你当前选择的免费模型",
        fetchedAt: new Date().toISOString(),
      }),
      run: (opts) => this.runProvider(id, opts),
    };
  }

  close(): void {
    this.failAllPending("本地 AI 协作室服务已关闭。");
    this.socket?.close(1001, "Server shutting down");
    this.socket = null;
  }
}
