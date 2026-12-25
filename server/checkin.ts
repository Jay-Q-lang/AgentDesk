import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface WorkbuddyCheckinStatus {
  available: boolean;
  checkedInToday: boolean;
  dailyCredit: number;
  totalCredits: number;
  streakDays: number;
  cumulativeDays: number;
  nickname?: string;
  error?: string;
}

export interface WorkbuddyCheckinClaimResult extends WorkbuddyCheckinStatus {
  ok: boolean;
  claimedNow: boolean;
  alreadyClaimed: boolean;
  gainedCredits: number;
  message: string;
}

export interface CheckinOptions {
  authPaths?: string[];
  fetchImpl?: typeof fetch;
}

interface StoredWorkbuddyAuth {
  account?: { nickname?: string };
  auth?: {
    accessToken?: string;
    refreshToken?: string;
    domain?: string;
    expiresAt?: number;
  };
}

function defaultWorkbuddyAuthPaths(): string[] {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const home = os.homedir();
  return [
    path.join(localAppData, "CodeBuddyExtension", "Data", "Public", "auth", "Tencent-Cloud.coding-copilot.info"),
    path.join(home, ".workbuddy", "auth", "workbuddy-desktop.info"),
    path.join(localAppData, "CodeBuddyExtension", "Data", "Public", "auth", "workbuddy-desktop.info"),
    path.join(localAppData, "CodeBuddyExtension", "Data", "Public", "auth", "workbuddy-desktop-ai.info"),
  ];
}

function loadFreshestWorkbuddyAuth(customPaths?: string[]): {
  accessToken: string;
  refreshToken?: string;
  host: string;
  expiresAt: number;
  nickname?: string;
} | null {
  const paths = customPaths ?? defaultWorkbuddyAuthPaths();
  let best: {
    mtimeMs: number;
    accessToken: string;
    refreshToken?: string;
    host: string;
    expiresAt: number;
    nickname?: string;
  } | null = null;

  for (const p of paths) {
    try {
      if (!fs.existsSync(p)) continue;
      const st = fs.statSync(p);
      const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as StoredWorkbuddyAuth;
      const accessToken = String(parsed.auth?.accessToken ?? "").trim();
      if (!accessToken) continue;
      const rawDomain = String(parsed.auth?.domain ?? "www.codebuddy.cn")
        .replace(/^https?:\/\//i, "")
        .replace(/\/+$/, "");
      const host = rawDomain || "www.codebuddy.cn";
      const expiresAt = Number(parsed.auth?.expiresAt ?? 0);
      if (!best || st.mtimeMs > best.mtimeMs) {
        best = {
          mtimeMs: st.mtimeMs,
          accessToken,
          refreshToken: parsed.auth?.refreshToken ? String(parsed.auth.refreshToken).trim() : undefined,
          host,
          expiresAt,
          nickname: parsed.account?.nickname ? String(parsed.account.nickname) : undefined,
        };
      }
    } catch {
      /* skip unreadable or non-JSON entries */
    }
  }
  return best;
}

async function resolveAccessToken(
  creds: NonNullable<ReturnType<typeof loadFreshestWorkbuddyAuth>>,
  fetchImpl: typeof fetch
): Promise<string> {
  if (!creds.expiresAt || Date.now() + 60_000 < creds.expiresAt || !creds.refreshToken) {
    return creds.accessToken;
  }
  try {
    const res = await fetchImpl(`https://${creds.host}/v2/plugin/auth/token/refresh`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${creds.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ refreshToken: creds.refreshToken }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      const json = (await res.json()) as { data?: { accessToken?: string }; accessToken?: string };
      const fresh = json.data?.accessToken || json.accessToken;
      if (fresh && typeof fresh === "string") return fresh.trim();
    }
  } catch {
    /* fall back to stored token */
  }
  return creds.accessToken;
}

export async function getWorkbuddyCheckinStatus(opts: CheckinOptions = {}): Promise<WorkbuddyCheckinStatus> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const creds = loadFreshestWorkbuddyAuth(opts.authPaths);
  if (!creds) {
    return {
      available: false,
      checkedInToday: false,
      dailyCredit: 0,
      totalCredits: 0,
      streakDays: 0,
      cumulativeDays: 0,
      error: "未在本机检测到 WorkBuddy / CodeBuddy 登录态",
    };
  }
  try {
    const token = await resolveAccessToken(creds, fetchImpl);
    const res = await fetchImpl(`https://${creds.host}/v2/billing/meter/checkin-activity-status`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(12_000),
    });
    const json = (await res.json()) as {
      code?: number;
      msg?: string;
      data?: {
        active?: boolean;
        today_checked_in?: boolean;
        daily_credit?: number;
        today_credit?: number;
        total_credits?: number;
        streak_days?: number;
        cumulative_days?: number;
      };
    };
    if (!res.ok || (typeof json.code === "number" && json.code !== 0) || !json.data) {
      return {
        available: false,
        checkedInToday: false,
        dailyCredit: 0,
        totalCredits: 0,
        streakDays: 0,
        cumulativeDays: 0,
        nickname: creds.nickname,
        error: json.msg || `查询状态失败 (HTTP ${res.status})`,
      };
    }
    return {
      available: true,
      checkedInToday: Boolean(json.data.today_checked_in),
      dailyCredit: Number(json.data.today_credit ?? json.data.daily_credit ?? 0),
      totalCredits: Number(json.data.total_credits ?? 0),
      streakDays: Number(json.data.streak_days ?? 0),
      cumulativeDays: Number(json.data.cumulative_days ?? 0),
      nickname: creds.nickname,
    };
  } catch (err) {
    return {
      available: false,
      checkedInToday: false,
      dailyCredit: 0,
      totalCredits: 0,
      streakDays: 0,
      cumulativeDays: 0,
      nickname: creds.nickname,
      error: err instanceof Error ? err.message : "查询 WorkBuddy 签到状态失败",
    };
  }
}

