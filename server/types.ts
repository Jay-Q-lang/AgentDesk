export type DomesticAgentId = "doubao" | "workbuddy";

export type ForeignAgentId = "claude" | "chatgpt" | "gemini" | "grok";

export type AgentId = DomesticAgentId | ForeignAgentId;

export type AgentGroup = "worker" | "brain";

export type AgentCapability = "work_chat" | "chat_only";

export type AgentPowerState = "off" | "on";

export type SourceChannel = "web" | "mobile" | "feishu" | "qq" | "wechat";

export type AgentRolePreset = "executor" | "critic" | "thinker";

export type SendShortcut = "enter" | "ctrl_enter";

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

export interface BrowserBridgeStatus {
  connected: boolean;
  extensionVersion: string | null;
  openProviders: AgentId[];
  lastSeenAt: string | null;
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
  requireSafeIpForForeign: boolean;
  prewarmDomesticOnBoot: boolean;
  sendShortcut: SendShortcut;
  accessPin: string;
  pinHash: string;
  pinSalt: string;
  sessionSecret: string;
  agents: Record<AgentId, AgentConfig>;
}

export interface Project {
  id: string;
  name: string;
  workDir: string;
  verifyCommand?: string | null;
  createdAt: string;
  updatedAt: string;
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
  judgeAgentId?: AgentId | null;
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
  judgeAgentId: AgentId | null;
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

export interface UploadedParseMeta {
  path: string;
  name: string;
  kind: ParsedDocKind;
  parsed: boolean;
  chars: number;
  truncated: boolean;
  warning?: string;
}

export interface OfficePreviewResult {
  kind: "docx" | "pptx" | "xlsx";
  name: string;
  markdown: string;
  mediaCount: number;
  truncated: boolean;
  warning?: string;
}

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

export type ConversationKind = "task" | "quick";

export interface Conversation {
  id: string;
  title: string;
  kind: ConversationKind;
  primaryWorker: DomesticAgentId;
  projectId?: string | null;
  isPinned: boolean;
  workDir: string;
  activeAgents: AgentId[];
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

export interface MessageVerifyGate {
  command: string;
  passed: boolean;
  exitCode: number | null;
  durationMs: number;
  output: string;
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
  usage?: MessageUsage | null;
  steps: MessageStep[];
  verifyGate?: MessageVerifyGate | null;
  errorText?: string | null;
  durationMs?: number | null;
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

export type TerminalStatus = "idle" | "running" | "exited" | "stopped" | "error";

export interface TerminalSnapshot {
  conversationId: string;
  status: TerminalStatus;
  command: string | null;
  cwd: string | null;
  output: string;
  detectedUrls: string[];
  exitCode: number | null;
  durationMs: number | null;
  startedAt: string | null;
}

export type HubEvent =
  | { type: "conversation.upsert"; conversation: Conversation }
  | { type: "conversation.delete"; conversationId: string }
  | { type: "message.upsert"; message: Message }
  | { type: "message.delta"; conversationId: string; messageId: string; delta: string }
  | { type: "message.thinking"; conversationId: string; messageId: string; delta: string }
  | { type: "message.step"; conversationId: string; messageId: string; step: MessageStep }
  | { type: "artifact.created"; artifact: Artifact }
  | { type: "memory.changed"; conversationId?: string | null; workDir?: string | null }
  | { type: "task.upsert"; task: TaskRun }
  | { type: "agents.changed"; agents: AgentConfig[] }
  | { type: "bridge.changed"; status: BrowserBridgeStatus }
  | { type: "worktree.upsert"; worktree: WorktreeRecord }
  | { type: "race.upsert"; race: HorseRaceRun }
  | { type: "terminal.output"; conversationId: string; chunk: string }
  | { type: "terminal.state"; snapshot: TerminalSnapshot };
