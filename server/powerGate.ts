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
    if (FOREIGN_LOCKED_AGENTS.includes(id) && capability !== "chat_only") {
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
   * Strictly on-demand egress IP lookup. Never called on boot or on any timer.
   * Queries generic public IP endpoints only — never touches any AI provider domain.
   */
  async fetchEgressIp(fetcher: IpFetcher = fetch as unknown as IpFetcher): Promise<EgressIpInfo> {
    const endpoints = [
      "https://ipinfo.io/json",
      "https://myip.ipip.net/json",
    ];
    let lastError: unknown = null;
    for (const url of endpoints) {
      try {
        const res = await fetcher(url, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) continue;
        const data = (await res.json()) as Record<string, unknown>;
        const nested = data.data && typeof data.data === "object" ? (data.data as Record<string, unknown>) : null;
        const locArr = Array.isArray(nested?.location) ? (nested!.location as string[]) : null;
        const ip = typeof data.ip === "string" ? data.ip : typeof nested?.ip === "string" ? nested.ip : "";
        if (!ip) continue;
        const info: EgressIpInfo = {
          ip,
          country: typeof data.country === "string" ? data.country : locArr?.[0] || undefined,
          region: typeof data.region === "string" ? data.region : locArr?.[1] || undefined,
          city: typeof data.city === "string" ? data.city : locArr?.[2] || undefined,
          org: typeof data.org === "string" ? data.org : locArr?.[4] || undefined,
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
