import type {
  AgentCapability,
  AgentConfig,
  AgentId,
  AgentPowerState,
  AgentRolePreset,
  Artifact,
  BrowserBridgeStatus,
  Conversation,
  DomesticAgentId,
  EgressIpInfo,
  HorseRaceRun,
  Message,
  ModelListResult,
  OfficePreviewResult,
  Project,
  SendShortcut,
  TaskRun,
  TerminalSnapshot,
  UploadedParseMeta,
  WorktreeRecord,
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
  mcpToken?: string;
  desktopNotifications: boolean;
  requireSafeIpForForeign: boolean;
  prewarmDomesticOnBoot: boolean;
  sendShortcut: SendShortcut;
  accessPin?: string;
  directLoopback: boolean;
}

export interface AutostartStatus {
  supported: boolean;
  enabled: boolean;
  launcherPath: string;
  scriptPath: string;
  scriptExists: boolean;
}

export interface BridgeInfo extends BrowserBridgeStatus {
  enabled: boolean;
  bridgeToken?: string;
  extensionDir: string;
}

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

export interface ConversationDetail {
  conversation: Conversation;
  messages: Message[];
  artifacts: Artifact[];
  tasks: TaskRun[];
  races?: HorseRaceRun[];
}

export interface RecentFileEntry {
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
}

export interface FileTreeEntry {
  name: string;
  path: string;
  relativePath: string;
  isDir: boolean;
  size: number;
}

export interface ShellCommandResult {
  ok: boolean;
  exitCode: number;
  command: string;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

export interface GitRepoInfo {
  isGitRepo: boolean;
  repoRoot: string | null;
  branch: string | null;
  hasCommits: boolean;
  dirty: boolean;
}

export interface DiffFileStat {
  path: string;
  status: "added" | "modified" | "deleted";
  additions: number;
  deletions: number;
}

export interface WorktreeDiffResult {
  clean: boolean;
  files: DiffFileStat[];
  totalAdditions: number;
  totalDeletions: number;
  rawDiff: string;
  truncated: boolean;
}

export interface MainGitDiffResult extends WorktreeDiffResult {
  isGitRepo: boolean;
  repoRoot: string | null;
  branch: string | null;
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

function friendlyHttpError(status: number): string {
  switch (status) {
    case 400:
      return "请求参数无效，请检查输入格式 (400)";
    case 401:
      return "登录状态已失效，请重新输入访问 PIN";
    case 403:
      return "当前操作受本机安全策略限制 (403)";
    case 404:
      return "请求的资源不存在或已被删除 (404)";
    case 413:
      return "请求体或附件过大（上限 18MB），请压缩或拆分后重试";
    case 429:
      return "操作过于频繁，请稍后再试 (429)";
    case 500:
      return "本地服务处理出错，请稍后重试 (500)";
    case 502:
    case 503:
    case 504:
      return "本地服务暂不可用或正在重启，请稍后重试";
    default:
      return `请求失败 (${status})`;
  }
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      credentials: "same-origin",
      headers: {
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
      ...init,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new ApiError(0, "请求已取消", "ABORTED");
    }
    throw new ApiError(0, "无法连接本地 AgentDesk 服务，请检查网络或服务是否运行", "NETWORK_ERROR");
  }
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const obj = data && typeof data === "object" ? (data as { error?: string; code?: string }) : null;
    const msg = typeof obj?.error === "string" && obj.error.trim() ? obj.error.trim() : friendlyHttpError(res.status);
    throw new ApiError(res.status, msg, obj?.code);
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
  logout: () => req<{ ok: boolean }>("/api/auth/logout", { method: "POST", body: "{}" }),

  getSettings: () => req<HubSettings>("/api/settings"),
  patchSettings: (patch: {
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
  }) => req<{ ok: boolean; agents?: AgentConfig[] }>("/api/settings", { method: "PATCH", body: JSON.stringify(patch) }),

  bridgeStatus: () => req<BridgeInfo>("/api/bridge/status"),
  wakeBridgeProvider: (provider: AgentId) =>
    req<{ ok: boolean; provider: AgentId; action?: string; error?: string; openProviders?: AgentId[] }>(
      `/api/bridge/wake/${encodeURIComponent(provider)}`,
      { method: "POST", body: "{}" }
    ),

  checkinStatus: () => req<WorkbuddyCheckinStatus>("/api/checkin/status"),
  claimCheckin: () =>
    req<WorkbuddyCheckinClaimResult>("/api/checkin/claim", { method: "POST", body: "{}" }),

