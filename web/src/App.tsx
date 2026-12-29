import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type {
  AgentCapability,
  AgentId,
  AgentPowerState,
  AgentRolePreset,
  Artifact,
  BotSuggestion,
  DomesticAgentId,
  LedgerTask,
  Message,
  PolishMode,
} from "../../server/types";
import { api, type LocalSkill } from "./api/client";
import { AuthGate } from "./components/AuthGate";
import { Composer, type ComposerMode, type UploadingFile } from "./components/chat/Composer";
import { PowerPopover } from "./components/PowerPopover";
import type { SettingsSection } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { TopBar } from "./components/TopBar";
import { useHub } from "./hooks/useHub";

const ChatArea = lazy(() => import("./components/chat/ChatArea").then((m) => ({ default: m.ChatArea })));
const RightWorkspace = lazy(() =>
  import("./components/workspace/RightWorkspace").then((m) => ({ default: m.RightWorkspace }))
);
const SettingsModal = lazy(() =>
  import("./components/SettingsModal").then((m) => ({ default: m.SettingsModal }))
);
const BotsModal = lazy(() =>
  import("./components/BotsModal").then((m) => ({ default: m.BotsModal }))
);

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

export function App() {
  const hub = useHub();
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [leftOpen, setLeftOpen] = useState(true);
  const [powerOpen, setPowerOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(() => (typeof window !== "undefined" ? window.innerWidth >= 1024 : true));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [botsOpen, setBotsOpen] = useState(false);
  const [requestedSubTab, setRequestedSubTab] = useState<{
    tab: "room" | "files" | "review" | "tasks" | "skills";
    seq: number;
    worktreeId?: string;
  } | null>(null);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("agents");
  const [checkingIp, setCheckingIp] = useState(false);
  const [composerMode, setComposerMode] = useState<ComposerMode>("chat");
  const [raceBusyId, setRaceBusyId] = useState<string | null>(null);
  const [suggestionBusyId, setSuggestionBusyId] = useState<string | null>(null);

  const [quoteMessage, setQuoteMessage] = useState<Message | null>(null);
  const [pendingUploads, setPendingUploads] = useState<Artifact[]>([]);
  const [uploadingFiles, setUploadingFiles] = useState<UploadingFile[]>([]);
  const [wakingProvider, setWakingProvider] = useState<AgentId | null>(null);
  const [activeSkill, setActiveSkill] = useState<LocalSkill | null>(null);
  const activeConvRef = useRef(hub.activeId);
  activeConvRef.current = hub.activeId;

  const [openTabs, setOpenTabs] = useState<Artifact[]>([]);
  const [activeTabId, setActiveTabId] = useState<string>("summary");

  useEffect(() => {
    setOpenTabs([]);
    setActiveTabId("summary");
    setQuoteMessage(null);
    setPendingUploads([]);
  }, [hub.activeId]);

  if (!hub.authChecked) {
    return (
      <div className="flex h-full w-full items-center justify-center text-xs" style={{ color: "var(--hub-text-muted)" }}>
        正在连接 AI 协作室…
      </div>
    );
  }

  if (!hub.authenticated) {
    return (
      <AuthGate
        onSuccess={async () => {
          hub.setAuthenticated(true);
          await hub.bootstrap();
        }}
      />
    );
  }

  const handleTogglePower = async (id: AgentId, power: AgentPowerState) => {
    try {
      const res = await api.setAgentPower(id, power);
      hub.setAgents(res.agents);
      hub.showToast(power === "on" ? `已启动 ${res.agent.name}` : `已断电 ${res.agent.name}`);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "切换电源失败");
    }
  };

  const handleChangeCap = async (id: AgentId, cap: AgentCapability) => {
    try {
      const res = await api.patchAgent(id, { capability: cap });
      hub.setAgents(res.agents);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "切换模式失败");
    }
  };

  const handleChangeModel = async (id: AgentId, model: string, effort?: string) => {
    try {
      const res = await api.patchAgent(id, { model, effort });
      hub.setAgents(res.agents);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "切换模型失败");
    }
  };

  const handleChangeRole = async (id: AgentId, role: AgentRolePreset) => {
    try {
      const res = await api.patchAgent(id, { defaultRole: role });
      hub.setAgents(res.agents);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "切换角色失败");
    }
  };

  const handleToggleFavorite = async (id: AgentId, modelId: string) => {
    try {
      const res = await api.patchAgent(id, { toggleFavoriteModel: modelId });
      hub.setAgents(res.agents);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "操作失败");
    }
  };

  const handleCheckIp = async () => {
    setCheckingIp(true);
    try {
      const info = await api.checkEgressIp();
      hub.setEgressIp(info);
      hub.showToast(`当前出口 IP：${info.ip}${info.city ? ` (${info.city})` : ""}`);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "出口 IP 查询失败");
    } finally {
      setCheckingIp(false);
    }
  };

  const handleCreateTopic = async () => {
    try {
      const res = await api.createConversation({ title: "新话题" });
      await hub.selectConversation(res.conversation.id);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "创建话题失败");
    }
  };

  const handleBranch = async (sourceId: string, anchorMsgId?: string) => {
    try {
      const res = await api.branchConversation(sourceId, anchorMsgId);
      await hub.selectConversation(res.conversation.id);
      hub.showToast(`已基于原记忆开启新枝「${res.conversation.title}」`);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "开新枝失败");
    }
  };

  const handleSplitHall = async (fromMessageId?: string, title?: string) => {
    try {
      const res = await api.splitHall(fromMessageId, title);
      await hub.selectConversation(res.conversation.id);
      hub.showToast(`已抽离为独立话题「${res.conversation.title}」`);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "拆分话题失败");
    }
  };

  const handleSend = async (text: string) => {
    try {
      const isMobile = typeof window !== "undefined" && window.innerWidth < 768;
      await api.sendMessage(hub.activeId, {
        text,
        quoteMessageId: quoteMessage?.id ?? null,
        attachmentIds: pendingUploads.map((u) => u.id),
        skillPrompt: activeSkill
          ? `使用技能「${activeSkill.name}」（说明：${activeSkill.description}，文件：${activeSkill.path}）`
          : undefined,
        sourceChannel: isMobile ? "mobile" : "web",
      });
      setQuoteMessage(null);
      setPendingUploads([]);
      setActiveSkill(null);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "发送失败");
      throw err;
    }
  };

  const captainId: AgentId = hub.settings?.orchestration.defaultFacilitator ?? "doubao";
  const captainModel = hub.settings?.orchestration.facilitatorModel ?? "";
  const captainEffort = hub.settings?.orchestration.facilitatorEffort ?? "";

  const handleChangeCaptain = async (agentId: AgentId, model?: string, effort?: string) => {
    try {
      await api.patchSettings({
        orchestration: {
          defaultFacilitator: agentId,
          ...(model !== undefined ? { facilitatorModel: model } : {}),
          ...(effort !== undefined ? { facilitatorEffort: effort } : {}),
        },
      });
      await hub.refreshSettings();
      const agentName = hub.agents.find((a) => a.id === agentId)?.name ?? agentId;
      hub.showToast(`主理人已设为 ${agentName}${model ? ` · ${model}` : "（跟随成员模型）"}`);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "切换主理人失败");
    }
  };

  const handleStartCaptain = async (goal: string) => {
    try {
      const isMobile = typeof window !== "undefined" && window.innerWidth < 768;
      await api.startOrchestration(hub.activeId, {
        facilitatorId: captainId,
        facilitatorModel: captainModel || undefined,
        facilitatorEffort: captainEffort || undefined,
        goal,
        requireApproval: hub.settings?.orchestration.requireApprovalBeforeDispatch,
        attachmentIds: pendingUploads.map((u) => u.id),
        sourceChannel: isMobile ? "mobile" : "web",
      });
      setPendingUploads([]);
      setQuoteMessage(null);
      hub.showToast("已交给主理人智能研判并调度");
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "启动主理人失败");
      throw err;
    }
  };

  const handleStartRace = async (goal: string) => {
    try {
      await api.startHorseRace(hub.activeId, {
        goal,
        judgeAgentId: captainId,
        judgeModel: captainModel || undefined,
        judgeEffort: captainEffort || undefined,
        attachmentIds: pendingUploads.map((u) => u.id),
      });
      setPendingUploads([]);
      setQuoteMessage(null);
      hub.showToast("🏁 已发枪！豆包与 WorkBuddy 正在双沙箱并发赛马，完成后自动实测打分");
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "发起双人赛马失败");
      throw err;
    }
  };

  const handleMergeRaceWinner = async (raceId: string, agentId?: DomesticAgentId) => {
    setRaceBusyId(raceId);
    try {
      const res = await api.mergeRaceWinner(raceId, agentId);
      if (res.ok) {
        const who = hub.agents.find((a) => a.id === (agentId ?? res.race.mergedAgentId))?.name ?? "赢家";
        hub.showToast(`🏆 已将 ${who} 方案合并进主干${res.commitHash ? ` (${res.commitHash})` : ""}，败者沙箱已自动清理`);
      } else {
        hub.showToast(res.error || "合并失败，沙箱已完整保留");
      }
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "合并赢家失败");
    } finally {
      setRaceBusyId(null);
    }
  };

  const handleDiscardRace = async (raceId: string) => {
    setRaceBusyId(raceId);
    try {
      await api.discardHorseRace(raceId);
      hub.showToast("已丢弃本次赛马的全部沙箱分支，主干未受任何影响");
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "丢弃赛马沙箱失败");
    } finally {
      setRaceBusyId(null);
    }
  };

  const handleStopRace = (raceId: string) => {
    void api
      .stopHorseRace(raceId)
      .then(() => hub.showToast("已请求停止本次双人赛马"))
      .catch((e) => hub.showToast(e instanceof Error ? e.message : "停止失败"));
  };

  const handleAcceptSuggestion = async (suggestion: BotSuggestion) => {
    setSuggestionBusyId(suggestion.id);
    try {
      await api.acceptBotSuggestion(suggestion.id, {
        facilitatorId: captainId,
        facilitatorModel: captainModel || undefined,
        facilitatorEffort: captainEffort || undefined,
      });
      if (suggestion.conversationId && suggestion.conversationId !== hub.activeId) {
        await hub.selectConversation(suggestion.conversationId);
      }
      hub.showToast(`▶ 已把「${suggestion.title}」一键交给主理人开始执行`);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "交办建议失败");
      throw err;
    } finally {
      setSuggestionBusyId(null);
    }
  };

  const handleDismissSuggestion = async (suggestion: BotSuggestion) => {
    setSuggestionBusyId(suggestion.id);
    try {
      await api.dismissBotSuggestion(suggestion.id);
      hub.showToast(`已忽略「${suggestion.title}」，Bot 后续巡检不会换个说法再提`);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "忽略建议失败");
    } finally {
      setSuggestionBusyId(null);
    }
  };

  const handleDeleteSuggestion = async (id: string) => {
    setSuggestionBusyId(id);
    try {
      await api.deleteBotSuggestion(id);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "删除建议失败");
    } finally {
      setSuggestionBusyId(null);
    }
  };

  const handleInterject = async (text: string, mode: "gentle" | "force") => {
    try {
      await api.interjectModerator(
        hub.activeId,
        text,
        mode,
        pendingUploads.map((u) => u.id)
      );
      setPendingUploads([]);
      hub.showToast(mode === "force" ? "已打断当前发言并按新方向继续" : "已插话，当前 AI 说完立即切入");
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "插话失败");
      throw err;
    }
  };

  const handleUploadFile = async (file: File) => {
    const targetConvId = activeConvRef.current;
    const tempId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const isImage = file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|svg)$/i.test(file.name);
    let previewUrl: string | undefined;
    try {
      if (isImage) previewUrl = URL.createObjectURL(file);
    } catch {
      /* ignore */
    }
    setUploadingFiles((prev) => [...prev, { tempId, name: file.name, previewUrl, isImage, size: file.size }]);
    try {
      const b64 = await readFileAsBase64(file);
      const res = await api.uploadFile(targetConvId, file.name, b64);
      if (activeConvRef.current === targetConvId) {
        setPendingUploads((prev) => [...prev, res.artifact]);
      }
      hub.showToast(`已添加附件：${file.name}`);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "上传失败");
    } finally {
      setUploadingFiles((prev) => prev.filter((u) => u.tempId !== tempId));
      if (previewUrl) {
        try {
          URL.revokeObjectURL(previewUrl);
        } catch {
          /* ignore */
        }
      }
    }
  };

  const handleWakeProvider = async (id: AgentId) => {
    setWakingProvider(id);
    try {
      const res = await api.wakeBridgeProvider(id);
      const name = hub.agents.find((a) => a.id === id)?.name ?? id;
      if (res.ok) {
        hub.showToast(
          res.action === "opened"
            ? `已在电脑 Edge 后台打开 ${name} 网页`
            : `已唤醒并刷新 ${name} 网页标签`
        );
      } else {
        hub.showToast(res.error || `唤醒 ${name} 失败`);
      }
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "唤醒网页失败");
    } finally {
      setWakingProvider(null);
    }
  };

  const handleOpenArtifact = (art: Artifact) => {
    setOpenTabs((prev) => (prev.some((t) => t.id === art.id) ? prev : [...prev, art]));
    setActiveTabId(art.id);
    setRightOpen(true);
  };

  const handleCloseTab = (artId: string) => {
    const next = openTabs.filter((t) => t.id !== artId);
    setOpenTabs(next);
    if (activeTabId === artId) {
      setActiveTabId(next[next.length - 1]?.id ?? "summary");
    }
  };

  const handleExecuteCommand = async (cmdId: string, argText: string) => {
    if (cmdId === "cmd:artifacts") {
      setActiveTabId("summary");
      setRightOpen(true);
    } else if (cmdId === "cmd:model") {
      setPowerOpen(true);
    } else if (cmdId === "cmd:ip") {
      await handleCheckIp();
    } else if (cmdId === "cmd:peer") {
      try {
        await api.peerReview(hub.activeId);
        hub.showToast("已发起一轮在线 AI 互评");
      } catch (err) {
        hub.showToast(err instanceof Error ? err.message : "互评失败");
      }
    } else if (cmdId === "cmd:topic") {
      await handleSplitHall(undefined, argText || undefined);
    } else if (cmdId === "cmd:branch") {
      await handleBranch(hub.activeId);
    } else if (cmdId === "cmd:memory") {
      if (!argText) {
        hub.showToast("用法：/记忆 你的偏好或规则");
        return;
      }
      await api.addMemory("conversation", argText, hub.activeId);
      hub.showToast("已记录到本话题相关记忆");
    } else if (cmdId === "cmd:todo") {
      if (!argText) {
        hub.showToast("用法：/待办 要持续跟进的任务名称");
        return;
      }
      await api.addLedgerTask({ title: argText, conversationId: hub.activeId });
      hub.showToast(`📌 已记入任务账本：「${argText.slice(0, 28)}」`);
    } else if (cmdId === "cmd:moderator") {
      if (argText) {
        await handleStartCaptain(argText);
      } else {
        setComposerMode("captain");
        hub.showToast("已切换到「主理人托管」模式，直接输入需求或议题即可");
      }
    }
  };

  const handleAddLedgerTask = async (title: string, nextAction?: string) => {
    try {
      await api.addLedgerTask({ title, nextAction, conversationId: hub.activeId });
      hub.showToast(`📌 已记入任务账本：「${title.slice(0, 28)}」`);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "添加待办失败");
    }
  };

  const handleResumeLedgerTask = async (task: LedgerTask) => {
    try {
      const res = await api.resumeLedgerTask(task.id, hub.activeId);
      if (res.conversationId && res.conversationId !== hub.activeId) {
        await hub.selectConversation(res.conversationId);
      }
      hub.showToast(`▶ 已把「${task.title.slice(0, 24)}」接回群聊继续推进`);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "继续任务失败");
    }
  };

  const handleSnoozeLedgerTask = async (task: LedgerTask) => {
    try {
      await api.snoozeLedgerTask(task.id, 24);
      hub.showToast(`⏰ 「${task.title.slice(0, 24)}」已推迟 24 小时，明天再提醒`);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "推迟失败");
    }
  };

  const handleToggleLedgerDone = async (task: LedgerTask) => {
    try {
      const nextStatus = task.status === "done" ? "todo" : "done";
      await api.updateLedgerTask(task.id, { status: nextStatus, snoozedUntil: null });
      hub.showToast(nextStatus === "done" ? `✓ 已完成「${task.title.slice(0, 24)}」` : `已重新打开「${task.title.slice(0, 24)}」`);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "更新状态失败");
    }
  };

  const handleDeleteLedgerTask = async (id: string) => {
    try {
      await api.deleteLedgerTask(id);
      hub.showToast("已删除该待办");
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "删除失败");
    }
  };

  const handleExtractLedgerTasks = async () => {
    try {
      const res = await api.extractLedgerTasks(hub.activeId);
      hub.showToast(
        res.created.length > 0
          ? `🔍 已从聊天提炼 ${res.created.length} 条新待办进账本`
          : "扫描完成：当前聊天暂无新的未记录待办"
      );
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "自动提炼待办失败");
    }
  };

  const handleClarifyToday = async () => {
    try {
      await api.clarifyToday(hub.activeId);
      hub.showToast("🧭 主理人已为你理出今天的 3 个优先切入点");
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "理清今日重点失败");
    }
  };

  const handleChangePolishPrefs = async (patch: { polishEngine?: AgentId; polishMode?: PolishMode }) => {
    try {
      await api.patchSettings(patch);
      await hub.refreshSettings();
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "保存润色偏好失败");
    }
  };

  const handleToggleAutostart = async (enabled: boolean) => {
    try {
      const st = await api.setAutostart(enabled);
      hub.setAutostart(st);
      hub.showToast(enabled ? "已开启开机自启（静默后台启动 + 唤醒补跑早报）" : "已关闭开机自启");
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "设置开机自启失败");
    }
  };

  return (
    <div className="flex h-full w-full overflow-hidden" style={{ background: "var(--hub-bg)", color: "var(--hub-text)" }}>
      <Sidebar
        conversations={hub.conversations}
        projects={hub.projects}
        activeId={hub.activeId}
        agents={hub.agents}
        hasTailscale={Boolean(hub.networkInfo?.tailscaleUrls.length)}
        directLoopback={hub.directLoopback}
        onSelect={(id) => void hub.selectConversation(id)}
        onCreate={() => void handleCreateTopic()}
        onCreateInProject={(projectId) => {
          void api
            .createConversation({ projectId })
            .then((res) => hub.selectConversation(res.conversation.id))
            .catch((e) => hub.showToast(e instanceof Error ? e.message : "在项目中新建话题失败"));
        }}
        onAddProject={async (input) => {
          try {
            const res = await api.createProject({ ...input, openConversation: true });
            await hub.refreshProjects();
            if (res.conversation) {
              await hub.selectConversation(res.conversation.id);
            }
            hub.showToast(`已添加项目「${res.project.name}」，工作区与审查已同步`);
          } catch (e) {
            hub.showToast(e instanceof Error ? e.message : "添加项目失败");
            throw e;
          }
        }}
        onChangeProjectFolder={(proj) => {
          void api
            .pickFolder(proj.workDir)
            .then(async (r) => {
              if (!r.path) return;
              await api.updateProject(proj.id, { workDir: r.path });
              await hub.refreshProjects();
              hub.showToast(`项目「${proj.name}」已切换到：${r.path}`);
            })
            .catch((e) => hub.showToast(e instanceof Error ? e.message : "更换项目文件夹失败"));
        }}
        onDeleteProject={(projectId) => {
          void api
            .deleteProject(projectId)
            .then(async () => {
              await hub.refreshProjects();
              hub.showToast("已移除项目（原聊天记录保留在阶段话题中）");
            })
            .catch((e) => hub.showToast(e instanceof Error ? e.message : "移除项目失败"));
        }}
        onPickFolder={async (initialPath) => {
          try {
            const r = await api.pickFolder(initialPath);
            return r.path;
          } catch (e) {
            hub.showToast(e instanceof Error ? e.message : "打开文件夹选择器失败");
            return null;
          }
        }}
        onPin={(id, pinned) => void api.patchConversation(id, { isPinned: pinned })}
        onBranch={(id) => void handleBranch(id)}
        onDelete={(id) => void api.deleteConversation(id)}
        onOpenBots={() => setBotsOpen(true)}
        onOpenSettings={() => {
          setSettingsSection("agents");
          setSettingsOpen(true);
        }}
        onOpenDm={(agentId) => {
          void api
            .ensureDm(agentId)
            .then((res) => hub.selectConversation(res.conversation.id))
            .catch((e) => hub.showToast(e instanceof Error ? e.message : "打开私聊失败"));
        }}
        desktopOpen={leftOpen}
        mobileOpen={mobileSidebarOpen}
        onCloseMobile={() => setMobileSidebarOpen(false)}
      />

      <div className="relative flex min-w-0 flex-1 flex-col">
        <TopBar
          conversation={hub.activeConversation}
          agents={hub.agents}
          modelsByAgent={hub.modelsByAgent}
          captainId={captainId}
          captainModel={captainModel}
          captainEffort={captainEffort}
          moderatorStatus={hub.moderatorStatus}
          powerOpen={powerOpen}
          leftOpen={leftOpen}
          rightOpen={rightOpen}
          onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
          onToggleLeft={() => setLeftOpen((v) => !v)}
          onTogglePower={() => setPowerOpen((v) => !v)}
          onToggleRight={() => setRightOpen((v) => !v)}
          onRename={(title) => void api.patchConversation(hub.activeId, { title })}
          onChangeWorkDir={(workDir) =>
            void api
              .patchConversation(hub.activeId, { workDir })
              .then(() => hub.showToast(`已切换工作目录：${workDir}`))
              .catch((e) => hub.showToast(e instanceof Error ? e.message : "切换目录失败"))
          }
          onPickWorkDir={
            hub.directLoopback
              ? () => {
                  void api
                    .pickFolder(hub.activeConversation?.workDir)
                    .then(async (r) => {
                      if (!r.path) return;
                      await api.patchConversation(hub.activeId, { workDir: r.path });
                      hub.showToast(`已切换工作目录：${r.path}`);
                    })
                    .catch((e) => hub.showToast(e instanceof Error ? e.message : "选择文件夹失败"));
                }
              : undefined
          }
          onBranch={() => void handleBranch(hub.activeId)}
          onChangeCaptain={(id, m, ef) => void handleChangeCaptain(id, m, ef)}
          onLoadModels={(id, r) => hub.loadModelsForAgent(id, r)}
          onToggleFavorite={(id, m) => void handleToggleFavorite(id, m)}
          onStopModerator={() => void api.stopModerator(hub.activeId)}
          onToggleHeartbeat={(enabled) => {
            void api
              .patchConversation(hub.activeId, { heartbeatEnabled: enabled })
              .then(() => hub.showToast(enabled ? "已开启主动跟进（静默 3 分钟后主理人自动轻声巡检）" : "已关闭本话题主动跟进"))
              .catch((e) => hub.showToast(e instanceof Error ? e.message : "设置失败"));
          }}
          onRunHeartbeat={() => {
            void api
              .runHeartbeat(hub.activeId)
              .then((res) => hub.showToast(res.posted ? "主理人已发出一条主动思考提醒" : res.message || "巡检完成，无需打扰"))
              .catch((e) => hub.showToast(e instanceof Error ? e.message : "巡检失败"));
          }}
        />

        <PowerPopover
          open={powerOpen}
          onClose={() => setPowerOpen(false)}
          agents={hub.agents}
          modelsByAgent={hub.modelsByAgent}
          bridgeInfo={hub.bridgeInfo}
          egressIp={hub.egressIp}
          checkingIp={checkingIp}
          requireSafeIp={Boolean(hub.settings?.requireSafeIpForForeign)}
          onToggleRequireSafeIp={(next) => {
            void api
              .patchSettings({ requireSafeIpForForeign: next })
              .then(() => hub.refreshSettings())
              .then(() =>
                hub.showToast(
                  next
                    ? "🛡️ 已开启出口 IP 防呆护栏：未核验或红灯 IP 将自动拦截国外 AI 通电"
                    : "已关闭出口 IP 防呆护栏"
                )
              )
              .catch((e) => hub.showToast(e instanceof Error ? e.message : "设置失败"));
          }}
          onCheckIp={() => void handleCheckIp()}
          onTogglePower={(id, p) => void handleTogglePower(id, p)}
          onChangeCapability={(id, cap) => void handleChangeCap(id, cap)}
          onChangeModel={(id, m, ef) => void handleChangeModel(id, m, ef)}
          onToggleFavorite={(id, m) => void handleToggleFavorite(id, m)}
          onLoadModels={(id, r) => hub.loadModelsForAgent(id, r)}
          wakingProvider={wakingProvider}
          onWakeProvider={(id) => void handleWakeProvider(id)}
          onOpenBridgeSettings={() => {
            setSettingsSection("bridge");
            setSettingsOpen(true);
          }}
        />

        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="flex min-w-0 flex-1 flex-col">
            <Suspense
              fallback={
                <div className="flex flex-1 items-center justify-center text-xs" style={{ color: "var(--hub-text-muted)" }}>
                  正在加载对话区…
                </div>
              }
            >
            <ChatArea
              conversation={hub.activeConversation}
              messages={hub.messages}
              orchestrations={hub.orchestrations}
              races={hub.races}
              raceBusyId={raceBusyId}
              artifacts={hub.artifacts}
              agents={hub.agents}
              briefing={hub.briefing}
              ledgerTasks={hub.ledgerTasks}
              onResumeLedgerTask={handleResumeLedgerTask}
              onSnoozeLedgerTask={handleSnoozeLedgerTask}
              onCompleteLedgerTask={handleToggleLedgerDone}
              onAddLedgerTask={(title) => handleAddLedgerTask(title)}
              onExtractLedgerTasks={handleExtractLedgerTasks}
              onClarifyToday={handleClarifyToday}
              onRefreshBriefing={() => hub.refreshBriefing(true)}
              onReopenBriefing={() => hub.refreshBriefing(false)}
              onDismissBriefing={async () => {
                await api.dismissBriefing();
              }}
              onQuote={setQuoteMessage}
              onPeerReview={(msg) => {
                void api
                  .peerReview(hub.activeId, msg.id)
                  .then(() => hub.showToast("已发起互评"))
                  .catch((e) => hub.showToast(e instanceof Error ? e.message : "互评失败"));
              }}
              onRetry={(msg) => {
                void api
                  .retryMessage(msg.id)
                  .then(() => hub.showToast("正在单人原地重试，不打扰其他 AI"))
                  .catch((e) => hub.showToast(e instanceof Error ? e.message : "重试失败"));
              }}
              onHandoff={(msg, target) => {
                void api
                  .handoffMessage(msg.id, target)
                  .then(() => hub.showToast(`已采纳并交给 ${target === "doubao" ? "豆包" : "WorkBuddy"} 落地执行`))
                  .catch((e) => hub.showToast(e instanceof Error ? e.message : "交棒失败"));
              }}
              onRememberRule={(msg) => {
                const snippet = msg.content.replace(/\s+/g, " ").trim().slice(0, 180);
                void api
                  .addMemory("global", snippet)
                  .then(() => hub.showToast("⭐ 已记为全局规矩，所有话题自动遵循"))
                  .catch((e) => hub.showToast(e instanceof Error ? e.message : "保存规矩失败"));
              }}
              onSaveTodo={(msg) => {
                const clean = msg.content.replace(/\s+/g, " ").trim();
                const title = clean.slice(0, 48) + (clean.length > 48 ? "…" : "");
                void api
                  .addLedgerTask({
                    title,
                    conversationId: hub.activeId,
                    sourceMessageId: msg.id,
                    assignee: msg.role === "assistant" && msg.agentId ? msg.agentId : null,
                    nextAction: clean.length > 48 ? clean.slice(0, 140) : undefined,
                  })
                  .then(() => hub.showToast("📌 已一键记进任务账本，停滞时会自动提醒"))
                  .catch((e) => hub.showToast(e instanceof Error ? e.message : "记待办失败"));
              }}
              onSplitFromHere={(msg) => void handleSplitHall(msg.id)}
              onBranchFromHere={(msg) => void handleBranch(hub.activeId, msg.id)}
              onStop={(msgId) => void api.stopMessage(msgId)}
              onPreviewArtifact={handleOpenArtifact}
              onOpenPower={() => setPowerOpen(true)}
              onJumpToConversation={(id) => void hub.selectConversation(id)}
              onApproveOrchestration={(orchId) => {
                void api
                  .approveOrchestration(orchId)
                  .then(() => hub.showToast("已批准分工，成员并发开工中"))
                  .catch((e) => hub.showToast(e instanceof Error ? e.message : "操作失败"));
              }}
              onReworkOrchestration={(orchId, subtaskId, note) => {
                void api
                  .reworkOrchestrationSubtask(orchId, subtaskId, note)
                  .then(() => hub.showToast("已派发单项定向返工，其他通过项已锁定"))
                  .catch((e) => hub.showToast(e instanceof Error ? e.message : "返工失败"));
              }}
              onStopOrchestration={(orchId) => void api.stopOrchestration(orchId)}
              onMergeRaceWinner={handleMergeRaceWinner}
              onDiscardRace={handleDiscardRace}
              onStopRace={handleStopRace}
              onPickQuickMode={setComposerMode}
              onPickSuggestion={(prompt) => void handleStartCaptain(prompt)}
              onOpenReview={(worktreeId) => {
                setRightOpen(true);
                setActiveTabId("summary");
                setRequestedSubTab({ tab: "review", seq: Date.now(), worktreeId });
              }}
            />
            </Suspense>

            <Composer
              agents={hub.agents}
              modelsByAgent={hub.modelsByAgent}
              skills={hub.skills}
              mode={composerMode}
              onModeChange={setComposerMode}
              sendShortcut={hub.settings?.orchestration.sendShortcut ?? "enter"}
              polishEngine={hub.settings?.polishEngine ?? "doubao"}
              polishMode={hub.settings?.polishMode ?? "clean"}
              onChangePolishPrefs={(patch) => void handleChangePolishPrefs(patch)}
              onToast={hub.showToast}
              quoteMessage={quoteMessage}
              onClearQuote={() => setQuoteMessage(null)}
              pendingUploads={pendingUploads}
              uploadingFiles={uploadingFiles}
              onUploadFile={(f) => void handleUploadFile(f)}
              onRemoveUpload={(id) => setPendingUploads((prev) => prev.filter((u) => u.id !== id))}
              onPreviewArtifact={handleOpenArtifact}
              activeSkill={activeSkill}
              onSelectSkill={setActiveSkill}
              moderatorStatus={hub.moderatorStatus}
              onSend={handleSend}
              onStartCaptain={handleStartCaptain}
              onStartRace={handleStartRace}
              onInterject={handleInterject}
              onConcludeModerator={() => {
                void api
                  .concludeModerator(hub.activeId)
                  .then(() => hub.showToast("已通知主理人收口并生成会后总结"))
                  .catch((e) => hub.showToast(e instanceof Error ? e.message : "操作失败"));
              }}
              onStopModerator={() => void api.stopModerator(hub.activeId)}
              onExecuteCommand={(id, arg) => void handleExecuteCommand(id, arg)}
              onLoadModels={(id, r) => hub.loadModelsForAgent(id, r)}
              onChangeModel={(id, m, ef) => void handleChangeModel(id, m, ef)}
              onToggleFavorite={(id, m) => void handleToggleFavorite(id, m)}
            />
          </div>

          {rightOpen && (
          <Suspense fallback={null}>
          <RightWorkspace
            open={rightOpen}
            onClose={() => setRightOpen(false)}
            conversation={hub.activeConversation}
            conversationId={hub.activeId}
            project={
              hub.projects.find((p) => p.id === hub.activeConversation?.projectId) ??
              hub.projects.find(
                (p) =>
                  hub.activeConversation?.workDir &&
                  p.workDir.toLowerCase() === hub.activeConversation.workDir.toLowerCase()
              ) ??
              null
            }
            agents={hub.agents}
            bridgeInfo={hub.bridgeInfo}
            messages={hub.messages}
            artifacts={hub.artifacts}
            memories={hub.memories}
            tasks={hub.tasks}
            ledgerTasks={hub.ledgerTasks}
            botSuggestions={hub.botSuggestions}
            suggestionBusyId={suggestionBusyId}
            skills={hub.skills}
            openTabs={openTabs}
            activeTabId={activeTabId}
            requestedSubTab={requestedSubTab}
            worktreeTick={hub.worktreeTick}
            directLoopback={hub.directLoopback}
            onOpenArtifact={handleOpenArtifact}
            onCloseTab={handleCloseTab}
            onSelectTab={setActiveTabId}
            onAddMemory={async (scope, content) => {
              await api.addMemory(scope, content, hub.activeId);
            }}
            onDeleteMemory={async (id) => {
              await api.deleteMemory(id);
            }}
            onAddLedgerTask={handleAddLedgerTask}
            onResumeLedgerTask={handleResumeLedgerTask}
            onSnoozeLedgerTask={handleSnoozeLedgerTask}
            onToggleLedgerDone={handleToggleLedgerDone}
            onDeleteLedgerTask={handleDeleteLedgerTask}
            onExtractLedgerTasks={handleExtractLedgerTasks}
            onAcceptSuggestion={handleAcceptSuggestion}
            onDismissSuggestion={handleDismissSuggestion}
            onDeleteSuggestion={handleDeleteSuggestion}
            onOpenBots={() => setBotsOpen(true)}
            onSaveBoard={async (board) => {
              await api.patchConversation(hub.activeId, { board });
              hub.showToast("已更新群公告白板，所有 AI 下一轮自动同步");
            }}
            onToggleMute={(agentId, muted) => {
              const cur = hub.activeConversation?.mutedAgents ?? [];
              const next = muted
                ? Array.from(new Set([...cur, agentId]))
                : cur.filter((id) => id !== agentId);
              const name = hub.agents.find((a) => a.id === agentId)?.name ?? agentId;
              void api
                .patchConversation(hub.activeId, { mutedAgents: next })
                .then(() =>
                  hub.showToast(
                    muted
                      ? `已禁言 ${name}（旁听不发言，随时可解除或 @点名）`
                      : `已解除 ${name} 禁言`
                  )
                )
                .catch((e) => hub.showToast(e instanceof Error ? e.message : "操作失败"));
            }}
            onOpenDm={(agentId) => {
              void api
                .ensureDm(agentId)
                .then((res) => hub.selectConversation(res.conversation.id))
                .catch((e) => hub.showToast(e instanceof Error ? e.message : "打开私聊失败"));
            }}
            onSelectSkill={(s) => {
              setActiveSkill(s);
              hub.showToast(`已选中技能 /${s.name}，直接输入需求发送即可`);
            }}
            onRefreshProjects={() => void hub.refreshProjects()}
            onSendErrorToCaptain={(prompt) => void handleStartCaptain(prompt)}
            onToast={hub.showToast}
          />
          </Suspense>
          )}
        </div>
      </div>

      {botsOpen && (
      <Suspense fallback={null}>
        <BotsModal
          open={botsOpen}
          onClose={() => setBotsOpen(false)}
          conversations={hub.conversations}
          projects={hub.projects}
          defaultWorkDir={hub.settings?.defaultWorkDir ?? "D:\\work\\openclaw-hub\\workspace"}
          activeConversationId={hub.activeId}
          directLoopback={hub.directLoopback}
          botSuggestions={hub.botSuggestions}
          suggestionBusyId={suggestionBusyId}
          onAcceptSuggestion={handleAcceptSuggestion}
          onDismissSuggestion={handleDismissSuggestion}
          onDeleteSuggestion={handleDeleteSuggestion}
          onToast={hub.showToast}
        />
      </Suspense>
      )}

      {settingsOpen && (
      <Suspense fallback={null}>
      <SettingsModal
        open={settingsOpen}
        initialSection={settingsSection}
        onClose={() => setSettingsOpen(false)}
        settings={hub.settings}
        networkInfo={hub.networkInfo}
        bridgeInfo={hub.bridgeInfo}
        autostart={hub.autostart}
        onToggleAutostart={handleToggleAutostart}
        agents={hub.agents}
        modelsByAgent={hub.modelsByAgent}
        memories={hub.memories}
        skills={hub.skills}
        activeConversationId={hub.activeId}
        egressIp={hub.egressIp}
        checkingIp={checkingIp}
        onCheckIp={() => void handleCheckIp()}
        onTogglePower={(id, p) => void handleTogglePower(id, p)}
        onChangeCapability={(id, cap) => void handleChangeCap(id, cap)}
        onChangeModel={(id, m, ef) => void handleChangeModel(id, m, ef)}
        onChangeRole={(id, r) => void handleChangeRole(id, r)}
        onToggleFavorite={(id, m) => void handleToggleFavorite(id, m)}
        onLoadModels={(id, r) => hub.loadModelsForAgent(id, r)}
        onAddMemory={async (scope, content) => {
          await api.addMemory(scope, content, scope === "conversation" ? hub.activeId : undefined);
        }}
        onDeleteMemory={async (id) => {
          await api.deleteMemory(id);
        }}
        onRefreshSettings={hub.refreshSettings}
        onToast={hub.showToast}
      />
      </Suspense>
      )}

      {hub.toast && (
        <div
          className="fixed top-14 left-1/2 z-[65] flex max-w-[min(92vw,520px)] -translate-x-1/2 items-center gap-3 rounded-2xl border px-4 py-2.5 text-xs font-medium shadow-xl backdrop-blur-md"
          style={{
            background: "var(--hub-surface)",
            borderColor: "var(--hub-accent)",
            borderLeftWidth: "4px",
            color: "var(--hub-text)",
          }}
        >
          <span className="min-w-0 flex-1 leading-relaxed">{hub.toast.text}</span>
          <button
            type="button"
            onClick={hub.dismissToast}
            className="shrink-0 rounded-lg px-2 py-0.5 text-[11px] font-semibold transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={{ color: "var(--hub-text-muted)" }}
            title="关闭公告"
          >
            ✕
          </button>
        </div>
      )}
    </div>
  );
}
