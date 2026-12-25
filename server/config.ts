import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentConfig, AgentId, HubConfig } from "./types.ts";

export const FOREIGN_LOCKED_AGENTS: readonly AgentId[] = ["claude", "chatgpt", "gemini", "grok"];
export const DOMESTIC_AGENTS: readonly AgentId[] = ["doubao", "workbuddy", "trae"];
export const ALL_AGENT_IDS: readonly AgentId[] = ["doubao", "workbuddy", "trae", "chatgpt", "claude", "gemini", "grok"];

export const DEFAULT_WORK_DIR = "D:\\work\\openclaw-hub\\workspace";
export const DEFAULT_SAFE_SKILL_DIRS = [
  "C:\\Users\\Jay\\.agents\\skills",
  "D:\\work\\openclaw-hub\\state\\dev\\workspace\\skills",
];

function hashPin(pin: string, salt: string): string {
  return crypto.scryptSync(pin, salt, 32).toString("hex");
}

function hashPinAsync(pin: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(pin, salt, 32, (err, derived) => {
      if (err) reject(err);
      else resolve(derived.toString("hex"));
    });
  });
}

function generateSixDigitPin(): string {
  const num = crypto.randomInt(100000, 1000000);
  return String(num);
}

export function defaultAgents(): Record<AgentId, AgentConfig> {
  return {
    doubao: {
      id: "doubao",
      name: "豆包",
      group: "worker",
      capability: "work_chat",
      locked: false,
      power: "off",
      defaultRole: "executor",
      favoriteModels: [],
    },
    workbuddy: {
      id: "workbuddy",
      name: "WorkBuddy",
      group: "worker",
      capability: "work_chat",
      locked: false,
      power: "off",
      defaultRole: "critic",
      favoriteModels: ["hy4flash-free"],
    },
    trae: {
      id: "trae",
      name: "TRAE",
      group: "worker",
      capability: "work_chat",
      locked: false,
      power: "off",
      defaultRole: "executor",
      favoriteModels: [],
    },
    claude: {
      id: "claude",
      name: "Claude",
      group: "brain",
      capability: "chat_only",
      locked: true,
      power: "off",
    },
    chatgpt: {
      id: "chatgpt",
      name: "ChatGPT",
      group: "brain",
      capability: "chat_only",
      locked: true,
      power: "off",
    },
    gemini: {
      id: "gemini",
      name: "Gemini",
      group: "brain",
      capability: "chat_only",
      locked: true,
      power: "off",
      defaultRole: "thinker",
    },
    grok: {
      id: "grok",
      name: "Grok",
      group: "brain",
      capability: "chat_only",
      locked: true,
      power: "off",
      defaultRole: "critic",
    },
  };
}

export function defaultConfig(): HubConfig {
  const accessPin = generateSixDigitPin();
  const pinSalt = crypto.randomBytes(16).toString("hex");
  return {
    version: 1,
    theme: "light",
    defaultWorkDir: DEFAULT_WORK_DIR,
    workDirWhitelist: [DEFAULT_WORK_DIR, "D:\\work"],
    safeSkillDirs: [...DEFAULT_SAFE_SKILL_DIRS],
    powerOffAllOnBoot: false,
    browserBridgeEnabled: false,
    bridgeToken: crypto.randomBytes(18).toString("hex"),
    mcpToken: crypto.randomBytes(24).toString("hex"),
    desktopNotifications: true,
    polishEngine: "doubao",
    polishMode: "clean",
    requireSafeIpForForeign: false,
    prewarmDomesticOnBoot: true,
    orchestration: {
      defaultFacilitator: "doubao",
      facilitatorModel: "",
      facilitatorEffort: "",
      requireApprovalBeforeDispatch: false,
      defaultMaxRounds: 8,
      sendShortcut: "enter",
    },
    accessPin,
    pinSalt,
    pinHash: hashPin(accessPin, pinSalt),
    sessionSecret: crypto.randomBytes(32).toString("hex"),
    agents: defaultAgents(),
  };
}

