import type {
  AgentCapability,
  AgentConfig,
  AgentId,
  AgentPowerState,
  AgentRolePreset,
  Artifact,
  BotSuggestion,
  BotSuggestionStatus,
  BriefingSnapshot,
  BrowserBridgeStatus,
  Conversation,
  DomesticAgentId,
  EgressIpInfo,
  HorseRaceRun,
  LedgerTask,
  LedgerTaskStatus,
  Memory,
  MemoryTidyResult,
  Message,
  ModelListResult,
  ModeratorConfig,
  ModeratorStatus,
  OrchestrationDefaults,
  OrchestrationRun,
  PolishMode,
  Project,
  StandingBotDetail,
  TaskRun,
  WorktreeRecord,
} from "../../../server/types";

export interface BotTemplate {
  key: string;
  name: string;
  emoji: string;
  description: string;
  capability: AgentCapability;
  scheduleMinutes: number;
  triggerEvents?: Array<"worktree_ready" | "orchestration_concluded">;
  soul: string;
}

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
  polishEngine: AgentId;
  polishMode: PolishMode;
  requireSafeIpForForeign: boolean;
  prewarmDomesticOnBoot: boolean;
  orchestration: OrchestrationDefaults;
  accessPin?: string;
  directLoopback: boolean;
}

export interface BriefingPayload {
  briefing: BriefingSnapshot;
  openTasks: LedgerTask[];
  stalledTasks: LedgerTask[];
  snoozedCount: number;
}

export interface AutostartStatus {
  supported: boolean;
  enabled: boolean;
  launcherPath: string;
  scriptPath: string;
  scriptExists: boolean;
}

