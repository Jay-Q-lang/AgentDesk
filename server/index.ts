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
import { BROWSER_BRIDGE_AGENTS, BrowserBridgeHub } from "./browserBridge.ts";
import { ChatEngine } from "./chatEngine.ts";
import { claimWorkbuddyCheckin, getWorkbuddyCheckinStatus } from "./checkin.ts";
import { ALL_AGENT_IDS, DEFAULT_WORK_DIR, DOMESTIC_AGENTS, loadConfig, updatePin } from "./config.ts";
import { ContextPackManager, inspectSingleUploadedFile } from "./contextPack.ts";
import { HubDb } from "./db.ts";
import { getAutostartStatus, sendDesktopNotification, setAutostartEnabled } from "./desktopNotify.ts";
import { EventBus } from "./events.ts";
import { HorseRaceEngine } from "./horseRace.ts";
import { HubMcpServer } from "./mcp.ts";
import { discoverNetworkUrls } from "./network.ts";
import { buildOfficePreview, readDocxMediaEntry } from "./officePreview.ts";
import { AgentPowerOffError, PowerGate } from "./powerGate.ts";
import { ProjectMemoryStore } from "./projectMemory.ts";
import { scanLocalSkills } from "./skills.ts";
import { TerminalManager } from "./terminal.ts";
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
  ConversationKind,
  DomesticAgentId,
  SendShortcut,
  UploadedParseMeta,
} from "./types.ts";

const MAX_BODY_BYTES = 18 * 1024 * 1024; // 18MB (covers ~12MB base64 file uploads)
const MAX_DRAIN_BYTES = MAX_BODY_BYTES + 16 * 1024 * 1024; // cap discarded bytes past 18MB to prevent socket abuse
const MAX_PROJECT_MEMORY_BYTES = 32 * 1024;

class HttpError extends Error {
  readonly status: number;
  readonly closeConnection: boolean;

  constructor(status: number, message: string, opts?: { closeConnection?: boolean }) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.closeConnection = Boolean(opts?.closeConnection);
  }
}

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
    let tooLarge = false;
    let settled = false;

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const finishResolve = (buf: Buffer) => {
      if (settled) return;
      settled = true;
      resolve(buf);
    };

    const declaredLen = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_DRAIN_BYTES) {
      req.pause();
      finishReject(new HttpError(413, "请求体过大（上限 18MB）", { closeConnection: true }));
      return;
    }

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        if (!tooLarge) {
          tooLarge = true;
          chunks.length = 0;
        }
        if (total > MAX_DRAIN_BYTES) {
          req.pause();
          finishReject(new HttpError(413, "请求体过大（上限 18MB）", { closeConnection: true }));
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) {
        finishReject(new HttpError(413, "请求体过大（上限 18MB）", { closeConnection: true }));
        return;
      }
      finishResolve(Buffer.concat(chunks));
    });
    req.on("aborted", () => {
      finishReject(new HttpError(400, "请求连接已中断", { closeConnection: true }));
    });
    req.on("error", (err) => finishReject(err));
  });
}

async function readJson<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const buf = await readBody(req);
  if (buf.length === 0) return {} as T;
  const text = buf.toString("utf8");
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new HttpError(400, "请求 JSON 格式无效");
    }
    throw err;
  }
}

function isAgentId(v: string): v is AgentId {
  return (ALL_AGENT_IDS as readonly string[]).includes(v);
}

