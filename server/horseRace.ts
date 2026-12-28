import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ChatEngine } from "./chatEngine.ts";
import type { HubDb } from "./db.ts";
import { sendDesktopNotification } from "./desktopNotify.ts";
import type { EventBus } from "./events.ts";
import type { PowerGate } from "./powerGate.ts";
import type { ProjectMemoryStore } from "./projectMemory.ts";
import type {
  AgentId,
  DomesticAgentId,
  HorseRaceRacer,
  HorseRaceRun,
  HorseRaceVerdict,
} from "./types.ts";
import {
  createWorktree,
  discardWorktree,
  getWorktreeDiff,
  initGitRepo,
  inspectGitRepo,
  mergeWorktree,
  runShellCommand,
} from "./worktree.ts";

const DOMESTIC_AGENTS: readonly DomesticAgentId[] = ["doubao", "workbuddy", "trae"];
const DEFAULT_RACERS: readonly DomesticAgentId[] = ["doubao", "workbuddy"];
const DOMESTIC_SET: ReadonlySet<string> = new Set(DOMESTIC_AGENTS);
const MAX_STORED_RACES = 50;
const MAX_DIFF_EXCERPT_CHARS = 4500;
const MAX_VERIFY_OUTPUT_CHARS = 2500;
const VERIFY_TIMEOUT_MS = 90_000;

const RACE_VERDICT_FENCE_RE = /```race-verdict-json\s*([\s\S]*?)```/i;
const GENERIC_JSON_FENCE_RE = /```(?:json)?\s*([\s\S]*?)```/gi;

const AGENT_DISPLAY_FALLBACK: Record<DomesticAgentId, string> = {
  doubao: "豆包",
  workbuddy: "WorkBuddy",
  trae: "Trae",
};

function nowIso(): string {
  return new Date().toISOString();
}

function clampScore(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function sanitizeStringList(value: unknown, maxItems = 4): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const clean = item.replace(/\s+/g, " ").trim().slice(0, 160);
    if (clean && !out.includes(clean)) {
      out.push(clean);
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

function extractCandidateJsonStrings(text: string): string[] {
  const candidates: string[] = [];
  const fence = RACE_VERDICT_FENCE_RE.exec(text);
  if (fence?.[1]) {
    candidates.push(fence[1].trim());
  }

  GENERIC_JSON_FENCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = GENERIC_JSON_FENCE_RE.exec(text)) !== null) {
    const body = match[1]?.trim();
    if (body && (body.includes("winnerAgentId") || body.includes("scores"))) {
      candidates.push(body);
    }
  }

  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    candidates.push(trimmed);
  } else {
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      const slice = trimmed.slice(firstBrace, lastBrace + 1);
      if (slice.includes("winnerAgentId") || slice.includes("scores")) {
        candidates.push(slice);
      }
    }
  }

  return candidates;
}

export function parseRaceVerdictJson(
  text: string,
  allowedRacers: DomesticAgentId[]
): HorseRaceVerdict | null {
  if (!text || !text.trim()) return null;
  const allowedSet = new Set<DomesticAgentId>(allowedRacers);

  for (const rawJson of extractCandidateJsonStrings(text)) {
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const obj = parsed as Record<string, unknown>;
      if (!("winnerAgentId" in obj) && !("scores" in obj)) continue;

      let winnerAgentId: DomesticAgentId | null = null;
      if (
        typeof obj.winnerAgentId === "string" &&
        allowedSet.has(obj.winnerAgentId as DomesticAgentId)
      ) {
        winnerAgentId = obj.winnerAgentId as DomesticAgentId;
      }

      const scores: HorseRaceVerdict["scores"] = {};
      if (obj.scores && typeof obj.scores === "object" && !Array.isArray(obj.scores)) {
        for (const [key, val] of Object.entries(obj.scores as Record<string, unknown>)) {
          if (!allowedSet.has(key as DomesticAgentId)) continue;
          if (!val || typeof val !== "object" || Array.isArray(val)) continue;
          const entry = val as Record<string, unknown>;
          scores[key as DomesticAgentId] = {
            score: clampScore(entry.score),
            pros: sanitizeStringList(entry.pros, 4),
            cons: sanitizeStringList(entry.cons, 4),
          };
        }
      }

      const summary =
        typeof obj.summary === "string" ? obj.summary.replace(/\s+/g, " ").trim().slice(0, 260) : "";
      const reason =
        typeof obj.reason === "string" ? obj.reason.replace(/\s+/g, " ").trim().slice(0, 600) : "";

      if (winnerAgentId === null && Object.keys(scores).length === 0 && !summary) {
        continue;
      }

      const finalSummary =
        summary ||
        (winnerAgentId
          ? `推荐采用 ${AGENT_DISPLAY_FALLBACK[winnerAgentId]} 方案`
          : "双人赛马评审完成");

      return {
        winnerAgentId,
        summary: finalSummary,
        reason: reason || finalSummary,
        scores,
      };
    } catch {
      // try next candidate
    }
  }

  return null;
}

