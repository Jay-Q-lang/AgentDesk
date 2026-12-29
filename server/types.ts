export type AgentId = "doubao" | "workbuddy" | "trae" | "claude" | "chatgpt" | "gemini" | "grok";

export type DomesticAgentId = "doubao" | "workbuddy" | "trae";

export type AgentGroup = "worker" | "brain";

export type AgentCapability = "work_chat" | "chat_only";

export type AgentPowerState = "off" | "on";

export type SourceChannel = "web" | "mobile" | "feishu" | "qq" | "wechat";

export type AgentRolePreset = "executor" | "critic" | "thinker";

export interface AgentConfig {
  id: AgentId;
  name: string;
  group: AgentGroup;
  capability: AgentCapability;
  locked: boolean;
  power: AgentPowerState;
  model?: string;
  effort?: string;
  defaultRole?: AgentRolePreset;
  favoriteModels?: string[];
}

export interface OrchestrationDefaults {
  defaultFacilitator: AgentId;
  facilitatorModel?: string;
  facilitatorEffort?: string;
  requireApprovalBeforeDispatch: boolean;
  defaultMaxRounds: number;
  sendShortcut: "enter" | "ctrl_enter";
}

export interface BrowserBridgeStatus {
  connected: boolean;
  extensionVersion: string | null;
  openProviders: AgentId[];
  lastSeenAt: string | null;
}

export type PolishMode = "clean" | "expand";

export type LedgerTaskStatus = "todo" | "doing" | "stuck" | "done";

export interface LedgerTask {
  id: string;
  conversationId?: string | null;
  sourceMessageId?: string | null;
  title: string;
  status: LedgerTaskStatus;
  assignee?: AgentId | "user" | null;
  nextAction?: string | null;
  blocker?: string | null;
  snoozedUntil?: string | null;
  staleAfterHours: number;
  lastTouchedAt: string;
  createdAt: string;
  updatedAt: string;
}

export type BriefingReason = "boot" | "wake" | "daily" | "manual";

export interface BriefingSnapshot {
  generatedAt: string;
  reason: BriefingReason;
  summary: string;
  stalledCount: number;
  openCount: number;
  dismissedAt?: string | null;
}

export interface HubConfig {
  version: number;
  theme: "light" | "dark";
  defaultWorkDir: string;
  workDirWhitelist: string[];
  safeSkillDirs: string[];
  powerOffAllOnBoot: boolean;
  browserBridgeEnabled: boolean;
  bridgeToken: string;
  mcpToken: string;
  desktopNotifications: boolean;
  polishEngine: AgentId;
  polishMode: PolishMode;
  requireSafeIpForForeign: boolean;
  prewarmDomesticOnBoot: boolean;
  orchestration: OrchestrationDefaults;
  accessPin: string;
  pinHash: string;
  pinSalt: string;
  sessionSecret: string;
  agents: Record<AgentId, AgentConfig>;
}

export interface ModeratorConfig {
  enabled: boolean;
  facilitator: AgentId;
  facilitatorModel?: string;
  facilitatorEffort?: string;
  participants: AgentId[];
  maxRounds: number;
  allowWrite: boolean;
  goal?: string;
  stances?: Partial<Record<AgentId, string>>;
  initialSpeakers?: AgentId[];
  initialFocus?: string;
  attachmentPaths?: string[];
}