function isDomesticAgentId(v: unknown): v is DomesticAgentId {
  return v === "doubao" || v === "workbuddy";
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
  const projectMemory = new ProjectMemoryStore(path.join(dataDir, "project-memories"));
  const db = new HubDb(dbPath, defaultWorkDir, projectMemory);
  const events = new EventBus();
  const terminalManager = new TerminalManager(events);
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
    browserBridge,
    projectMemory,
    forbiddenRoots: internalForbiddenRoots,
  });

  const pickDefaultPrimaryWorker = (): DomesticAgentId => {
    const online = powerGate.onlineAgentIds();
    const firstOnline = DOMESTIC_AGENTS.find((id) => online.includes(id));
    return firstOnline ?? "doubao";
  };

  const prewarmEnabled = !options.adapterResolver && process.env.HUB_DISABLE_PREWARM !== "1";
  const prewarmTimers: Array<ReturnType<typeof setTimeout>> = [];
  const prewarmDomesticAgent = (id: DomesticAgentId) => {
    if (!prewarmEnabled) return;
    const cfg = powerGate.getConfig();
    const agent = cfg.agents[id];
    if (!agent || agent.locked || agent.power !== "on") return;
    const adapter = effectiveAdapterResolver(id);
    if (!adapter?.warmUp) return;
    const latestConv = db.listConversations()[0];
    const workDir = latestConv?.workDir || cfg.defaultWorkDir;
    const sessionKey = latestConv ? `${latestConv.id}:${id}` : `default:${id}`;
    void adapter
      .warmUp({
        sessionKey,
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

  const resolveAllowedWorkDir = (rawDir: string | null | undefined): string => {
    const cfg = powerGate.getConfig();
    const candidate = rawDir?.trim() || cfg.defaultWorkDir;
    const allowedRoots = [
      ...cfg.workDirWhitelist,
      cfg.defaultWorkDir,
      ...db.listProjects().map((p) => p.workDir),
    ];
    return validateWorkDir(candidate, allowedRoots, internalForbiddenRoots);
  };

  const resolveSafeArtifactPath = (artId: string): { art: NonNullable<ReturnType<HubDb["getArtifact"]>>; safePath: string } | { status: number; error: string } => {
    const art = db.getArtifact(artId);
    if (!art) return { status: 404, error: "产物不存在" };
    const conv = db.getConversation(art.conversationId);
    if (!conv) return { status: 404, error: "关联会话不存在" };
    const convUploadDir = path.join(uploadsDir, conv.id);
    const allowedRoots = art.kind === "upload" ? [convUploadDir] : [conv.workDir, convUploadDir];
    const forbiddenForThis =
      art.kind === "upload" ? internalForbiddenRoots.filter((r) => r !== dataDir) : internalForbiddenRoots;
    let safePath: string;
    try {
      safePath = assertPathWithin(art.path, allowedRoots, forbiddenForThis);
    } catch {
      return { status: 403, error: "禁止访问工作目录之外的路径" };
    }
    if (!fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) {
      return { status: 404, error: "磁盘文件不存在" };
    }
    return { art, safePath };
  };

  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    resAcceptEncoding.set(res, String(req.headers["accept-encoding"] ?? ""));

    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host || "127.0.0.1"}`);
      const pathname = url.pathname;

      // Streamable HTTP Remote MCP Server (strictly Bearer-token authenticated, e.g. for Muse)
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

      // Settings (V2)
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
          requireSafeIpForForeign: cfg.requireSafeIpForForeign,
          prewarmDomesticOnBoot: cfg.prewarmDomesticOnBoot,
          sendShortcut: cfg.sendShortcut,
          accessPin: direct ? cfg.accessPin : undefined,
          directLoopback: direct,
        });
        return;
      }
      if (pathname === "/api/warm/status" && method === "GET") {
        const dbAdapter = effectiveAdapterResolver("doubao");
        const wbAdapter = effectiveAdapterResolver("workbuddy");
        const latestConv = db.listConversations()[0];
        const dbKey = latestConv ? `${latestConv.id}:doubao` : "default:doubao";
        const wbKey = latestConv ? `${latestConv.id}:workbuddy` : "default:workbuddy";
        sendJson(res, 200, {
          doubao: Boolean(dbAdapter?.hasWarmSession?.(dbKey) || dbAdapter?.hasWarmSession?.("default:doubao")),
          workbuddy: Boolean(wbAdapter?.hasWarmSession?.(wbKey) || wbAdapter?.hasWarmSession?.("default:workbuddy")),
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
          requireSafeIpForForeign?: boolean;
          prewarmDomesticOnBoot?: boolean;
          sendShortcut?: SendShortcut;
          newPin?: string;
        }>(req);
        let next = { ...powerGate.getConfig() };
        if (body.theme === "light" || body.theme === "dark") next.theme = body.theme;
        if (typeof body.powerOffAllOnBoot === "boolean") next.powerOffAllOnBoot = body.powerOffAllOnBoot;
        if (typeof body.desktopNotifications === "boolean") next.desktopNotifications = body.desktopNotifications;
        if (typeof body.requireSafeIpForForeign === "boolean") next.requireSafeIpForForeign = body.requireSafeIpForForeign;
        if (typeof body.prewarmDomesticOnBoot === "boolean") next.prewarmDomesticOnBoot = body.prewarmDomesticOnBoot;
        if (body.sendShortcut === "enter" || body.sendShortcut === "ctrl_enter") {
          next.sendShortcut = body.sendShortcut;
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
        if (body.power === "on" && isDomesticAgentId(id)) {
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
            title: `${project.name} · 任务`,
            kind: "task",
            primaryWorker: pickDefaultPrimaryWorker(),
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

      // Unified Project Rules / Memory (PROJECT_MEMORY.md stored safely inside Hub's dataDir;
      // authenticated PIN+CSRF mobile/remote clients can read/write/append for whitelisted workDirs!)
      if (pathname === "/api/project-memory" && method === "GET") {
        let safeWd: string;
        try {
          safeWd = resolveAllowedWorkDir(url.searchParams.get("workDir"));
        } catch (e) {
          sendJson(res, 403, { error: e instanceof Error ? e.message : "工作目录不在允许范围" });
          return;
        }
        sendJson(res, 200, { workDir: safeWd, content: projectMemory.read(safeWd) });
        return;
      }
      if (pathname === "/api/project-memory" && method === "PUT") {
        const body = await readJson<{ workDir?: string; content?: string }>(req);
        let safeWd: string;
        try {
          safeWd = resolveAllowedWorkDir(body.workDir);
        } catch (e) {
          sendJson(res, 403, { error: e instanceof Error ? e.message : "工作目录不在允许范围" });
          return;
        }
        const capped = String(body.content ?? "").slice(-MAX_PROJECT_MEMORY_BYTES);
        const saved = projectMemory.write(safeWd, capped);
        events.publish({ type: "memory.changed", workDir: safeWd });
        sendJson(res, 200, { workDir: safeWd, content: saved });
        return;
      }
      if (pathname === "/api/project-memory/append" && method === "POST") {
        const body = await readJson<{ workDir?: string; entry?: string; author?: string }>(req);
        const entry = String(body.entry ?? "").trim();
        if (!entry) {
          sendJson(res, 400, { error: "规则内容不能为空" });
          return;
        }
        let safeWd: string;
        try {
          safeWd = resolveAllowedWorkDir(body.workDir);
        } catch (e) {
          sendJson(res, 403, { error: e instanceof Error ? e.message : "工作目录不在允许范围" });
          return;
        }
        const author = typeof body.author === "string" && body.author.trim() ? body.author.trim().slice(0, 32) : "用户";
        let saved = projectMemory.append(safeWd, author, entry);
        if (saved.length > MAX_PROJECT_MEMORY_BYTES) {
          saved = projectMemory.write(safeWd, saved.slice(-MAX_PROJECT_MEMORY_BYTES));
        }
        events.publish({ type: "memory.changed", workDir: safeWd });
        sendJson(res, 200, { workDir: safeWd, content: saved });
        return;
      }

      // Conversations
      if (pathname === "/api/conversations" && method === "GET") {
        sendJson(res, 200, { conversations: db.listConversations() });
        return;
      }
      if (pathname === "/api/conversations" && method === "POST") {
        const body = await readJson<{
          title?: string;
          workDir?: string;
          isPinned?: boolean;
          projectId?: string;
          kind?: ConversationKind;
          primaryWorker?: DomesticAgentId;
        }>(req);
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
        const primaryWorker = isDomesticAgentId(body.primaryWorker) ? body.primaryWorker : pickDefaultPrimaryWorker();
        const kind: ConversationKind =
          body.kind === "task" || body.kind === "quick" ? body.kind : linkedProject ? "task" : "quick";
        const conv = db.createConversation({
          title: body.title?.trim() || (linkedProject ? `${linkedProject.name} · 新任务` : "新任务"),
          kind,
          primaryWorker,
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
            tasks: db.listTasks(id),
            races: horseRace.listRaces(id),
          });
          return;
        }
        if (method === "PATCH") {
          const body = await readJson<{
            title?: string;
            isPinned?: boolean;
            workDir?: string;
            primaryWorker?: DomesticAgentId;
            projectId?: string | null;
            kind?: ConversationKind;
            activeAgents?: AgentId[];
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
          if (body.primaryWorker !== undefined && !isDomesticAgentId(body.primaryWorker)) {
            sendJson(res, 400, { error: "主力干将仅支持 doubao 或 workbuddy" });
            return;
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
          for (const r of horseRace.listRaces(id)) {
            if (r.phase === "racing" || r.phase === "verifying" || r.phase === "judging") {
              horseRace.stopRace(r.id);
            }
          }
          terminalManager.stop(id);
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

      // Send message (strictly single-worker default, or explicit targetAgentId for on-demand Foreign Brain)
      const convMsgsMatch = /^\/api\/conversations\/([^/]+)\/messages$/.exec(pathname);
      if (convMsgsMatch && method === "POST") {
        const id = decodeURIComponent(convMsgsMatch[1]);
        const body = await readJson<{
          text?: string;
          targetAgentId?: AgentId;
          includeDiff?: boolean;
          quoteMessageId?: string | null;
          attachmentIds?: string[];
          skillPrompt?: string;
          sourceChannel?: "web" | "mobile";
        }>(req);
        const explicitTarget =
          typeof body.targetAgentId === "string" && isAgentId(body.targetAgentId) ? body.targetAgentId : undefined;
        const result = await chatEngine.sendUserMessage(id, {
          text: String(body.text ?? ""),
          targetAgentId: explicitTarget,
          includeDiff: Boolean(body.includeDiff),
          quoteMessageId: body.quoteMessageId,
          attachmentIds: body.attachmentIds,
          skillPrompt: body.skillPrompt,
          sourceChannel: body.sourceChannel ?? "web",
        });
        void result.done.catch(() => {});
        sendJson(res, 202, { userMessage: result.userMessage, targets: result.targets });
        return;
      }

      // Mid-flight steer (abort running turn + inject steering instruction + resume same agent)
      const convSteerMatch = /^\/api\/conversations\/([^/]+)\/steer$/.exec(pathname);
      if (convSteerMatch && method === "POST") {
        const id = decodeURIComponent(convSteerMatch[1]);
        const body = await readJson<{
          text?: string;
          attachmentIds?: string[];
          sourceChannel?: "web" | "mobile";
        }>(req);
        const result = await chatEngine.steerConversation(id, {
          text: String(body.text ?? ""),
          attachmentIds: body.attachmentIds,
          sourceChannel: body.sourceChannel ?? "web",
        });
        void result.done.catch(() => {});
        sendJson(res, 202, {
          userMessage: result.userMessage,
          targets: result.targets,
          steered: result.steered,
          interruptedMessageIds: result.interruptedMessageIds,
        });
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
        const body = await readJson<{ model?: string }>(req);
        const run = chatEngine.retryMessage(msgId, body.model);
        void run.done.catch(() => {});
        sendJson(res, 202, { ok: true });
        return;
      }

      // One-click handoff: pass a Foreign Brain message straight to primaryWorker (Doubao/WorkBuddy)
      const msgHandoffMatch = /^\/api\/messages\/([^/]+)\/handoff$/.exec(pathname);
      if (msgHandoffMatch && method === "POST") {
        const msgId = decodeURIComponent(msgHandoffMatch[1]);
        const body = await readJson<{ targetAgentId?: AgentId }>(req);
        const explicit = body.targetAgentId && isAgentId(body.targetAgentId) ? body.targetAgentId : undefined;
        const srcMsg = db.getMessage(msgId);
        const conv = srcMsg ? db.getConversation(srcMsg.conversationId) : null;
        const target = explicit ?? conv?.primaryWorker ?? "doubao";
        const run = chatEngine.handoffMessageToWorker(msgId, target);
        void run.done.catch(() => {});
        sendJson(res, 202, { ok: true, targetAgentId: target });
        return;
      }

      // Free Dual-Worker Horse Race (豆包 vs WorkBuddy isolated worktrees + Verify Gate + Brain/Objective Judge)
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
            ? Array.from(new Set(body.racers.filter((r): r is DomesticAgentId => isDomesticAgentId(r))))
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
        const judgeAgentId = body.judgeAgentId && isAgentId(body.judgeAgentId) ? body.judgeAgentId : undefined;
        void horseRace
          .startRace(convId, {
            goal,
            racers: onlineRacers,
            judgeAgentId,
            judgeModel: typeof body.judgeModel === "string" ? body.judgeModel : undefined,
            judgeEffort: typeof body.judgeEffort === "string" ? body.judgeEffort : undefined,
            verifyCommand:
              isDirectLoopback(req) && typeof body.verifyCommand === "string" ? body.verifyCommand : undefined,
            attachmentIds,
          })
          .catch(() => {});
        sendJson(res, 202, { ok: true });
        return;
      }

      const raceMergeMatch = /^\/api\/races\/([^/]+)\/merge$/.exec(pathname);
      if (raceMergeMatch && method === "POST") {
        const raceId = decodeURIComponent(raceMergeMatch[1]);
        const body = await readJson<{ agentId?: DomesticAgentId }>(req);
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

      // Uploads (JSON base64; returns lightweight local zero-quota parseMeta!)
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
        let parseMeta: UploadedParseMeta | undefined;
        try {
          parseMeta = inspectSingleUploadedFile(saved.path);
        } catch {
          parseMeta = undefined;
        }
        sendJson(res, 201, { artifact, parseMeta });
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

      // Main Working Tree Git Diff (for Right Workspace Tab 2 "改动与门禁")
      const gitDiffMatch = /^\/api\/conversations\/([^/]+)\/git-diff$/.exec(pathname);
      if (gitDiffMatch && method === "GET") {
        const convId = decodeURIComponent(gitDiffMatch[1]);
        const conv = db.getConversation(convId);
        if (!conv) {
          sendJson(res, 404, { error: "会话不存在" });
          return;
        }
        const repoInfo = await inspectGitRepo(conv.workDir);
        if (!repoInfo.isGitRepo || !repoInfo.repoRoot) {
          sendJson(res, 200, {
            isGitRepo: false,
            repoRoot: null,
            branch: null,
            clean: true,
            files: [],
            totalAdditions: 0,
            totalDeletions: 0,
            rawDiff: "",
            truncated: false,
          });
          return;
        }
        const diff = await getWorktreeDiff(repoInfo.repoRoot, "HEAD");
        sendJson(res, 200, {
          isGitRepo: true,
          repoRoot: repoInfo.repoRoot,
          branch: repoInfo.branch,
          ...diff,
        });
        return;
      }

      // Streaming Project Terminal (strictly directLoopback + auth + CSRF!)
      const termSnapMatch = /^\/api\/conversations\/([^/]+)\/terminal$/.exec(pathname);
      if (termSnapMatch && method === "GET") {
        if (!isDirectLoopback(req)) {
          sendJson(res, 403, { error: "内置终端仅允许在本机电脑端使用" });
          return;
        }
        const convId = decodeURIComponent(termSnapMatch[1]);
        if (!db.getConversation(convId)) {
          sendJson(res, 404, { error: "会话不存在" });
          return;
        }
        sendJson(res, 200, { snapshot: terminalManager.getSnapshot(convId) });
        return;
      }

      const termStartMatch = /^\/api\/conversations\/([^/]+)\/terminal\/start$/.exec(pathname);
      if (termStartMatch && method === "POST") {
        if (!isDirectLoopback(req)) {
          sendJson(res, 403, { error: "内置终端命令仅允许在本机电脑端执行" });
          return;
        }
        const convId = decodeURIComponent(termStartMatch[1]);
        const conv = db.getConversation(convId);
        if (!conv) {
          sendJson(res, 404, { error: "会话不存在" });
          return;
        }
        const body = await readJson<{ command?: string }>(req);
        const cmd = String(body.command ?? "").trim();
        if (!cmd) {
          sendJson(res, 400, { error: "请输入要运行的命令" });
          return;
        }
        const snapshot = terminalManager.start(convId, conv.workDir, cmd);
        sendJson(res, 200, { snapshot });
        return;
      }

      const termStopMatch = /^\/api\/conversations\/([^/]+)\/terminal\/stop$/.exec(pathname);
      if (termStopMatch && method === "POST") {
        if (!isDirectLoopback(req)) {
          sendJson(res, 403, { error: "内置终端仅允许在本机电脑端操作" });
          return;
        }
        const convId = decodeURIComponent(termStopMatch[1]);
        if (!db.getConversation(convId)) {
          sendJson(res, 404, { error: "会话不存在" });
          return;
        }
        const snapshot = terminalManager.stop(convId);
        sendJson(res, 200, { snapshot });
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

      // Artifact Office Preview (.docx with embedded images, .pptx, .xlsx)
      const artPreviewMatch = /^\/api\/artifacts\/([^/]+)\/preview$/.exec(pathname);
      if (artPreviewMatch && method === "GET") {
        const artId = decodeURIComponent(artPreviewMatch[1]);
        const resolved = resolveSafeArtifactPath(artId);
        if ("error" in resolved) {
          sendJson(res, resolved.status, { error: resolved.error });
          return;
        }
        try {
          const preview = buildOfficePreview(resolved.art.id, resolved.safePath);
          sendJson(res, 200, preview);
        } catch (e) {
          sendJson(res, 400, { error: e instanceof Error ? e.message : "预览解析失败" });
        }
        return;
      }

      // Artifact DOCX Embedded Media Stream
      const artMediaMatch = /^\/api\/artifacts\/([^/]+)\/media\/([^/]+)$/.exec(pathname);
      if (artMediaMatch && method === "GET") {
        const artId = decodeURIComponent(artMediaMatch[1]);
        let mediaName: string;
        try {
          mediaName = decodeURIComponent(artMediaMatch[2]);
        } catch {
          sendJson(res, 400, { error: "无效的图片名称" });
          return;
        }
        const resolved = resolveSafeArtifactPath(artId);
        if ("error" in resolved) {
          sendJson(res, resolved.status, { error: resolved.error });
          return;
        }
        const entry = readDocxMediaEntry(resolved.safePath, mediaName);
        if (!entry) {
          sendJson(res, 404, { error: "文档内嵌图片不存在或格式不支持" });
          return;
        }
        res.writeHead(200, {
          "Content-Type": entry.mime,
          "Content-Length": String(entry.buffer.length),
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, max-age=300",
        });
        res.end(entry.buffer);
        return;
      }

      // Artifact content & host open
      const artContentMatch = /^\/api\/artifacts\/([^/]+)\/content$/.exec(pathname);
      if (artContentMatch && method === "GET") {
        const artId = decodeURIComponent(artContentMatch[1]);
        const resolved = resolveSafeArtifactPath(artId);
        if ("error" in resolved) {
          sendJson(res, resolved.status, { error: resolved.error });
          return;
        }
        const { art, safePath } = resolved;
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
        const resolved = resolveSafeArtifactPath(artId);
        if ("error" in resolved) {
          sendJson(res, resolved.status, { error: resolved.error });
          return;
        }
        const { safePath } = resolved;
        const ext = path.extname(safePath).toLowerCase();
        const explorerArgs = EXECUTABLE_EXTS.has(ext) ? [`/select,${safePath}`] : [safePath];
        spawn("explorer.exe", explorerArgs, { detached: true, stdio: "ignore", windowsHide: true }).unref();
        sendJson(res, 200, { ok: true });
        return;
      }

      // Git Worktree Sandbox & Diff Review API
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
        const agentId = body.agentId && isDomesticAgentId(body.agentId) ? body.agentId : conv.primaryWorker;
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
            content: `[Git 沙箱 ${record.branch}] ${promptText}`,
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
                  extraInstruction: `你正在独立的 Git Worktree 沙箱目录（${record.worktreePath}，分支 ${record.branch}）中干活，不会影响主干。请直接在此目录完成需求并说明修改摘要：\n${promptText}`,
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
          content: `[沙箱返工 ${wt.branch}] ${note}`,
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

      // WorkBuddy direct API daily points check-in (honest, zero desktop app launch)
      if (pathname === "/api/checkin/status" && method === "GET") {
        const status = await getWorkbuddyCheckinStatus();
        sendJson(res, 200, status);
        return;
      }
      if (pathname === "/api/checkin/claim" && method === "POST") {
        const result = await claimWorkbuddyCheckin();
        sendJson(res, 200, result);
        return;
      }

      // Desktop Notification Test & Windows Auto-Start Toggle (strictly direct loopback!)
      if (pathname === "/api/notify/test" && method === "POST") {
        if (!isDirectLoopback(req)) {
          sendJson(res, 403, { error: "测试桌面提醒仅允许本机操作" });
          return;
        }
        const title = "AgentDesk · 桌面提醒测试成功";
        const body = "当双人赛马评审完成或重要任务结束时，系统会在这里轻声提醒你。";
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
      if (res.headersSent || res.writableEnded) {
        res.end();
        return;
      }
      if (err instanceof AgentPowerOffError) {
        sendJson(res, err.status, { error: err.message, code: err.code, agentId: err.agentId });
        return;
      }
      if (err instanceof HttpError) {
        const extraHeaders: Record<string, string> = err.closeConnection ? { Connection: "close" } : {};
        sendJson(res, err.status, { error: err.message }, extraHeaders);
        if (err.closeConnection && !req.complete) {
          res.once("finish", () => {
            req.socket?.end();
          });
        }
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
    terminalManager.stopAll();
    effectiveAdapterResolver("doubao")?.closeAll?.();
    effectiveAdapterResolver("workbuddy")?.closeAll?.();
    browserBridge.close();
    events.close();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  };

  return { server, db, powerGate, events, browserBridge, chatEngine, horseRace, terminalManager, projectMemory, close };
}

// Direct CLI entrypoint
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const port = Number(process.env.HUB_PORT || 3220);
  const host = process.env.HUB_HOST || "0.0.0.0";
  const hub = createHubServer({ port });

  hub.server.listen(port, host, () => {
    const net = discoverNetworkUrls(port);
    console.log(`[AgentDesk V2 Hub] 已启动，监听 ${host}:${port}`);
    console.log(`  本机访问: ${net.localUrl}`);
    if (net.tailscaleUrls.length) console.log(`  Tailscale: ${net.tailscaleUrls.join(", ")}`);
    if (net.lanUrls.length) console.log(`  局域网:    ${net.lanUrls.join(", ")}`);
    console.log("  远程访问口令 (PIN): 请在本机打开设置页「手机 / MCP 联动」查看");
  });

  const shutdown = () => {
    void hub.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