export async function claimWorkbuddyCheckin(opts: CheckinOptions = {}): Promise<WorkbuddyCheckinClaimResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const status = await getWorkbuddyCheckinStatus(opts);
  if (!status.available) {
    return {
      ...status,
      ok: false,
      claimedNow: false,
      alreadyClaimed: false,
      gainedCredits: 0,
      message: status.error || "WorkBuddy 登录态不可用，请先确认已登录",
    };
  }
  if (status.checkedInToday) {
    return {
      ...status,
      ok: true,
      claimedNow: false,
      alreadyClaimed: true,
      gainedCredits: 0,
      message: `WorkBuddy 今日已签到（连续 ${status.streakDays} 天 · 累计 ${status.totalCredits} 积分）`,
    };
  }

  const creds = loadFreshestWorkbuddyAuth(opts.authPaths)!;
  try {
    const token = await resolveAccessToken(creds, fetchImpl);
    const res = await fetchImpl(`https://${creds.host}/v2/billing/meter/daily-checkin`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(12_000),
    });
    const json = (await res.json()) as {
      code?: number;
      msg?: string;
      data?: {
        credit?: number;
        today_credit?: number;
        daily_credit?: number;
        total_credits?: number;
        streak_days?: number;
        cumulative_days?: number;
      };
    };
    if (!res.ok || (typeof json.code === "number" && json.code !== 0)) {
      return {
        ...status,
        ok: false,
        claimedNow: false,
        alreadyClaimed: false,
        gainedCredits: 0,
        error: json.msg || `签到失败 (HTTP ${res.status})`,
        message: `WorkBuddy 签到失败：${json.msg || `HTTP ${res.status}`}`,
      };
    }
    const gained = Number(json.data?.credit ?? json.data?.today_credit ?? status.dailyCredit ?? 0);
    const total = Number(json.data?.total_credits ?? status.totalCredits + gained);
    const streak = Number(json.data?.streak_days ?? status.streakDays + 1);
    const cumulative = Number(json.data?.cumulative_days ?? status.cumulativeDays + 1);
    return {
      available: true,
      checkedInToday: true,
      dailyCredit: gained || status.dailyCredit,
      totalCredits: total,
      streakDays: streak,
      cumulativeDays: cumulative,
      nickname: status.nickname,
      ok: true,
      claimedNow: true,
      alreadyClaimed: false,
      gainedCredits: gained,
      message: `🎉 WorkBuddy 签到成功 +${gained} 积分！（连续 ${streak} 天 · 累计 ${total} 积分）`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "网络请求失败";
    return {
      ...status,
      ok: false,
      claimedNow: false,
      alreadyClaimed: false,
      gainedCredits: 0,
      error: msg,
      message: `WorkBuddy 签到出错：${msg}`,
    };
  }
}