export function computeDeterministicVerdict(racers: HorseRaceRacer[]): HorseRaceVerdict {
  const scores: HorseRaceVerdict["scores"] = {};

  const doneWithDuration = racers.filter(
    (r) => r.status === "done" && typeof r.durationMs === "number" && r.durationMs > 0
  );
  const minDuration =
    doneWithDuration.length > 0
      ? Math.min(...doneWithDuration.map((r) => r.durationMs as number))
      : null;
  const fastestCount =
    minDuration !== null
      ? doneWithDuration.filter((r) => r.durationMs === minDuration).length
      : 0;
  const doneCount = racers.filter((r) => r.status === "done").length;

  for (const r of racers) {
    let total = 0;
    const pros: string[] = [];
    const cons: string[] = [];

    // 1. Verify Gate score (+50 pass / +0 fail / +25 baseline when unconfigured)
    if (r.verifyResult) {
      if (r.verifyResult.ok) {
        total += 50;
        pros.push("自动实测验证门禁通过 (exit 0)");
      } else {
        cons.push(
          `自动实测验证门禁失败 (exit ${r.verifyResult.exitCode}${r.verifyResult.timedOut ? ", 超时" : ""})`
        );
      }
    } else {
      total += 25;
    }

    // 2. Completion status (+25)
    if (r.status === "done") {
      total += 25;
      pros.push("完整交卷，执行流程正常结束");
    } else {
      const detail = r.errorText ? `：${r.errorText.slice(0, 60)}` : "";
      cons.push(`执行未正常完成（状态：${r.status}${detail}）`);
    }

    // 3. Non-empty diff (+15)
    const filesChanged = r.diffStats?.filesChanged ?? 0;
    if (filesChanged > 0) {
      total += 15;
      pros.push(
        `产生实质代码改动（${filesChanged} 个文件，+${r.diffStats?.additions ?? 0}/-${r.diffStats?.deletions ?? 0}）`
      );
    } else {
      cons.push("沙箱分支未产生有效文件改动");
    }

    // 4. Faster completion bonus (+10 fastest, +5 tie)
    if (r.status === "done") {
      if (minDuration !== null && typeof r.durationMs === "number" && r.durationMs > 0) {
        if (r.durationMs === minDuration) {
          if (fastestCount === 1) {
            total += 10;
            if (doneWithDuration.length > 1) {
              pros.push(`交付速度更快（${(r.durationMs / 1000).toFixed(1)}s）`);
            }
          } else {
            total += 5;
          }
        }
      } else if (doneWithDuration.length === 0 && doneCount > 0) {
        total += doneCount === 1 ? 10 : 5;
      }
    }

    scores[r.agentId] = {
      score: clampScore(total),
      pros: pros.slice(0, 4),
      cons: cons.slice(0, 4),
    };
  }

  // Pick winner: strictly status === "done", preferring verifyResult.ok === true over failed verify!
  const verifyRank = (r: HorseRaceRacer): number => {
    if (r.verifyResult?.ok === true) return 2;
    if (!r.verifyResult) return 1;
    return 0;
  };

  const candidates = racers
    .filter((r) => r.status === "done")
    .slice()
    .sort((a, b) => {
      const vrDiff = verifyRank(b) - verifyRank(a);
      if (vrDiff !== 0) return vrDiff;

      const scoreDiff = (scores[b.agentId]?.score ?? 0) - (scores[a.agentId]?.score ?? 0);
      if (scoreDiff !== 0) return scoreDiff;

      const diffA = (a.diffStats?.filesChanged ?? 0) > 0 ? 1 : 0;
      const diffB = (b.diffStats?.filesChanged ?? 0) > 0 ? 1 : 0;
      if (diffB !== diffA) return diffB - diffA;

      const durA = typeof a.durationMs === "number" && a.durationMs > 0 ? a.durationMs : Number.MAX_SAFE_INTEGER;
      const durB = typeof b.durationMs === "number" && b.durationMs > 0 ? b.durationMs : Number.MAX_SAFE_INTEGER;
      return durA - durB;
    });

  const winner = candidates[0] ?? null;
  if (!winner) {
    return {
      winnerAgentId: null,
      summary: "本次赛马暂无正常交卷的可用方案，建议检查错误后重试或全部丢弃",
      reason: "所有参赛干将均未正常完成任务，系统未自动推荐合并版本。",
      scores,
    };
  }

  const winnerName = AGENT_DISPLAY_FALLBACK[winner.agentId];
  const winnerScore = scores[winner.agentId]?.score ?? 0;
  const runnerUp = candidates[1] ?? racers.find((r) => r.agentId !== winner.agentId) ?? null;

  let reason = `${winnerName} 综合得分 ${winnerScore} 分`;
  if (winner.verifyResult?.ok) {
    reason += "，自动实测验证门禁通过";
    if (runnerUp?.verifyResult && !runnerUp.verifyResult.ok) {
      reason += `，而 ${AGENT_DISPLAY_FALLBACK[runnerUp.agentId]} 未通过实测验证 (exit ${runnerUp.verifyResult.exitCode})`;
    }
  } else if (winner.verifyResult && !winner.verifyResult.ok) {
    reason += `（注意：实测验证未通过 exit ${winner.verifyResult.exitCode}，合并前建议人工复核 Diff）`;
  } else {
    reason +=
      (winner.diffStats?.filesChanged ?? 0) > 0
        ? `，已完整交卷并产出 ${winner.diffStats!.filesChanged} 个文件改动`
        : "，已完整交卷";
  }

  return {
    winnerAgentId: winner.agentId,
    summary: `推荐采用 ${winnerName} 方案（${winnerScore} 分）`,
    reason: `${reason}。`,
    scores,
  };
}