export interface Project {
  id: string;
  name: string;
  workDir: string;
  verifyCommand?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type BotTriggerEvent = "worktree_ready" | "orchestration_concluded";

export interface StandingBot {
  id: string;
  name: string;
  emoji: string;
  description: string;
  agentId: DomesticAgentId;
  capability: AgentCapability;
  conversationId: string;
  workDir: string;
  scheduleMinutes: number;
  triggerEvents?: BotTriggerEvent[];
  enabled: boolean;
  lastRunAt?: string | null;
  lastRunStatus?: "ok" | "error" | "skipped" | null;
  lastRunSummary?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StandingBotDetail extends StandingBot {
  soul: string;
  memory: string;
}

export type BotSuggestionStatus = "open" | "started" | "dismissed";

export interface BotSuggestion {
  id: string;
  botId: string;
  botName: string;
  botEmoji: string;
  conversationId: string;
  workDir: string;
  title: string;
  why: string;
  ask: string;
  link?: string | null;
  status: BotSuggestionStatus;
  dismissReason?: string | null;
  orchestrationId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryTidyOp {
  op: "merge" | "retire" | "demote";
  lines: string[];
  replacement?: string;
  reason?: string;
}

export interface MemoryTidyResult {
  ok: boolean;
  skippedReason?: string;
  beforeCount: number;
  afterCount: number;
  appliedOps: number;
  protectedCount: number;
  memory: string;
}

export type HorseRacePhase =
  | "preparing"
  | "racing"
  | "verifying"
  | "judging"
  | "concluded"
  | "merged"
  | "discarded"
  | "error";

export interface HorseRaceRacer {
  agentId: DomesticAgentId;
  worktreeId?: string | null;
  worktreePath?: string | null;
  branch?: string | null;
  baseBranch?: string | null;
  status: "pending" | "running" | "done" | "error" | "stopped";
  messageId?: string | null;
  summary?: string | null;
  errorText?: string | null;
  durationMs?: number | null;
  diffStats?: {
    filesChanged: number;
    additions: number;
    deletions: number;
    files: string[];
  } | null;
  verifyResult?: {
    ok: boolean;
    exitCode: number;
    command: string;
    outputExcerpt: string;
    durationMs: number;
    timedOut: boolean;
  } | null;
  score?: number | null;
  pros?: string[];
  cons?: string[];
}

export interface HorseRaceVerdict {
  winnerAgentId: DomesticAgentId | null;
  summary: string;
  reason: string;
  scores: Partial<Record<DomesticAgentId, { score: number; pros: string[]; cons: string[] }>>;
}

export interface HorseRaceRun {
  id: string;
  conversationId: string;
  goal: string;
  repoDir: string;
  baseBranch: string;
  verifyCommand?: string | null;
  judgeAgentId: AgentId;
  judgeModel?: string | null;
  phase: HorseRacePhase;
  racers: HorseRaceRacer[];
  verdict?: HorseRaceVerdict | null;
  mergedAgentId?: DomesticAgentId | null;
  mergedCommitHash?: string | null;
  errorText?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ParsedDocKind = "pptx" | "docx" | "xlsx" | "pdf" | "text" | "image" | "binary";

export interface ContextPackFileEntry {
  relativePath: string;
  name: string;
  ext: string;
  kind: ParsedDocKind;
  size: number;
  mtimeMs: number;
  included: boolean;
  chars: number;
  summary?: string;
  warning?: string;
}

export interface ContextPackSnapshot {
  workDir: string;
  generatedAt: string;
  selectedPaths: string[];
  totalFilesScanned: number;
  includedCount: number;
  totalChars: number;
  estimatedTokens: number;
  maxChars: number;
  truncated: boolean;
  briefText?: string | null;
  briefGeneratedBy?: AgentId | null;
  files: ContextPackFileEntry[];
  packText: string;
}

export interface DeliverableImageCheck {
  ref: string;
  resolvedPath: string | null;
  exists: boolean;
  format?: "png" | "jpeg" | "webp" | "gif" | "unknown";
  width?: number;
  height?: number;
  bytes?: number;
  looksBlank?: boolean;
  issue?: string;
}

export interface DeliverableCheckResult {
  ok: boolean;
  sourcePath: string;
  docxPath?: string | null;
  docxValid?: boolean;
  imageCount: number;
  verifiedImageCount: number;
  images: DeliverableImageCheck[];
  placeholderHits: string[];
  issues: string[];
}

export interface Conversation {
  id: string;
  title: string;
  kind?: "hall" | "topic" | "dm";
  dmAgentId?: AgentId | null;
  projectId?: string | null;
  isHall: boolean;
  isPinned: boolean;
  workDir: string;
  activeAgents: AgentId[];
  mutedAgents?: AgentId[];
  parentConversationId?: string | null;
  branchSummary?: string | null;
  board?: string | null;
  heartbeatEnabled?: boolean;
  lastHeartbeatAt?: string | null;
  moderatorConfig?: ModeratorConfig | null;
  createdAt: string;
  updatedAt: string;
  artifactCount?: number;
  lastMessagePreview?: string;
}

export type MessageRole = "user" | "assistant" | "system";

export type MessageStatus = "queued" | "running" | "done" | "error" | "stopped";

export interface MessageUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  thinkingTokens?: number;
  costUsd?: number;
}

export interface MessageStep {
  at: string;
  text: string;
}

export interface ModeratorMessageMeta {
  round: number;
  part: "open" | "speak" | "facilitate" | "conclude";
  focus?: string;
}

export interface Message {
  id: string;
  conversationId: string;
  role: MessageRole;
  agentId?: AgentId | null;
  model?: string | null;
  effort?: string | null;
  capability?: AgentCapability | null;
  status: MessageStatus;
  content: string;
  thinking?: string | null;
  quoteMessageId?: string | null;
  isInterject: boolean;
  isProactive?: boolean;
  usage?: MessageUsage | null;
  steps: MessageStep[];
  errorText?: string | null;
  durationMs?: number | null;
  moderatorMeta?: ModeratorMessageMeta | null;
  sourceChannel: SourceChannel;
  createdAt: string;
}

export type ArtifactKind = "output" | "upload" | "preview";

export interface Artifact {
  id: string;
  conversationId: string;
  messageId?: string | null;
  path: string;
  name: string;
  mime: string;
  size: number;
  kind: ArtifactKind;
  createdAt: string;
}

export interface Memory {
  id: string;
  scope: "global" | "conversation";
  conversationId?: string | null;
  content: string;
  createdAt: string;
}

export interface TaskRun {
  id: string;
  conversationId: string;
  messageId?: string | null;
  agentId: AgentId;
  title: string;
  status: "running" | "done" | "error" | "stopped";
  logPath?: string | null;
  startedAt: string;
  finishedAt?: string | null;
}

export interface HallArchive {
  id: string;
  boundaryMessageId: string;
  targetConversationId: string;
  title: string;
  createdAt: string;
}

export interface ModelOption {
  id: string;
  label: string;
  efforts?: string[];
  defaultEffort?: string;
  free?: boolean;
}

export interface ModelListResult {
  models: ModelOption[];
  defaultModel?: string;
  note?: string;
  fetchedAt: string;
}

export interface EgressIpInfo {
  ip: string;
  country?: string;
  countryCode?: string;
  region?: string;
  city?: string;
  org?: string;
  asnType?: string;
  isDatacenter?: boolean;
  isVpn?: boolean;
  isProxy?: boolean;
  isTor?: boolean;
  isAbuser?: boolean;
  abuserScore?: string;
  riskLevel?: "safe" | "caution" | "danger";
  riskReasons?: string[];
  ipChangedFromPrev?: boolean;
  source?: string;
  checkedAt: string;
}

export interface ModeratorStatus {
  conversationId: string;
  running: boolean;
  round: number;
  maxRounds: number;
  facilitator?: AgentId;
  currentSpeaker?: AgentId | null;
  phase?: "speaking" | "checking" | "concluding";
  pendingInterject?: boolean;
}

export type OrchestrationPhase =
  | "decomposing"
  | "awaiting_approval"
  | "executing"
  | "reviewing"
  | "concluded"
  | "stopped"
  | "error";

export interface OrchestrationSubtask {
  id: string;
  agentId: AgentId;
  role: AgentRolePreset;
  capability: AgentCapability;
  title: string;
  instructions: string;
  ownedPaths: string[];
  status: "pending" | "running" | "done" | "error" | "stopped";
  messageId?: string | null;
  summary?: string | null;
  artifactIds: string[];
  conflictPaths: string[];
  durationMs?: number | null;
  locked?: boolean;
  worktreeId?: string | null;
  worktreeBranch?: string | null;
  verifyGate?: {
    command: string;
    ok: boolean;
    exitCode: number | null;
    durationMs: number;
    output?: string;
  } | null;
}

export interface OrchestrationVerdict {
  summary: string;
  lockedItems: string[];
  reworkItems: Array<{ subtaskId?: string; agentId?: AgentId; reason: string }>;
  nextSuggestions?: Array<{ label: string; prompt: string }>;
}

export interface OrchestrationRun {
  id: string;
  conversationId: string;
  round: number;
  phase: OrchestrationPhase;
  intent?: "work" | "discuss";
  facilitatorId: AgentId;
  facilitatorModel?: string | null;
  goal: string;
  requireApproval: boolean;
  subtasks: OrchestrationSubtask[];
  verdict?: OrchestrationVerdict | null;
  errorText?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorktreeRecord {
  id: string;
  conversationId: string;
  agentId: AgentId;
  title: string;
  repoDir: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  status: "active" | "merged" | "discarded";
  createdAt: string;
  updatedAt: string;
}

export type HubEvent =
  | { type: "conversation.upsert"; conversation: Conversation }
  | { type: "conversation.delete"; conversationId: string }
  | { type: "message.upsert"; message: Message }
  | { type: "message.delta"; conversationId: string; messageId: string; delta: string }
  | { type: "message.thinking"; conversationId: string; messageId: string; delta: string }
  | { type: "message.step"; conversationId: string; messageId: string; step: MessageStep }
  | { type: "artifact.created"; artifact: Artifact }
  | { type: "memory.changed"; conversationId?: string | null }
  | { type: "task.upsert"; task: TaskRun }
  | { type: "agents.changed"; agents: AgentConfig[] }
  | { type: "moderator.status"; status: ModeratorStatus }
  | { type: "orchestration.upsert"; orchestration: OrchestrationRun }
  | { type: "bridge.changed"; status: BrowserBridgeStatus }
  | { type: "ledger.upsert"; item: LedgerTask }
  | { type: "ledger.delete"; id: string }
  | { type: "briefing.updated"; briefing: BriefingSnapshot }
  | { type: "worktree.upsert"; worktree: WorktreeRecord }
  | { type: "bot.suggestion.upsert"; suggestion: BotSuggestion }
  | { type: "bot.suggestion.delete"; id: string }
  | { type: "race.upsert"; race: HorseRaceRun }
  | { type: "notify"; title: string; body: string; conversationId?: string; kind: "heartbeat" | "briefing" | "stale" };
