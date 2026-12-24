import type {
  AgentCapability,
  AgentConfig,
  AgentId,
  AgentPowerState,
  AgentRolePreset,
  Artifact,
  BrowserBridgeStatus,
  Conversation,
  EgressIpInfo,
  Memory,
  Message,
  ModelListResult,
  ModeratorConfig,
  ModeratorStatus,
  OrchestrationDefaults,
  OrchestrationRun,
  TaskRun,
} from "../../../server/types";

export interface LocalSkill {
  name: string;
  description: string;
  path: string;
  source: string;
}

export interface NetworkInfo {
  localUrl: string;
  tailscaleUrls: string[];
  lanUrls: string[];
  primaryMobileUrl: string;
  qrSvg: string;
  lastEgressIp: EgressIpInfo | null;
  directLoopback: boolean;
}

export interface HubSettings {
  theme: "light" | "dark";
  defaultWorkDir: string;
  workDirWhitelist: string[];
  safeSkillDirs: string[];
  powerOffAllOnBoot: boolean;
  browserBridgeEnabled: boolean;
  bridgeToken?: string;
  orchestration: OrchestrationDefaults;
  accessPin?: string;
  directLoopback: boolean;
}

export interface BridgeInfo extends BrowserBridgeStatus {
  enabled: boolean;
  bridgeToken?: string;
  extensionDir: string;
}

export interface ConversationDetail {
  conversation: Conversation;
  messages: Message[];
  artifacts: Artifact[];
  memories: Memory[];
  tasks: TaskRun[];
  orchestrations: OrchestrationRun[];
  moderatorStatus: ModeratorStatus;
}

export interface RecentFileEntry {
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
}

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "same-origin",
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
    ...init,
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const obj = data && typeof data === "object" ? (data as { error?: string; code?: string }) : null;
    throw new ApiError(res.status, obj?.error || `请求失败 (${res.status})`, obj?.code);
  }
  return data as T;
}

