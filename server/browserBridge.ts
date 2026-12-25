import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { AdapterEvent, AdapterRunOptions, CliAdapter } from "./adapters/types.ts";
import type { EventBus } from "./events.ts";
import type { AgentId, BrowserBridgeStatus, ModelListResult } from "./types.ts";
import { acceptWebSocketUpgrade, type SimpleWsSocket } from "./wsServer.ts";

export const BROWSER_BRIDGE_AGENTS: readonly AgentId[] = ["chatgpt", "claude", "gemini", "grok"];

const FALLBACK_WEB_MODELS: Partial<Record<AgentId, Array<{ id: string; label: string; free: boolean }>>> = {
  grok: [
    { id: "Auto", label: "Auto (自动)", free: true },
    { id: "Fast", label: "Fast (极速)", free: true },
    { id: "Build", label: "Build (构建)", free: true },
    { id: "Expert", label: "Expert (专家)", free: true },
    { id: "Heavy", label: "Heavy (深度)", free: true },
  ],
  gemini: [
    { id: "Helium", label: "Everyday help (Helium)", free: true },
    { id: "Flash", label: "Gemini Flash", free: true },
    { id: "Pro", label: "Gemini Pro", free: true },
  ],
  chatgpt: [
    { id: "Auto", label: "ChatGPT 默认免费模型", free: true },
  ],
  claude: [
    { id: "Sonnet", label: "Claude 网页默认模型", free: true },
  ],
};

