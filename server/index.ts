import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import QRCode from "qrcode";
import { getAdapter } from "./adapters/index.ts";
import type { CliAdapter } from "./adapters/types.ts";
import {
  assertPathWithin,
  guessMime,
  listRecentWorkFiles,
  saveConversationUpload,
  validateWorkDir,
} from "./artifacts.ts";
import { AuthManager, checkCsrf, clientRateKey, isDirectLoopback, isHttpsRequest } from "./auth.ts";
import { BOT_TEMPLATES, BotManager } from "./bots.ts";
import { BROWSER_BRIDGE_AGENTS, BrowserBridgeHub } from "./browserBridge.ts";
import { ChatEngine } from "./chatEngine.ts";
import { detectTraeBinary, getWorkbuddyCheckinStatus, openDirInTrae, runAllCheckins } from "./checkin.ts";
import { ALL_AGENT_IDS, DEFAULT_WORK_DIR, loadConfig, updatePin } from "./config.ts";
import { ContextPackManager } from "./contextPack.ts";
import { HubDb } from "./db.ts";
import { getAutostartStatus, sendDesktopNotification, setAutostartEnabled } from "./desktopNotify.ts";
import { EventBus } from "./events.ts";
import { HeartbeatService } from "./heartbeat.ts";
import { HorseRaceEngine } from "./horseRace.ts";
import { HubMcpServer } from "./mcp.ts";
import { ModeratorEngine } from "./moderator.ts";
import { discoverNetworkUrls } from "./network.ts";
import { LeadOrchestrator } from "./orchestrator.ts";
import { polishText } from "./polish.ts";
import { AgentPowerOffError, PowerGate } from "./powerGate.ts";
import { ProjectMemoryStore } from "./projectMemory.ts";
import { scanLocalSkills } from "./skills.ts";
import {
  createWorktree,
  discardWorktree,
  getWorktreeDiff,
  initGitRepo,
  inspectGitRepo,
  mergeWorktree,
  runShellCommand,
} from "./worktree.ts";
import type {
  AgentCapability,
  AgentId,
  AgentPowerState,
  AgentRolePreset,
  BotSuggestionStatus,
  DomesticAgentId,
  LedgerTaskStatus,
  ModeratorConfig,
  OrchestrationDefaults,
  PolishMode,
} from "./types.ts";

const MAX_BODY_BYTES = 18 * 1024 * 1024; // 18MB (covers ~12MB base64 file uploads)

export interface HubServerOptions {
  dataDir?: string;
  defaultWorkDir?: string;
  webDistDir?: string;
  port?: number;
  adapterResolver?: (id: AgentId) => CliAdapter | null;
}

const resAcceptEncoding = new WeakMap<ServerResponse, string>();
const COMPRESSIBLE_MIME_RE = /^(?:text\/|application\/(?:javascript|json|manifest\+json|xml)|image\/svg\+xml)/i;
const staticCompressCache = new Map<string, Buffer>();
const MAX_STATIC_COMPRESS_CACHE = 64;

function pickStaticEncoding(req: IncomingMessage): "br" | "gzip" | null {
  const ae = String(req.headers["accept-encoding"] ?? "");
  if (/\bbr\b/i.test(ae)) return "br";
  if (/\bgzip\b/i.test(ae)) return "gzip";
  return null;
}

function sendJson(res: ServerResponse, status: number, data: unknown, extraHeaders: Record<string, string> = {}): void {
  const raw = Buffer.from(JSON.stringify(data), "utf8");
  const ae = resAcceptEncoding.get(res) ?? "";
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  };
  if (raw.length >= 512 && /\bgzip\b/i.test(ae)) {
    const gz = zlib.gzipSync(raw, { level: 6 });
    headers["Content-Encoding"] = "gzip";
    headers["Vary"] = "Accept-Encoding";
    headers["Content-Length"] = String(gz.length);
    res.writeHead(status, headers);
    res.end(gz);
    return;
  }
  headers["Content-Length"] = String(raw.length);
  res.writeHead(status, headers);
  res.end(raw);
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error("请求体过大（上限 18MB）"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJson<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const buf = await readBody(req);
  if (buf.length === 0) return {} as T;
  return JSON.parse(buf.toString("utf8")) as T;
}

function isAgentId(v: string): v is AgentId {
  return (ALL_AGENT_IDS as readonly string[]).includes(v);
}

const EXECUTABLE_EXTS = new Set([".ps1", ".cmd", ".bat", ".exe", ".com", ".vbs", ".js", ".mjs", ".cjs", ".lnk", ".msi", ".scr"]);
const SANDBOX_INLINE_EXTS = new Set([".html", ".htm", ".svg", ".xml", ".xhtml"]);

