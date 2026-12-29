import { ALL_AGENT_IDS, FOREIGN_LOCKED_AGENTS, saveConfig } from "./config.ts";
import type {
  AgentCapability,
  AgentConfig,
  AgentId,
  AgentPowerState,
  AgentRolePreset,
  EgressIpInfo,
  HubConfig,
} from "./types.ts";

export class AgentPowerOffError extends Error {
  readonly status = 403;
  readonly code: "AGENT_LOCKED" | "AGENT_POWER_OFF";
  readonly agentId: AgentId;

  constructor(agentId: AgentId, code: "AGENT_LOCKED" | "AGENT_POWER_OFF", message: string) {
    super(message);
    this.name = "AgentPowerOffError";
    this.agentId = agentId;
    this.code = code;
  }
}

export type IpFetcher = (
  url: string,
  init?: { signal?: AbortSignal }
) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

const RESTRICTED_COUNTRY_CODES = new Set(["CN", "HK", "MO", "RU", "BY", "IR", "KP", "SY", "CU"]);
const IP_FRESH_WINDOW_MS = 30 * 60_000;

export function evaluateIpRisk(
  info: Partial<EgressIpInfo>,
  prev: EgressIpInfo | null
): { riskLevel: "safe" | "caution" | "danger"; riskReasons: string[]; ipChangedFromPrev: boolean } {
  const reasons: string[] = [];
  let level: "safe" | "caution" | "danger" = "safe";

  const cc = (info.countryCode || (info.country && info.country.length === 2 ? info.country : "") || "").toUpperCase();
  const prevCc = (prev?.countryCode || (prev?.country && prev.country.length === 2 ? prev.country : "") || "").toUpperCase();
  const ipChangedFromPrev = Boolean(prev && prev.ip && info.ip && prev.ip !== info.ip);

  if (cc && RESTRICTED_COUNTRY_CODES.has(cc)) {
    level = "danger";
    reasons.push(`出口位于受限地区 (${cc})，直连 Claude/ChatGPT/Gemini 极易触发风控`);
  }
  if (info.isTor) {
    level = "danger";
    reasons.push("检测到 Tor 出口节点（极高风控风险）");
  }
  if (info.isAbuser) {
    level = "danger";
    reasons.push("该 IP 存在滥用黑名单记录（高危）");
  }

  if (level !== "danger") {
    if (info.isDatacenter || info.asnType === "hosting") {
      level = "caution";
      reasons.push("机房 / 云主机 IP（非住宅家宽），建议固定节点并避免频繁切换");
    }
    if (info.isProxy || info.isVpn) {
      level = "caution";
      reasons.push("被识别为代理 / VPN 出口，请保持节点稳定");
    }
    if (prevCc && cc && prevCc !== cc) {
      level = "caution";
      reasons.push(`出口国家较上次跳变 (${prevCc} → ${cc})，频繁换区易引发风控`);
    }
  }

  if (reasons.length === 0) {
    if (info.asnType === "isp") {
      reasons.push("住宅家宽 (ISP) · 地区合规，风险较低");
    } else if (cc) {
      reasons.push(`海外合规出口 (${cc})，未见明显风险标记`);
    } else {
      reasons.push("已获取出口 IP，未发现黑名单风险");
    }
  }

  return { riskLevel: level, riskReasons: reasons, ipChangedFromPrev };
}

export class PowerGate {
  private cfg: HubConfig;
  private readonly configPath: string;
  private lastEgressIp: EgressIpInfo | null = null;

  constructor(configPath: string, initialConfig: HubConfig) {
    this.configPath = configPath;
    this.cfg = initialConfig;
  }

  getConfig(): HubConfig {
    return this.cfg;
  }

  replaceConfig(next: HubConfig): void {
    this.cfg = next;
    saveConfig(this.configPath, this.cfg);
  }

  listAgents(): AgentConfig[] {
    return ALL_AGENT_IDS.map((id) => ({ ...this.cfg.agents[id] }));
  }

  getAgent(id: AgentId): AgentConfig {
    const agent = this.cfg.agents[id];
    if (!agent) {
      throw new AgentPowerOffError(id, "AGENT_LOCKED", `未知的 AI 成员：${id}`);
    }
    return { ...agent };
  }

  onlineAgentIds(): AgentId[] {
    return ALL_AGENT_IDS.filter((id) => {
      const a = this.cfg.agents[id];
      return !a.locked && a.power === "on";
    });
  }

  assertCallable(id: AgentId): AgentConfig {
    const agent = this.cfg.agents[id];
    if (!agent || agent.locked) {
      throw new AgentPowerOffError(id, "AGENT_LOCKED", `${agent?.name ?? id} 已锁定断电（防封号保护），禁止联网调用`);
    }
    if (agent.power !== "on") {
      throw new AgentPowerOffError(id, "AGENT_POWER_OFF", `${agent.name} 当前处于断电状态，请先点击「启动」开关`);
    }
    return { ...agent };
  }

