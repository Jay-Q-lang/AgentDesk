import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentCapability,
  AgentId,
  AgentPowerState,
  Artifact,
  DomesticAgentId,
  Message,
} from "../../server/types";
import { api, type LocalSkill } from "./api/client";
import { AuthGate } from "./components/AuthGate";
import { Composer, type PendingUploadItem, type UploadingFile } from "./components/chat/Composer";
import { PowerPopover } from "./components/PowerPopover";
import { ProjectRulesModal } from "./components/ProjectRulesModal";
import type { SettingsSection } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { TopBar } from "./components/TopBar";
import type { WorkspaceSubTab } from "./components/workspace/RightWorkspace";
import { useHub } from "./hooks/useHub";

const ChatArea = lazy(() => import("./components/chat/ChatArea").then((m) => ({ default: m.ChatArea })));
const RightWorkspace = lazy(() =>
  import("./components/workspace/RightWorkspace").then((m) => ({ default: m.RightWorkspace }))
);
const SettingsModal = lazy(() =>
  import("./components/SettingsModal").then((m) => ({ default: m.SettingsModal }))
);

const MAX_UPLOAD_RAW_BYTES = 13 * 1024 * 1024; // ~17.3MB base64 JSON, cleanly under 18MB server cap

function isMobileViewport(): boolean {
  return typeof window !== "undefined" && window.innerWidth < 768;
}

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
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("agents");
  const [rulesModal, setRulesModal] = useState<{ workDir: string; projectName?: string } | null>(null);
  const [requestedSubTab, setRequestedSubTab] = useState<{
    tab: WorkspaceSubTab;
    seq: number;
    worktreeId?: string;
  } | null>(null);
  const [checkingIp, setCheckingIp] = useState(false);
  const [raceBusyId, setRaceBusyId] = useState<string | null>(null);

  const [quoteMessage, setQuoteMessage] = useState<Message | null>(null);
  const [pendingUploads, setPendingUploads] = useState<PendingUploadItem[]>([]);
  const [uploadingFiles, setUploadingFiles] = useState<UploadingFile[]>([]);
  const [wakingProvider, setWakingProvider] = useState<AgentId | null>(null);
  const [activeSkill, setActiveSkill] = useState<LocalSkill | null>(null);
  const [uploadTriggerSeq, setUploadTriggerSeq] = useState(0);
  const [dragActive, setDragActive] = useState(false);

  const activeConvRef = useRef(hub.activeId);
  activeConvRef.current = hub.activeId;
  const submitInFlightRef = useRef(false);
  const busyMsgActionRef = useRef<Set<string>>(new Set());

  const [openTabs, setOpenTabs] = useState<Artifact[]>([]);
  const [activeTabId, setActiveTabId] = useState<string>("summary");

  useEffect(() => {
    setOpenTabs([]);
    setActiveTabId("summary");
    setQuoteMessage(null);
    setPendingUploads([]);
  }, [hub.activeId]);

  const runningAssistantMessages = useMemo(
    () => hub.messages.filter((m) => m.role === "assistant" && (m.status === "running" || m.status === "queued")),
    [hub.messages]
  );
  const hasRunningMessage = runningAssistantMessages.length > 0;

  const activeProject = useMemo(() => {
    if (!hub.activeConversation) return null;
    return (
      hub.projects.find((p) => p.id === hub.activeConversation?.projectId) ??
      hub.projects.find(
        (p) =>
          hub.activeConversation?.workDir &&
          p.workDir.toLowerCase() === hub.activeConversation.workDir.toLowerCase()
      ) ??
      null
    );
  }, [hub.projects, hub.activeConversation]);

  const primaryWorkerId: DomesticAgentId = hub.activeConversation?.primaryWorker ?? "doubao";
  const activeWorkDir = hub.activeConversation?.workDir || hub.settings?.defaultWorkDir || "";

  const primaryWorkerIdRef = useRef(primaryWorkerId);
  primaryWorkerIdRef.current = primaryWorkerId;
  const activeWorkDirRef = useRef(activeWorkDir);
  activeWorkDirRef.current = activeWorkDir;
  const agentsRef = useRef(hub.agents);
  agentsRef.current = hub.agents;
  const directLoopbackRef = useRef(hub.directLoopback);
  directLoopbackRef.current = hub.directLoopback;

  const ensureActiveConversationId = useCallback(async (): Promise<string> => {
    if (activeConvRef.current) return activeConvRef.current;
    const res = await api.createConversation({ title: "新任务" });
    await hub.selectConversation(res.conversation.id);
    return res.conversation.id;
  }, [hub.selectConversation]);

  const handleOpenArtifact = useCallback((art: Artifact) => {
    setOpenTabs((prev) => (prev.some((t) => t.id === art.id) ? prev : [...prev, art]));
    setActiveTabId(art.id);
    setRightOpen(true);
  }, []);

  const openWorkspaceTab = useCallback((tab: WorkspaceSubTab, worktreeId?: string) => {
    setRightOpen(true);
    setActiveTabId("summary");
    setRequestedSubTab({ tab, seq: Date.now(), worktreeId });
  }, []);

  const handleSendToPrimaryWorker = useCallback(
    (prompt: string) => {
      if (submitInFlightRef.current) return;
      submitInFlightRef.current = true;
      void (async () => {
        try {
          const convId = await ensureActiveConversationId();
          await api.sendMessage(convId, {
            text: prompt,
            targetAgentId: primaryWorkerIdRef.current,
            sourceChannel: isMobileViewport() ? "mobile" : "web",
          });
        } catch (err) {
          hub.showToast(err instanceof Error ? err.message : "发送指令失败", { tone: "error" });
        } finally {
          submitInFlightRef.current = false;
        }
      })();
    },
    [ensureActiveConversationId, hub.showToast]
  );

  const handleFixVerifyGate = useCallback(
    (msg: Message) => {
      const gate = msg.verifyGate;
      if (!gate) return;
      const prompt = `自动验证门禁未通过，请直接定位并修复后确保门禁通过：\n- 命令：\`${gate.command}\`\n- 退出码：${gate.exitCode ?? "非零"}\n- 输出日志：\n\`\`\`\n${(gate.output || "（无输出）").slice(-2500)}\n\`\`\``;
      handleSendToPrimaryWorker(prompt);
    },
    [handleSendToPrimaryWorker]
  );

  const handleRetryMessage = useCallback(
    (msg: Message) => {
      const key = `retry:${msg.id}`;
      if (busyMsgActionRef.current.has(key)) return;
      busyMsgActionRef.current.add(key);
      void api
        .retryMessage(msg.id)
        .then(() => hub.showToast("正在重试本轮回复"))
        .catch((e) => hub.showToast(e instanceof Error ? e.message : "重试失败", { tone: "error" }))
        .finally(() => {
          busyMsgActionRef.current.delete(key);
        });
    },
    [hub.showToast]
  );

  const handleHandoffMessage = useCallback(
    (msg: Message, target: DomesticAgentId) => {
      const key = `handoff:${msg.id}:${target}`;
      if (busyMsgActionRef.current.has(key)) return;
      busyMsgActionRef.current.add(key);
      void api
        .handoffMessage(msg.id, target)
        .then(() => hub.showToast(`⚡ 已交给 ${target === "doubao" ? "豆包" : "WorkBuddy"} 落地执行`))
        .catch((e) => hub.showToast(e instanceof Error ? e.message : "交棒失败", { tone: "error" }))
        .finally(() => {
          busyMsgActionRef.current.delete(key);
        });
    },
    [hub.showToast]
  );

  const handleRememberRule = useCallback(
    (msg: Message) => {
      const workDir = activeWorkDirRef.current;
      if (!workDir) return;
      const snippet = msg.content.replace(/\s+/g, " ").trim().slice(0, 220);
      void api
        .appendProjectMemory(workDir, snippet)
        .then(() => hub.showToast("📝 已记为本项目规则（PROJECT_MEMORY.md）"))
        .catch((e) => hub.showToast(e instanceof Error ? e.message : "保存项目规则失败", { tone: "error" }));
    },
    [hub.showToast]
  );

  const handleStopMessage = useCallback((msgId: string) => {
    void api.stopMessage(msgId);
  }, []);

  const handleOpenPower = useCallback(() => setPowerOpen(true), []);

  const handleMergeRaceWinner = useCallback(
    async (raceId: string, agentId?: DomesticAgentId) => {
      setRaceBusyId(raceId);
      try {
        const res = await api.mergeRaceWinner(raceId, agentId);
        if (res.ok) {
          const who = agentsRef.current.find((a) => a.id === (agentId ?? res.race.mergedAgentId))?.name ?? "赢家";
          hub.showToast(`🏆 已将 ${who} 方案合并进主干${res.commitHash ? ` (${res.commitHash})` : ""}，败者沙箱已自动清理`);
        } else {
          hub.showToast(res.error || "合并失败，沙箱已完整保留", { tone: "error" });
        }
      } catch (err) {
        hub.showToast(err instanceof Error ? err.message : "合并赢家失败", { tone: "error" });
      } finally {
        setRaceBusyId(null);
      }
    },
    [hub.showToast]
  );

  const handleDiscardRace = useCallback(
    async (raceId: string) => {
      setRaceBusyId(raceId);
      try {
        await api.discardHorseRace(raceId);
        hub.showToast("已丢弃本次赛马的全部沙箱分支，主干未受任何影响");
      } catch (err) {
        hub.showToast(err instanceof Error ? err.message : "丢弃赛马沙箱失败", { tone: "error" });
      } finally {
        setRaceBusyId(null);
      }
    },
    [hub.showToast]
  );

  const handleStopRace = useCallback(
    (raceId: string) => {
      void api
        .stopHorseRace(raceId)
        .then(() => hub.showToast("已请求停止本次双人赛马"))
        .catch((e) => hub.showToast(e instanceof Error ? e.message : "停止失败", { tone: "error" }));
    },
    [hub.showToast]
  );

  const handleOpenReviewTab = useCallback(
    (worktreeId?: string) => openWorkspaceTab("review", worktreeId),
    [openWorkspaceTab]
  );

  const handleTriggerUpload = useCallback(() => setUploadTriggerSeq((n) => n + 1), []);
  const handleOpenFilesTab = useCallback(() => openWorkspaceTab("files"), [openWorkspaceTab]);

  const handlePickWorkDir = useCallback(() => {
    if (!directLoopbackRef.current) return;
    void api
      .pickFolder(activeWorkDirRef.current || undefined)
      .then(async (r) => {
        if (!r.path) return;
        const convId = await ensureActiveConversationId();
        await api.patchConversation(convId, { workDir: r.path });
        hub.showToast(`已切换工作目录：${r.path}`);
      })
      .catch((e) => hub.showToast(e instanceof Error ? e.message : "选择文件夹失败", { tone: "error" }));
  }, [ensureActiveConversationId, hub.showToast]);

  const handleWelcomePickWorkDir = useCallback(() => {
    if (directLoopbackRef.current) {
      handlePickWorkDir();
    } else {
      setMobileSidebarOpen(true);
      hub.showToast("可在左侧栏「项目」中绑定或切换项目目录");
    }
  }, [handlePickWorkDir, hub.showToast]);

  if (!hub.authChecked) {
    return (
      <div className="flex h-full w-full items-center justify-center text-xs" style={{ color: "var(--hub-text-muted)" }}>
        正在连接 AgentDesk…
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

  const handleCreateTask = async () => {
    try {
      const res = await api.createConversation({ title: "新任务" });
      await hub.selectConversation(res.conversation.id);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "创建任务失败");
    }
  };

  const handleChangePrimaryWorker = async (workerId: DomesticAgentId) => {
    try {
      const convId = await ensureActiveConversationId();
      const res = await api.patchConversation(convId, { primaryWorker: workerId });
      hub.upsertConversationLocal(res.conversation);
      const name = hub.agents.find((a) => a.id === workerId)?.name ?? workerId;
      hub.showToast(`本任务主力干将已切换为 ${name}`);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "切换主力干将失败");
    }
  };

  const handleSend = async (text: string, opts?: { targetAgentId?: AgentId; includeDiff?: boolean }) => {
    if (submitInFlightRef.current) throw new Error("SUBMIT_IN_FLIGHT");
    submitInFlightRef.current = true;
    try {
      const convId = await ensureActiveConversationId();
      await api.sendMessage(convId, {
        text,
        targetAgentId: opts?.targetAgentId,
        includeDiff: opts?.includeDiff,
        quoteMessageId: quoteMessage?.id ?? null,
        attachmentIds: pendingUploads.map((u) => u.artifact.id),
        skillPrompt: activeSkill
          ? `使用技能「${activeSkill.name}」（说明：${activeSkill.description}，文件：${activeSkill.path}）`
          : undefined,
        sourceChannel: isMobileViewport() ? "mobile" : "web",
      });
      setQuoteMessage(null);
      setPendingUploads([]);
      setActiveSkill(null);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "发送失败", { tone: "error" });
      throw err;
    } finally {
      submitInFlightRef.current = false;
    }
  };

  const handleSteer = async (text: string) => {
    if (submitInFlightRef.current) throw new Error("SUBMIT_IN_FLIGHT");
    submitInFlightRef.current = true;
    try {
      const convId = await ensureActiveConversationId();
      await api.steerConversation(convId, {
        text,
        attachmentIds: pendingUploads.map((u) => u.artifact.id),
        sourceChannel: isMobileViewport() ? "mobile" : "web",
      });
      setQuoteMessage(null);
      setPendingUploads([]);
      setActiveSkill(null);
      hub.showToast("⚡ 已插话微调，保留已有改动并按最新要求继续执行");
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "插话微调失败", { tone: "error" });
      throw err;
    } finally {
      submitInFlightRef.current = false;
    }
  };

  const handleStopRunning = () => {
    for (const m of runningAssistantMessages) {
      void api.stopMessage(m.id);
    }
  };

  const handleStartRace = async (goal: string) => {
    if (submitInFlightRef.current) throw new Error("SUBMIT_IN_FLIGHT");
    submitInFlightRef.current = true;
    try {
      const convId = await ensureActiveConversationId();
      await api.startHorseRace(convId, {
        goal,
        attachmentIds: pendingUploads.map((u) => u.artifact.id),
      });
      setPendingUploads([]);
      setQuoteMessage(null);
      hub.showToast("🏁 已发枪！豆包与 WorkBuddy 正在双沙箱并发赛马，完成后自动实测评分");
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "发起双人赛马失败", { tone: "error" });
      throw err;
    } finally {
      submitInFlightRef.current = false;
    }
  };

  const handleUploadFile = async (file: File) => {
    if (file.size > MAX_UPLOAD_RAW_BYTES) {
      hub.showToast(`文件「${file.name}」超过 13MB 上传上限，请压缩或拆分后重试`, { tone: "error" });
      return;
    }
    const targetConvId = await ensureActiveConversationId();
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
        setPendingUploads((prev) => [...prev, { artifact: res.artifact, parseMeta: res.parseMeta }]);
      }
      if (res.parseMeta?.parsed && res.parseMeta.chars > 0) {
        const charsLabel =
          res.parseMeta.chars >= 1000
            ? `${(res.parseMeta.chars / 1000).toFixed(1)}k 字`
            : `${res.parseMeta.chars} 字`;
        hub.showToast(`已添加附件：${file.name}（本地零额度已解析 ${charsLabel}）`);
      } else {
        hub.showToast(`已添加附件：${file.name}`);
      }
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "上传失败", { tone: "error" });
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
        hub.showToast(res.error || `唤醒 ${name} 失败`, { tone: "error" });
      }
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "唤醒网页失败", { tone: "error" });
    } finally {
      setWakingProvider(null);
    }
  };

  const handleCloseTab = (artId: string) => {
    const next = openTabs.filter((t) => t.id !== artId);
    setOpenTabs(next);
    if (activeTabId === artId) {
      setActiveTabId(next[next.length - 1]?.id ?? "summary");
    }
  };

  const handleExecuteCommand = async (cmdId: string, argText: string) => {
    if (cmdId === "cmd:files") {
      openWorkspaceTab("files");
    } else if (cmdId === "cmd:review") {
      openWorkspaceTab("review");
    } else if (cmdId === "cmd:terminal") {
      openWorkspaceTab("terminal");
    } else if (cmdId === "cmd:power") {
      setPowerOpen(true);
    } else if (cmdId === "cmd:ip") {
      await handleCheckIp();
    } else if (cmdId === "cmd:rule") {
      if (!activeWorkDir) return;
      if (!argText) {
        setRulesModal({ workDir: activeWorkDir, projectName: activeProject?.name });
        return;
      }
      try {
        await api.appendProjectMemory(activeWorkDir, argText);
        hub.showToast("📝 已追加到本项目规则（PROJECT_MEMORY.md）");
      } catch (err) {
        hub.showToast(err instanceof Error ? err.message : "保存项目规则失败");
      }
    }
  };

  const handleToggleAutostart = async (enabled: boolean) => {
    try {
      const st = await api.setAutostart(enabled);
      hub.setAutostart(st);
      hub.showToast(enabled ? "已开启开机后台静默启动" : "已关闭开机自启");
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "设置开机自启失败");
    }
  };

  const handleToggleTheme = async (theme: "light" | "dark") => {
    try {
      await api.patchSettings({ theme });
      await hub.refreshSettings();
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "切换深浅主题失败");
    }
  };

  return (
    <div className="hub-app-bg flex h-full w-full overflow-hidden" style={{ color: "var(--hub-text)" }}>
      <Sidebar
        conversations={hub.conversations}
        projects={hub.projects}
        activeId={hub.activeId}
        hasTailscale={Boolean(hub.networkInfo?.tailscaleUrls.length)}
        directLoopback={hub.directLoopback}
        theme={hub.settings?.theme ?? "light"}
        onToggleTheme={(t) => void handleToggleTheme(t)}
        onSelect={(id) => void hub.selectConversation(id)}
        onCreate={() => void handleCreateTask()}
        onCreateInProject={(projectId) => {
          void api
            .createConversation({ projectId })
            .then((res) => hub.selectConversation(res.conversation.id))
            .catch((e) => hub.showToast(e instanceof Error ? e.message : "在项目中新建任务失败"));
        }}
        onAddProject={async (input) => {
          try {
            const res = await api.createProject({ ...input, openConversation: true });
            await hub.refreshProjects();
            if (res.conversation) {
              await hub.selectConversation(res.conversation.id);
            }
            hub.showToast(`已添加项目「${res.project.name}」`);
          } catch (e) {
            hub.showToast(e instanceof Error ? e.message : "添加项目失败");
            throw e;
          }
        }}
        onOpenProjectRules={(workDir, projectName) => setRulesModal({ workDir, projectName })}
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
              hub.showToast("已移除项目（历史会话保留在临时会话中）");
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
        onDelete={(id) => void api.deleteConversation(id)}
        onOpenSettings={() => {
          setSettingsSection("agents");
          setSettingsOpen(true);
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
          powerOpen={powerOpen}
          leftOpen={leftOpen}
          rightOpen={rightOpen}
          onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
          onToggleLeft={() => setLeftOpen((v) => !v)}
          onTogglePower={() => setPowerOpen((v) => !v)}
          onToggleRight={() => setRightOpen((v) => !v)}
          onRename={(title) => {
            if (!hub.activeId) return;
            void api.patchConversation(hub.activeId, { title });
          }}
          onChangeWorkDir={(workDir) => {
            if (!hub.activeId) return;
            void api
              .patchConversation(hub.activeId, { workDir })
              .then(() => hub.showToast(`已切换工作目录：${workDir}`))
              .catch((e) => hub.showToast(e instanceof Error ? e.message : "切换目录失败"));
          }}
          onPickWorkDir={hub.directLoopback ? handlePickWorkDir : undefined}
          onChangePrimaryWorker={(w) => void handleChangePrimaryWorker(w)}
          onChangeModel={(id, m, ef) => void handleChangeModel(id, m, ef)}
          onLoadModels={(id, r) => hub.loadModelsForAgent(id, r)}
          onToggleFavorite={(id, m) => void handleToggleFavorite(id, m)}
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
                    ? "🛡️ 已开启出口 IP 防呆护栏：未核验或红灯 IP 将自动拦截国外外脑通电"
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
          {/* Center Execution Stream + Composer (with drag-and-drop file upload) */}
          <div
            className="relative flex min-w-0 flex-1 flex-col"
            onDragOver={(e) => {
              if (e.dataTransfer?.types?.includes("Files")) {
                e.preventDefault();
                setDragActive(true);
              }
            }}
            onDragLeave={(e) => {
              if (e.currentTarget === e.target) setDragActive(false);
            }}
            onDrop={(e) => {
              e.preventDefault();
              setDragActive(false);
              const files = Array.from(e.dataTransfer?.files ?? []);
              for (const f of files) void handleUploadFile(f);
            }}
          >
            {dragActive && (
              <div
                className="pointer-events-none absolute inset-3 z-30 flex items-center justify-center rounded-2xl border-2 border-dashed text-sm font-semibold backdrop-blur-[2px]"
                style={{
                  borderColor: "var(--hub-accent)",
                  background: "var(--hub-accent-soft)",
                  color: "var(--hub-accent)",
                }}
              >
                松开上传附件（Office / PDF 自动零额度本地解析）
              </div>
            )}

            <Suspense
              fallback={
                <div className="flex flex-1 items-center justify-center text-xs" style={{ color: "var(--hub-text-muted)" }}>
                  正在加载工作台…
                </div>
              }
            >
              <ChatArea
                conversation={hub.activeConversation}
                messages={hub.messages}
                races={hub.races}
                raceBusyId={raceBusyId}
                artifacts={hub.artifacts}
                agents={hub.agents}
                bridgeConnected={Boolean(hub.bridgeInfo?.connected)}
                onQuote={setQuoteMessage}
                onRetry={handleRetryMessage}
                onHandoff={handleHandoffMessage}
                onRememberRule={handleRememberRule}
                onFixVerifyGate={handleFixVerifyGate}
                onStop={handleStopMessage}
                onPreviewArtifact={handleOpenArtifact}
                onOpenPower={handleOpenPower}
                onMergeRaceWinner={handleMergeRaceWinner}
                onDiscardRace={handleDiscardRace}
                onStopRace={handleStopRace}
                onOpenReview={handleOpenReviewTab}
                onPickWorkDir={handleWelcomePickWorkDir}
                onTriggerUpload={handleTriggerUpload}
                onOpenWorkspace={handleOpenFilesTab}
              />
            </Suspense>

            <Composer
              conversationId={hub.activeId}
              agents={hub.agents}
              bridgeInfo={hub.bridgeInfo}
              skills={hub.skills}
              primaryWorkerId={primaryWorkerId}
              sendShortcut={hub.settings?.sendShortcut ?? "enter"}
              hasRunningMessage={hasRunningMessage}
              quoteMessage={quoteMessage}
              onClearQuote={() => setQuoteMessage(null)}
              pendingUploads={pendingUploads}
              uploadingFiles={uploadingFiles}
              onUploadFile={(f) => void handleUploadFile(f)}
              onRemoveUpload={(id) => setPendingUploads((prev) => prev.filter((u) => u.artifact.id !== id))}
              onPreviewArtifact={handleOpenArtifact}
              activeSkill={activeSkill}
              onSelectSkill={setActiveSkill}
              onSend={handleSend}
              onSteer={handleSteer}
              onStopRunning={handleStopRunning}
              onStartRace={handleStartRace}
              onExecuteCommand={(id, arg) => void handleExecuteCommand(id, arg)}
              onOpenPower={() => setPowerOpen(true)}
              uploadTriggerSeq={uploadTriggerSeq}
            />
          </div>

          {rightOpen && (
            <Suspense fallback={null}>
              <RightWorkspace
                open={rightOpen}
                onClose={() => setRightOpen(false)}
                conversation={hub.activeConversation}
                conversationId={hub.activeId}
                project={activeProject}
                agents={hub.agents}
                artifacts={hub.artifacts}
                openTabs={openTabs}
                activeTabId={activeTabId}
                requestedSubTab={requestedSubTab}
                worktreeTick={hub.worktreeTick}
                terminalSnapshot={hub.activeTerminal}
                directLoopback={hub.directLoopback}
                onOpenArtifact={handleOpenArtifact}
                onCloseTab={handleCloseTab}
                onSelectTab={setActiveTabId}
                onOpenProjectRules={() => {
                  if (activeWorkDir) {
                    setRulesModal({ workDir: activeWorkDir, projectName: activeProject?.name });
                  }
                }}
                onSyncTerminalSnapshot={hub.syncTerminalSnapshot}
                onClearTerminalOutput={() => {
                  if (hub.activeId) hub.clearTerminalOutput(hub.activeId);
                }}
                onSendToPrimaryWorker={handleSendToPrimaryWorker}
                onRefreshProjects={() => void hub.refreshProjects()}
                onToast={hub.showToast}
              />
            </Suspense>
          )}
        </div>
      </div>

      {/* Unified Project Rules Modal (PROJECT_MEMORY.md) */}
      {rulesModal && (
        <ProjectRulesModal
          open={Boolean(rulesModal)}
          workDir={rulesModal.workDir}
          projectName={rulesModal.projectName}
          refreshTick={hub.projectMemoryTick}
          onClose={() => setRulesModal(null)}
          onToast={hub.showToast}
        />
      )}

      {/* 5-Tab Settings Modal */}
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
            skills={hub.skills}
            activeWorkDir={activeWorkDir}
            egressIp={hub.egressIp}
            checkingIp={checkingIp}
            onCheckIp={() => void handleCheckIp()}
            onTogglePower={(id, p) => void handleTogglePower(id, p)}
            onChangeCapability={(id, cap) => void handleChangeCap(id, cap)}
            onChangeModel={(id, m, ef) => void handleChangeModel(id, m, ef)}
            onToggleFavorite={(id, m) => void handleToggleFavorite(id, m)}
            onLoadModels={(id, r) => hub.loadModelsForAgent(id, r)}
            onRefreshSettings={hub.refreshSettings}
            onToast={hub.showToast}
          />
        </Suspense>
      )}

      {hub.toast && (
        <div
          role={hub.toast.tone === "error" ? "alert" : "status"}
          className="hub-glass-popover fixed top-14 left-1/2 z-[65] flex max-w-[min(92vw,520px)] -translate-x-1/2 items-center gap-3 rounded-2xl px-4 py-2.5 text-xs font-medium"
          style={{
            borderLeftWidth: "3px",
            borderLeftColor: hub.toast.tone === "error" ? "var(--hub-danger)" : "var(--hub-accent)",
            color: "var(--hub-text)",
          }}
        >
          <span
            className="h-2 w-2 shrink-0 rounded-full"
            style={{ background: hub.toast.tone === "error" ? "var(--hub-danger)" : "var(--hub-accent)" }}
          />
          <span className="min-w-0 flex-1 leading-relaxed">{hub.toast.text}</span>
          <button
            type="button"
            onClick={hub.dismissToast}
            className="shrink-0 rounded-lg px-2 py-0.5 text-[11px] font-semibold transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={{ color: "var(--hub-text-muted)" }}
            title="关闭提示"
          >
            ✕
          </button>
        </div>
      )}
    </div>
  );
}