interface PendingJob {
  id: string;
  provider: AgentId;
  onEvent: (ev: AdapterEvent) => void;
  resolve: () => void;
  signal: AbortSignal;
  onAbort: () => void;
  firstByteTimer: ReturnType<typeof setTimeout> | null;
  hardTimer: ReturnType<typeof setTimeout> | null;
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
  private readonly pendingModels = new Map<string, (models: Array<{ id: string; label: string; free?: boolean }>, active?: string) => void>();
  private readonly pendingInspect = new Map<string, (info: Record<string, unknown>) => void>();
  private readonly pendingWake = new Map<
    string,
    (res: { ok: boolean; action?: string; error?: string; openProviders?: AgentId[] }) => void
  >();
  private readonly pendingCheckin = new Map<
    string,
    (res: {
      ok: boolean;
      target: "doubao" | "trae";
      claimedNow: boolean;
      alreadyClaimed: boolean;
      needsLogin?: boolean;
      message: string;
    }) => void
  >();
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
      if (type === "bridge:ping") {
        this.socket?.sendText(JSON.stringify({ type: "bridge:pong", at: Date.now() }));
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

    if (type === "bridge:models" && typeof msg.id === "string") {
      const resolver = this.pendingModels.get(msg.id);
      if (resolver) {
        this.pendingModels.delete(msg.id);
        const list = Array.isArray(msg.models)
          ? (msg.models as Array<Record<string, unknown>>)
              .filter((m) => typeof m?.id === "string" && m.id.trim())
              .map((m) => ({
                id: String(m.id).trim(),
                label: typeof m.label === "string" && m.label.trim() ? m.label.trim() : String(m.id).trim(),
                free: true,
              }))
          : [];
        resolver(list, typeof msg.activeModel === "string" ? msg.activeModel : undefined);
      }
      return;
    }

    if (type === "bridge:inspect-result" && typeof msg.id === "string") {
      const resolver = this.pendingInspect.get(msg.id);
      if (resolver) {
        this.pendingInspect.delete(msg.id);
        resolver((msg.info && typeof msg.info === "object" ? msg.info : {}) as Record<string, unknown>);
      }
      return;
    }

    if (type === "bridge:wake-result" && typeof msg.id === "string") {
      if (Array.isArray(msg.openProviders)) {
        const next = new Set<AgentId>();
        for (const p of msg.openProviders) {
          if (isBridgeAgent(p)) next.add(p);
        }
        this.openProviders = next;
        this.emitStatus();
      }
      const resolver = this.pendingWake.get(msg.id);
      if (resolver) {
        this.pendingWake.delete(msg.id);
        resolver({
          ok: Boolean(msg.ok),
          action: typeof msg.action === "string" ? msg.action : undefined,
          error: typeof msg.error === "string" ? msg.error : undefined,
          openProviders: [...this.openProviders],
        });
      }
      return;
    }

    if (type === "bridge:checkin-result" && typeof msg.id === "string") {
      const resolver = this.pendingCheckin.get(msg.id);
      if (resolver) {
        this.pendingCheckin.delete(msg.id);
        const target = msg.target === "trae" ? "trae" : "doubao";
        resolver({
          ok: Boolean(msg.ok),
          target,
          claimedNow: Boolean(msg.claimedNow),
          alreadyClaimed: Boolean(msg.alreadyClaimed),
          needsLogin: Boolean(msg.needsLogin),
          message:
            typeof msg.message === "string" && msg.message.trim()
              ? msg.message.trim()
              : msg.ok
                ? "签到已完成"
                : "网页签到失败",
        });
      }
      return;
    }

    const jobId = typeof msg.id === "string" ? msg.id : "";
    const job = jobId ? this.pending.get(jobId) : undefined;
    if (!job) return;

    if (type === "bridge:chunk" && typeof msg.text === "string" && msg.text) {
      if (job.firstByteTimer) {
        clearTimeout(job.firstByteTimer);
        job.firstByteTimer = null;
      }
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
    if (job.firstByteTimer) {
      clearTimeout(job.firstByteTimer);
      job.firstByteTimer = null;
    }
    if (job.hardTimer) {
      clearTimeout(job.hardTimer);
      job.hardTimer = null;
    }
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
        const cur = this.pending.get(id);
        if (cur) {
          this.finishJob(cur);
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
        firstByteTimer: null,
        hardTimer: null,
      };
      // Server-side watchdog so a sleeping/throttled background tab can never hang the UI forever
      job.firstByteTimer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.finishJob(job);
        this.socket?.sendText(JSON.stringify({ type: "bridge:cancel", id, provider }));
        options.onEvent({
          type: "error",
          message: `${provider} 超过 65 秒无首字响应（常见原因：Edge 后台标签页休眠/未刷新扩展，或网页未自动发出消息）。请切到浏览器该标签页看一眼，或在 edge://extensions 点一下「重新加载」后重试。`,
        });
        resolve();
      }, 65_000);
      job.hardTimer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.finishJob(job);
        this.socket?.sendText(JSON.stringify({ type: "bridge:cancel", id, provider }));
        options.onEvent({
          type: "error",
          message: `${provider} 网页生成超过 240 秒未结束，已自动超时中止。`,
        });
        resolve();
      }, 240_000);
      options.signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, job);
      options.onEvent({ type: "model", model: options.model && options.model !== "web-session" ? options.model : "网页免费会话" });
      this.socket!.sendText(
        JSON.stringify({
          type: "bridge:run",
          id,
          provider,
          prompt: options.prompt,
          model: options.model && options.model !== "web-session" ? options.model : undefined,
        })
      );
    });
  }

  async listProviderModels(provider: AgentId): Promise<ModelListResult> {
    const fallback = FALLBACK_WEB_MODELS[provider] ?? [];
    const baseOption = { id: "web-session", label: "跟随网页当前已选模型", free: true };

    if (!this.socket?.isOpen || !this.openProviders.has(provider)) {
      return {
        models: [baseOption, ...fallback],
        defaultModel: "web-session",
        note: "打开对应网页标签后点「刷新」可实时读取当前账号的免费模型选项",
        fetchedAt: new Date().toISOString(),
      };
    }

    const live = await new Promise<{ models: Array<{ id: string; label: string; free?: boolean }>; active?: string }>((resolve) => {
      const reqId = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pendingModels.delete(reqId);
        resolve({ models: [] });
      }, 4000);
      this.pendingModels.set(reqId, (models, active) => {
        clearTimeout(timer);
        resolve({ models, active });
      });
      this.socket?.sendText(JSON.stringify({ type: "bridge:list-models", id: reqId, provider }));
    });

    const merged = [baseOption];
    const seen = new Set<string>(["web-session"]);
    for (const item of live.models.length > 0 ? live.models : fallback) {
      if (!seen.has(item.id.toLowerCase())) {
        seen.add(item.id.toLowerCase());
        merged.push({ id: item.id, label: item.label, free: true });
      }
    }
    return {
      models: merged,
      defaultModel: live.active || "web-session",
      note: live.models.length > 0 ? "已实时读取网页当前可用模型，选中后发消息自动切换" : "已载入常用网页模型预设，也可直接在网页标签内手动切换",
      fetchedAt: new Date().toISOString(),
    };
  }

  async inspectProvider(provider: AgentId): Promise<Record<string, unknown>> {
    if (!this.socket?.isOpen) return { connected: false };
    return new Promise((resolve) => {
      const reqId = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pendingInspect.delete(reqId);
        resolve({ error: "inspect_timeout" });
      }, 5000);
      this.pendingInspect.set(reqId, (info) => {
        clearTimeout(timer);
        resolve(info);
      });
      this.socket?.sendText(JSON.stringify({ type: "bridge:inspect", id: reqId, provider }));
    });
  }

  async wakeProvider(
    provider: AgentId
  ): Promise<{ ok: boolean; provider: AgentId; action?: string; error?: string; openProviders: AgentId[] }> {
    if (!this.socket?.isOpen) {
      return {
        ok: false,
        provider,
        error: "浏览器扩展桥未连接，请先在电脑 Edge 确认 Hub Bridge 扩展处于开启状态。",
        openProviders: [...this.openProviders],
      };
    }
    return new Promise((resolve) => {
      const reqId = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pendingWake.delete(reqId);
        resolve({
          ok: false,
          provider,
          error: "唤醒超时（请在电脑 Edge 扩展页点一下「重新加载」更新至 1.1.3 后重试）",
          openProviders: [...this.openProviders],
        });
      }, 18_000);
      this.pendingWake.set(reqId, (res) => {
        clearTimeout(timer);
        resolve({
          ok: res.ok,
          provider,
          action: res.action,
          error: res.error,
          openProviders: res.openProviders ?? [...this.openProviders],
        });
      });
      this.socket?.sendText(JSON.stringify({ type: "bridge:wake", id: reqId, provider }));
    });
  }

  async runWebCheckin(target: "doubao" | "trae"): Promise<{
    ok: boolean;
    target: "doubao" | "trae";
    claimedNow: boolean;
    alreadyClaimed: boolean;
    needsLogin?: boolean;
    message: string;
  }> {
    const label = target === "doubao" ? "豆包" : "TRAE CN";
    if (!this.socket?.isOpen) {
      return {
        ok: false,
        target,
        claimedNow: false,
        alreadyClaimed: false,
        message: `${label} 需通过 Edge 扩展桥免密领取，当前扩展桥未连接。`,
      };
    }
    return new Promise((resolve) => {
      const reqId = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pendingCheckin.delete(reqId);
        resolve({
          ok: false,
          target,
          claimedNow: false,
          alreadyClaimed: false,
          message: `${label} 签到超时（请先在 edge://extensions 点「重新加载」升级扩展到 1.1.4，并确认 Edge 已登录 ${target === "doubao" ? "www.doubao.com" : "www.trae.cn"}）`,
        });
      }, 25_000);
      this.pendingCheckin.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      this.socket?.sendText(JSON.stringify({ type: "bridge:checkin", id: reqId, target }));
    });
  }

  createAdapter(id: AgentId): CliAdapter {
    return {
      id,
      listModels: () => this.listProviderModels(id),
      run: (opts) => this.runProvider(id, opts),
    };
  }

  close(): void {
    this.failAllPending("本地 AI 协作室服务已关闭。");
    this.socket?.close(1001, "Server shutting down");
    this.socket = null;
  }
}