  listWorktrees: (convId: string) =>
    req<{ git: GitRepoInfo; worktrees: WorktreeRecord[] }>(
      `/api/conversations/${encodeURIComponent(convId)}/worktrees`
    ),
  getMainGitDiff: (convId: string) =>
    req<MainGitDiffResult>(`/api/conversations/${encodeURIComponent(convId)}/git-diff`),
  initWorktreeGit: (convId: string) =>
    req<{ git: GitRepoInfo }>(`/api/conversations/${encodeURIComponent(convId)}/worktrees/init-git`, {
      method: "POST",
      body: "{}",
    }),
  createWorktree: (convId: string, input: { agentId: AgentId; title: string; prompt?: string }) =>
    req<{ worktree: WorktreeRecord }>(`/api/conversations/${encodeURIComponent(convId)}/worktrees`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  getWorktreeDiff: (wtId: string) =>
    req<{ worktree: WorktreeRecord; diff: WorktreeDiffResult }>(
      `/api/worktrees/${encodeURIComponent(wtId)}/diff`
    ),
  verifyWorktree: (wtId: string, command?: string) =>
    req<{ result: ShellCommandResult }>(`/api/worktrees/${encodeURIComponent(wtId)}/verify`, {
      method: "POST",
      body: JSON.stringify(command ? { command } : {}),
    }),
  reworkWorktree: (wtId: string, note: string) =>
    req<{ ok: boolean; worktree: WorktreeRecord }>(`/api/worktrees/${encodeURIComponent(wtId)}/rework`, {
      method: "POST",
      body: JSON.stringify({ note }),
    }),
  mergeWorktree: (wtId: string, commitMessage?: string) =>
    req<{ ok: boolean; commitHash?: string; conflict?: boolean; error?: string; worktree?: WorktreeRecord }>(
      `/api/worktrees/${encodeURIComponent(wtId)}/merge`,
      { method: "POST", body: JSON.stringify({ commitMessage }) }
    ),
  discardWorktree: (wtId: string) =>
    req<{ ok: boolean; worktree: WorktreeRecord }>(`/api/worktrees/${encodeURIComponent(wtId)}/discard`, {
      method: "POST",
      body: "{}",
    }),

  networkInfo: () => req<NetworkInfo>("/api/network/info"),
  checkEgressIp: () => req<EgressIpInfo>("/api/network/egress-ip", { method: "POST", body: "{}" }),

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

  pickFolder: (initialPath?: string) =>
    req<{ ok: boolean; canceled?: boolean; path: string | null }>("/api/system/pick-folder", {
      method: "POST",
      body: JSON.stringify(initialPath ? { initialPath } : {}),
    }),
  listProjects: () => req<{ projects: Project[] }>("/api/projects"),
  createProject: (input: { name?: string; workDir: string; verifyCommand?: string | null; openConversation?: boolean }) =>
    req<{ project: Project; conversation: Conversation | null }>("/api/projects", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateProject: (id: string, patch: { name?: string; workDir?: string; verifyCommand?: string | null }) =>
    req<{ project: Project }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteProject: (id: string) =>
    req<{ ok: boolean }>(`/api/projects/${encodeURIComponent(id)}`, { method: "DELETE" }),

  getProjectMemory: (workDir: string) =>
    req<{ workDir: string; content: string }>(`/api/project-memory?workDir=${encodeURIComponent(workDir)}`),
  saveProjectMemory: (workDir: string, content: string) =>
    req<{ workDir: string; content: string }>("/api/project-memory", {
      method: "PUT",
      body: JSON.stringify({ workDir, content }),
    }),
  appendProjectMemory: (workDir: string, entry: string) =>
    req<{ workDir: string; content: string }>("/api/project-memory/append", {
      method: "POST",
      body: JSON.stringify({ workDir, entry }),
    }),

  listConversations: () => req<{ conversations: Conversation[] }>("/api/conversations"),
  createConversation: (
    input: { title?: string; workDir?: string; isPinned?: boolean; projectId?: string; primaryWorker?: DomesticAgentId } = {}
  ) =>
    req<{ conversation: Conversation }>("/api/conversations", { method: "POST", body: JSON.stringify(input) }),
  getConversation: (id: string) => req<ConversationDetail>(`/api/conversations/${encodeURIComponent(id)}`),
  patchConversation: (
    id: string,
    patch: {
      title?: string;
      isPinned?: boolean;
      workDir?: string;
      primaryWorker?: DomesticAgentId;
    }
  ) =>
    req<{ conversation: Conversation }>(`/api/conversations/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteConversation: (id: string) =>
    req<{ ok: boolean }>(`/api/conversations/${encodeURIComponent(id)}`, { method: "DELETE" }),

  sendMessage: (
    convId: string,
    input: {
      text: string;
      targetAgentId?: AgentId;
      includeDiff?: boolean;
      quoteMessageId?: string | null;
      attachmentIds?: string[];
      skillPrompt?: string;
      sourceChannel?: "web" | "mobile";
    }
  ) =>
    req<{ userMessage: Message; targets?: AgentId[]; target?: AgentId }>(
      `/api/conversations/${encodeURIComponent(convId)}/messages`,
      {
        method: "POST",
        body: JSON.stringify(input),
      }
    ),
  steerConversation: (
    convId: string,
    input: {
      text: string;
      attachmentIds?: string[];
      sourceChannel?: "web" | "mobile";
    }
  ) =>
    req<{ ok?: boolean; userMessage?: Message; target?: AgentId }>(
      `/api/conversations/${encodeURIComponent(convId)}/steer`,
      {
        method: "POST",
        body: JSON.stringify(input),
      }
    ),
  stopMessage: (msgId: string) =>
    req<{ stopped: boolean }>(`/api/messages/${encodeURIComponent(msgId)}/stop`, { method: "POST", body: "{}" }),
  retryMessage: (msgId: string, model?: string) =>
    req<{ ok: boolean }>(`/api/messages/${encodeURIComponent(msgId)}/retry`, {
      method: "POST",
      body: JSON.stringify(model ? { model } : {}),
    }),
  handoffMessage: (msgId: string, targetAgentId: DomesticAgentId) =>
    req<{ ok: boolean; targetAgentId: DomesticAgentId }>(`/api/messages/${encodeURIComponent(msgId)}/handoff`, {
      method: "POST",
      body: JSON.stringify({ targetAgentId }),
    }),

  // Dual-Worker Horse Race (豆包 vs WorkBuddy)
  startHorseRace: (
    convId: string,
    input: {
      goal: string;
      racers?: DomesticAgentId[];
      judgeAgentId?: AgentId;
      judgeModel?: string;
      judgeEffort?: string;
      verifyCommand?: string;
      attachmentIds?: string[];
    }
  ) =>
    req<{ ok: boolean }>(`/api/conversations/${encodeURIComponent(convId)}/race`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  mergeRaceWinner: (raceId: string, agentId?: DomesticAgentId) =>
    req<{ ok: boolean; race: HorseRaceRun; commitHash?: string; conflict?: boolean; error?: string }>(
      `/api/races/${encodeURIComponent(raceId)}/merge`,
      { method: "POST", body: JSON.stringify(agentId ? { agentId } : {}) }
    ),
  discardHorseRace: (raceId: string) =>
    req<{ ok: boolean; race: HorseRaceRun }>(`/api/races/${encodeURIComponent(raceId)}/discard`, {
      method: "POST",
      body: "{}",
    }),
  stopHorseRace: (raceId: string) =>
    req<{ ok: boolean; race: HorseRaceRun | null }>(`/api/races/${encodeURIComponent(raceId)}/stop`, {
      method: "POST",
      body: "{}",
    }),

  // Uploads & Artifacts & Office Preview
  uploadFile: (convId: string, name: string, dataBase64: string) =>
    req<{ artifact: Artifact; parseMeta?: UploadedParseMeta }>(
      `/api/conversations/${encodeURIComponent(convId)}/uploads`,
      {
        method: "POST",
        body: JSON.stringify({ name, dataBase64 }),
      }
    ),
  getArtifactPreview: (artId: string) =>
    req<OfficePreviewResult>(`/api/artifacts/${encodeURIComponent(artId)}/preview`),
  recentFiles: (convId: string) =>
    req<{ files: RecentFileEntry[] }>(`/api/conversations/${encodeURIComponent(convId)}/recent-files`),
  listFileTree: (convId: string, dir = "") =>
    req<{ workDir: string; dir: string; entries: FileTreeEntry[] }>(
      `/api/conversations/${encodeURIComponent(convId)}/files/tree${dir ? `?dir=${encodeURIComponent(dir)}` : ""}`
    ),
  registerPreviewFile: (convId: string, filePath: string) =>
    req<{ artifact: Artifact }>(`/api/conversations/${encodeURIComponent(convId)}/preview-file`, {
      method: "POST",
      body: JSON.stringify({ path: filePath }),
    }),
  openArtifactOnHost: (artId: string) =>
    req<{ ok: boolean }>(`/api/artifacts/${encodeURIComponent(artId)}/open-host`, {
      method: "POST",
      body: "{}",
    }),

  // Live Streaming Project Terminal (localhost directLoopback only)
  getTerminal: (convId: string) =>
    req<{ snapshot: TerminalSnapshot }>(`/api/conversations/${encodeURIComponent(convId)}/terminal`),
  startTerminal: (convId: string, command: string) =>
    req<{ snapshot: TerminalSnapshot }>(`/api/conversations/${encodeURIComponent(convId)}/terminal/start`, {
      method: "POST",
      body: JSON.stringify({ command }),
    }),
  stopTerminal: (convId: string) =>
    req<{ snapshot: TerminalSnapshot }>(`/api/conversations/${encodeURIComponent(convId)}/terminal/stop`, {
      method: "POST",
      body: "{}",
    }),

  listSkills: () => req<{ skills: LocalSkill[] }>("/api/skills"),
  getTaskLog: (taskId: string, convId: string) =>
    req<{ log: string }>(`/api/tasks/${encodeURIComponent(taskId)}/log?conversationId=${encodeURIComponent(convId)}`),

  testDesktopNotify: () => req<{ ok: boolean }>("/api/notify/test", { method: "POST", body: "{}" }),
  warmStatus: () => req<{ doubao: boolean; workbuddy: boolean }>("/api/warm/status"),
  getAutostartStatus: () => req<AutostartStatus>("/api/autostart/status"),
  setAutostart: (enabled: boolean) =>
    req<AutostartStatus>("/api/autostart", { method: "POST", body: JSON.stringify({ enabled }) }),
};