  setPower(id: AgentId, power: AgentPowerState, onAbort?: () => void): AgentConfig {
    const cur = this.cfg.agents[id];
    if (!cur || cur.locked) {
      throw new AgentPowerOffError(id, "AGENT_LOCKED", `${cur?.name ?? id} 处于防封号锁定状态，无法启动`);
    }
    if (power === "on" && (FOREIGN_LOCKED_AGENTS as readonly AgentId[]).includes(id) && this.cfg.requireSafeIpForForeign) {
      const ip = this.lastEgressIp;
      const checkedMs = ip ? Date.parse(ip.checkedAt) : 0;
      if (!ip || !Number.isFinite(checkedMs) || Date.now() - checkedMs > IP_FRESH_WINDOW_MS) {
        throw new AgentPowerOffError(
          id,
          "AGENT_POWER_OFF",
          "已开启「出口 IP 防呆护栏」：请先点「查出口 IP 与纯净度」核验通过后，再给国外 AI 通电"
        );
      }
      if (ip.riskLevel === "danger") {
        throw new AgentPowerOffError(
          id,
          "AGENT_POWER_OFF",
          `出口 IP 防呆拦截：${ip.riskReasons?.[0] || "当前出口存在高危风控"}，请先切好海外节点并重查 IP`
        );
      }
    }
    this.cfg.agents[id] = { ...cur, power };
    saveConfig(this.configPath, this.cfg);
    if (power === "off" && onAbort) {
      onAbort();
    }
    return { ...this.cfg.agents[id] };
  }

  setCapability(id: AgentId, capability: AgentCapability): AgentConfig {
    const cur = this.cfg.agents[id];
    if (!cur || cur.locked) {
      throw new AgentPowerOffError(id, "AGENT_LOCKED", `${cur?.name ?? id} 处于防封号锁定状态，不可修改能力模式`);
    }
    if ((FOREIGN_LOCKED_AGENTS as readonly AgentId[]).includes(id) && capability !== "chat_only") {
      throw new AgentPowerOffError(id, "AGENT_LOCKED", `${cur.name} 仅支持纯 Chat 讨论模式（浏览器网页桥接不修改本地文件）`);
    }
    this.cfg.agents[id] = { ...cur, capability };
    saveConfig(this.configPath, this.cfg);
    return { ...this.cfg.agents[id] };
  }

  setBrowserBridgeEnabled(enabled: boolean, onAbortForeign?: (id: AgentId) => void): void {
    this.cfg.browserBridgeEnabled = enabled;
    for (const id of FOREIGN_LOCKED_AGENTS) {
      const cur = this.cfg.agents[id];
      if (!cur) continue;
      this.cfg.agents[id] = {
        ...cur,
        capability: "chat_only",
        locked: !enabled,
        // Always stay OFF when toggling bridge; user explicitly powers ON each AI after checking IP!
        power: enabled ? cur.power : "off",
      };
      if (!enabled && onAbortForeign) onAbortForeign(id);
    }
    saveConfig(this.configPath, this.cfg);
  }

  setModel(id: AgentId, model?: string, effort?: string): AgentConfig {
    const cur = this.cfg.agents[id];
    if (!cur || cur.locked) {
      throw new AgentPowerOffError(id, "AGENT_LOCKED", `${cur?.name ?? id} 处于防封号锁定状态，不可修改模型`);
    }
    const next: AgentConfig = { ...cur };
    if (model !== undefined) {
      if (model.trim()) next.model = model.trim();
      else delete next.model;
    }
    if (effort !== undefined) {
      if (effort.trim()) next.effort = effort.trim();
      else delete next.effort;
    }
    this.cfg.agents[id] = next;
    saveConfig(this.configPath, this.cfg);
    return { ...next };
  }

  setDefaultRole(id: AgentId, role: AgentRolePreset): AgentConfig {
    const cur = this.cfg.agents[id];
    if (!cur || cur.locked) {
      throw new AgentPowerOffError(id, "AGENT_LOCKED", `${cur?.name ?? id} 处于防封号锁定状态，不可修改角色`);
    }
    this.cfg.agents[id] = { ...cur, defaultRole: role };
    saveConfig(this.configPath, this.cfg);
    return { ...this.cfg.agents[id] };
  }