function serveStatic(
  webDistDir: string,
  reqPath: string,
  req: IncomingMessage,
  res: ServerResponse,
  isHead = false
): void {
  if (!fs.existsSync(webDistDir)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("前端尚未构建，请运行 npm run build");
    return;
  }
  let cleanPath: string;
  try {
    cleanPath = decodeURIComponent(reqPath === "/" ? "/index.html" : reqPath.split("?")[0]);
  } catch {
    res.writeHead(400);
    res.end("Bad Request");
    return;
  }
  const rootResolved = path.resolve(webDistDir);
  let target = path.resolve(rootResolved, `.${cleanPath}`);
  try {
    target = assertPathWithin(target, [rootResolved]);
  } catch {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    target = path.join(rootResolved, "index.html");
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    res.writeHead(404);
    res.end("Not Found");
    return;
  }
  const st = fs.statSync(target);
  const mime = guessMime(target);
  const isAsset = cleanPath.startsWith("/assets/");
  const headers: Record<string, string> = {
    "Content-Type": mime,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": isAsset ? "public, max-age=31536000, immutable" : "no-cache",
  };
  const compressible = COMPRESSIBLE_MIME_RE.test(mime);
  if (compressible) headers["Vary"] = "Accept-Encoding";

  const enc = compressible && st.size >= 512 && st.size <= 4 * 1024 * 1024 ? pickStaticEncoding(req) : null;
  if (enc) {
    const cacheKey = `${target}:${st.mtimeMs}:${enc}`;
    let compressed = staticCompressCache.get(cacheKey);
    if (!compressed) {
      const raw = fs.readFileSync(target);
      compressed =
        enc === "br"
          ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
          : zlib.gzipSync(raw, { level: 6 });
      if (staticCompressCache.size >= MAX_STATIC_COMPRESS_CACHE) {
        const oldest = staticCompressCache.keys().next().value;
        if (oldest) staticCompressCache.delete(oldest);
      }
      staticCompressCache.set(cacheKey, compressed);
    }
    headers["Content-Encoding"] = enc;
    headers["Content-Length"] = String(compressed.length);
    res.writeHead(200, headers);
    if (isHead) res.end();
    else res.end(compressed);
    return;
  }

  headers["Content-Length"] = String(st.size);
  res.writeHead(200, headers);
  if (isHead) {
    res.end();
    return;
  }
  const stream = fs.createReadStream(target);
  stream.on("error", () => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  stream.pipe(res);
}

export function createHubServer(options: HubServerOptions = {}) {
  const dataDir = options.dataDir ?? "D:\\work\\openclaw-hub\\data\\hub";
  const defaultWorkDir = options.defaultWorkDir ?? DEFAULT_WORK_DIR;
  const webDistDir = options.webDistDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/web");
  const port = options.port ?? Number(process.env.HUB_PORT || 3220);
  const adapterResolver = options.adapterResolver ?? getAdapter;

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(defaultWorkDir, { recursive: true });
  const configPath = path.join(dataDir, "config.json");
  const dbPath = path.join(dataDir, "hub.sqlite3");
  const uploadsDir = path.join(dataDir, "uploads");
  const runsDir = path.join(dataDir, "runs");
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  const internalForbiddenRoots = [
    dataDir,
    "D:\\work\\openclaw-hub\\backup",
    "D:\\work\\openclaw-hub\\logs",
    "D:\\work\\openclaw-hub\\state",
  ];

  // Zero-network, zero-CLI-spawn boot!
  const initialConfig = loadConfig(configPath);
  if (options.defaultWorkDir) {
    initialConfig.defaultWorkDir = defaultWorkDir;
    if (!initialConfig.workDirWhitelist.includes(defaultWorkDir)) {
      initialConfig.workDirWhitelist.push(defaultWorkDir);
    }
  }
  const powerGate = new PowerGate(configPath, initialConfig);
  const db = new HubDb(dbPath, defaultWorkDir);
  const events = new EventBus();
  const browserBridge = new BrowserBridgeHub(events, () => powerGate.getConfig().bridgeToken);
  const effectiveAdapterResolver = (id: AgentId): CliAdapter | null => {
    if (options.adapterResolver) return options.adapterResolver(id);
    if (BROWSER_BRIDGE_AGENTS.includes(id)) {
      return powerGate.getConfig().browserBridgeEnabled ? browserBridge.createAdapter(id) : null;
    }
    return adapterResolver(id);
  };
  const auth = new AuthManager(() => powerGate.getConfig());
  const contextPacks = new ContextPackManager({
    storePath: path.join(dataDir, "context-packs.json"),
  });
  const chatEngine = new ChatEngine({
    db,
    powerGate,
    events,
    uploadsRoot: uploadsDir,
    runsDir,
    adapterResolver: effectiveAdapterResolver,
    contextPacks,
  });
  const projectMemory = new ProjectMemoryStore(path.join(dataDir, "project-memories"));
  const moderator = new ModeratorEngine({ db, powerGate, events, chatEngine });
  const orchestrator = new LeadOrchestrator({ db, powerGate, events, chatEngine, moderator, projectMemory });
  const heartbeat = new HeartbeatService({ db, powerGate, events, chatEngine });
  const bots = new BotManager({
    botsRoot: path.join(dataDir, "bots"),
    db,
    powerGate,
    events,
    chatEngine,
    projectMemory,
  });
  const horseRace = new HorseRaceEngine({
    storePath: path.join(dataDir, "races.json"),
    db,
    powerGate,
    events,
    chatEngine,
    projectMemory,
  });
  const mcpServer = new HubMcpServer({
    db,
    powerGate,
    events,
    chatEngine,
    orchestrator,
    heartbeat,
    browserBridge,
    bots,
  });
  heartbeat.start();
  bots.startScheduler();
  if (!options.adapterResolver && process.env.HUB_DISABLE_PREWARM !== "1") {
    events.onEvent((ev) => {
      void bots.handleHubEvent(ev);
    });
  }

  const prewarmEnabled = !options.adapterResolver && process.env.HUB_DISABLE_PREWARM !== "1";
  const prewarmTimers: Array<ReturnType<typeof setTimeout>> = [];
  const prewarmDomesticAgent = (id: "doubao" | "workbuddy") => {
    if (!prewarmEnabled) return;
    const cfg = powerGate.getConfig();
    const agent = cfg.agents[id];
    if (!agent || agent.locked || agent.power !== "on") return;
    const adapter = effectiveAdapterResolver(id);
    if (!adapter?.warmUp) return;
    const hallConv = db.getConversation("hall");
    const workDir = hallConv?.workDir || cfg.defaultWorkDir;
    // 1. Prewarm fast polish session (0 tokens!)
    void adapter
      .warmUp({
        sessionKey: `polish:${id}`,
        cwd: workDir,
        capability: "chat_only",
        model: agent.model,
        effort: agent.effort || "low",
      })
      .catch(() => {});
    // 2. Prewarm main Hall chat session (0 tokens!)
    void adapter
      .warmUp({
        sessionKey: `hall:${id}`,
        cwd: workDir,
        capability: agent.capability,
        model: agent.model,
        effort: agent.effort,
      })
      .catch(() => {});
  };

  if (prewarmEnabled && powerGate.getConfig().prewarmDomesticOnBoot) {
    const t = setTimeout(() => {
      prewarmDomesticAgent("workbuddy");
      prewarmDomesticAgent("doubao");
    }, 1500);
    t.unref?.();
    prewarmTimers.push(t);
  }

  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    resAcceptEncoding.set(res, String(req.headers["accept-encoding"] ?? ""));

    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host || "127.0.0.1"}`);
      const pathname = url.pathname;

      // Streamable HTTP Remote MCP Server (strictly Bearer-token authenticated, e.g. for Meta Muse)
      if (pathname === "/mcp") {
        await mcpServer.handleRequest(req, res);
        return;
      }

      if (!pathname.startsWith("/api/")) {
        if (method !== "GET" && method !== "HEAD") {
          sendJson(res, 405, { error: "Method Not Allowed" });
          return;
        }
        serveStatic(webDistDir, pathname, req, res, method === "HEAD");
        return;
      }

      // CSRF protection on all state-changing API requests (even on direct loopback)
      const csrfErr = checkCsrf(req, method);
      if (csrfErr) {
        sendJson(res, 403, { error: csrfErr, code: "CSRF_REJECTED" });
        return;
      }

      // Auth status & login/logout endpoints (always reachable before auth guard)
      if (pathname === "/api/auth/status" && method === "GET") {
        const direct = isDirectLoopback(req);
        const authed = auth.isAuthenticated(req);
        sendJson(res, 200, { authenticated: authed, directLoopback: direct });
        return;
      }
      if (pathname === "/api/auth/login" && method === "POST") {
        const body = await readJson<{ pin?: string }>(req);
        const loginRes = await auth.loginWithPinAsync(
          String(body.pin ?? ""),
          isHttpsRequest(req),
          clientRateKey(req)
        );
        if (!loginRes.ok) {
          sendJson(
            res,
            loginRes.rateLimited ? 429 : 401,
            { error: loginRes.rateLimited ? "口令尝试过于频繁，请 1 分钟后再试" : "访问口令错误" }
          );
          return;
        }
        sendJson(res, 200, { ok: true }, { "Set-Cookie": loginRes.cookie });
        return;
      }
      if (pathname === "/api/auth/logout" && method === "POST") {
        sendJson(res, 200, { ok: true }, { "Set-Cookie": auth.clearSessionCookie() });
        return;
      }

      // Auth guard for all remaining /api/* routes
      if (!auth.isAuthenticated(req)) {
        sendJson(res, 401, { error: "需要输入访问口令", code: "AUTH_REQUIRED" });
        return;
      }

      // SSE Stream
      if (pathname === "/api/events" && method === "GET") {
        const lastId = Number(req.headers["last-event-id"] ?? url.searchParams.get("lastEventId") ?? 0);
        events.subscribe(res, Number.isFinite(lastId) ? lastId : 0);
        return;
      }

      // Network & Manual Egress IP
      if (pathname === "/api/network/info" && method === "GET") {
        const actualPort = (server.address() as { port?: number } | null)?.port ?? port;
        const net = discoverNetworkUrls(actualPort);
        const primaryMobileUrl = net.tailscaleUrls[0] ?? net.lanUrls[0] ?? net.localUrl;
        const qrSvg = await QRCode.toString(primaryMobileUrl, { type: "svg", margin: 1, width: 180 });
        sendJson(res, 200, {
          ...net,
          primaryMobileUrl,
          qrSvg,
          lastEgressIp: powerGate.getLastEgressIp(),
          directLoopback: isDirectLoopback(req),
        });
        return;
      }
      if (pathname === "/api/network/egress-ip" && method === "POST") {
        const info = await powerGate.fetchEgressIp();
        sendJson(res, 200, info);
        return;
      }

      // Browser Bridge status & extension path
      if (pathname === "/api/bridge/status" && method === "GET") {
        const direct = isDirectLoopback(req);
        const cfg = powerGate.getConfig();
        sendJson(res, 200, {
          ...browserBridge.getStatus(),
          enabled: cfg.browserBridgeEnabled,
          bridgeToken: direct ? cfg.bridgeToken : undefined,
          extensionDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../browser-bridge"),
        });
        return;
      }
      const bridgeInspectMatch = pathname.match(/^\/api\/bridge\/inspect\/([a-z]+)$/);
      if (bridgeInspectMatch && method === "GET") {
        if (!isDirectLoopback(req)) {
          sendJson(res, 403, { error: "仅允许本机回环诊断" });
          return;
        }
        const provider = bridgeInspectMatch[1] as AgentId;
        const info = await browserBridge.inspectProvider(provider);
        sendJson(res, 200, { provider, info });
        return;
      }
      const bridgeWakeMatch = pathname.match(/^\/api\/bridge\/wake\/([a-z]+)$/);
      if (bridgeWakeMatch && method === "POST") {
        const provider = bridgeWakeMatch[1] as AgentId;
        if (!BROWSER_BRIDGE_AGENTS.includes(provider)) {
          sendJson(res, 404, { error: "不支持该网页桥接平台" });
          return;
        }
        const wakeRes = await browserBridge.wakeProvider(provider);
        sendJson(res, wakeRes.ok ? 200 : 502, wakeRes);
        return;
      }

      // Settings
      if (pathname === "/api/settings" && method === "GET") {
        const cfg = powerGate.getConfig();
        const direct = isDirectLoopback(req);
        sendJson(res, 200, {
          theme: cfg.theme,
          defaultWorkDir: cfg.defaultWorkDir,
          workDirWhitelist: cfg.workDirWhitelist,
          safeSkillDirs: cfg.safeSkillDirs,
          powerOffAllOnBoot: cfg.powerOffAllOnBoot,
          browserBridgeEnabled: cfg.browserBridgeEnabled,
          bridgeToken: direct ? cfg.bridgeToken : undefined,
          mcpToken: direct ? cfg.mcpToken : undefined,
          desktopNotifications: cfg.desktopNotifications,
          polishEngine: cfg.polishEngine,
          polishMode: cfg.polishMode,
          requireSafeIpForForeign: cfg.requireSafeIpForForeign,
          prewarmDomesticOnBoot: cfg.prewarmDomesticOnBoot,
          orchestration: cfg.orchestration,
          accessPin: direct ? cfg.accessPin : undefined,
          directLoopback: direct,
        });
        return;
      }
      if (pathname === "/api/warm/status" && method === "GET") {
        const dbAdapter = effectiveAdapterResolver("doubao");
        const wbAdapter = effectiveAdapterResolver("workbuddy");
        sendJson(res, 200, {
          doubao: Boolean(dbAdapter?.hasWarmSession?.("polish:doubao") || dbAdapter?.hasWarmSession?.("hall:doubao")),
          workbuddy: Boolean(wbAdapter?.hasWarmSession?.("polish:workbuddy") || wbAdapter?.hasWarmSession?.("hall:workbuddy")),
        });
        return;
      }
      if (pathname === "/api/settings" && method === "PATCH") {
        const body = await readJson<{
          theme?: "light" | "dark";
          defaultWorkDir?: string;
          safeSkillDirs?: string[];
          powerOffAllOnBoot?: boolean;
          browserBridgeEnabled?: boolean;
          desktopNotifications?: boolean;
          polishEngine?: AgentId;
          polishMode?: PolishMode;
          requireSafeIpForForeign?: boolean;
          prewarmDomesticOnBoot?: boolean;
          orchestration?: Partial<OrchestrationDefaults>;
          newPin?: string;
        }>(req);
        let next = { ...powerGate.getConfig() };
        if (body.theme === "light" || body.theme === "dark") next.theme = body.theme;
        if (typeof body.powerOffAllOnBoot === "boolean") next.powerOffAllOnBoot = body.powerOffAllOnBoot;
        if (typeof body.desktopNotifications === "boolean") next.desktopNotifications = body.desktopNotifications;
        if (body.polishEngine && isAgentId(body.polishEngine)) next.polishEngine = body.polishEngine;
        if (body.polishMode === "clean" || body.polishMode === "expand") next.polishMode = body.polishMode;
        if (typeof body.requireSafeIpForForeign === "boolean") next.requireSafeIpForForeign = body.requireSafeIpForForeign;
        if (typeof body.prewarmDomesticOnBoot === "boolean") next.prewarmDomesticOnBoot = body.prewarmDomesticOnBoot;
        if (body.orchestration && typeof body.orchestration === "object") {
          next.orchestration = {
            ...next.orchestration,
            ...(body.orchestration.defaultFacilitator && isAgentId(body.orchestration.defaultFacilitator)
              ? { defaultFacilitator: body.orchestration.defaultFacilitator }
              : {}),
            ...(typeof body.orchestration.facilitatorModel === "string"
              ? { facilitatorModel: body.orchestration.facilitatorModel.trim() }
              : {}),
            ...(typeof body.orchestration.facilitatorEffort === "string"
              ? { facilitatorEffort: body.orchestration.facilitatorEffort.trim() }
              : {}),
            ...(typeof body.orchestration.requireApprovalBeforeDispatch === "boolean"
              ? { requireApprovalBeforeDispatch: body.orchestration.requireApprovalBeforeDispatch }
              : {}),
            ...(typeof body.orchestration.defaultMaxRounds === "number"
              ? { defaultMaxRounds: Math.max(1, Math.min(12, Math.round(body.orchestration.defaultMaxRounds))) }
              : {}),
            ...(body.orchestration.sendShortcut === "enter" || body.orchestration.sendShortcut === "ctrl_enter"
              ? { sendShortcut: body.orchestration.sendShortcut }
              : {}),
          };
        }
        if (typeof body.defaultWorkDir === "string" && body.defaultWorkDir.trim()) {
          if (!isDirectLoopback(req)) {
            sendJson(res, 403, { error: "修改默认工作目录仅允许本机操作" });
            return;
          }
          try {
            next.defaultWorkDir = validateWorkDir(body.defaultWorkDir.trim(), next.workDirWhitelist, internalForbiddenRoots);
          } catch (e) {
            sendJson(res, 403, { error: e instanceof Error ? e.message : "工作目录不合法" });
            return;
          }
        }
        if (Array.isArray(body.safeSkillDirs)) {
          if (!isDirectLoopback(req)) {
            sendJson(res, 403, { error: "修改技能目录仅允许本机操作" });
            return;
          }
          next.safeSkillDirs = body.safeSkillDirs.filter((s) => typeof s === "string" && s.trim());
        }
        if (typeof body.newPin === "string" && body.newPin.trim()) {
          if (!isDirectLoopback(req)) {
            sendJson(res, 403, { error: "修改访问口令仅允许本机操作" });
            return;
          }
          next = updatePin(next, body.newPin);
        }
        powerGate.replaceConfig(next);
        if (typeof body.browserBridgeEnabled === "boolean") {
          powerGate.setBrowserBridgeEnabled(body.browserBridgeEnabled, (aid) => chatEngine.abortAgent(aid));
          events.publish({ type: "agents.changed", agents: powerGate.listAgents() });
        }
        sendJson(res, 200, { ok: true, agents: powerGate.listAgents() });
        return;
      }

      // Agents & Power Gate
      if (pathname === "/api/agents" && method === "GET") {
        sendJson(res, 200, { agents: powerGate.listAgents() });
        return;
      }

      const agentPowerMatch = /^\/api\/agents\/([^/]+)\/power$/.exec(pathname);
      if (agentPowerMatch && method === "POST") {
        const id = decodeURIComponent(agentPowerMatch[1]);
        if (!isAgentId(id)) {
          sendJson(res, 404, { error: "未知的 AI 成员" });
          return;
        }
        const body = await readJson<{ power?: AgentPowerState }>(req);
        if (body.power !== "on" && body.power !== "off") {
          sendJson(res, 400, { error: "power 必须为 on 或 off" });
          return;
        }
        const updated = powerGate.setPower(id, body.power, () => chatEngine.abortAgent(id));
        if (body.power === "on" && (id === "doubao" || id === "workbuddy")) {
          prewarmDomesticAgent(id);
        }
        events.publish({ type: "agents.changed", agents: powerGate.listAgents() });
        sendJson(res, 200, { agent: updated, agents: powerGate.listAgents() });
        return;
      }

      const agentModelsMatch = /^\/api\/agents\/([^/]+)\/models$/.exec(pathname);
      if (agentModelsMatch && method === "GET") {
        const id = decodeURIComponent(agentModelsMatch[1]);
        if (!isAgentId(id)) {
          sendJson(res, 404, { error: "未知的 AI 成员" });
          return;
        }
        powerGate.assertCallable(id);
        const adapter = effectiveAdapterResolver(id);
        if (!adapter) {
          sendJson(res, 403, { error: "该 AI 无可用适配器", code: "AGENT_LOCKED" });
          return;
        }
        const force = url.searchParams.get("refresh") === "1";
        const list = await adapter.listModels(powerGate.getConfig().defaultWorkDir, force);
        sendJson(res, 200, list);
        return;
      }

      const agentPatchMatch = /^\/api\/agents\/([^/]+)$/.exec(pathname);
      if (agentPatchMatch && method === "PATCH") {
        const id = decodeURIComponent(agentPatchMatch[1]);
        if (!isAgentId(id)) {
          sendJson(res, 404, { error: "未知的 AI 成员" });
          return;
        }
        const body = await readJson<{
          capability?: AgentCapability;
          model?: string;
          effort?: string;
          defaultRole?: AgentRolePreset;
          toggleFavoriteModel?: string;
        }>(req);
        if (body.capability === "work_chat" || body.capability === "chat_only") {
          powerGate.setCapability(id, body.capability);
        }
        if (body.model !== undefined || body.effort !== undefined) {
          powerGate.setModel(id, body.model, body.effort);
        }
        if (body.defaultRole === "executor" || body.defaultRole === "critic" || body.defaultRole === "thinker") {
          powerGate.setDefaultRole(id, body.defaultRole);
        }
        if (typeof body.toggleFavoriteModel === "string" && body.toggleFavoriteModel.trim()) {
          powerGate.toggleFavoriteModel(id, body.toggleFavoriteModel.trim());
        }
        events.publish({ type: "agents.changed", agents: powerGate.listAgents() });
        sendJson(res, 200, { agent: powerGate.getAgent(id), agents: powerGate.listAgents() });
        return;
      }

      // Native Windows folder picker (localhost only)
      if (pathname === "/api/system/pick-folder" && method === "POST") {
        if (!isDirectLoopback(req)) {
          sendJson(res, 403, { error: "选择本地文件夹仅支持在本机电脑浏览器中使用" });
          return;
        }
        const body = await readJson<{ initialPath?: string }>(req);
        const initDir = body.initialPath?.trim() && fs.existsSync(body.initialPath.trim()) ? body.initialPath.trim() : "";
        const psScript = [
          "Add-Type -AssemblyName System.Windows.Forms",
          "$f = New-Object System.Windows.Forms.Form",
          "$f.TopMost = $true",
          "$f.StartPosition = 'CenterScreen'",
          "$f.Opacity = 0",
          "$f.ShowInTaskbar = $false",
          "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
          "$d.Description = '选择项目本地文件夹（AI 工作区与 Git 审查目录）'",
          "$d.ShowNewFolderButton = $true",
          initDir ? `$d.SelectedPath = '${initDir.replace(/'/g, "''")}'` : "",
          "$res = $d.ShowDialog($f)",
          "$f.Dispose()",
          "if ($res -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }",
        ]
          .filter(Boolean)
          .join("; ");
        const picked = await new Promise<{ path: string | null; error?: string }>((resolve) => {
          execFile(
            "powershell.exe",
            ["-NoProfile", "-STA", "-Command", `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${psScript}`],
            { timeout: 120_000, windowsHide: true },
            (err, stdout) => {
              if (err) {
                resolve({ path: null, error: err.message });
                return;
              }
              const trimmed = String(stdout ?? "").trim();
              resolve({ path: trimmed || null });
            }
          );
        });
        if (picked.error) {
          sendJson(res, 500, { error: `打开文件夹选择器失败：${picked.error}` });
          return;
        }
        sendJson(res, 200, { ok: true, canceled: !picked.path, path: picked.path });
        return;
      }

      // Projects (local folder workspaces)
      const ensureProjectWorkDir = (rawDir: string): string => {
        const resolved = path.resolve(rawDir.trim());
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
          throw new Error(`文件夹不存在或不是有效目录：${resolved}`);
        }
        const safe = validateWorkDir(resolved, [resolved], internalForbiddenRoots);
        const cfg = powerGate.getConfig();
        if (!cfg.workDirWhitelist.some((w) => path.resolve(w).toLowerCase() === safe.toLowerCase())) {
          powerGate.replaceConfig({ ...cfg, workDirWhitelist: [...cfg.workDirWhitelist, safe] });
        }
        return safe;
      };

      if (pathname === "/api/projects" && method === "GET") {
        sendJson(res, 200, { projects: db.listProjects() });
        return;
      }
      if (pathname === "/api/projects" && method === "POST") {
        if (!isDirectLoopback(req)) {
          sendJson(res, 403, { error: "添加本地项目仅允许本机操作" });
          return;
        }
        const body = await readJson<{ name?: string; workDir?: string; verifyCommand?: string | null; openConversation?: boolean }>(req);
        if (!body.workDir?.trim()) {
          sendJson(res, 400, { error: "请先选择本地文件夹路径" });
          return;
        }
        let safeDir: string;
        try {
          safeDir = ensureProjectWorkDir(body.workDir);
        } catch (e) {
          sendJson(res, 403, { error: e instanceof Error ? e.message : "工作目录无效或被禁止" });
          return;
        }
        const project = db.createProject({ name: body.name, workDir: safeDir, verifyCommand: body.verifyCommand });
        let conversation = null;
        if (body.openConversation !== false) {
          conversation = db.createConversation({
            title: `${project.name} · 协作`,
            projectId: project.id,
            workDir: project.workDir,
          });
          events.publish({ type: "conversation.upsert", conversation });
        }
        sendJson(res, 201, { project, conversation });
        return;
      }

      const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(pathname);
      if (projectMatch) {
        const projectId = decodeURIComponent(projectMatch[1]);
        if (method === "PATCH") {
          if (!isDirectLoopback(req)) {
            sendJson(res, 403, { error: "修改项目仅允许本机操作" });
            return;
          }
          const body = await readJson<{ name?: string; workDir?: string; verifyCommand?: string | null }>(req);
          let nextDir: string | undefined;
          if (body.workDir !== undefined) {
            try {
              nextDir = ensureProjectWorkDir(body.workDir);
            } catch (e) {
              sendJson(res, 403, { error: e instanceof Error ? e.message : "工作目录无效或被禁止" });
              return;
            }
          }
          const updated = db.updateProject(projectId, { name: body.name, workDir: nextDir, verifyCommand: body.verifyCommand });
          if (!updated) {
            sendJson(res, 404, { error: "项目不存在" });
            return;
          }
          if (nextDir) {
            for (const c of db.listConversations()) {
              if (c.projectId === projectId) {
                events.publish({ type: "conversation.upsert", conversation: c });
              }
            }
          }
          sendJson(res, 200, { project: updated });
          return;
        }
        if (method === "DELETE") {
          db.deleteProject(projectId);
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // Standing Bots (Orca Bots style: SOUL.md + MEMORY.md + schedules + event triggers)
      if (pathname === "/api/project-memory" && method === "GET") {
        const wd = url.searchParams.get("workDir")?.trim() || powerGate.getConfig().defaultWorkDir;
        sendJson(res, 200, { workDir: wd, content: projectMemory.read(wd) });
        return;
      }
      if (pathname === "/api/project-memory" && method === "PUT") {
        if (!isDirectLoopback(req)) {
          sendJson(res, 403, { error: "修改项目共享记忆仅允许本机操作" });
          return;
        }
        const body = await readJson<{ workDir?: string; content?: string }>(req);
        const wd = body.workDir?.trim() || powerGate.getConfig().defaultWorkDir;
        const saved = projectMemory.write(wd, String(body.content ?? ""));
        sendJson(res, 200, { workDir: wd, content: saved });
        return;
      }

      if (pathname === "/api/bots" && method === "GET") {
        sendJson(res, 200, { bots: bots.listBots(), templates: BOT_TEMPLATES });
        return;
      }
      if (pathname === "/api/bots" && method === "POST") {
        if (!isDirectLoopback(req)) {
          sendJson(res, 403, { error: "创建常驻 Bot 仅允许本机操作" });
          return;
        }
        const body = await readJson<{
          name?: string;
          emoji?: string;
          description?: string;
          agentId?: "doubao" | "workbuddy" | "trae";
          capability?: "chat_only" | "work_chat";
          conversationId?: string;
          workDir?: string;
          scheduleMinutes?: number;
          triggerEvents?: Array<"worktree_ready" | "orchestration_concluded">;
          enabled?: boolean;
          soul?: string;
          memory?: string;
        }>(req);
        const cfg = powerGate.getConfig();
        let safeDir = cfg.defaultWorkDir;
        if (body.workDir?.trim()) {
          try {
            safeDir = ensureProjectWorkDir(body.workDir);
          } catch (e) {
            sendJson(res, 403, { error: e instanceof Error ? e.message : "工作目录无效或被禁止" });
            return;
          }
        }
        try {
          const created = bots.createBot({
            name: body.name?.trim() || "常驻助手",
            emoji: body.emoji,
            description: body.description,
            agentId: body.agentId,
            capability: body.capability,
            conversationId: body.conversationId,
            workDir: safeDir,
            scheduleMinutes: body.scheduleMinutes,
            triggerEvents: body.triggerEvents,
            enabled: body.enabled,
            soul: body.soul,
            memory: body.memory,
          });
          sendJson(res, 201, { bot: created });
        } catch (e) {
          sendJson(res, 400, { error: e instanceof Error ? e.message : "创建 Bot 失败" });
        }
        return;
      }

      const botRunMatch = /^\/api\/bots\/([^/]+)\/run$/.exec(pathname);
      if (botRunMatch && method === "POST") {
        const botId = decodeURIComponent(botRunMatch[1]);
        try {
          const result = await bots.runBot(botId, "manual");
          sendJson(res, 200, result);
        } catch (e) {
          sendJson(res, 400, { error: e instanceof Error ? e.message : "执行 Bot 失败" });
        }
        return;
      }

      const botTidyMatch = /^\/api\/bots\/([^/]+)\/tidy-memory$/.exec(pathname);
      if (botTidyMatch && method === "POST") {
        if (!isDirectLoopback(req)) {
          sendJson(res, 403, { error: "整理 Bot 记忆仅允许本机操作" });
          return;
        }
        const botId = decodeURIComponent(botTidyMatch[1]);
        try {
          const result = await bots.tidyBotMemory(botId);
          sendJson(res, 200, result);
        } catch (e) {
          sendJson(res, 400, { error: e instanceof Error ? e.message : "整理 MEMORY.md 失败" });
        }
        return;
      }

      // Orca-style Bot Suggestions Inbox (list / accept -> Captain / dismiss / delete)
      if (pathname === "/api/bot-suggestions" && method === "GET") {
        const convId = url.searchParams.get("conversationId") || undefined;
        const botId = url.searchParams.get("botId") || undefined;
        const rawStatus = url.searchParams.get("status");
        const status: BotSuggestionStatus | "all" =
          rawStatus === "open" || rawStatus === "started" || rawStatus === "dismissed" || rawStatus === "all"
            ? rawStatus
            : "all";
        sendJson(res, 200, {
          suggestions: bots.listSuggestions({ conversationId: convId, botId, status }),
        });
        return;
      }

      const sugAcceptMatch = /^\/api\/bot-suggestions\/([^/]+)\/accept$/.exec(pathname);
      if (sugAcceptMatch && method === "POST") {
        const sugId = decodeURIComponent(sugAcceptMatch[1]);
        const sug = bots.suggestions.get(sugId);
        if (!sug) {
          sendJson(res, 404, { error: "建议不存在" });
          return;
        }
        if (sug.status !== "open") {
          sendJson(res, 409, { error: "该建议已处理，无需重复交办" });
          return;
        }
        const targetConv = db.getConversation(sug.conversationId) ?? db.getConversation("hall");
        if (!targetConv) {
          sendJson(res, 404, { error: "目标话题不存在" });
          return;
        }
        const body = await readJson<{
          facilitatorId?: AgentId;
          facilitatorModel?: string;
          facilitatorEffort?: string;
        }>(req).catch(() => ({} as { facilitatorId?: AgentId; facilitatorModel?: string; facilitatorEffort?: string }));
        const cfg = powerGate.getConfig();
        const online = powerGate.onlineAgentIds();
        const facId =
          body.facilitatorId && online.includes(body.facilitatorId)
            ? body.facilitatorId
            : online.includes(cfg.orchestration.defaultFacilitator)
              ? cfg.orchestration.defaultFacilitator
              : online[0];
        if (!facId) {
          sendJson(res, 403, { error: "当前没有在线 AI，请先在电源总闸启动成员", code: "AGENT_POWER_OFF" });
          return;
        }
        powerGate.assertCallable(facId);
        const inheritFacDefaults = facId === cfg.orchestration.defaultFacilitator;
        const updated = bots.markSuggestionStarted(sug.id);
        const goal = [
          `[${sug.botEmoji} ${sug.botName} 建议] ${sug.title}`,
          sug.why ? `依据：${sug.why}` : "",
          `执行要求：${sug.ask}`,
          sug.link ? `相关文件/路径：${sug.link}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        void orchestrator
          .start(targetConv.id, {
            facilitatorId: facId,
            facilitatorModel:
              typeof body.facilitatorModel === "string"
                ? body.facilitatorModel
                : inheritFacDefaults
                  ? cfg.orchestration.facilitatorModel
                  : undefined,
            facilitatorEffort:
              typeof body.facilitatorEffort === "string"
                ? body.facilitatorEffort
                : inheritFacDefaults
                  ? cfg.orchestration.facilitatorEffort
                  : undefined,
            goal,
            requireApproval: cfg.orchestration.requireApprovalBeforeDispatch,
          })
          .then((run) => {
            if (run?.id) bots.markSuggestionStarted(sug.id, run.id);
          })
          .catch((err) => {
            const rolledBack = bots.suggestions.updateStatus(sug.id, "open");
            if (rolledBack) events.publish({ type: "bot.suggestion.upsert", suggestion: rolledBack });
            events.publish({
              type: "notify",
              title: "建议交办启动失败",
              body: err instanceof Error ? err.message : "主理人启动失败，建议已退回待处理",
              conversationId: targetConv.id,
              kind: "heartbeat",
            });
          });
        sendJson(res, 202, { ok: true, suggestion: updated ?? sug });
        return;
      }

      const sugDismissMatch = /^\/api\/bot-suggestions\/([^/]+)\/dismiss$/.exec(pathname);
      if (sugDismissMatch && method === "POST") {
        const sugId = decodeURIComponent(sugDismissMatch[1]);
        const body = await readJson<{ reason?: string }>(req).catch(() => ({} as { reason?: string }));
        const updated = bots.dismissSuggestion(sugId, body.reason);
        if (!updated) {
          sendJson(res, 404, { error: "建议不存在" });
          return;
        }
        sendJson(res, 200, { ok: true, suggestion: updated });
        return;
      }

      const sugDeleteMatch = /^\/api\/bot-suggestions\/([^/]+)$/.exec(pathname);
      if (sugDeleteMatch && method === "DELETE") {
        const sugId = decodeURIComponent(sugDeleteMatch[1]);
        const ok = bots.deleteSuggestion(sugId);
        if (!ok) {
          sendJson(res, 404, { error: "建议不存在" });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      const botDetailMatch = /^\/api\/bots\/([^/]+)$/.exec(pathname);
      if (botDetailMatch) {
        const botId = decodeURIComponent(botDetailMatch[1]);
        if (method === "PATCH") {
          if (!isDirectLoopback(req)) {
            sendJson(res, 403, { error: "修改常驻 Bot 仅允许本机操作" });
            return;
          }
          const body = await readJson<{
            name?: string;
            emoji?: string;
            description?: string;
            agentId?: "doubao" | "workbuddy" | "trae";
            capability?: "chat_only" | "work_chat";
            conversationId?: string;
            workDir?: string;
            scheduleMinutes?: number;
            triggerEvents?: Array<"worktree_ready" | "orchestration_concluded">;
            enabled?: boolean;
            soul?: string;
            memory?: string;
          }>(req);
          let nextDir: string | undefined;
          if (body.workDir !== undefined && body.workDir.trim()) {
            try {
              nextDir = ensureProjectWorkDir(body.workDir);
            } catch (e) {
              sendJson(res, 403, { error: e instanceof Error ? e.message : "工作目录无效或被禁止" });
              return;
            }
          }
          try {
            const updated = bots.updateBot(botId, { ...body, workDir: nextDir });
            if (!updated) {
              sendJson(res, 404, { error: "Bot 不存在" });
              return;
            }
            sendJson(res, 200, { bot: updated });
          } catch (e) {
            sendJson(res, 400, { error: e instanceof Error ? e.message : "修改 Bot 失败" });
          }
          return;
        }
        if (method === "DELETE") {
          if (!isDirectLoopback(req)) {
            sendJson(res, 403, { error: "删除常驻 Bot 仅允许本机操作" });
            return;
          }
          bots.deleteBot(botId);
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // Conversations
      if (pathname === "/api/conversations" && method === "GET") {
        sendJson(res, 200, { conversations: db.listConversations() });
        return;
      }
      if (pathname === "/api/conversations" && method === "POST") {
        const body = await readJson<{ title?: string; workDir?: string; isPinned?: boolean; projectId?: string }>(req);
        const cfg = powerGate.getConfig();
        let chosenWorkDir = cfg.defaultWorkDir;
        const linkedProject = body.projectId ? db.getProject(body.projectId) : null;
        if (linkedProject) {
          chosenWorkDir = linkedProject.workDir;
        }
        if (body.workDir?.trim()) {
          if (!isDirectLoopback(req)) {
            sendJson(res, 403, { error: "指定自定义工作目录仅允许本机操作" });
            return;
          }
          try {
            chosenWorkDir = ensureProjectWorkDir(body.workDir);
          } catch (e) {
            sendJson(res, 403, { error: e instanceof Error ? e.message : "工作目录不在白名单或被禁止" });
            return;
          }
        }
        const conv = db.createConversation({
          title: body.title?.trim() || (linkedProject ? `${linkedProject.name} · 新话题` : "新话题"),
          projectId: linkedProject?.id ?? null,
          workDir: chosenWorkDir,
          isPinned: Boolean(body.isPinned),
        });
        events.publish({ type: "conversation.upsert", conversation: conv });
        sendJson(res, 201, { conversation: conv });
        return;
      }

      const convDetailMatch = /^\/api\/conversations\/([^/]+)$/.exec(pathname);
      if (convDetailMatch) {
        const id = decodeURIComponent(convDetailMatch[1]);
        if (method === "GET") {
          const conv = db.getConversation(id);
          if (!conv) {
            sendJson(res, 404, { error: "会话不存在" });
            return;
          }
          sendJson(res, 200, {
            conversation: conv,
            messages: db.listMessages(id),
            artifacts: db.listArtifacts(id),
            memories: db.listMemories(id),
            tasks: db.listTasks(id),
            orchestrations: db.listOrchestrations(id),
            races: horseRace.listRaces(id),
            moderatorStatus: moderator.getStatus(id),
          });
          return;
        }
        if (method === "PATCH") {
          const body = await readJson<{
            title?: string;
            isPinned?: boolean;
            workDir?: string;
            activeAgents?: AgentId[];
            mutedAgents?: AgentId[];
            board?: string | null;
            heartbeatEnabled?: boolean;
          }>(req);
          if (body.workDir !== undefined) {
            if (!isDirectLoopback(req)) {
              sendJson(res, 403, { error: "修改工作目录仅允许本机操作" });
              return;
            }
            try {
              body.workDir = ensureProjectWorkDir(body.workDir);
            } catch (e) {
              sendJson(res, 403, { error: e instanceof Error ? e.message : "工作目录不在白名单或被禁止" });
              return;
            }
          }
          const prevConv = db.getConversation(id);
          const updated = db.updateConversation(id, body);
          if (!updated) {
            sendJson(res, 404, { error: "会话不存在" });
            return;
          }
          if (body.workDir !== undefined && prevConv && prevConv.workDir.toLowerCase() !== updated.workDir.toLowerCase()) {
            chatEngine.resetWarmSessions(id);
          }
          events.publish({ type: "conversation.upsert", conversation: updated });
          sendJson(res, 200, { conversation: updated });
          return;
        }
        if (method === "DELETE") {
          moderator.stop(id);
          orchestrator.stopByConversation(id);
          for (const r of horseRace.listRaces(id)) {
            if (r.phase === "racing" || r.phase === "verifying" || r.phase === "judging") {
              horseRace.stopRace(r.id);
            }
          }
          chatEngine.abortConversation(id);
          chatEngine.resetWarmSessions(id);
          const activeWts = db.listWorktrees(id).filter((w) => w.status === "active");
          for (const wt of activeWts) {
            await discardWorktree({ repoDir: wt.repoDir, worktreePath: wt.worktreePath, branch: wt.branch }).catch(() => {});
          }
          db.deleteConversation(id);
          const uploadDirForConv = path.join(uploadsDir, id);
          if (fs.existsSync(uploadDirForConv)) {
            fs.rmSync(uploadDirForConv, { recursive: true, force: true });
          }
          events.publish({ type: "conversation.delete", conversationId: id });
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // Send message
      const convMsgsMatch = /^\/api\/conversations\/([^/]+)\/messages$/.exec(pathname);
      if (convMsgsMatch && method === "POST") {
        const id = decodeURIComponent(convMsgsMatch[1]);
        const body = await readJson<{
          text?: string;
          targetAgents?: AgentId[];
          quoteMessageId?: string | null;
          attachmentIds?: string[];
          skillPrompt?: string;
          sourceChannel?: "web" | "mobile";
        }>(req);
        const result = await chatEngine.sendUserMessage(id, {
          text: String(body.text ?? ""),
          targetAgents: body.targetAgents,
          quoteMessageId: body.quoteMessageId,
          attachmentIds: body.attachmentIds,
          skillPrompt: body.skillPrompt,
          sourceChannel: body.sourceChannel ?? "web",
        });
        // Detach promise errors cleanly (errors are persisted per message)
        void result.done.catch(() => {});
        sendJson(res, 202, { userMessage: result.userMessage, targets: result.targets });
        return;
      }

      // QQ-style 1v1 DM conversation with any AI
      const dmMatch = /^\/api\/conversations\/dm\/([a-z]+)$/.exec(pathname);
      if (dmMatch && method === "POST") {
        const agentId = dmMatch[1] as AgentId;
        const conv = chatEngine.ensureDmConversation(agentId);
        sendJson(res, 200, { conversation: conv });
        return;
      }

      // Muse-style proactive heartbeat check on demand
      const hbMatch = /^\/api\/conversations\/([^/]+)\/heartbeat$/.exec(pathname);
      if (hbMatch && method === "POST") {
        const id = decodeURIComponent(hbMatch[1]);
        const result = await heartbeat.runCheck(id);
        sendJson(res, 200, result);
        return;
      }

      // Stop a running message
      const msgStopMatch = /^\/api\/messages\/([^/]+)\/stop$/.exec(pathname);
      if (msgStopMatch && method === "POST") {
        const msgId = decodeURIComponent(msgStopMatch[1]);
        const stopped = chatEngine.stopMessage(msgId);
        sendJson(res, 200, { stopped });
        return;
      }

      // Single-message retry (with optional model override)
      const msgRetryMatch = /^\/api\/messages\/([^/]+)\/retry$/.exec(pathname);
      if (msgRetryMatch && method === "POST") {
        const msgId = decodeURIComponent(msgRetryMatch[1]);
        const body = await readJson<{ model?: string }>(req).catch(() => ({} as { model?: string }));
        const run = chatEngine.retryMessage(msgId, body.model);
        void run.done.catch(() => {});
        sendJson(res, 202, { ok: true });
        return;
      }

      // One-click handoff: pass a Brain/discussion bubble to a Worker AI (Doubao/WorkBuddy)
      const msgHandoffMatch = /^\/api\/messages\/([^/]+)\/handoff$/.exec(pathname);
      if (msgHandoffMatch && method === "POST") {
        const msgId = decodeURIComponent(msgHandoffMatch[1]);
        const body = await readJson<{ targetAgentId?: AgentId }>(req);
        const target = (body.targetAgentId || "doubao") as AgentId;
        const run = chatEngine.handoffMessageToWorker(msgId, target);
        void run.done.catch(() => {});
        sendJson(res, 202, { ok: true, targetAgentId: target });
        return;
      }

      // Peer review
      const peerMatch = /^\/api\/conversations\/([^/]+)\/peer-review$/.exec(pathname);
      if (peerMatch && method === "POST") {
        const id = decodeURIComponent(peerMatch[1]);
        const body = await readJson<{ anchorMessageId?: string }>(req);
        const run = chatEngine.triggerPeerReview(id, body.anchorMessageId);
        void run.done.catch(() => {});
        sendJson(res, 202, { ok: true });
        return;
      }

      // Split hall to topic
      const splitMatch = /^\/api\/conversations\/([^/]+)\/split$/.exec(pathname);
      if (splitMatch && method === "POST") {
        const body = await readJson<{ fromMessageId?: string; title?: string }>(req);
        const topic = chatEngine.splitHallToTopic(body.fromMessageId, body.title);
        sendJson(res, 201, { conversation: topic });
        return;
      }

      // Branch from conversation with memory inheritance
      const branchMatch = /^\/api\/conversations\/([^/]+)\/branch$/.exec(pathname);
      if (branchMatch && method === "POST") {
        const id = decodeURIComponent(branchMatch[1]);
        const body = await readJson<{ anchorMessageId?: string; title?: string }>(req);
        const branch = chatEngine.branchFromConversation(id, body.anchorMessageId, body.title);
        sendJson(res, 201, { conversation: branch });
        return;
      }

      // Moderator start / interject / stop
      const modStartMatch = /^\/api\/conversations\/([^/]+)\/moderator\/start$/.exec(pathname);
      if (modStartMatch && method === "POST") {
        const id = decodeURIComponent(modStartMatch[1]);
        const body = await readJson<{ config: ModeratorConfig; topic?: string }>(req);
        if (!body.config) {
          sendJson(res, 400, { error: "缺少主理人配置" });
          return;
        }
        // Validate facilitator & unmuted participants upfront so errors return 403/400 synchronously
        powerGate.assertCallable(body.config.facilitator);
        const modConv = db.getConversation(id);
        if (!modConv) {
          sendJson(res, 404, { error: "会话不存在" });
          return;
        }
        const modMuted = new Set(modConv.mutedAgents ?? []);
        const modOnline = powerGate.onlineAgentIds();
        const modCandidates = (body.config.participants?.length ? body.config.participants : modOnline).filter(
          (aid) => modOnline.includes(aid) && !modMuted.has(aid)
        );
        if (modCandidates.length === 0) {
          sendJson(res, 400, { error: "当前没有未禁言的在线 AI，请先解除禁言或在电源总闸启动成员" });
          return;
        }
        void moderator.start(id, body.config, body.topic).catch(() => {});
        sendJson(res, 202, { ok: true, status: moderator.getStatus(id) });
        return;
      }

      const modInterjectMatch = /^\/api\/conversations\/([^/]+)\/moderator\/interject$/.exec(pathname);
      if (modInterjectMatch && method === "POST") {
        const id = decodeURIComponent(modInterjectMatch[1]);
        const body = await readJson<{ text?: string; mode?: "gentle" | "force"; attachmentIds?: string[] }>(req);
        moderator.interject(id, String(body.text ?? ""), body.mode === "force" ? "force" : "gentle", body.attachmentIds);
        sendJson(res, 200, { ok: true, status: moderator.getStatus(id) });
        return;
      }

      const modStopMatch = /^\/api\/conversations\/([^/]+)\/moderator\/stop$/.exec(pathname);
      if (modStopMatch && method === "POST") {
        const id = decodeURIComponent(modStopMatch[1]);
        moderator.stop(id);
        sendJson(res, 200, { ok: true, status: moderator.getStatus(id) });
        return;
      }

      const modConcludeMatch = /^\/api\/conversations\/([^/]+)\/moderator\/conclude$/.exec(pathname);
      if (modConcludeMatch && method === "POST") {
        const id = decodeURIComponent(modConcludeMatch[1]);
        moderator.concludeNow(id);
        sendJson(res, 200, { ok: true, status: moderator.getStatus(id) });
        return;
      }

      // Grok-style Smart Unified Lead Orchestration endpoint
      const orchStartMatch = /^\/api\/conversations\/([^/]+)\/orchestrate$/.exec(pathname);
      if (orchStartMatch && method === "POST") {
        const id = decodeURIComponent(orchStartMatch[1]);
        const body = await readJson<{
          facilitatorId?: AgentId;
          facilitatorModel?: string;
          facilitatorEffort?: string;
          goal?: string;
          requireApproval?: boolean;
          participants?: AgentId[];
          attachmentIds?: string[];
          sourceChannel?: "web" | "mobile";
        }>(req);
        const cfg = powerGate.getConfig();
        const online = powerGate.onlineAgentIds();
        const facId =
          body.facilitatorId && online.includes(body.facilitatorId)
            ? body.facilitatorId
            : online.includes(cfg.orchestration.defaultFacilitator)
              ? cfg.orchestration.defaultFacilitator
              : online[0];
        if (!facId) {
          sendJson(res, 403, { error: "当前没有在线 AI，请先在电源总闸启动成员", code: "AGENT_POWER_OFF" });
          return;
        }
        powerGate.assertCallable(facId);
        const orchConv = db.getConversation(id);
        if (!orchConv) {
          sendJson(res, 404, { error: "会话不存在" });
          return;
        }
        const orchMuted = new Set(orchConv.mutedAgents ?? []);
        const orchParticipants = (body.participants?.length ? body.participants : online).filter(
          (aid) => online.includes(aid) && !orchMuted.has(aid)
        );
        if (orchParticipants.length === 0) {
          sendJson(res, 400, { error: "当前没有未禁言的在线 AI，请先解除禁言或在电源总闸启动成员" });
          return;
        }
        void orchestrator
          .start(id, {
            facilitatorId: facId,
            facilitatorModel:
              typeof body.facilitatorModel === "string" ? body.facilitatorModel : cfg.orchestration.facilitatorModel,
            facilitatorEffort:
              typeof body.facilitatorEffort === "string" ? body.facilitatorEffort : cfg.orchestration.facilitatorEffort,
            goal: String(body.goal ?? ""),
            requireApproval:
              typeof body.requireApproval === "boolean"
                ? body.requireApproval
                : cfg.orchestration.requireApprovalBeforeDispatch,
            participants: body.participants,
            attachmentIds: body.attachmentIds,
            sourceChannel: body.sourceChannel,
          })
          .catch(() => {});
        sendJson(res, 202, { ok: true });
        return;
      }

      const orchApproveMatch = /^\/api\/orchestrations\/([^/]+)\/approve$/.exec(pathname);
      if (orchApproveMatch && method === "POST") {
        const orchId = decodeURIComponent(orchApproveMatch[1]);
        void orchestrator.approve(orchId).catch(() => {});
        sendJson(res, 202, { ok: true });
        return;
      }

      const orchReworkMatch = /^\/api\/orchestrations\/([^/]+)\/rework$/.exec(pathname);
      if (orchReworkMatch && method === "POST") {
        const orchId = decodeURIComponent(orchReworkMatch[1]);
        const body = await readJson<{ subtaskId?: string; note?: string }>(req);
        if (!body.subtaskId) {
          sendJson(res, 400, { error: "缺少 subtaskId" });
          return;
        }
        void orchestrator.reworkSubtask(orchId, body.subtaskId, body.note).catch(() => {});
        sendJson(res, 202, { ok: true });
        return;
      }

      const orchStopMatch = /^\/api\/orchestrations\/([^/]+)\/stop$/.exec(pathname);
      if (orchStopMatch && method === "POST") {
        const orchId = decodeURIComponent(orchStopMatch[1]);
        const stopped = orchestrator.stop(orchId);
        sendJson(res, 200, { orchestration: stopped });
        return;
      }

      // Free Dual-Worker Horse Race (豆包 vs WorkBuddy isolated worktrees + Verify Gate + Brain Judge)
      const raceListMatch = /^\/api\/conversations\/([^/]+)\/races$/.exec(pathname);
      if (raceListMatch && method === "GET") {
        const convId = decodeURIComponent(raceListMatch[1]);
        sendJson(res, 200, { races: horseRace.listRaces(convId) });
        return;
      }

      const raceStartMatch = /^\/api\/conversations\/([^/]+)\/race$/.exec(pathname);
      if (raceStartMatch && method === "POST") {
        const convId = decodeURIComponent(raceStartMatch[1]);
        if (!db.getConversation(convId)) {
          sendJson(res, 404, { error: "会话不存在" });
          return;
        }
        const body = await readJson<{
          goal?: string;
          racers?: DomesticAgentId[];
          judgeAgentId?: AgentId;
          judgeModel?: string;
          judgeEffort?: string;
          verifyCommand?: string;
          attachmentIds?: string[];
        }>(req);
        const goal = String(body.goal ?? "").trim();
        if (!goal) {
          sendJson(res, 400, { error: "请输入双人赛马任务目标" });
          return;
        }
        if (typeof body.verifyCommand === "string" && body.verifyCommand.trim() && !isDirectLoopback(req)) {
          sendJson(res, 403, { error: "自定义实测命令仅允许本机操作" });
          return;
        }
        const requestedRacers =
          Array.isArray(body.racers) && body.racers.length > 0
            ? Array.from(
                new Set(
                  body.racers.filter(
                    (r): r is DomesticAgentId => r === "doubao" || r === "workbuddy" || r === "trae"
                  )
                )
              )
            : undefined;
        let onlineRacers: DomesticAgentId[];
        try {
          onlineRacers = horseRace.resolveRacers(requestedRacers);
        } catch (e) {
          sendJson(res, 403, {
            error: e instanceof Error ? e.message : "双人赛马需要至少 2 位国内干将通电",
            code: "AGENT_POWER_OFF",
          });
          return;
        }
        const attachmentIds = Array.isArray(body.attachmentIds)
          ? body.attachmentIds.filter((aid): aid is string => typeof aid === "string" && aid.trim().length > 0)
          : undefined;
        const cfg = powerGate.getConfig();
        const judgeAgentId =
          body.judgeAgentId && isAgentId(body.judgeAgentId) ? body.judgeAgentId : cfg.orchestration.defaultFacilitator;
        const inheritJudgeDefaults = judgeAgentId === cfg.orchestration.defaultFacilitator;
        void horseRace
          .startRace(convId, {
            goal,
            racers: onlineRacers,
            judgeAgentId,
            judgeModel:
              typeof body.judgeModel === "string"
                ? body.judgeModel
                : inheritJudgeDefaults
                  ? cfg.orchestration.facilitatorModel
                  : undefined,
            judgeEffort:
              typeof body.judgeEffort === "string"
                ? body.judgeEffort
                : inheritJudgeDefaults
                  ? cfg.orchestration.facilitatorEffort
                  : undefined,
            verifyCommand:
              isDirectLoopback(req) && typeof body.verifyCommand === "string" ? body.verifyCommand : undefined,
            attachmentIds,
          })
          .catch((err) => {
            events.publish({
              type: "notify",
              title: "双人赛马启动失败",
              body: err instanceof Error ? err.message : "双人赛马执行异常",
              conversationId: convId,
              kind: "heartbeat",
            });
          });
        sendJson(res, 202, { ok: true });
        return;
      }

      const raceMergeMatch = /^\/api\/races\/([^/]+)\/merge$/.exec(pathname);
      if (raceMergeMatch && method === "POST") {
        const raceId = decodeURIComponent(raceMergeMatch[1]);
        const body = await readJson<{ agentId?: DomesticAgentId }>(req).catch(() => ({} as { agentId?: DomesticAgentId }));
        try {
          const result = await horseRace.mergeWinner(raceId, body.agentId);
          sendJson(res, result.ok ? 200 : result.conflict ? 409 : 400, result);
        } catch (e) {
          sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : "合并赢家失败" });
        }
        return;
      }

      const raceDiscardMatch = /^\/api\/races\/([^/]+)\/discard$/.exec(pathname);
      if (raceDiscardMatch && method === "POST") {
        const raceId = decodeURIComponent(raceDiscardMatch[1]);
        try {
          const race = await horseRace.discardAll(raceId);
          sendJson(res, 200, { ok: true, race });
        } catch (e) {
          sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : "丢弃赛马沙箱失败" });
        }
        return;
      }

      const raceStopMatch = /^\/api\/races\/([^/]+)\/stop$/.exec(pathname);
      if (raceStopMatch && method === "POST") {
        const raceId = decodeURIComponent(raceStopMatch[1]);
        const stopped = horseRace.stopRace(raceId);
        sendJson(res, 200, { ok: stopped, race: horseRace.getRace(raceId) });
        return;
      }

      // Uploads (JSON base64 for simplicity across desktop & mobile browsers)
      const uploadMatch = /^\/api\/conversations\/([^/]+)\/uploads$/.exec(pathname);
      if (uploadMatch && method === "POST") {
        const convId = decodeURIComponent(uploadMatch[1]);
        if (!db.getConversation(convId)) {
          sendJson(res, 404, { error: "会话不存在" });
          return;
        }
        const body = await readJson<{ name?: string; dataBase64?: string }>(req);
        if (!body.name || !body.dataBase64) {
          sendJson(res, 400, { error: "缺少文件名或文件内容" });
          return;
        }
        const b64 = body.dataBase64.includes(",") ? body.dataBase64.split(",").pop()! : body.dataBase64;
        const bytes = Buffer.from(b64, "base64");
        const saved = saveConversationUpload(uploadsDir, convId, body.name, bytes);
        const artifact = db.insertArtifact({
          conversationId: convId,
          path: saved.path,
          name: saved.name,
          mime: saved.mime,
          size: saved.size,
          kind: "upload",
        });
        events.publish({ type: "artifact.created", artifact });
        sendJson(res, 201, { artifact });
        return;
      }

      // Recent workspace files & register ad-hoc file for preview
      const recentFilesMatch = /^\/api\/conversations\/([^/]+)\/recent-files$/.exec(pathname);
      if (recentFilesMatch && method === "GET") {
        const convId = decodeURIComponent(recentFilesMatch[1]);
        const conv = db.getConversation(convId);
        if (!conv) {
          sendJson(res, 404, { error: "会话不存在" });
          return;
        }
        sendJson(res, 200, { files: listRecentWorkFiles(conv.workDir, 30) });
        return;
      }

      // Project File Tree (lazy per-directory listing inside conv.workDir)
      const fileTreeMatch = /^\/api\/conversations\/([^/]+)\/files\/tree$/.exec(pathname);
      if (fileTreeMatch && method === "GET") {
        const convId = decodeURIComponent(fileTreeMatch[1]);
        const conv = db.getConversation(convId);
        if (!conv) {
          sendJson(res, 404, { error: "会话不存在" });
          return;
        }
        const relDir = url.searchParams.get("dir")?.trim() || "";
        let targetDir: string;
        try {
          targetDir = relDir
            ? assertPathWithin(path.join(conv.workDir, relDir), [conv.workDir], internalForbiddenRoots)
            : conv.workDir;
        } catch (e) {
          sendJson(res, 403, { error: e instanceof Error ? e.message : "禁止访问该目录" });
          return;
        }
        if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
          sendJson(res, 200, { workDir: conv.workDir, dir: relDir, entries: [] });
          return;
        }
        const SKIP = new Set([".git", "node_modules", ".hub-worktrees", ".next", "dist", "__pycache__"]);
        const rawEntries = fs.readdirSync(targetDir, { withFileTypes: true });
        const entries = rawEntries
          .filter((e) => !SKIP.has(e.name) && !e.name.startsWith(".claude") && !e.name.startsWith(".codex") && !e.name.startsWith(".gemini"))
          .map((e) => {
            const full = path.join(targetDir, e.name);
            const rel = path.relative(conv.workDir, full).replace(/\\/g, "/");
            let size = 0;
            if (!e.isDirectory()) {
              try {
                size = fs.statSync(full).size;
              } catch {
                /* ignore */
              }
            }
            return { name: e.name, path: full, relativePath: rel, isDir: e.isDirectory(), size };
          })
          .sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name)))
          .slice(0, 200);
        sendJson(res, 200, { workDir: conv.workDir, dir: relDir, entries });
        return;
      }

      // Built-in lightweight Project Terminal runner (localhost only!)
      const termRunMatch = /^\/api\/conversations\/([^/]+)\/terminal\/run$/.exec(pathname);
      if (termRunMatch && method === "POST") {
        if (!isDirectLoopback(req)) {
          sendJson(res, 403, { error: "内置终端命令仅允许在本机电脑端执行" });
          return;
        }
        const convId = decodeURIComponent(termRunMatch[1]);
        const conv = db.getConversation(convId);
        if (!conv) {
          sendJson(res, 404, { error: "会话不存在" });
          return;
        }
        const body = await readJson<{ command?: string }>(req);
        const cmd = body.command?.trim() || "";
        if (!cmd) {
          sendJson(res, 400, { error: "请输入要运行的命令" });
          return;
        }
        const result = await runShellCommand(conv.workDir, cmd, 60_000);
        sendJson(res, 200, { result });
        return;
      }

      const previewFileMatch = /^\/api\/conversations\/([^/]+)\/preview-file$/.exec(pathname);
      if (previewFileMatch && method === "POST") {
        const convId = decodeURIComponent(previewFileMatch[1]);
        const conv = db.getConversation(convId);
        if (!conv) {
          sendJson(res, 404, { error: "会话不存在" });
          return;
        }
        const body = await readJson<{ path?: string }>(req);
        let safePath: string;
        try {
          safePath = assertPathWithin(String(body.path ?? ""), [conv.workDir], internalForbiddenRoots);
        } catch (e) {
          sendJson(res, 403, { error: e instanceof Error ? e.message : "禁止访问该路径" });
          return;
        }
        if (!fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) {
          sendJson(res, 400, { error: "只能预览普通文件，不能预览文件夹" });
          return;
        }
        const st = fs.statSync(safePath);
        const existing = db.listArtifacts(convId).find((a) => a.path.toLowerCase() === safePath.toLowerCase());
        const artifact =
          existing ??
          db.insertArtifact({
            conversationId: convId,
            path: safePath,
            name: path.basename(safePath),
            mime: guessMime(safePath),
            size: st.size,
            kind: "preview",
          });
        if (!existing) {
          events.publish({ type: "artifact.created", artifact });
        }
        sendJson(res, 200, { artifact });
        return;
      }

      // Artifact content & host open
      const artContentMatch = /^\/api\/artifacts\/([^/]+)\/content$/.exec(pathname);
      if (artContentMatch && method === "GET") {
        const artId = decodeURIComponent(artContentMatch[1]);
        const art = db.getArtifact(artId);
        if (!art) {
          sendJson(res, 404, { error: "产物不存在" });
          return;
        }
        const conv = db.getConversation(art.conversationId);
        if (!conv) {
          sendJson(res, 404, { error: "关联会话不存在" });
          return;
        }
        const convUploadDir = path.join(uploadsDir, conv.id);
        const allowedRoots = art.kind === "upload" ? [convUploadDir] : [conv.workDir, convUploadDir];
        const forbiddenForThis = art.kind === "upload" ? internalForbiddenRoots.filter((r) => r !== dataDir) : internalForbiddenRoots;
        let safePath: string;
        try {
          safePath = assertPathWithin(art.path, allowedRoots, forbiddenForThis);
        } catch {
          sendJson(res, 403, { error: "禁止访问工作目录之外的路径" });
          return;
        }
        if (!fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) {
          sendJson(res, 404, { error: "磁盘文件不存在" });
          return;
        }
        const download = url.searchParams.get("download") === "1";
        const ext = path.extname(art.name).toLowerCase();
        const extraSecurityHeaders: Record<string, string> = {
          "X-Content-Type-Options": "nosniff",
        };
        if (SANDBOX_INLINE_EXTS.has(ext)) {
          extraSecurityHeaders["Content-Security-Policy"] = "sandbox; default-src 'none'";
        }
        const totalSize = fs.statSync(safePath).size;
        const mimeType = art.mime && art.mime !== "application/octet-stream" ? art.mime : guessMime(safePath);
        const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : "";
        const rangeMatch = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
        if (rangeMatch && totalSize > 0) {
          let start = rangeMatch[1] ? Number(rangeMatch[1]) : 0;
          let end = rangeMatch[2] ? Number(rangeMatch[2]) : totalSize - 1;
          if (!rangeMatch[1] && rangeMatch[2]) {
            const suffix = Number(rangeMatch[2]);
            start = Math.max(0, totalSize - suffix);
            end = totalSize - 1;
          }
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
            res.writeHead(416, { "Content-Range": `bytes */${totalSize}` });
            res.end();
            return;
          }
          end = Math.min(end, totalSize - 1);
          res.writeHead(206, {
            "Content-Type": mimeType,
            "Content-Length": String(end - start + 1),
            "Content-Range": `bytes ${start}-${end}/${totalSize}`,
            "Accept-Ranges": "bytes",
            "Content-Disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(art.name)}`,
            "Cache-Control": "no-store",
            ...extraSecurityHeaders,
          });
          const stream = fs.createReadStream(safePath, { start, end });
          stream.on("error", () => {
            if (!res.headersSent) res.writeHead(500);
            res.end();
          });
          stream.pipe(res);
          return;
        }
        res.writeHead(200, {
          "Content-Type": mimeType,
          "Content-Length": String(totalSize),
          "Accept-Ranges": "bytes",
          "Content-Disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(art.name)}`,
          "Cache-Control": "no-store",
          ...extraSecurityHeaders,
        });
        const stream = fs.createReadStream(safePath);
        stream.on("error", () => {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
        stream.pipe(res);
        return;
      }

      const artOpenHostMatch = /^\/api\/artifacts\/([^/]+)\/open-host$/.exec(pathname);
      if (artOpenHostMatch && method === "POST") {
        if (!isDirectLoopback(req)) {
          sendJson(res, 403, { error: "仅允许电脑本机直连时调用宿主机打开文件" });
          return;
        }
        const artId = decodeURIComponent(artOpenHostMatch[1]);
        const art = db.getArtifact(artId);
        if (!art) {
          sendJson(res, 404, { error: "产物不存在" });
          return;
        }
        const conv = db.getConversation(art.conversationId);
        if (!conv) {
          sendJson(res, 404, { error: "会话不存在" });
          return;
        }
        const convUploadDir = path.join(uploadsDir, conv.id);
        const safePath = assertPathWithin(
          art.path,
          [conv.workDir, convUploadDir],
          art.kind === "upload" ? internalForbiddenRoots.filter((r) => r !== dataDir) : internalForbiddenRoots
        );
        const ext = path.extname(safePath).toLowerCase();
        const explorerArgs = EXECUTABLE_EXTS.has(ext) ? [`/select,${safePath}`] : [safePath];
        spawn("explorer.exe", explorerArgs, { detached: true, stdio: "ignore", windowsHide: true }).unref();
        sendJson(res, 200, { ok: true });
        return;
      }

      // Composer AI Polish (isolated chat_only prompt, respects PowerGate!)
      if (pathname === "/api/polish" && method === "POST") {
        const body = await readJson<{ text?: string; mode?: PolishMode; engine?: AgentId }>(req);
        const result = await polishText(
          {
            powerGate,
            adapterResolver: effectiveAdapterResolver,
            workDir: powerGate.getConfig().defaultWorkDir,
            runsDir,
          },
          {
            text: String(body.text ?? ""),
            mode: body.mode === "expand" ? "expand" : "clean",
            engine: body.engine && isAgentId(body.engine) ? body.engine : undefined,
          }
        );
        sendJson(res, 200, result);
        return;
      }

      // Task Ledger CRUD, AI Extract, Snooze & One-Click Resume
      if (pathname === "/api/ledger" && method === "GET") {
        const rawFilter = url.searchParams.get("status");
        const filter = rawFilter === "open" || rawFilter === "done" ? rawFilter : "all";
        sendJson(res, 200, { items: db.listLedgerTasks(filter) });
        return;
      }
      if (pathname === "/api/ledger" && method === "POST") {
        const body = await readJson<{
          title?: string;
          conversationId?: string | null;
          sourceMessageId?: string | null;
          status?: LedgerTaskStatus;
          assignee?: AgentId | "user" | null;
          nextAction?: string | null;
          blocker?: string | null;
          staleAfterHours?: number;
        }>(req);
        const item = db.insertLedgerTask({
          title: String(body.title ?? ""),
          conversationId: body.conversationId ?? null,
          sourceMessageId: body.sourceMessageId ?? null,
          status: body.status,
          assignee: body.assignee ?? null,
          nextAction: body.nextAction ?? null,
          blocker: body.blocker ?? null,
          staleAfterHours: body.staleAfterHours,
        });
        events.publish({ type: "ledger.upsert", item });
        sendJson(res, 201, { item });
        return;
      }
      if (pathname === "/api/ledger/extract" && method === "POST") {
        const body = await readJson<{ conversationId?: string }>(req);
        const result = await heartbeat.extractTasksFromConversation(body.conversationId || "hall");
        sendJson(res, 200, result);
        return;
      }
      const ledgerSnoozeMatch = /^\/api\/ledger\/([^/]+)\/snooze$/.exec(pathname);
      if (ledgerSnoozeMatch && method === "POST") {
        const id = decodeURIComponent(ledgerSnoozeMatch[1]);
        const body = await readJson<{ hours?: number }>(req).catch(() => ({} as { hours?: number }));
        const hours = typeof body.hours === "number" && Number.isFinite(body.hours) ? Math.max(1, Math.min(168, body.hours)) : 24;
        const snoozedUntil = new Date(Date.now() + hours * 3600_000).toISOString();
        const item = db.updateLedgerTask(id, { snoozedUntil });
        if (!item) {
          sendJson(res, 404, { error: "任务不存在" });
          return;
        }
        events.publish({ type: "ledger.upsert", item });
        sendJson(res, 200, { item });
        return;
      }
      const ledgerResumeMatch = /^\/api\/ledger\/([^/]+)\/resume$/.exec(pathname);
      if (ledgerResumeMatch && method === "POST") {
        const id = decodeURIComponent(ledgerResumeMatch[1]);
        const body = await readJson<{ conversationId?: string }>(req).catch(() => ({} as { conversationId?: string }));
        const result = await heartbeat.resumeLedgerTask(id, body.conversationId);
        void result.done.catch(() => {});
        sendJson(res, 202, { item: result.item, conversationId: result.conversationId, targets: result.targets });
        return;
      }
      const ledgerItemMatch = /^\/api\/ledger\/([^/]+)$/.exec(pathname);
      if (ledgerItemMatch) {
        const id = decodeURIComponent(ledgerItemMatch[1]);
        if (method === "PATCH") {
          const body = await readJson<{
            title?: string;
            status?: LedgerTaskStatus;
            assignee?: AgentId | "user" | null;
            nextAction?: string | null;
            blocker?: string | null;
            snoozedUntil?: string | null;
            staleAfterHours?: number;
          }>(req);
          const item = db.updateLedgerTask(id, body);
          if (!item) {
            sendJson(res, 404, { error: "任务不存在" });
            return;
          }
          events.publish({ type: "ledger.upsert", item });
          sendJson(res, 200, { item });
          return;
        }
        if (method === "DELETE") {
          db.deleteLedgerTask(id);
          events.publish({ type: "ledger.delete", id });
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // Wake-Up Morning Briefing & Clarify Today's Focus
      if (pathname === "/api/briefing" && method === "GET") {
        sendJson(res, 200, heartbeat.getBriefingPayload());
        return;
      }
      if (pathname === "/api/briefing/refresh" && method === "POST") {
        const body = await readJson<{ useAiSummary?: boolean; notify?: boolean }>(req).catch(() => ({} as { useAiSummary?: boolean; notify?: boolean }));
        await heartbeat.generateBriefing("manual", {
          useAiSummary: body.useAiSummary !== false,
          notify: Boolean(body.notify),
        });
        sendJson(res, 200, heartbeat.getBriefingPayload());
        return;
      }
      if (pathname === "/api/briefing/dismiss" && method === "POST") {
        const briefing = heartbeat.dismissBriefing();
        sendJson(res, 200, { briefing });
        return;
      }
      if (pathname === "/api/briefing/clarify" && method === "POST") {
        const body = await readJson<{ conversationId?: string }>(req).catch(() => ({} as { conversationId?: string }));
        const resClarify = await heartbeat.clarifyTodayFocus(body.conversationId || "hall");
        sendJson(res, 200, resClarify);
        return;
      }

      // Git Worktree Sandbox & Diff Review API (Orca-style isolated parallel execution)
      const wtListMatch = /^\/api\/conversations\/([^/]+)\/worktrees$/.exec(pathname);
      if (wtListMatch && method === "GET") {
        const convId = decodeURIComponent(wtListMatch[1]);
        const conv = db.getConversation(convId);
        if (!conv) {
          sendJson(res, 404, { error: "会话不存在" });
          return;
        }
        const git = await inspectGitRepo(conv.workDir);
        const worktrees = db.listWorktrees(convId);
        sendJson(res, 200, { git, worktrees });
        return;
      }
      if (wtListMatch && method === "POST") {
        const convId = decodeURIComponent(wtListMatch[1]);
        const conv = db.getConversation(convId);
        if (!conv) {
          sendJson(res, 404, { error: "会话不存在" });
          return;
        }
        const body = await readJson<{ agentId?: string; title?: string; prompt?: string }>(req);
        const agentId = body.agentId && isAgentId(body.agentId) ? body.agentId : "doubao";
        const title = String(body.title ?? "").trim() || `${agentId} 沙箱任务`;
        const created = await createWorktree({ repoDir: conv.workDir, agentId, title });
        const record = db.insertWorktree({
          id: created.id,
          conversationId: convId,
          agentId,
          title: created.title,
          repoDir: created.repoDir,
          worktreePath: created.worktreePath,
          branch: created.branch,
          baseBranch: created.baseBranch,
        });
        events.publish({ type: "worktree.upsert", worktree: record });

        const promptText = String(body.prompt ?? "").trim();
        if (promptText) {
          const userMsg = db.insertMessage({
            conversationId: convId,
            role: "user",
            status: "done",
            content: `[Git 沙箱 ${record.branch}] @${powerGate.getAgent(agentId).name} ${promptText}`,
          });
          events.publish({ type: "message.upsert", message: userMsg });
          void chatEngine
            .executeAgentTurn({
              conversationId: convId,
              agentId,
              workDirOverride: record.worktreePath,
              capabilityOverride: "work_chat",
              prompt: () =>
                chatEngine.buildContextPrompt(conv, agentId, "work_chat", {
                  extraInstruction: `你正在独立的 Git Worktree 沙箱目录（${record.worktreePath}，分支 ${record.branch}）中干活，不会影响主干或其他并发 AI。请直接在此目录完成需求并说明修改摘要：\n${promptText}`,
                  excludeMessageId: userMsg.id,
                }),
            })
            .catch(() => {});
        }
        sendJson(res, 201, { worktree: record });
        return;
      }

      const wtInitMatch = /^\/api\/conversations\/([^/]+)\/worktrees\/init-git$/.exec(pathname);
      if (wtInitMatch && method === "POST") {
        const convId = decodeURIComponent(wtInitMatch[1]);
        const conv = db.getConversation(convId);
        if (!conv) {
          sendJson(res, 404, { error: "会话不存在" });
          return;
        }
        const git = await initGitRepo(conv.workDir);
        sendJson(res, 200, { git });
        return;
      }

      const wtDiffMatch = /^\/api\/worktrees\/([^/]+)\/diff$/.exec(pathname);
      if (wtDiffMatch && method === "GET") {
        const wtId = decodeURIComponent(wtDiffMatch[1]);
        const wt = db.getWorktree(wtId);
        if (!wt) {
          sendJson(res, 404, { error: "沙箱不存在" });
          return;
        }
        const diff = await getWorktreeDiff(wt.worktreePath, wt.baseBranch);
        sendJson(res, 200, { worktree: wt, diff });
        return;
      }

      const wtVerifyMatch = /^\/api\/worktrees\/([^/]+)\/verify$/.exec(pathname);
      if (wtVerifyMatch && method === "POST") {
        if (!isDirectLoopback(req)) {
          sendJson(res, 403, { error: "在沙箱运行验证命令仅允许本机操作" });
          return;
        }
        const wtId = decodeURIComponent(wtVerifyMatch[1]);
        const wt = db.getWorktree(wtId);
        if (!wt || wt.status !== "active" || !fs.existsSync(wt.worktreePath)) {
          sendJson(res, 404, { error: "沙箱不存在或已清理" });
          return;
        }
        const body = await readJson<{ command?: string }>(req);
        const conv = db.getConversation(wt.conversationId);
        const linkedProj =
          (conv?.projectId ? db.getProject(conv.projectId) : null) ??
          (conv ? db.findProjectByWorkDir(conv.workDir) : null);
        const cmd = body.command?.trim() || linkedProj?.verifyCommand?.trim() || "";
        if (!cmd) {
          sendJson(res, 400, { error: "请先输入验证命令（如 npm test 或 pytest）" });
          return;
        }
        const result = await runShellCommand(wt.worktreePath, cmd, 60_000);
        sendJson(res, 200, { result });
        return;
      }

      const wtReworkMatch = /^\/api\/worktrees\/([^/]+)\/rework$/.exec(pathname);
      if (wtReworkMatch && method === "POST") {
        const wtId = decodeURIComponent(wtReworkMatch[1]);
        const wt = db.getWorktree(wtId);
        if (!wt || wt.status !== "active") {
          sendJson(res, 404, { error: "活跃沙箱不存在" });
          return;
        }
        const body = await readJson<{ note?: string }>(req);
        const note = String(body.note ?? "").trim();
        if (!note) {
          sendJson(res, 400, { error: "请填写修改批注" });
          return;
        }
        const conv = db.getConversation(wt.conversationId);
        if (!conv) {
          sendJson(res, 404, { error: "所属会话不存在" });
          return;
        }
        const userMsg = db.insertMessage({
          conversationId: conv.id,
          role: "user",
          status: "done",
          content: `[沙箱返工 ${wt.branch}] @${powerGate.getAgent(wt.agentId).name} ${note}`,
        });
        events.publish({ type: "message.upsert", message: userMsg });
        void chatEngine
          .executeAgentTurn({
            conversationId: conv.id,
            agentId: wt.agentId,
            workDirOverride: wt.worktreePath,
            capabilityOverride: "work_chat",
            prompt: () =>
              chatEngine.buildContextPrompt(conv, wt.agentId, "work_chat", {
                extraInstruction: `你在独立 Git Worktree 沙箱（${wt.worktreePath}，分支 ${wt.branch}）中的代码审查收到以下返工批注，请直接在当前沙箱里定向修改并汇报改动：\n${note}`,
                excludeMessageId: userMsg.id,
              }),
          })
          .catch(() => {});
        sendJson(res, 202, { ok: true, worktree: wt });
        return;
      }

      const wtMergeMatch = /^\/api\/worktrees\/([^/]+)\/merge$/.exec(pathname);
      if (wtMergeMatch && method === "POST") {
        const wtId = decodeURIComponent(wtMergeMatch[1]);
        const wt = db.getWorktree(wtId);
        if (!wt || wt.status !== "active") {
          sendJson(res, 404, { error: "活跃沙箱不存在" });
          return;
        }
        const body = await readJson<{ commitMessage?: string }>(req);
        const result = await mergeWorktree({
          repoDir: wt.repoDir,
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          baseBranch: wt.baseBranch,
          commitMessage: body.commitMessage || `feat(${wt.agentId}): ${wt.title}`,
        });
        if (!result.ok) {
          sendJson(res, result.conflict ? 409 : 400, result);
          return;
        }
        const updated = db.updateWorktreeStatus(wt.id, "merged")!;
        events.publish({ type: "worktree.upsert", worktree: updated });
        sendJson(res, 200, { ...result, worktree: updated });
        return;
      }

      const wtDiscardMatch = /^\/api\/worktrees\/([^/]+)\/discard$/.exec(pathname);
      if (wtDiscardMatch && method === "POST") {
        const wtId = decodeURIComponent(wtDiscardMatch[1]);
        const wt = db.getWorktree(wtId);
        if (!wt) {
          sendJson(res, 404, { error: "沙箱不存在" });
          return;
        }
        await discardWorktree({ repoDir: wt.repoDir, worktreePath: wt.worktreePath, branch: wt.branch });
        const updated = db.updateWorktreeStatus(wt.id, "discarded")!;
        events.publish({ type: "worktree.upsert", worktree: updated });
        sendJson(res, 200, { ok: true, worktree: updated });
        return;
      }

      // Domestic daily points 1-click check-in (WorkBuddy local auth in RAM, zero desktop app launch)
      if (pathname === "/api/checkin/status" && method === "GET") {
        const workbuddy = await getWorkbuddyCheckinStatus();
        sendJson(res, 200, {
          workbuddy,
          doubao: {
            mode: "manual_web",
            url: "https://www.doubao.com/",
            note: "豆包桌面端采用系统加密 Cookie，建议点快捷按钮在客户端领取（不触碰加密隐私库）",
          },
          traeInstalled: Boolean(detectTraeBinary()),
        });
        return;
      }
      if (pathname === "/api/checkin/claim" && method === "POST") {
        const body = await readJson<{ target?: "all" | "workbuddy" | "doubao" | "trae" }>(req);
        const t = body.target;
        const targets: Array<"workbuddy" | "doubao" | "trae"> =
          t === "workbuddy" || t === "doubao" || t === "trae" ? [t] : ["workbuddy", "doubao", "trae"];
        const result = await runAllCheckins({
          targets,
          webCheckin: (target) => browserBridge.runWebCheckin(target),
        });
        sendJson(res, 200, result);
        return;
      }

      // Open active conversation workspace directly in TRAE CN (direct loopback only)
      if (pathname === "/api/workspace/open-trae" && method === "POST") {
        if (!isDirectLoopback(req)) {
          sendJson(res, 403, { error: "仅允许在电脑本机打开 TRAE CN" });
          return;
        }
        const body = await readJson<{ conversationId?: string }>(req);
        const conv = db.getConversation(body.conversationId || "hall");
        const targetDir = conv?.workDir || powerGate.getConfig().defaultWorkDir;
        const launched = openDirInTrae(targetDir);
        sendJson(res, launched.ok ? 200 : 500, { ...launched, workDir: targetDir });
        return;
      }

      // Desktop Notification Test & Windows Auto-Start Toggle (strictly direct loopback!)
      if (pathname === "/api/notify/test" && method === "POST") {
        if (!isDirectLoopback(req)) {
          sendJson(res, 403, { error: "测试桌面提醒仅允许本机操作" });
          return;
        }
        const title = "☀️ AI 协作室 · 右下角提醒测试成功";
        const body = "当主理人主动巡检或电脑唤醒补跑早报时，就会在这里轻声提醒你。";
        events.publish({ type: "notify", title, body, kind: "briefing" });
        sendDesktopNotification(title, body);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (pathname === "/api/autostart/status" && method === "GET") {
        if (!isDirectLoopback(req)) {
          sendJson(res, 403, { error: "仅允许本机查看开机自启状态" });
          return;
        }
        sendJson(res, 200, getAutostartStatus());
        return;
      }
      if (pathname === "/api/autostart" && method === "POST") {
        if (!isDirectLoopback(req)) {
          sendJson(res, 403, { error: "修改开机自启仅允许本机操作" });
          return;
        }
        const body = await readJson<{ enabled?: boolean }>(req);
        const actualPort = (server.address() as { port?: number } | null)?.port ?? port;
        const status = setAutostartEnabled(Boolean(body.enabled), actualPort);
        sendJson(res, 200, status);
        return;
      }

      // Memories
      if (pathname === "/api/memories" && method === "GET") {
        const convId = url.searchParams.get("conversationId") ?? undefined;
        sendJson(res, 200, { memories: db.listMemories(convId) });
        return;
      }
      if (pathname === "/api/memories" && method === "POST") {
        const body = await readJson<{ scope?: "global" | "conversation"; conversationId?: string; content?: string }>(req);
        if (!body.content?.trim()) {
          sendJson(res, 400, { error: "记忆内容不能为空" });
          return;
        }
        const mem = db.insertMemory({
          scope: body.scope === "global" ? "global" : "conversation",
          conversationId: body.conversationId ?? null,
          content: body.content.trim(),
        });
        events.publish({ type: "memory.changed", conversationId: mem.conversationId });
        sendJson(res, 201, { memory: mem });
        return;
      }
      const memDelMatch = /^\/api\/memories\/([^/]+)$/.exec(pathname);
      if (memDelMatch && method === "DELETE") {
        db.deleteMemory(decodeURIComponent(memDelMatch[1]));
        events.publish({ type: "memory.changed" });
        sendJson(res, 200, { ok: true });
        return;
      }

      // Safe local skills
      if (pathname === "/api/skills" && method === "GET") {
        const skills = scanLocalSkills(powerGate.getConfig().safeSkillDirs);
        sendJson(res, 200, { skills });
        return;
      }

      // Task log reader
      const taskLogMatch = /^\/api\/tasks\/([^/]+)\/log$/.exec(pathname);
      if (taskLogMatch && method === "GET") {
        const taskId = decodeURIComponent(taskLogMatch[1]);
        const convId = url.searchParams.get("conversationId") ?? "";
        const task = db.listTasks(convId, 50).find((t) => t.id === taskId);
        if (!task?.logPath || !fs.existsSync(task.logPath)) {
          sendJson(res, 200, { log: "（暂无详细日志）" });
          return;
        }
        const safeLog = assertPathWithin(task.logPath, [runsDir]);
        const text = fs.readFileSync(safeLog, "utf8").slice(-24_000);
        sendJson(res, 200, { log: text });
        return;
      }

      sendJson(res, 404, { error: "API 路由不存在" });
    } catch (err) {
      if (err instanceof AgentPowerOffError) {
        sendJson(res, err.status, { error: err.message, code: err.code, agentId: err.agentId });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { error: message });
    }
  });

  server.on("upgrade", (req, socket, head) => {
    if (!browserBridge.handleUpgrade(req, socket, head)) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
    }
  });

  const close = async () => {
    for (const t of prewarmTimers) clearTimeout(t);
    heartbeat.stop();
    bots.stopScheduler();
    effectiveAdapterResolver("doubao")?.closeAll?.();
    effectiveAdapterResolver("workbuddy")?.closeAll?.();
    browserBridge.close();
    events.close();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  };

  return { server, db, powerGate, events, browserBridge, chatEngine, moderator, orchestrator, close };
}

// Direct CLI entrypoint
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const port = Number(process.env.HUB_PORT || 3220);
  const host = process.env.HUB_HOST || "0.0.0.0";
  const hub = createHubServer({ port });

  hub.server.listen(port, host, () => {
    const net = discoverNetworkUrls(port);
    console.log(`[AI 协作室 Hub] 已启动，监听 ${host}:${port}`);
    console.log(`  本机访问: ${net.localUrl}`);
    if (net.tailscaleUrls.length) console.log(`  Tailscale: ${net.tailscaleUrls.join(", ")}`);
    if (net.lanUrls.length) console.log(`  局域网:    ${net.lanUrls.join(", ")}`);
    console.log("  远程访问口令 (PIN): 请在本机打开设置页「手机 / Tailscale 联动」查看");
  });

  const shutdown = () => {
    void hub.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
