import crypto from "node:crypto";
import { verifyPin } from "./config.ts";
import type { HubConfig } from "./types.ts";

export const SESSION_COOKIE_NAME = "openclaw_hub_session";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

export interface AuthRequestLike {
  socket?: { remoteAddress?: string };
  headers: Record<string, string | string[] | undefined>;
}

const LOOPBACK_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const PROXY_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "forwarded",
  "tailscale-user-login",
  "tailscale-user-name",
];

function firstHeader(headers: Record<string, string | string[] | undefined>, key: string): string {
  const val = headers[key] ?? headers[key.toLowerCase()];
  if (Array.isArray(val)) return val[0] ?? "";
  return typeof val === "string" ? val : "";
}

function hostWithoutPort(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end >= 0 ? trimmed.slice(0, end + 1) : trimmed;
  }
  const idx = trimmed.lastIndexOf(":");
  return idx >= 0 ? trimmed.slice(0, idx) : trimmed;
}

/**
 * Only returns true for genuine direct loopback access from the host PC.
 * Rejects any request carrying proxy/Tailscale headers (e.g. `tailscale serve`)
 * or a non-localhost Host header so remote clients can NEVER bypass PIN auth.
 */
export function isDirectLoopback(req: AuthRequestLike): boolean {
  const remote = (req.socket?.remoteAddress ?? "").trim().toLowerCase();
  if (!LOOPBACK_ADDRS.has(remote)) return false;

  for (const h of PROXY_HEADERS) {
    if (firstHeader(req.headers, h).trim()) return false;
  }

  const host = hostWithoutPort(firstHeader(req.headers, "host"));
  if (!LOCAL_HOSTS.has(host)) return false;

  return true;
}

export function isHttpsRequest(req: AuthRequestLike): boolean {
  const proto = firstHeader(req.headers, "x-forwarded-proto").trim().toLowerCase();
  return proto === "https";
}

function parseCookies(cookieHeader: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export class AuthManager {
  private readonly getConfig: () => HubConfig;

  constructor(getConfig: () => HubConfig) {
    this.getConfig = getConfig;
  }

  private sign(payload: string): string {
    return crypto.createHmac("sha256", this.getConfig().sessionSecret).update(payload).digest("hex");
  }

  createSessionCookie(isHttps: boolean): string {
    const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
    const payload = `v1.${exp}`;
    const token = `${payload}.${this.sign(payload)}`;
    const parts = [
      `${SESSION_COOKIE_NAME}=${token}`,
      "Path=/",
      `Max-Age=${SESSION_TTL_SECONDS}`,
      "HttpOnly",
      "SameSite=Lax",
    ];
    if (isHttps) parts.push("Secure");
    return parts.join("; ");
  }

  clearSessionCookie(): string {
    return `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;
  }

  loginWithPin(pin: string, isHttps: boolean): string | null {
    if (!verifyPin(this.getConfig(), pin)) return null;
    return this.createSessionCookie(isHttps);
  }

  private verifyToken(token: string | undefined): boolean {
    if (!token) return false;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== "v1") return false;
    if (!/^[0-9a-f]{64}$/i.test(parts[2])) return false;
    const exp = Number(parts[1]);
    if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
    const expected = this.sign(`${parts[0]}.${parts[1]}`);
    const a = Buffer.from(parts[2], "hex");
    const b = Buffer.from(expected, "hex");
    if (a.length !== b.length || a.length === 0) return false;
    return crypto.timingSafeEqual(a, b);
  }

  isAuthenticated(req: AuthRequestLike): boolean {
    if (isDirectLoopback(req)) return true;
    const cookies = parseCookies(firstHeader(req.headers, "cookie"));
    return this.verifyToken(cookies[SESSION_COOKIE_NAME]);
  }
}