  toggleFavoriteModel(id: AgentId, modelId: string): AgentConfig {
    const cur = this.cfg.agents[id];
    if (!cur || cur.locked) {
      throw new AgentPowerOffError(id, "AGENT_LOCKED", `${cur?.name ?? id} 处于防封号锁定状态`);
    }
    const prev = cur.favoriteModels ?? [];
    const nextFav = prev.includes(modelId) ? prev.filter((m) => m !== modelId) : [...prev, modelId];
    this.cfg.agents[id] = { ...cur, favoriteModels: nextFav };
    saveConfig(this.configPath, this.cfg);
    return { ...this.cfg.agents[id] };
  }

  getLastEgressIp(): EgressIpInfo | null {
    return this.lastEgressIp;
  }

  /**
   * Strictly on-demand egress IP + purity lookup (inspired by xingjia10086/residential-ip-checker).
   * Never called on boot or on any timer. Queries generic public IP endpoints only — never touches any AI domain.
   */
  async fetchEgressIp(fetcher: IpFetcher = fetch as unknown as IpFetcher): Promise<EgressIpInfo> {
    const endpoints: Array<{ url: string; source: string }> = [
      { url: "https://api.ipapi.is/", source: "ipapi.is" },
      { url: "https://ipwho.is/", source: "ipwho.is" },
      { url: "https://ipinfo.io/json", source: "ipinfo.io" },
      { url: "https://myip.ipip.net/json", source: "ipip.net" },
    ];
    let lastError: unknown = null;
    for (const ep of endpoints) {
      try {
        const res = await fetcher(ep.url, { signal: AbortSignal.timeout(5500) });
        if (!res.ok) continue;
        const data = (await res.json()) as Record<string, unknown>;
        const nested = data.data && typeof data.data === "object" ? (data.data as Record<string, unknown>) : null;
        const locObj = data.location && typeof data.location === "object" ? (data.location as Record<string, unknown>) : null;
        const asnObj = data.asn && typeof data.asn === "object" ? (data.asn as Record<string, unknown>) : null;
        const compObj = data.company && typeof data.company === "object" ? (data.company as Record<string, unknown>) : null;
        const connObj = data.connection && typeof data.connection === "object" ? (data.connection as Record<string, unknown>) : null;
        const locArr = Array.isArray(nested?.location) ? (nested!.location as string[]) : null;

        const ip = typeof data.ip === "string" ? data.ip : typeof nested?.ip === "string" ? nested.ip : "";
        if (!ip) continue;

        const countryCodeRaw =
          (typeof locObj?.country_code === "string" && locObj.country_code) ||
          (typeof data.country_code === "string" && data.country_code) ||
          (typeof data.country === "string" && data.country.length === 2 ? data.country : "") ||
          undefined;
        const country =
          (typeof locObj?.country === "string" && locObj.country) ||
          (typeof data.country === "string" && data.country) ||
          locArr?.[0] ||
          undefined;
        const region =
          (typeof locObj?.state === "string" && locObj.state) ||
          (typeof data.region === "string" && data.region) ||
          locArr?.[1] ||
          undefined;
        const city =
          (typeof locObj?.city === "string" && locObj.city) ||
          (typeof data.city === "string" && data.city) ||
          locArr?.[2] ||
          undefined;
        const org =
          (typeof asnObj?.org === "string" && asnObj.org) ||
          (typeof connObj?.isp === "string" && connObj.isp) ||
          (typeof data.org === "string" && data.org) ||
          locArr?.[4] ||
          undefined;
        const asnType =
          (typeof asnObj?.type === "string" && asnObj.type) ||
          (typeof compObj?.type === "string" && compObj.type) ||
          undefined;

        const baseInfo: Partial<EgressIpInfo> = {
          ip,
          country,
          countryCode: countryCodeRaw ? countryCodeRaw.toUpperCase() : undefined,
          region,
          city,
          org,
          asnType,
          isDatacenter: typeof data.is_datacenter === "boolean" ? data.is_datacenter : undefined,
          isVpn: typeof data.is_vpn === "boolean" ? data.is_vpn : undefined,
          isProxy: typeof data.is_proxy === "boolean" ? data.is_proxy : undefined,
          isTor: typeof data.is_tor === "boolean" ? data.is_tor : undefined,
          isAbuser: typeof data.is_abuser === "boolean" ? data.is_abuser : undefined,
          abuserScore: typeof compObj?.abuser_score === "string" ? compObj.abuser_score : undefined,
          source: ep.source,
        };
        const risk = evaluateIpRisk(baseInfo, this.lastEgressIp);
        const info: EgressIpInfo = {
          ip,
          ...baseInfo,
          ...risk,
          checkedAt: new Date().toISOString(),
        };
        this.lastEgressIp = info;
        return info;
      } catch (err) {
        lastError = err;
      }
    }
    throw new Error(`出口 IP 查询失败：${lastError instanceof Error ? lastError.message : "网络超时"}`);
  }
}