export interface WebCheckinResult {
  ok: boolean;
  target: "doubao" | "trae";
  claimedNow: boolean;
  alreadyClaimed: boolean;
  needsLogin?: boolean;
  message: string;
}

export interface AllCheckinsResult {
  ok: boolean;
  message: string;
  items: {
    workbuddy: WorkbuddyCheckinClaimResult;
    doubao: WebCheckinResult;
    trae: WebCheckinResult;
  };
}

export async function runAllCheckins(opts: {
  targets?: Array<"workbuddy" | "doubao" | "trae">;
  workbuddyOpts?: CheckinOptions;
  webCheckin?: (target: "doubao" | "trae") => Promise<WebCheckinResult>;
} = {}): Promise<AllCheckinsResult> {
  const wanted = new Set(opts.targets && opts.targets.length > 0 ? opts.targets : ["workbuddy", "doubao", "trae"]);
  const fallbackWeb = async (target: "doubao" | "trae"): Promise<WebCheckinResult> => ({
    ok: false,
    target,
    claimedNow: false,
    alreadyClaimed: false,
    message:
      target === "doubao"
        ? "豆包需通过 Edge 扩展桥免密领取（请先在 Edge 开启并重新加载 Hub Bridge 至 1.1.4）"
        : "TRAE CN 需通过 Edge 扩展桥免密领取（请先在 Edge 开启并重新加载 Hub Bridge 至 1.1.4）",
  });
  const callWeb = opts.webCheckin ?? fallbackWeb;

  const [workbuddy, doubao, trae] = await Promise.all([
    wanted.has("workbuddy")
      ? claimWorkbuddyCheckin(opts.workbuddyOpts)
      : Promise.resolve<WorkbuddyCheckinClaimResult>({
          available: false,
          checkedInToday: false,
          dailyCredit: 0,
          totalCredits: 0,
          streakDays: 0,
          cumulativeDays: 0,
          ok: true,
          claimedNow: false,
          alreadyClaimed: false,
          gainedCredits: 0,
          message: "未选中",
        }),
    wanted.has("doubao")
      ? callWeb("doubao")
      : Promise.resolve<WebCheckinResult>({
          ok: true,
          target: "doubao",
          claimedNow: false,
          alreadyClaimed: false,
          message: "未选中",
        }),
    wanted.has("trae")
      ? callWeb("trae")
      : Promise.resolve<WebCheckinResult>({
          ok: true,
          target: "trae",
          claimedNow: false,
          alreadyClaimed: false,
          message: "未选中",
        }),
  ]);

  const parts: string[] = [];
  if (wanted.has("workbuddy")) parts.push(`WorkBuddy：${workbuddy.message}`);
  if (wanted.has("doubao")) parts.push(`豆包：${doubao.message}`);
  if (wanted.has("trae")) parts.push(`TRAE CN：${trae.message}`);

  const anyOk =
    (wanted.has("workbuddy") && workbuddy.ok) ||
    (wanted.has("doubao") && doubao.ok) ||
    (wanted.has("trae") && trae.ok);

  return {
    ok: anyOk,
    message: parts.join(" | "),
    items: { workbuddy, doubao, trae },
  };
}

export function detectTraeBinary(): string | null {
  const candidates = [
    "E:\\Trae CN\\bin\\trae-cn.cmd",
    "E:\\Trae CN\\Trae CN.exe",
    path.join(process.env.LOCALAPPDATA || "", "Programs", "Trae CN", "bin", "trae-cn.cmd"),
    path.join(process.env.LOCALAPPDATA || "", "Programs", "Trae", "bin", "trae.cmd"),
    "C:\\Program Files\\Trae CN\\bin\\trae-cn.cmd",
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

export function openDirInTrae(workDir: string): { ok: boolean; binary?: string; error?: string } {
  const bin = detectTraeBinary();
  if (!bin) return { ok: false, error: "未检测到本机 TRAE CN 安装路径" };
  try {
    const isCmd = bin.toLowerCase().endsWith(".cmd");
    const child = isCmd
      ? spawn("cmd.exe", ["/c", bin, workDir], { detached: true, stdio: "ignore", windowsHide: true })
      : spawn(bin, [workDir], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    return { ok: true, binary: bin };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "启动 TRAE CN 失败" };
  }
}