export interface HorseRaceDeps {
  storePath: string;
  db: HubDb;
  powerGate: PowerGate;
  events: EventBus;
  chatEngine: ChatEngine;
  projectMemory?: ProjectMemoryStore;
}

export interface StartHorseRaceInput {
  goal: string;
  racers?: DomesticAgentId[];
  judgeAgentId?: AgentId;
  judgeModel?: string;
  judgeEffort?: string;
  verifyCommand?: string;
  attachmentIds?: string[];
  attachmentPaths?: string[];
}

export interface MergeWinnerResult {
  ok: boolean;
  race: HorseRaceRun;
  error?: string;
  conflict?: boolean;
  commitHash?: string;
}

export class HorseRaceEngine {
  private readonly storePath: string;
  private readonly db: HubDb;
  private readonly powerGate: PowerGate;
  private readonly events: EventBus;
  private readonly chatEngine: ChatEngine;
  private readonly projectMemory?: ProjectMemoryStore;
  private readonly races = new Map<string, HorseRaceRun>();
  private readonly abortedIds = new Set<string>();
  private readonly activeRacerMessageIds = new Map<string, Set<string>>();

  constructor(deps: HorseRaceDeps) {
    this.storePath = deps.storePath;
    this.db = deps.db;
    this.powerGate = deps.powerGate;
    this.events = deps.events;
    this.chatEngine = deps.chatEngine;
    this.projectMemory = deps.projectMemory;
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.storePath)) return;
    try {
      const raw = fs.readFileSync(this.storePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      let dirty = false;
      const activePhases = new Set<HorseRaceRun["phase"]>(["preparing", "racing", "verifying", "judging"]);
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const run = item as HorseRaceRun;
        if (typeof run.id === "string" && typeof run.conversationId === "string") {
          if (activePhases.has(run.phase)) {
            run.phase = "error";
            run.errorText = run.errorText || "服务重启中断了进行中的赛马";
            for (const r of run.racers ?? []) {
              if (r.status === "pending" || r.status === "running") r.status = "stopped";
            }
            run.updatedAt = nowIso();
            dirty = true;
          }
          this.races.set(run.id, run);
        }
      }
      if (dirty) this.persist();
    } catch {
      // Ignore corrupt store file gracefully
    }
  }

  private persist(): void {
    const sorted = Array.from(this.races.values())
      .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""))
      .slice(0, MAX_STORED_RACES);

    // Prune in-memory map to stay aligned with 50-race cap
    const keepIds = new Set(sorted.map((r) => r.id));
    for (const id of this.races.keys()) {
      if (!keepIds.has(id)) this.races.delete(id);
    }

    fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
    const tmpPath = `${this.storePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(sorted, null, 2), "utf8");
      fs.renameSync(tmpPath, this.storePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  private emit(run: HorseRaceRun): HorseRaceRun {
    const snapshot = structuredClone(run);
    this.events.publish({ type: "race.upsert", race: snapshot });
    return snapshot;
  }

  private isAgentReady(id: AgentId): boolean {
    try {
      const cfg = this.powerGate.getAgent(id);
      return !cfg.locked && cfg.power === "on";
    } catch {
      return false;
    }
  }

  private agentName(id: AgentId): string {
    try {
      return this.powerGate.getAgent(id).name;
    } catch {
      return DOMESTIC_SET.has(id) ? AGENT_DISPLAY_FALLBACK[id as DomesticAgentId] : id;
    }
  }

  resolveRacers(requested?: DomesticAgentId[]): DomesticAgentId[] {
    if (requested && requested.length > 0) {
      const uniqueDomestic: DomesticAgentId[] = [];
      for (const id of requested) {
        if (DOMESTIC_SET.has(id) && !uniqueDomestic.includes(id)) {
          uniqueDomestic.push(id);
        }
      }
      const ready = uniqueDomestic.filter((id) => this.isAgentReady(id));
      if (ready.length < 2) {
        const offline = uniqueDomestic
          .filter((id) => !this.isAgentReady(id))
          .map((id) => this.agentName(id));
        const hint = offline.length > 0 ? offline.join(" / ") : "豆包 / WorkBuddy";
        throw new Error(`双人赛马需要至少 2 位国内干将通电（${hint}），请先在右上角电源面板开启`);
      }
      return ready;
    }

    // Default preference: ["doubao", "workbuddy"], fallback to any other powered-on domestic worker ("trae")
    const ready: DomesticAgentId[] = [];
    for (const id of DEFAULT_RACERS) {
      if (this.isAgentReady(id)) ready.push(id);
    }
    if (ready.length < 2) {
      for (const id of DOMESTIC_AGENTS) {
        if (!ready.includes(id) && this.isAgentReady(id)) {
          ready.push(id);
          if (ready.length >= 2) break;
        }
      }
    }
    if (ready.length < 2) {
      const offlineDefaults = DEFAULT_RACERS.filter((id) => !this.isAgentReady(id)).map((id) =>
        this.agentName(id)
      );
      const hint = offlineDefaults.length > 0 ? offlineDefaults.join(" / ") : "豆包 / WorkBuddy";
      throw new Error(`双人赛马需要至少 2 位国内干将通电（${hint}），请先在右上角电源面板开启`);
    }
    return ready;
  }

  private resolveJudge(
    racers: DomesticAgentId[],
    input: StartHorseRaceInput
  ): { judgeAgentId: AgentId; judgeModel?: string; judgeEffort?: string } {
    if (input.judgeAgentId && this.isAgentReady(input.judgeAgentId)) {
      return {
        judgeAgentId: input.judgeAgentId,
        judgeModel: input.judgeModel?.trim() || undefined,
        judgeEffort: input.judgeEffort?.trim() || undefined,
      };
    }

    const orchCfg = this.powerGate.getConfig().orchestration;
    if (orchCfg.defaultFacilitator && this.isAgentReady(orchCfg.defaultFacilitator)) {
      const sameAsRequested = !input.judgeAgentId || input.judgeAgentId === orchCfg.defaultFacilitator;
      return {
        judgeAgentId: orchCfg.defaultFacilitator,
        judgeModel: sameAsRequested
          ? input.judgeModel?.trim() || orchCfg.facilitatorModel?.trim() || undefined
          : orchCfg.facilitatorModel?.trim() || undefined,
        judgeEffort: sameAsRequested
          ? input.judgeEffort?.trim() || orchCfg.facilitatorEffort?.trim() || undefined
          : orchCfg.facilitatorEffort?.trim() || undefined,
      };
    }

    // Fallback safely to first ON domestic racer without passing an incompatible foreign model
    return {
      judgeAgentId: racers[0],
      judgeModel: undefined,
      judgeEffort: undefined,
    };
  }

  listRaces(conversationId?: string): HorseRaceRun[] {
    const all = Array.from(this.races.values())
      .filter((r) => (!conversationId ? true : r.conversationId === conversationId))
      .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
    return all.map((r) => structuredClone(r));
  }

  getRace(id: string): HorseRaceRun | null {
    const found = this.races.get(id);
    return found ? structuredClone(found) : null;
  }

  async startRace(conversationId: string, input: StartHorseRaceInput): Promise<HorseRaceRun> {
    const conv = this.db.getConversation(conversationId);
    if (!conv) throw new Error("会话不存在");

    const goal = (input.goal ?? "").trim();
    if (!goal) throw new Error("请输入双人赛马的任务目标");

    // 1. Validate powered-on domestic racers & judge (strictly never auto-powers-on any OFF agent!)
    const racerIds = this.resolveRacers(input.racers);
    const { judgeAgentId, judgeModel, judgeEffort } = this.resolveJudge(racerIds, input);

    // 2. Resolve workDir, project verifyCommand, and Git repo
    const workDir = conv.workDir;
    const linkedProj =
      (conv.projectId ? this.db.getProject(conv.projectId) : null) ??
      this.db.findProjectByWorkDir(workDir);
    const verifyCommand =
      (input.verifyCommand !== undefined
        ? input.verifyCommand
        : linkedProj?.verifyCommand ?? ""
      ).trim() || null;

    let repoInfo = await inspectGitRepo(workDir);
    if (!repoInfo.isGitRepo || !repoInfo.hasCommits || !repoInfo.repoRoot) {
      repoInfo = await initGitRepo(workDir);
    }
    const repoDir = repoInfo.repoRoot!;
    const baseBranch = repoInfo.branch || "main";

    // 3. Record trigger message & bind conversation-scoped attachments cleanly
    const userMsg = this.db.insertMessage({
      conversationId,
      role: "user",
      content: `🏁 [双人赛马] ${goal}`,
      sourceChannel: "web",
    });
    const scopedAttachmentPaths: string[] = [];
    if (Array.isArray(input.attachmentIds) && input.attachmentIds.length > 0) {
      const validIds: string[] = [];
      for (const aid of input.attachmentIds) {
        if (typeof aid !== "string" || !aid.trim()) continue;
        const art = this.db.getArtifact(aid);
        if (art && art.conversationId === conversationId) {
          validIds.push(art.id);
          scopedAttachmentPaths.push(art.path);
        }
      }
      if (validIds.length > 0) {
        this.db.attachArtifactsToMessage(validIds, conversationId, userMsg.id);
      }
    }
    const effectiveAttachmentPaths =
      scopedAttachmentPaths.length > 0
        ? scopedAttachmentPaths
        : Array.isArray(input.attachmentPaths) && input.attachmentPaths.length > 0
          ? input.attachmentPaths
          : undefined;
    this.events.publish({ type: "message.upsert", message: userMsg });

    // 4. Create HorseRaceRun in preparing phase
    const ts = nowIso();
    const run: HorseRaceRun = {
      id: crypto.randomUUID(),
      conversationId,
      goal,
      repoDir,
      baseBranch,
      verifyCommand,
      judgeAgentId,
      judgeModel: judgeModel ?? this.powerGate.getAgent(judgeAgentId).model ?? null,
      phase: "preparing",
      racers: racerIds.map((agentId) => ({
        agentId,
        worktreeId: null,
        worktreePath: null,
        branch: null,
        baseBranch,
        status: "pending",
        messageId: null,
        summary: null,
        errorText: null,
        durationMs: null,
        diffStats: null,
        verifyResult: null,
        score: null,
        pros: [],
        cons: [],
      })),
      verdict: null,
      mergedAgentId: null,
      mergedCommitHash: null,
      errorText: null,
      createdAt: ts,
      updatedAt: ts,
    };

    this.races.set(run.id, run);
    this.persist();
    this.emit(run);

    try {
    // 5. Create isolated Git worktrees for each racer
    const createdWorktrees: Array<{ worktreePath: string; branch: string; worktreeId: string }> = [];
    try {
      for (const racer of run.racers) {
        if (this.abortedIds.has(run.id)) {
          throw new Error("赛马已被用户手动停止");
        }
        const wt = await createWorktree({
          repoDir,
          agentId: racer.agentId,
          title: `race-${goal.slice(0, 24)}`,
          baseBranch,
        });
        const wtRec = this.db.insertWorktree({
          id: wt.id,
          conversationId,
          agentId: racer.agentId,
          title: `🏁 赛马：${goal.slice(0, 36)}`,
          repoDir: wt.repoDir,
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          baseBranch: wt.baseBranch,
        });
        this.events.publish({ type: "worktree.upsert", worktree: wtRec });
        createdWorktrees.push({
          worktreePath: wtRec.worktreePath,
          branch: wtRec.branch,
          worktreeId: wtRec.id,
        });
        racer.worktreeId = wtRec.id;
        racer.worktreePath = wtRec.worktreePath;
        racer.branch = wtRec.branch;
        racer.baseBranch = wtRec.baseBranch;
      }
    } catch (err) {
      // Best-effort cleanup of partially created worktrees
      for (const wt of createdWorktrees) {
        try {
          await discardWorktree({ repoDir, worktreePath: wt.worktreePath, branch: wt.branch });
          const updatedWt = this.db.updateWorktreeStatus(wt.worktreeId, "discarded");
          if (updatedWt) this.events.publish({ type: "worktree.upsert", worktree: updatedWt });
        } catch {
          /* ignore */
        }
      }
      run.phase = "error";
      run.errorText = err instanceof Error ? err.message : String(err);
      run.updatedAt = nowIso();
      this.persist();
      this.emit(run);
      if (this.abortedIds.has(run.id)) {
        return structuredClone(run);
      }
      throw err;
    }

    if (this.abortedIds.has(run.id)) {
      run.phase = "error";
      run.errorText = "赛马已被用户手动停止";
      run.updatedAt = nowIso();
      this.persist();
      this.emit(run);
      return structuredClone(run);
    }

    // 6. Concurrent Execution (phase: "racing")
    run.phase = "racing";
    run.updatedAt = nowIso();
    this.persist();
    this.emit(run);

    const sharedMem = this.projectMemory?.read(workDir)?.trim() || "";
    const racerMsgIds = new Set<string>();
    this.activeRacerMessageIds.set(run.id, racerMsgIds);
    const racerAgentSet = new Set<AgentId>(racerIds);

    // Track live running messageIds so stopRace() can abort in-flight racers immediately
    const unsubEvents = this.events.onEvent((ev) => {
      if (
        ev.type === "message.upsert" &&
        ev.message.conversationId === conversationId &&
        ev.message.role === "assistant" &&
        ev.message.status === "running" &&
        ev.message.agentId &&
        racerAgentSet.has(ev.message.agentId)
      ) {
        racerMsgIds.add(ev.message.id);
        const target = run.racers.find((r) => r.agentId === ev.message.agentId && !r.messageId);
        if (target) target.messageId = ev.message.id;
      }
    });

    try {
      await Promise.all(
        run.racers.map(async (racer) => {
          if (this.abortedIds.has(run.id)) {
            racer.status = "stopped";
            return;
          }

          racer.status = "running";
          run.updatedAt = nowIso();
          this.persist();
          this.emit(run);

          const instructionLines = [
            `【双人赛马独立竞速任务】`,
            `目标：${goal}`,
            `【独立 Git 沙箱】你的工作目录已隔离至 ${racer.worktreePath}（分支 ${racer.branch}，基于 ${racer.baseBranch}）。`,
            `要求：请完全独立地在该沙箱中实现目标方案并确保代码干净可用，切勿修改沙箱目录之外的任何文件。`,
            verifyCommand
              ? `【自动验证门禁】完成后系统将在你的沙箱自动执行 \`${verifyCommand}\` 实测打分，请确保你的实现能顺利通过验证。`
              : "",
            sharedMem ? `【项目共享记忆与约束】\n${sharedMem.slice(0, 2500)}` : "",
            `完成后请简洁汇报你的核心实现思路、改动文件与自检结果。`,
          ].filter(Boolean);

          const prompt = this.chatEngine.buildContextPrompt(conv, racer.agentId, "work_chat", {
            attachmentPaths: effectiveAttachmentPaths,
            extraInstruction: instructionLines.join("\n\n"),
          });

          const startedAt = Date.now();
          try {
            const msg = await this.chatEngine.executeAgentTurn({
              conversationId,
              agentId: racer.agentId,
              prompt,
              capabilityOverride: "work_chat",
              workDirOverride: racer.worktreePath!,
              attachmentPaths: effectiveAttachmentPaths,
            });
            racer.messageId = msg.id;
            racer.status =
              msg.status === "error" ? "error" : msg.status === "stopped" ? "stopped" : "done";
            racer.summary = msg.content.replace(/\s+/g, " ").trim().slice(0, 260) || null;
            racer.errorText = msg.errorText ?? null;
            racer.durationMs = msg.durationMs ?? Math.max(1, Date.now() - startedAt);
          } catch (err) {
            racer.status = this.abortedIds.has(run.id) ? "stopped" : "error";
            racer.errorText = err instanceof Error ? err.message : String(err);
            racer.durationMs = Math.max(1, Date.now() - startedAt);
          }

          run.updatedAt = nowIso();
          this.persist();
          this.emit(run);
        })
      );
    } finally {
      unsubEvents();
      this.activeRacerMessageIds.delete(run.id);
    }

    if (this.abortedIds.has(run.id)) {
      for (const r of run.racers) {
        if (r.status === "pending" || r.status === "running") r.status = "stopped";
      }
      run.phase = "error";
      run.errorText = "赛马已被用户手动停止";
      run.updatedAt = nowIso();
      this.persist();
      this.emit(run);
      return structuredClone(run);
    }

    // 7. Auto Diff + Verify Gate (phase: "verifying")
    run.phase = "verifying";
    run.updatedAt = nowIso();
    this.persist();
    this.emit(run);

    const rawDiffByAgent = new Map<DomesticAgentId, string>();

    await Promise.all(
      run.racers.map(async (racer) => {
        if (!racer.worktreePath || !fs.existsSync(racer.worktreePath)) return;
        try {
          const diff = await getWorktreeDiff(racer.worktreePath, racer.baseBranch || run.baseBranch);
          racer.diffStats = {
            filesChanged: diff.files.length,
            additions: diff.totalAdditions,
            deletions: diff.totalDeletions,
            files: diff.files.map((f) => f.path).slice(0, 30),
          };
          rawDiffByAgent.set(racer.agentId, diff.rawDiff.slice(0, MAX_DIFF_EXCERPT_CHARS));
        } catch {
          racer.diffStats = { filesChanged: 0, additions: 0, deletions: 0, files: [] };
        }

        if (verifyCommand) {
          const vr = await runShellCommand(racer.worktreePath, verifyCommand, VERIFY_TIMEOUT_MS);
          const combined = [vr.stdout.trim(), vr.stderr.trim()].filter(Boolean).join("\n");
          const outputExcerpt =
            combined.length > MAX_VERIFY_OUTPUT_CHARS
              ? combined.slice(-MAX_VERIFY_OUTPUT_CHARS)
              : combined;
          racer.verifyResult = {
            ok: vr.ok,
            exitCode: vr.exitCode,
            command: vr.command,
            outputExcerpt,
            durationMs: vr.durationMs,
            timedOut: vr.timedOut,
          };
        }
      })
    );

    run.updatedAt = nowIso();
    this.persist();
    this.emit(run);

    if (this.abortedIds.has(run.id)) {
      run.phase = "error";
      run.errorText = "赛马已被用户手动停止";
      run.updatedAt = nowIso();
      this.persist();
      this.emit(run);
      return structuredClone(run);
    }

    // 8. Brain / Captain Judge (phase: "judging")
    run.phase = "judging";
    run.updatedAt = nowIso();
    this.persist();
    this.emit(run);

    const judgePrompt = this.buildJudgePrompt(run, rawDiffByAgent);
    let verdict: HorseRaceVerdict | null = null;

    if (this.isAgentReady(judgeAgentId)) {
      try {
        const res = await this.chatEngine.runSilentPrompt({
          conversationId,
          agentId: judgeAgentId,
          modelOverride: judgeModel,
          effortOverride: judgeEffort,
          prompt: judgePrompt,
        });
        if (res.model) run.judgeModel = res.model;
        if (res.status === "done" && res.content.trim()) {
          verdict = parseRaceVerdictJson(res.content, racerIds);
        }
      } catch {
        verdict = null;
      }
    }

    const currentPhase = run.phase as HorseRaceRun["phase"];
    if (this.abortedIds.has(run.id) || currentPhase === "discarded") {
      if (currentPhase !== "discarded") {
        run.phase = "error";
        run.errorText = "赛马已被用户手动停止";
        run.updatedAt = nowIso();
        this.persist();
        this.emit(run);
      }
      return structuredClone(run);
    }

    const fallbackVerdict = computeDeterministicVerdict(run.racers);
    if (!verdict) {
      verdict = fallbackVerdict;
    } else {
      // Ensure every racer has a score entry (fill missing from deterministic rubric)
      for (const r of run.racers) {
        if (!verdict.scores[r.agentId] && fallbackVerdict.scores[r.agentId]) {
          verdict.scores[r.agentId] = fallbackVerdict.scores[r.agentId];
        }
      }
    }

    run.verdict = verdict;
    for (const r of run.racers) {
      const s = verdict.scores[r.agentId];
      if (s) {
        r.score = s.score;
        r.pros = s.pros;
        r.cons = s.cons;
      }
    }

    run.phase = "concluded";
    run.updatedAt = nowIso();
    this.persist();
    this.emit(run);

    if (this.powerGate.getConfig().desktopNotifications) {
      sendDesktopNotification(
        "🏁 双人赛马评审完成",
        `${verdict.summary} · ${goal.slice(0, 60)}`
      );
    }

    return structuredClone(run);
    } finally {
      this.abortedIds.delete(run.id);
    }
  }

  private buildJudgePrompt(
    run: HorseRaceRun,
    rawDiffByAgent: Map<DomesticAgentId, string>
  ): string {
    const racerSections = run.racers.map((r) => {
      const name = this.agentName(r.agentId);
      const durText = r.durationMs ? `${(r.durationMs / 1000).toFixed(1)}s` : "未知";
      const diffLine = r.diffStats
        ? `${r.diffStats.filesChanged} 个文件 (+${r.diffStats.additions}/-${r.diffStats.deletions}): ${r.diffStats.files.join(", ") || "无"}`
        : "无改动统计";
      const verifyBlock = r.verifyResult
        ? [
            `自动验证门禁 (\`${r.verifyResult.command}\`): ${
              r.verifyResult.ok
                ? `✅ PASS (exit 0, ${r.verifyResult.durationMs}ms)`
                : `❌ FAIL (exit ${r.verifyResult.exitCode}${r.verifyResult.timedOut ? ", 超时" : ""}, ${r.verifyResult.durationMs}ms)`
            }`,
            r.verifyResult.outputExcerpt
              ? `验证输出节选：\n\`\`\`\n${r.verifyResult.outputExcerpt}\n\`\`\``
              : "",
          ]
            .filter(Boolean)
            .join("\n")
        : "自动验证门禁：未配置";

      const rawDiff = rawDiffByAgent.get(r.agentId) || "";
      const diffBlock = rawDiff.trim()
        ? `真实 Git Diff 节选：\n\`\`\`diff\n${rawDiff}\n\`\`\``
        : "真实 Git Diff：无代码改动";

      return [
        `### 选手 ${r.agentId} (${name})`,
        `- 执行状态：${r.status} | 耗时：${durText}`,
        `- 改动概览：${diffLine}`,
        r.summary ? `- 自述摘要：${r.summary}` : "",
        r.errorText ? `- 错误信息：${r.errorText}` : "",
        `- ${verifyBlock}`,
        diffBlock,
      ]
        .filter(Boolean)
        .join("\n");
    });

    const sampleScores = run.racers
      .map((r, i) => `"${r.agentId}": {"score": ${i === 0 ? 88 : 74}, "pros": ["优点1"], "cons": ["缺点1"]}`)
      .join(", ");

    return [
      `你是「双人赛马」独立方案评审裁判（只读模式，不要修改任何文件）。`,
      `本次赛马目标：${run.goal}`,
      run.verifyCommand ? `项目自动实测命令：\`${run.verifyCommand}\`` : "项目自动实测命令：未配置",
      `以下是各位干将在独立 Git 沙箱中的真实交付、真实 Diff 与真实自动验证结果：`,
      racerSections.join("\n\n---\n\n"),
      [
        `【评审铁律】`,
        `1. 如果配置了自动实测门禁，通过验证 (PASS) 的方案在正确性上压倒性优于未通过验证 (FAIL) 的方案，除非通过方案存在严重作弊或空实现。`,
        `2. 结合真实 Diff 评估代码质量、边界处理、可读性与可维护性，给出 0~100 的客观打分与最多 4 条优缺点。`,
        `3. 仅允许从参赛选手 ID [${run.racers.map((r) => `"${r.agentId}"`).join(", ")}] 中选择 winnerAgentId（若均不可用可填 null）。`,
        `4. 请严格输出一个 \`\`\`race-verdict-json ... \`\`\` 代码块：`,
        `\`\`\`race-verdict-json`,
        `{"winnerAgentId":"${run.racers[0]?.agentId ?? "doubao"}","summary":"一句话推荐结论","reason":"结合真实Diff与验证结果的简明判词","scores":{${sampleScores}}}`,
        `\`\`\``,
      ].join("\n"),
    ].join("\n\n");
  }

  async mergeWinner(raceId: string, chosenAgentId?: DomesticAgentId): Promise<MergeWinnerResult> {
    const race = this.races.get(raceId);
    if (!race) throw new Error("赛马记录不存在");

    if (race.phase === "merged") {
      return {
        ok: true,
        race: structuredClone(race),
        commitHash: race.mergedCommitHash ?? undefined,
      };
    }
    if (race.phase === "discarded") {
      return { ok: false, race: structuredClone(race), error: "本次赛马沙箱已全部丢弃，无法合并" };
    }
    if (race.phase !== "concluded") {
      return { ok: false, race: structuredClone(race), error: "赛马尚未评审完成，请等待评判结束后再合并" };
    }

    const targetAgentId = chosenAgentId ?? race.verdict?.winnerAgentId ?? null;
    if (!targetAgentId) {
      return { ok: false, race: structuredClone(race), error: "未指定要合并的赢家方案" };
    }

    const winner = race.racers.find((r) => r.agentId === targetAgentId);
    if (!winner || !winner.worktreePath || !winner.branch) {
      return { ok: false, race: structuredClone(race), error: "所选选手没有可用的沙箱分支" };
    }

    const winnerWt = winner.worktreeId ? this.db.getWorktree(winner.worktreeId) : null;
    if ((winnerWt && winnerWt.status !== "active") || !fs.existsSync(winner.worktreePath)) {
      return { ok: false, race: structuredClone(race), error: "赢家沙箱目录已不存在或已关闭，无法合并" };
    }

    const mergeRes = await mergeWorktree({
      repoDir: race.repoDir,
      worktreePath: winner.worktreePath,
      branch: winner.branch,
      baseBranch: winner.baseBranch || race.baseBranch,
      commitMessage: `feat(race): merge ${targetAgentId} winner for ${race.goal.slice(0, 60)}`,
    });

    if (!mergeRes.ok) {
      // Safe: do NOT discard losing racers when winner merge fails or conflicts!
      return {
        ok: false,
        race: structuredClone(race),
        error: mergeRes.error,
        conflict: mergeRes.conflict,
      };
    }

    // Mark winner worktree merged
    if (winner.worktreeId) {
      const updatedWinnerWt = this.db.updateWorktreeStatus(winner.worktreeId, "merged");
      if (updatedWinnerWt) this.events.publish({ type: "worktree.upsert", worktree: updatedWinnerWt });
    }

    // Automatically discard & clean up all losing racers' worktrees and branches
    for (const loser of race.racers) {
      if (loser.agentId === targetAgentId) continue;
      if (loser.worktreePath && loser.branch) {
        try {
          await discardWorktree({
            repoDir: race.repoDir,
            worktreePath: loser.worktreePath,
            branch: loser.branch,
          });
        } catch {
          /* ignore best-effort cleanup */
        }
      }
      if (loser.worktreeId) {
        const updatedLoserWt = this.db.updateWorktreeStatus(loser.worktreeId, "discarded");
        if (updatedLoserWt) this.events.publish({ type: "worktree.upsert", worktree: updatedLoserWt });
      }
    }

    race.phase = "merged";
    race.mergedAgentId = targetAgentId;
    race.mergedCommitHash = mergeRes.commitHash ?? null;
    race.updatedAt = nowIso();
    this.persist();
    const snapshot = this.emit(race);

    return { ok: true, race: snapshot, commitHash: mergeRes.commitHash };
  }

  async discardAll(raceId: string): Promise<HorseRaceRun> {
    const race = this.races.get(raceId);
    if (!race) throw new Error("赛马记录不存在");

    for (const racer of race.racers) {
      if (racer.worktreePath && racer.branch) {
        try {
          await discardWorktree({
            repoDir: race.repoDir,
            worktreePath: racer.worktreePath,
            branch: racer.branch,
          });
        } catch {
          /* ignore */
        }
      }
      if (racer.worktreeId) {
        const wt = this.db.updateWorktreeStatus(racer.worktreeId, "discarded");
        if (wt) this.events.publish({ type: "worktree.upsert", worktree: wt });
      }
    }

    race.phase = "discarded";
    race.updatedAt = nowIso();
    this.persist();
    return this.emit(race);
  }

  stopRace(raceId: string): boolean {
    const race = this.races.get(raceId);
    if (!race) return false;

    this.abortedIds.add(raceId);

    const msgIds = new Set<string>(this.activeRacerMessageIds.get(raceId) ?? []);
    for (const r of race.racers) {
      if (r.messageId) msgIds.add(r.messageId);
    }
    for (const mid of msgIds) {
      this.chatEngine.stopMessage(mid);
    }

    const activePhases = new Set<HorseRaceRun["phase"]>([
      "preparing",
      "racing",
      "verifying",
      "judging",
    ]);
    if (activePhases.has(race.phase)) {
      for (const r of race.racers) {
        if (r.status === "pending" || r.status === "running") {
          r.status = "stopped";
        }
      }
      race.phase = "error";
      race.errorText = "赛马已被用户手动停止";
      race.updatedAt = nowIso();
      this.persist();
      this.emit(race);
    }

    return true;
  }
}