export interface PolishResponse {
  original: string;
  polished: string;
  engine: AgentId;
  mode: PolishMode;
  model: string | null;
  durationMs: number;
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
  races?: HorseRaceRun[];
  moderatorStatus: ModeratorStatus;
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
    desktopNotifications?: boolean;
    polishEngine?: AgentId;
    polishMode?: PolishMode;
    requireSafeIpForForeign?: boolean;
    prewarmDomesticOnBoot?: boolean;
    orchestration?: Partial<OrchestrationDefaults>;
    newPin?: string;
  }) => req<{ ok: boolean; agents?: AgentConfig[] }>("/api/settings", { method: "PATCH", body: JSON.stringify(patch) }),

  bridgeStatus: () => req<BridgeInfo>("/api/bridge/status"),
  wakeBridgeProvider: (provider: AgentId) =>
    req<{ ok: boolean; provider: AgentId; action?: string; error?: string; openProviders?: AgentId[] }>(
      `/api/bridge/wake/${encodeURIComponent(provider)}`,
      { method: "POST", body: "{}" }
    ),
  checkinStatus: () =>
    req<{
      workbuddy: {
        available: boolean;
        checkedInToday: boolean;
        dailyCredit: number;
        totalCredits: number;
        streakDays: number;
        cumulativeDays: number;
        nickname?: string;
        error?: string;
      };
      traeInstalled: boolean;
    }>("/api/checkin/status"),
  claimCheckin: (target: "all" | "workbuddy" | "doubao" | "trae" = "all") =>
    req<{
      ok: boolean;
      message: string;
      items: {
        workbuddy: {
          ok: boolean;
          claimedNow: boolean;
          alreadyClaimed: boolean;
          gainedCredits: number;
          totalCredits: number;
          streakDays: number;
          message: string;
        };
        doubao: {
          ok: boolean;
          claimedNow: boolean;
          alreadyClaimed: boolean;
          needsLogin?: boolean;
          message: string;
        };
        trae: {
          ok: boolean;
          claimedNow: boolean;
          alreadyClaimed: boolean;
          needsLogin?: boolean;
          message: string;
        };
      };
    }>("/api/checkin/claim", { method: "POST", body: JSON.stringify({ target }) }),
  openInTrae: (conversationId: string) =>
    req<{ ok: boolean; workDir: string; error?: string }>("/api/workspace/open-trae", {
      method: "POST",
      body: JSON.stringify({ conversationId }),
    }),

  listWorktrees: (convId: string) =>
    req<{ git: GitRepoInfo; worktrees: WorktreeRecord[] }>(
      `/api/conversations/${encodeURIComponent(convId)}/worktrees`
    ),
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

  listBots: () => req<{ bots: StandingBotDetail[]; templates: BotTemplate[] }>("/api/bots"),
  createBot: (input: {
    name: string;
    emoji?: string;
    description?: string;
    agentId?: "doubao" | "workbuddy" | "trae";
    capability?: AgentCapability;
    conversationId?: string;
    workDir: string;
    scheduleMinutes?: number;
    triggerEvents?: Array<"worktree_ready" | "orchestration_concluded">;
    enabled?: boolean;
    soul?: string;
    memory?: string;
  }) =>
    req<{ bot: StandingBotDetail }>("/api/bots", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateBot: (
    id: string,
    patch: {
      name?: string;
      emoji?: string;
      description?: string;
      agentId?: "doubao" | "workbuddy" | "trae";
      capability?: AgentCapability;
      conversationId?: string;
      workDir?: string;
      scheduleMinutes?: number;
      triggerEvents?: Array<"worktree_ready" | "orchestration_concluded">;
      enabled?: boolean;
      soul?: string;
      memory?: string;
    }
  ) =>
    req<{ bot: StandingBotDetail }>(`/api/bots/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteBot: (id: string) =>
    req<{ ok: boolean }>(`/api/bots/${encodeURIComponent(id)}`, { method: "DELETE" }),
  runBot: (id: string) =>
    req<{ bot: StandingBotDetail; posted: boolean; status: string; summary: string; messageId?: string }>(
      `/api/bots/${encodeURIComponent(id)}/run`,
      { method: "POST", body: "{}" }
    ),
  getProjectMemory: (workDir: string) =>
    req<{ workDir: string; content: string }>(`/api/project-memory?workDir=${encodeURIComponent(workDir)}`),
  saveProjectMemory: (workDir: string, content: string) =>
    req<{ workDir: string; content: string }>("/api/project-memory", {
      method: "PUT",
      body: JSON.stringify({ workDir, content }),
    }),

  listConversations: () => req<{ conversations: Conversation[] }>("/api/conversations"),
  createConversation: (input: { title?: string; workDir?: string; isPinned?: boolean; projectId?: string } = {}) =>
    req<{ conversation: Conversation }>("/api/conversations", { method: "POST", body: JSON.stringify(input) }),
  getConversation: (id: string) => req<ConversationDetail>(`/api/conversations/${encodeURIComponent(id)}`),
  patchConversation: (
    id: string,
    patch: {
      title?: string;
      isPinned?: boolean;
      workDir?: string;
      activeAgents?: AgentId[];
      mutedAgents?: AgentId[];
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
      body: "{}",
    }),

  // Orca-style Bot Suggestions & MEMORY.md Tidy-Up
  tidyBotMemory: (botId: string) =>
    req<MemoryTidyResult>(`/api/bots/${encodeURIComponent(botId)}/tidy-memory`, {
      method: "POST",
      body: "{}",
    }),
  listBotSuggestions: (params?: { conversationId?: string; botId?: string; status?: BotSuggestionStatus | "all" }) => {
    const qs = new URLSearchParams();
    if (params?.conversationId) qs.set("conversationId", params.conversationId);
    if (params?.botId) qs.set("botId", params.botId);
    if (params?.status) qs.set("status", params.status);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return req<{ suggestions: BotSuggestion[] }>(`/api/bot-suggestions${suffix}`);
  },
  acceptBotSuggestion: (
    id: string,
    opts?: { facilitatorId?: AgentId; facilitatorModel?: string; facilitatorEffort?: string }
  ) =>
    req<{ ok: boolean; suggestion: BotSuggestion }>(`/api/bot-suggestions/${encodeURIComponent(id)}/accept`, {
      method: "POST",
      body: JSON.stringify(opts ?? {}),
    }),
  dismissBotSuggestion: (id: string, reason?: string) =>
    req<{ ok: boolean; suggestion: BotSuggestion }>(`/api/bot-suggestions/${encodeURIComponent(id)}/dismiss`, {
      method: "POST",
      body: JSON.stringify(reason ? { reason } : {}),
    }),
  deleteBotSuggestion: (id: string) =>
    req<{ ok: boolean }>(`/api/bot-suggestions/${encodeURIComponent(id)}`, { method: "DELETE" }),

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

  uploadFile: (convId: string, name: string, dataBase64: string) =>
    req<{ artifact: Artifact }>(`/api/conversations/${encodeURIComponent(convId)}/uploads`, {
      method: "POST",
      body: JSON.stringify({ name, dataBase64 }),
    }),
  recentFiles: (convId: string) =>
    req<{ files: RecentFileEntry[] }>(`/api/conversations/${encodeURIComponent(convId)}/recent-files`),
  listFileTree: (convId: string, dir = "") =>
    req<{ workDir: string; dir: string; entries: FileTreeEntry[] }>(
      `/api/conversations/${encodeURIComponent(convId)}/files/tree${dir ? `?dir=${encodeURIComponent(dir)}` : ""}`
    ),
  runTerminalCommand: (convId: string, command: string) =>
    req<{ result: ShellCommandResult }>(`/api/conversations/${encodeURIComponent(convId)}/terminal/run`, {
      method: "POST",
      body: JSON.stringify({ command }),
    }),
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

  polish: (input: { text: string; mode?: PolishMode; engine?: AgentId }) =>
    req<PolishResponse>("/api/polish", { method: "POST", body: JSON.stringify(input) }),

  listLedger: (status: "all" | "open" | "done" = "all") =>
    req<{ items: LedgerTask[] }>(`/api/ledger?status=${status}`),
  addLedgerTask: (input: {
    title: string;
    conversationId?: string | null;
    sourceMessageId?: string | null;
    assignee?: AgentId | "user" | null;
    nextAction?: string | null;
    blocker?: string | null;
    staleAfterHours?: number;
  }) => req<{ item: LedgerTask }>("/api/ledger", { method: "POST", body: JSON.stringify(input) }),
  updateLedgerTask: (
    id: string,
    patch: {
      title?: string;
      status?: LedgerTaskStatus;
      assignee?: AgentId | "user" | null;
      nextAction?: string | null;
      blocker?: string | null;
      snoozedUntil?: string | null;
      staleAfterHours?: number;
    }
  ) =>
    req<{ item: LedgerTask }>(`/api/ledger/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteLedgerTask: (id: string) =>
    req<{ ok: boolean }>(`/api/ledger/${encodeURIComponent(id)}`, { method: "DELETE" }),
  snoozeLedgerTask: (id: string, hours = 24) =>
    req<{ item: LedgerTask }>(`/api/ledger/${encodeURIComponent(id)}/snooze`, {
      method: "POST",
      body: JSON.stringify({ hours }),
    }),
  resumeLedgerTask: (id: string, conversationId?: string) =>
    req<{ item: LedgerTask; conversationId: string; targets: AgentId[] }>(
      `/api/ledger/${encodeURIComponent(id)}/resume`,
      { method: "POST", body: JSON.stringify({ conversationId }) }
    ),
  extractLedgerTasks: (conversationId: string) =>
    req<{ created: LedgerTask[]; totalOpen: number }>("/api/ledger/extract", {
      method: "POST",
      body: JSON.stringify({ conversationId }),
    }),

  getBriefing: () => req<BriefingPayload>("/api/briefing"),
  refreshBriefing: (useAiSummary = true) =>
    req<BriefingPayload>("/api/briefing/refresh", {
      method: "POST",
      body: JSON.stringify({ useAiSummary }),
    }),
  dismissBriefing: () =>
    req<{ briefing: BriefingSnapshot }>("/api/briefing/dismiss", { method: "POST", body: "{}" }),
  clarifyToday: (conversationId: string) =>
    req<{ posted: boolean; message: string }>("/api/briefing/clarify", {
      method: "POST",
      body: JSON.stringify({ conversationId }),
    }),

  testDesktopNotify: () => req<{ ok: boolean }>("/api/notify/test", { method: "POST", body: "{}" }),
  warmStatus: () => req<{ doubao: boolean; workbuddy: boolean }>("/api/warm/status"),
  getAutostartStatus: () => req<AutostartStatus>("/api/autostart/status"),
  setAutostart: (enabled: boolean) =>
    req<AutostartStatus>("/api/autostart", { method: "POST", body: JSON.stringify({ enabled }) }),
};