/** HTTP-safe clipboard copy (works over plain HTTP Tailscale URLs where navigator.clipboard is unavailable). */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.focus();
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export const api = {
  authStatus: () => req<{ authenticated: boolean; directLoopback: boolean }>("/api/auth/status"),
  login: (pin: string) => req<{ ok: boolean }>("/api/auth/login", { method: "POST", body: JSON.stringify({ pin }) }),
  logout: () => req<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),

  getSettings: () => req<HubSettings>("/api/settings"),
  patchSettings: (patch: {
    theme?: "light" | "dark";
    defaultWorkDir?: string;
    safeSkillDirs?: string[];
    powerOffAllOnBoot?: boolean;
    browserBridgeEnabled?: boolean;
    orchestration?: Partial<OrchestrationDefaults>;
    newPin?: string;
  }) => req<{ ok: boolean; agents?: AgentConfig[] }>("/api/settings", { method: "PATCH", body: JSON.stringify(patch) }),

  bridgeStatus: () => req<BridgeInfo>("/api/bridge/status"),

  networkInfo: () => req<NetworkInfo>("/api/network/info"),
  checkEgressIp: () => req<EgressIpInfo>("/api/network/egress-ip", { method: "POST" }),

  listAgents: () => req<{ agents: AgentConfig[] }>("/api/agents"),
  setAgentPower: (id: AgentId, power: AgentPowerState) =>
    req<{ agent: AgentConfig; agents: AgentConfig[] }>(`/api/agents/${id}/power`, {
      method: "POST",
      body: JSON.stringify({ power }),
    }),
  patchAgent: (
    id: AgentId,
    patch: {
      capability?: AgentCapability;
      model?: string;
      effort?: string;
      defaultRole?: AgentRolePreset;
      toggleFavoriteModel?: string;
    }
  ) =>
    req<{ agent: AgentConfig; agents: AgentConfig[] }>(`/api/agents/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  listAgentModels: (id: AgentId, refresh = false) =>
    req<ModelListResult>(`/api/agents/${id}/models${refresh ? "?refresh=1" : ""}`),

  listConversations: () => req<{ conversations: Conversation[] }>("/api/conversations"),
  createConversation: (input: { title?: string; workDir?: string; isPinned?: boolean } = {}) =>
    req<{ conversation: Conversation }>("/api/conversations", { method: "POST", body: JSON.stringify(input) }),
  getConversation: (id: string) => req<ConversationDetail>(`/api/conversations/${encodeURIComponent(id)}`),
  patchConversation: (
    id: string,
    patch: {
      title?: string;
      isPinned?: boolean;
      workDir?: string;
      activeAgents?: AgentId[];
      board?: string | null;
      heartbeatEnabled?: boolean;
    }
  ) =>
    req<{ conversation: Conversation }>(`/api/conversations/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  ensureDm: (agentId: AgentId) =>
    req<{ conversation: Conversation }>(`/api/conversations/dm/${encodeURIComponent(agentId)}`, {
      method: "POST",
      body: "{}",
    }),
  runHeartbeat: (convId: string) =>
    req<{ posted: boolean; message?: string }>(`/api/conversations/${encodeURIComponent(convId)}/heartbeat`, {
      method: "POST",
      body: "{}",
    }),
  deleteConversation: (id: string) =>
    req<{ ok: boolean }>(`/api/conversations/${encodeURIComponent(id)}`, { method: "DELETE" }),

  sendMessage: (
    convId: string,
    input: {
      text: string;
      targetAgents?: AgentId[];
      quoteMessageId?: string | null;
      attachmentIds?: string[];
      skillPrompt?: string;
      sourceChannel?: "web" | "mobile";
    }
  ) =>
    req<{ userMessage: Message; targets: AgentId[] }>(`/api/conversations/${encodeURIComponent(convId)}/messages`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  stopMessage: (msgId: string) =>
    req<{ stopped: boolean }>(`/api/messages/${encodeURIComponent(msgId)}/stop`, { method: "POST" }),
  retryMessage: (msgId: string, model?: string) =>
    req<{ ok: boolean }>(`/api/messages/${encodeURIComponent(msgId)}/retry`, {
      method: "POST",
      body: JSON.stringify({ model }),
    }),
  handoffMessage: (msgId: string, targetAgentId: AgentId) =>
    req<{ ok: boolean; targetAgentId: AgentId }>(`/api/messages/${encodeURIComponent(msgId)}/handoff`, {
      method: "POST",
      body: JSON.stringify({ targetAgentId }),
    }),
  peerReview: (convId: string, anchorMessageId?: string) =>
    req<{ ok: boolean }>(`/api/conversations/${encodeURIComponent(convId)}/peer-review`, {
      method: "POST",
      body: JSON.stringify({ anchorMessageId }),
    }),
  splitHall: (fromMessageId?: string, title?: string) =>
    req<{ conversation: Conversation }>("/api/conversations/hall/split", {
      method: "POST",
      body: JSON.stringify({ fromMessageId, title }),
    }),
  branchConversation: (convId: string, anchorMessageId?: string, title?: string) =>
    req<{ conversation: Conversation }>(`/api/conversations/${encodeURIComponent(convId)}/branch`, {
      method: "POST",
      body: JSON.stringify({ anchorMessageId, title }),
    }),

  startModerator: (convId: string, config: ModeratorConfig, topic?: string) =>
    req<{ ok: boolean; status: ModeratorStatus }>(`/api/conversations/${encodeURIComponent(convId)}/moderator/start`, {
      method: "POST",
      body: JSON.stringify({ config, topic }),
    }),
  interjectModerator: (convId: string, text: string, mode: "gentle" | "force", attachmentIds?: string[]) =>
    req<{ ok: boolean; status: ModeratorStatus }>(
      `/api/conversations/${encodeURIComponent(convId)}/moderator/interject`,
      { method: "POST", body: JSON.stringify({ text, mode, attachmentIds }) }
    ),
  stopModerator: (convId: string) =>
    req<{ ok: boolean; status: ModeratorStatus }>(`/api/conversations/${encodeURIComponent(convId)}/moderator/stop`, {
      method: "POST",
    }),
  concludeModerator: (convId: string) =>
    req<{ ok: boolean; status: ModeratorStatus }>(`/api/conversations/${encodeURIComponent(convId)}/moderator/conclude`, {
      method: "POST",
    }),

  startOrchestration: (
    convId: string,
    input: {
      facilitatorId?: AgentId;
      facilitatorModel?: string;
      facilitatorEffort?: string;
      goal: string;
      requireApproval?: boolean;
      participants?: AgentId[];
      attachmentIds?: string[];
      sourceChannel?: "web" | "mobile";
    }
  ) =>
    req<{ ok: boolean }>(`/api/conversations/${encodeURIComponent(convId)}/orchestrate`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  approveOrchestration: (orchId: string) =>
    req<{ ok: boolean }>(`/api/orchestrations/${encodeURIComponent(orchId)}/approve`, { method: "POST" }),
  reworkOrchestrationSubtask: (orchId: string, subtaskId: string, note?: string) =>
    req<{ ok: boolean }>(`/api/orchestrations/${encodeURIComponent(orchId)}/rework`, {
      method: "POST",
      body: JSON.stringify({ subtaskId, note }),
    }),
  stopOrchestration: (orchId: string) =>
    req<{ orchestration: OrchestrationRun | null }>(`/api/orchestrations/${encodeURIComponent(orchId)}/stop`, {
      method: "POST",
    }),

  uploadFile: (convId: string, name: string, dataBase64: string) =>
    req<{ artifact: Artifact }>(`/api/conversations/${encodeURIComponent(convId)}/uploads`, {
      method: "POST",
      body: JSON.stringify({ name, dataBase64 }),
    }),
  recentFiles: (convId: string) =>
    req<{ files: RecentFileEntry[] }>(`/api/conversations/${encodeURIComponent(convId)}/recent-files`),
  registerPreviewFile: (convId: string, filePath: string) =>
    req<{ artifact: Artifact }>(`/api/conversations/${encodeURIComponent(convId)}/preview-file`, {
      method: "POST",
      body: JSON.stringify({ path: filePath }),
    }),
  openArtifactOnHost: (artId: string) =>
    req<{ ok: boolean }>(`/api/artifacts/${encodeURIComponent(artId)}/open-host`, { method: "POST" }),

  addMemory: (scope: "global" | "conversation", content: string, conversationId?: string) =>
    req<{ memory: Memory }>("/api/memories", {
      method: "POST",
      body: JSON.stringify({ scope, content, conversationId }),
    }),
  deleteMemory: (id: string) => req<{ ok: boolean }>(`/api/memories/${encodeURIComponent(id)}`, { method: "DELETE" }),
  listSkills: () => req<{ skills: LocalSkill[] }>("/api/skills"),
  getTaskLog: (taskId: string, convId: string) =>
    req<{ log: string }>(`/api/tasks/${encodeURIComponent(taskId)}/log?conversationId=${encodeURIComponent(convId)}`),
};
