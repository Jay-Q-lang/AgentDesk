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

interface BridgeClient {
  id: string;
  clientKey: string | null;
  socket: SimpleWsSocket;
  extensionVersion: string | null;
  openProviders: Set<AgentId>;
  connectedAt: number;
  lastSeenAt: string;
}

interface PendingJob {
  id: string;
  provider: AgentId;
  client: BridgeClient;
  onEvent: (ev: AdapterEvent) => void;
  resolve: () => void;
  signal: AbortSignal;
  onAbort: () => void;
  firstByteTimer: ReturnType<typeof setTimeout> | null;
  hardTimer: ReturnType<typeof setTimeout> | null;
  disconnectGraceTimer: ReturnType<typeof setTimeout> | null;
  emittedText: string;
}

const MAX_BRIDGE_CLIENTS = 12;
const DISCONNECT_RECOVERY_GRACE_MS = 25_000;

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
  private readonly clients = new Set<BridgeClient>();
  private extensionVersion: string | null = null;
  private lastSeenAt: string | null = null;
  private readonly pending = new Map<string, PendingJob>();
  private readonly pendingModels = new Map<
    string,
    { client: BridgeClient; resolve: (models: Array<{ id: string; label: string; free?: boolean }>, active?: string) => void }
  >();
  private readonly pendingInspect = new Map<
    string,
    { client: BridgeClient; resolve: (info: Record<string, unknown>) => void }
  >();
  private readonly pendingWake = new Map<
    string,
    { client: BridgeClient; resolve: (res: { ok: boolean; action?: string; error?: string; openProviders?: AgentId[] }) => void }
  >();
  private readonly events: EventBus;
  private readonly getToken: () => string;

  constructor(events: EventBus, getToken: () => string) {
    this.events = events;
    this.getToken = getToken;
  }

  private liveClients(): BridgeClient[] {
    const out: BridgeClient[] = [];
    for (const c of this.clients) {
      if (c.socket.isOpen) out.push(c);
    }
    return out;
  }

  private aggregatedOpenProviders(): AgentId[] {
    const union = new Set<AgentId>();
    for (const c of this.liveClients()) {
      for (const p of c.openProviders) union.add(p);
    }
    return [...union];
  }

  private pickClient(provider?: AgentId): BridgeClient | null {
    const live = this.liveClients();
    if (live.length === 0) return null;
    const byRecent = [...live].sort(
      (a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt) || b.connectedAt - a.connectedAt
    );
    if (provider) {
      const matched = byRecent.find((c) => c.openProviders.has(provider));
      if (matched) return matched;
    }
    return byRecent[0] ?? null;
  }

  getStatus(): BrowserBridgeStatus {
    const live = this.liveClients();
    const latest = [...live].sort(
      (a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt) || b.connectedAt - a.connectedAt
    )[0];
    return {
      connected: live.length > 0,
      extensionVersion: latest?.extensionVersion ?? this.extensionVersion,
      openProviders: this.aggregatedOpenProviders(),
      lastSeenAt: latest?.lastSeenAt ?? this.lastSeenAt,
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

    const clientKey = (url.searchParams.get("clientId") ?? "").trim() || null;

    // Replace ONLY an older socket belonging to the exact same extension instance (clientKey);
    // keep in-flight run jobs alive across transient reconnects so completedResponses can flush back.
    if (clientKey) {
      for (const existing of [...this.clients]) {
        if (existing.clientKey === clientKey) {
          this.clients.delete(existing);
          this.handleClientDisconnect(existing, "浏览器扩展桥已重连，正在尝试同步网页回复…", true);
          existing.socket.close(1000, "Replaced by newer connection from same client");
        }
      }
    }

    // Evict dead sockets and enforce bounded pool cap
    for (const existing of [...this.clients]) {
      if (!existing.socket.isOpen) {
        this.clients.delete(existing);
        this.handleClientDisconnect(existing, "浏览器扩展桥连接已失效。", false);
      }
    }
    while (this.clients.size >= MAX_BRIDGE_CLIENTS) {
      const oldest = [...this.clients].sort((a, b) => a.connectedAt - b.connectedAt)[0];
      if (!oldest) break;
      this.clients.delete(oldest);
      this.handleClientDisconnect(oldest, "浏览器扩展桥连接数超限，旧连接已释放。", false);
      oldest.socket.close(1000, "Bridge client pool limit reached");
    }

    let clientRef: BridgeClient | null = null;
    const ws = acceptWebSocketUpgrade(req, socket, head, {
      onMessage: (text) => {
        if (clientRef) this.handleIncoming(clientRef, text);
      },
      onClose: () => {
        if (clientRef && this.clients.has(clientRef)) {
          this.clients.delete(clientRef);
          this.handleClientDisconnect(
            clientRef,
            "浏览器扩展桥连接已断开，请确认 Edge/Chrome 中的 AgentDesk 扩展已开启。",
            true
          );
          this.emitStatus();
        }
      },
    });
    if (ws) {
      const now = new Date().toISOString();
      clientRef = {
        id: crypto.randomUUID(),
        clientKey,
        socket: ws,
        extensionVersion: null,
        openProviders: new Set<AgentId>(),
        connectedAt: Date.now(),
        lastSeenAt: now,
      };
      this.clients.add(clientRef);
      this.lastSeenAt = now;
      this.emitStatus();
    }
    return true;
  }

  private handleIncoming(client: BridgeClient, raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    const now = new Date().toISOString();
    client.lastSeenAt = now;
    this.lastSeenAt = now;
    const type = typeof msg.type === "string" ? msg.type : "";

    if (type === "bridge:hello" || type === "bridge:ping" || type === "bridge:tabs") {
      if (typeof msg.version === "string") {
        client.extensionVersion = msg.version;
        this.extensionVersion = msg.version;
      }
      if (typeof msg.clientId === "string" && msg.clientId.trim() && !client.clientKey) {
        const key = msg.clientId.trim();
        client.clientKey = key;
        for (const other of [...this.clients]) {
          if (other !== client && other.clientKey === key) {
            this.clients.delete(other);
            this.handleClientDisconnect(other, "浏览器扩展桥已重连，正在同步网页回复…", true);
            other.socket.close(1000, "Replaced by newer connection from same client");
          }
        }
      }
      if (Array.isArray(msg.openProviders)) {
        const prevUnion = this.aggregatedOpenProviders();
        const next = new Set<AgentId>();
        for (const p of msg.openProviders) {
          if (isBridgeAgent(p)) next.add(p);
        }
        client.openProviders = next;
        const nextUnion = this.aggregatedOpenProviders();
        const changed =
          nextUnion.length !== prevUnion.length ||
          nextUnion.some((id) => !prevUnion.includes(id));
        if (changed || type === "bridge:hello") this.emitStatus();
      } else if (type === "bridge:hello") {
        this.emitStatus();
      }
      if (type === "bridge:ping") {
        client.socket.sendText(JSON.stringify({ type: "bridge:pong", at: Date.now() }));
      }
      return;
    }

    if (type === "bridge:status" && isBridgeAgent(msg.provider)) {
      if (!client.openProviders.has(msg.provider)) {
        client.openProviders.add(msg.provider);
        this.emitStatus();
      }
      return;
    }

    if (type === "bridge:models" && typeof msg.id === "string") {
      const entry = this.pendingModels.get(msg.id);
      if (entry) {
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
        entry.resolve(list, typeof msg.activeModel === "string" ? msg.activeModel : undefined);
      }
      return;
    }

    if (type === "bridge:inspect-result" && typeof msg.id === "string") {
      const entry = this.pendingInspect.get(msg.id);
      if (entry) {
        this.pendingInspect.delete(msg.id);
        entry.resolve((msg.info && typeof msg.info === "object" ? msg.info : {}) as Record<string, unknown>);
      }
      return;
    }

    if (type === "bridge:wake-result" && typeof msg.id === "string") {
      if (Array.isArray(msg.openProviders)) {
        const next = new Set<AgentId>();
        for (const p of msg.openProviders) {
          if (isBridgeAgent(p)) next.add(p);
        }
        client.openProviders = next;
        this.emitStatus();
      }
      const entry = this.pendingWake.get(msg.id);
      if (entry) {
        this.pendingWake.delete(msg.id);
        entry.resolve({
          ok: Boolean(msg.ok),
          action: typeof msg.action === "string" ? msg.action : undefined,
          error: typeof msg.error === "string" ? msg.error : undefined,
          openProviders: this.aggregatedOpenProviders(),
        });
      }
      return;
    }

    const jobId = typeof msg.id === "string" ? msg.id : "";
    const job = jobId ? this.pending.get(jobId) : undefined;
    if (!job) return;

    // Rebind active job to reconnected client and cancel disconnect grace timer
    if (job.client !== client) {
      job.client = client;
    }
    if (job.disconnectGraceTimer) {
      clearTimeout(job.disconnectGraceTimer);
      job.disconnectGraceTimer = null;
    }

    if (type === "bridge:chunk" && typeof msg.text === "string" && msg.text) {
      if (job.firstByteTimer) {
        clearTimeout(job.firstByteTimer);
        job.firstByteTimer = null;
      }
      job.emittedText += msg.text;
      job.onEvent({ type: "delta", text: msg.text });
    } else if (type === "bridge:complete") {
      this.finishJob(job);
      const finalText = typeof msg.text === "string" && msg.text.trim() ? msg.text : null;
      if (finalText && job.emittedText && finalText.startsWith(job.emittedText) && finalText.length > job.emittedText.length) {
        const suffix = finalText.slice(job.emittedText.length);
        job.emittedText = finalText;
        job.onEvent({ type: "delta", text: suffix });
      }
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
    if (job.disconnectGraceTimer) {
      clearTimeout(job.disconnectGraceTimer);
      job.disconnectGraceTimer = null;
    }
    job.signal.removeEventListener("abort", job.onAbort);
  }

  private handleClientDisconnect(client: BridgeClient, reason: string, allowReconnectGrace: boolean): void {
    for (const job of [...this.pending.values()]) {
      if (job.client !== client) continue;
      if (allowReconnectGrace) {
        if (!job.disconnectGraceTimer) {
          job.onEvent({ type: "step", text: "扩展桥重连中，正尝试同步网页回复…" });
          job.disconnectGraceTimer = setTimeout(() => {
            if (!this.pending.has(job.id)) return;
            this.finishJob(job);
            job.onEvent({ type: "error", message: reason });
            job.resolve();
          }, DISCONNECT_RECOVERY_GRACE_MS);
          job.disconnectGraceTimer.unref?.();
        }
      } else {
        this.finishJob(job);
        job.onEvent({ type: "error", message: reason });
        job.resolve();
      }
    }
    for (const [id, entry] of [...this.pendingModels.entries()]) {
      if (entry.client !== client) continue;
      this.pendingModels.delete(id);
      entry.resolve([], undefined);
    }
    for (const [id, entry] of [...this.pendingInspect.entries()]) {
      if (entry.client !== client) continue;
      this.pendingInspect.delete(id);
      entry.resolve({ error: "disconnected", message: reason });
    }
    for (const [id, entry] of [...this.pendingWake.entries()]) {
      if (entry.client !== client) continue;
      this.pendingWake.delete(id);
      entry.resolve({ ok: false, error: reason, openProviders: this.aggregatedOpenProviders() });
    }
  }

  private failAllPending(reason: string): void {
    for (const job of [...this.pending.values()]) {
      this.finishJob(job);
      job.onEvent({ type: "error", message: reason });
      job.resolve();
    }
    for (const [id, entry] of [...this.pendingModels.entries()]) {
      this.pendingModels.delete(id);
      entry.resolve([], undefined);
    }
    for (const [id, entry] of [...this.pendingInspect.entries()]) {
      this.pendingInspect.delete(id);
      entry.resolve({ error: "disconnected", message: reason });
    }
    for (const [id, entry] of [...this.pendingWake.entries()]) {
      this.pendingWake.delete(id);
      entry.resolve({ ok: false, error: reason, openProviders: [] });
    }
  }

  runProvider(provider: AgentId, options: AdapterRunOptions): Promise<void> {
    const client = this.pickClient(provider);
    if (!client) {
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
          const cancelClient = cur.client.socket.isOpen ? cur.client : this.pickClient(provider);
          if (cancelClient?.socket.isOpen) {
            cancelClient.socket.sendText(JSON.stringify({ type: "bridge:cancel", id, provider }));
          }
          resolve();
        }
      };
      const job: PendingJob = {
        id,
        provider,
        client,
        onEvent: options.onEvent,
        resolve,
        signal: options.signal,
        onAbort,
        firstByteTimer: null,
        hardTimer: null,
        disconnectGraceTimer: null,
        emittedText: "",
      };
      // Server-side watchdog so a sleeping/throttled background tab can never hang the UI forever
      job.firstByteTimer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.finishJob(job);
        if (job.client.socket.isOpen) {
          job.client.socket.sendText(JSON.stringify({ type: "bridge:cancel", id, provider }));
        }
        options.onEvent({
          type: "error",
          message: `${provider} 超过 65 秒无首字响应（常见原因：Edge 后台标签页休眠/未刷新扩展，或网页未自动发出消息）。请切到浏览器该标签页看一眼，或在 edge://extensions 点一下「重新加载」后重试。`,
        });
        resolve();
      }, 65_000);
      job.firstByteTimer.unref?.();
      job.hardTimer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.finishJob(job);
        if (job.client.socket.isOpen) {
          job.client.socket.sendText(JSON.stringify({ type: "bridge:cancel", id, provider }));
        }
        options.onEvent({
          type: "error",
          message: `${provider} 网页生成超过 240 秒未结束，已自动超时中止。`,
        });
        resolve();
      }, 240_000);
      job.hardTimer.unref?.();
      options.signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, job);
      options.onEvent({ type: "model", model: options.model && options.model !== "web-session" ? options.model : "网页免费会话" });
      client.socket.sendText(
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

    const client = this.pickClient(provider);
    if (!client || !client.openProviders.has(provider)) {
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
      timer.unref?.();
      this.pendingModels.set(reqId, {
        client,
        resolve: (models, active) => {
          clearTimeout(timer);
          resolve({ models, active });
        },
      });
      client.socket.sendText(JSON.stringify({ type: "bridge:list-models", id: reqId, provider }));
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
    const client = this.pickClient(provider);
    if (!client) return { connected: false };
    return new Promise((resolve) => {
      const reqId = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pendingInspect.delete(reqId);
        resolve({ error: "inspect_timeout" });
      }, 5000);
      timer.unref?.();
      this.pendingInspect.set(reqId, {
        client,
        resolve: (info) => {
          clearTimeout(timer);
          resolve(info);
        },
      });
      client.socket.sendText(JSON.stringify({ type: "bridge:inspect", id: reqId, provider }));
    });
  }

  async wakeProvider(
    provider: AgentId
  ): Promise<{ ok: boolean; provider: AgentId; action?: string; error?: string; openProviders: AgentId[] }> {
    const client = this.pickClient(provider);
    if (!client) {
      return {
        ok: false,
        provider,
        error: "浏览器扩展桥未连接，请先在电脑 Edge 确认 AgentDesk Bridge 扩展处于开启状态。",
        openProviders: this.aggregatedOpenProviders(),
      };
    }
    return new Promise((resolve) => {
      const reqId = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pendingWake.delete(reqId);
        resolve({
          ok: false,
          provider,
          error: "唤醒超时（请在电脑 Edge 扩展页点一下「重新加载」更新至最新版后重试）",
          openProviders: this.aggregatedOpenProviders(),
        });
      }, 18_000);
      timer.unref?.();
      this.pendingWake.set(reqId, {
        client,
        resolve: (res) => {
          clearTimeout(timer);
          resolve({
            ok: res.ok,
            provider,
            action: res.action,
            error: res.error,
            openProviders: res.openProviders ?? this.aggregatedOpenProviders(),
          });
        },
      });
      client.socket.sendText(JSON.stringify({ type: "bridge:wake", id: reqId, provider }));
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
    this.failAllPending("AgentDesk 本地服务已关闭。");
    for (const c of [...this.clients]) {
      this.clients.delete(c);
      c.socket.close(1001, "Server shutting down");
    }
  }
}