export function normalizeBootConfig(raw: Partial<HubConfig> | null | undefined): HubConfig {
  const base = defaultConfig();
  const merged: HubConfig = {
    ...base,
    ...(raw ?? {}),
    agents: { ...base.agents },
  };

  if (raw?.agents) {
    for (const id of ALL_AGENT_IDS) {
      const incoming = raw.agents[id];
      if (!incoming) continue;
      merged.agents[id] = {
        ...base.agents[id],
        ...incoming,
        id,
      };
    }
  }

  // Hard anti-ban invariant: foreign agents are ALWAYS powered OFF on boot and pinned to chat_only.
  // They remain locked unless the user explicitly enables the local Browser Bridge.
  const bridgeUnlocked = Boolean(merged.browserBridgeEnabled);
  for (const id of FOREIGN_LOCKED_AGENTS) {
    merged.agents[id] = {
      ...merged.agents[id],
      id,
      group: "brain",
      capability: "chat_only",
      locked: !bridgeUnlocked,
      power: "off",
    };
  }

  // Restart policy Option B: domestic AIs keep last power state unless powerOffAllOnBoot is enabled.
  for (const id of DOMESTIC_AGENTS) {
    const cap = merged.agents[id].capability === "chat_only" ? "chat_only" : "work_chat";
    merged.agents[id] = {
      ...merged.agents[id],
      id,
      group: "worker",
      locked: false,
      capability: cap,
      power: merged.powerOffAllOnBoot ? "off" : merged.agents[id].power === "on" ? "on" : "off",
    };
  }

  if (!merged.pinSalt || !merged.pinHash) {
    const pin = merged.accessPin && /^\d{4,16}$/.test(merged.accessPin) ? merged.accessPin : generateSixDigitPin();
    merged.accessPin = pin;
    merged.pinSalt = crypto.randomBytes(16).toString("hex");
    merged.pinHash = hashPin(pin, merged.pinSalt);
  }
  if (!merged.sessionSecret || merged.sessionSecret.length < 32) {
    merged.sessionSecret = crypto.randomBytes(32).toString("hex");
  }
  if (!merged.bridgeToken || merged.bridgeToken.length < 16) {
    merged.bridgeToken = crypto.randomBytes(18).toString("hex");
  }
  if (!merged.mcpToken || merged.mcpToken.length < 24) {
    merged.mcpToken = crypto.randomBytes(24).toString("hex");
  }
  if (!Array.isArray(merged.workDirWhitelist) || merged.workDirWhitelist.length === 0) {
    merged.workDirWhitelist = [...base.workDirWhitelist];
  }
  if (!Array.isArray(merged.safeSkillDirs)) {
    merged.safeSkillDirs = [...DEFAULT_SAFE_SKILL_DIRS];
  }
  merged.orchestration = {
    ...base.orchestration,
    ...(raw?.orchestration ?? {}),
  };
  merged.desktopNotifications = typeof raw?.desktopNotifications === "boolean" ? raw.desktopNotifications : true;
  merged.polishEngine =
    raw?.polishEngine && (ALL_AGENT_IDS as readonly string[]).includes(raw.polishEngine)
      ? raw.polishEngine
      : "doubao";
  merged.polishMode = raw?.polishMode === "expand" ? "expand" : "clean";
  merged.requireSafeIpForForeign = Boolean(raw?.requireSafeIpForForeign);
  merged.prewarmDomesticOnBoot = typeof raw?.prewarmDomesticOnBoot === "boolean" ? raw.prewarmDomesticOnBoot : true;

  return merged;
}

export function verifyPin(cfg: HubConfig, candidate: string): boolean {
  if (!candidate || typeof candidate !== "string") return false;
  const derived = hashPin(candidate.trim(), cfg.pinSalt);
  const a = Buffer.from(derived, "hex");
  const b = Buffer.from(cfg.pinHash, "hex");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function verifyPinAsync(cfg: HubConfig, candidate: string): Promise<boolean> {
  if (!candidate || typeof candidate !== "string") return false;
  const derived = await hashPinAsync(candidate.trim(), cfg.pinSalt);
  const a = Buffer.from(derived, "hex");
  const b = Buffer.from(cfg.pinHash, "hex");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function updatePin(cfg: HubConfig, newPin: string): HubConfig {
  const cleaned = newPin.trim();
  if (cleaned.length < 4 || cleaned.length > 32) {
    throw new Error("访问口令长度需在 4~32 位之间");
  }
  const pinSalt = crypto.randomBytes(16).toString("hex");
  return {
    ...cfg,
    accessPin: cleaned,
    pinSalt,
    pinHash: hashPin(cleaned, pinSalt),
    // Rotate session secret so previously issued cookies are immediately invalidated
    sessionSecret: crypto.randomBytes(32).toString("hex"),
  };
}

export function saveConfig(configPath: string, cfg: HubConfig): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = `${configPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), "utf8");
  fs.renameSync(tmp, configPath);
}

export function loadConfig(configPath: string): HubConfig {
  let raw: Partial<HubConfig> | null = null;
  if (fs.existsSync(configPath)) {
    try {
      raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<HubConfig>;
    } catch {
      raw = null;
    }
  }
  const normalized = normalizeBootConfig(raw);
  saveConfig(configPath, normalized);
  return normalized;
}
