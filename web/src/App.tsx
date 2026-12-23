import { useEffect, useState } from "react";
import type { AgentCapability, AgentId, AgentPowerState, Artifact, Message, ModeratorConfig } from "../../server/types";
import { api, type LocalSkill } from "./api/client";
import { AuthGate } from "./components/AuthGate";
import { ChatArea } from "./components/chat/ChatArea";
import { Composer } from "./components/chat/Composer";
import { PowerPopover } from "./components/PowerPopover";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { TopBar } from "./components/TopBar";
import { RightWorkspace } from "./components/workspace/RightWorkspace";
import { useHub } from "./hooks/useHub";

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
  const [powerOpen, setPowerOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(() => (typeof window !== "undefined" ? window.innerWidth >= 1024 : true));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [checkingIp, setCheckingIp] = useState(false);

  const [quoteMessage, setQuoteMessage] = useState<Message | null>(null);
  const [pendingUploads, setPendingUploads] = useState<Artifact[]>([]);
  const [activeSkill, setActiveSkill] = useState<LocalSkill | null>(null);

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
      setOpenTabs([]);
      setActiveTabId("summary");
      setQuoteMessage(null);
      setPendingUploads([]);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "创建话题失败");
    }
  };

  const handleBranch = async (sourceId: string, anchorMsgId?: string) => {
    try {
      const res = await api.branchConversation(sourceId, anchorMsgId);
      await hub.selectConversation(res.conversation.id);
      setOpenTabs([]);
      setActiveTabId("summary");
      hub.showToast(`已基于原记忆开启新枝「${res.conversation.title}」`);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "开新枝失败");
    }
  };

  const handleSplitHall = async (fromMessageId?: string, title?: string) => {
    try {
      const res = await api.splitHall(fromMessageId, title);
      await hub.selectConversation(res.conversation.id);
      setOpenTabs([]);
      setActiveTabId("summary");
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
        skillPrompt: activeSkill ? `使用技能「${activeSkill.name}」（说明：${activeSkill.description}，文件：${activeSkill.path}）` : undefined,
        sourceChannel: isMobile ? "mobile" : "web",
      });
      setQuoteMessage(null);
      setPendingUploads([]);
      setActiveSkill(null);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "发送失败");
    }
  };

  const handleInterject = async (text: string, mode: "gentle" | "force") => {
    try {
      await api.interjectModerator(hub.activeId, text, mode);
      hub.showToast(mode === "force" ? "已打断当前发言并按新方向继续" : "已插话，当前 AI 说完立即切入");
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "插话失败");
    }
  };

  const handleUploadFile = async (file: File) => {
    try {
      const b64 = await readFileAsBase64(file);
      const res = await api.uploadFile(hub.activeId, file.name, b64);
      setPendingUploads((prev) => [...prev, res.artifact]);
      hub.showToast(`已添加附件：${file.name}`);
    } catch (err) {
      hub.showToast(err instanceof Error ? err.message : "上传失败");
    }
  };

  const handleOpenArtifact = (art: Artifact) => {
    setOpenTabs((prev) => (prev.some((t) => t.id === art.id) ? prev : [...prev, art]));
    setActiveTabId(art.id);
    setRightOpen(true);
  };

  const handleCloseTab = (artId: string) => {
    setOpenTabs((prev) => {
      const next = prev.filter((t) => t.id !== artId);
      if (activeTabId === artId) {
        setActiveTabId(next[next.length - 1]?.id ?? "summary");
      }
      return next;
    });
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
    } else if (cmdId === "cmd:moderator") {
      const online = hub.agents.filter((a) => !a.locked && a.power === "on");
      if (online.length === 0) {
        hub.showToast("请先在右上角电源启动至少一位 AI");
        setPowerOpen(true);
        return;
      }
      const cfg: ModeratorConfig = {
        enabled: true,
        facilitator: online[0].id,
        participants: online.map((a) => a.id),
        maxRounds: 5,
        allowWrite: false,
      };
      try {
        await api.startModerator(hub.activeId, cfg, argText || undefined);
        hub.showToast("已开启主理人自主讨论模式");
      } catch (err) {
        hub.showToast(err instanceof Error ? err.message : "启动主理人失败");
      }
    }
  };

  return (
    <div className="flex h-full w-full overflow-hidden" style={{ background: "var(--hub-bg)", color: "var(--hub-text)" }}>
      <Sidebar
        conversations={hub.conversations}
        activeId={hub.activeId}
        agents={hub.agents}
        hasTailscale={Boolean(hub.networkInfo?.tailscaleUrls.length)}
        onSelect={(id) => {
          void hub.selectConversation(id);
          setOpenTabs([]);
          setActiveTabId("summary");
          setQuoteMessage(null);
          setPendingUploads([]);
        }}
        onCreate={() => void handleCreateTopic()}
        onPin={(id, pinned) => void api.patchConversation(id, { isPinned: pinned })}
        onBranch={(id) => void handleBranch(id)}
        onDelete={(id) => void api.deleteConversation(id)}
        onOpenSettings={() => setSettingsOpen(true)}
        mobileOpen={mobileSidebarOpen}
        onCloseMobile={() => setMobileSidebarOpen(false)}
      />

      <div className="relative flex min-w-0 flex-1 flex-col">
        <TopBar
          conversation={hub.activeConversation}
          agents={hub.agents}
          moderatorStatus={hub.moderatorStatus}
          powerOpen={powerOpen}
          rightOpen={rightOpen}
          onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
          onTogglePower={() => setPowerOpen((v) => !v)}
          onToggleRight={() => setRightOpen((v) => !v)}
          onRename={(title) => void api.patchConversation(hub.activeId, { title })}
          onChangeWorkDir={(workDir) => void api.patchConversation(hub.activeId, { workDir })}
          onBranch={() => void handleBranch(hub.activeId)}
          onStartModerator={(cfg, topic) => {
            void api
              .startModerator(hub.activeId, cfg, topic)
              .then(() => hub.showToast("主理人模式已启动，可随时插话"))
              .catch((e) => hub.showToast(e instanceof Error ? e.message : "启动失败"));
          }}
          onStopModerator={() => void api.stopModerator(hub.activeId)}
        />

        <PowerPopover
          open={powerOpen}
          onClose={() => setPowerOpen(false)}
          agents={hub.agents}
          modelsByAgent={hub.modelsByAgent}
          egressIp={hub.egressIp}
          checkingIp={checkingIp}
          onCheckIp={() => void handleCheckIp()}
          onTogglePower={(id, p) => void handleTogglePower(id, p)}
          onChangeCapability={(id, cap) => void handleChangeCap(id, cap)}
          onChangeModel={(id, m, ef) => void handleChangeModel(id, m, ef)}
          onLoadModels={(id, r) => void hub.loadModelsForAgent(id, r)}
        />

        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="flex min-w-0 flex-1 flex-col">
            <ChatArea
              conversation={hub.activeConversation}
              messages={hub.messages}
              artifacts={hub.artifacts}
              agents={hub.agents}
              onQuote={setQuoteMessage}
              onPeerReview={(msg) => {
                void api
                  .peerReview(hub.activeId, msg.id)
                  .then(() => hub.showToast("已发起互评"))
                  .catch((e) => hub.showToast(e instanceof Error ? e.message : "互评失败"));
              }}
              onSplitFromHere={(msg) => void handleSplitHall(msg.id)}
              onBranchFromHere={(msg) => void handleBranch(hub.activeId, msg.id)}
              onStop={(msgId) => void api.stopMessage(msgId)}
              onPreviewArtifact={handleOpenArtifact}
              onOpenPower={() => setPowerOpen(true)}
              onJumpToConversation={(id) => void hub.selectConversation(id)}
            />

            <Composer
              agents={hub.agents}
              skills={hub.skills}
              quoteMessage={quoteMessage}
              onClearQuote={() => setQuoteMessage(null)}
              pendingUploads={pendingUploads}
              onUploadFile={(f) => void handleUploadFile(f)}
              onRemoveUpload={(id) => setPendingUploads((prev) => prev.filter((u) => u.id !== id))}
              activeSkill={activeSkill}
              onSelectSkill={setActiveSkill}
              moderatorStatus={hub.moderatorStatus}
              onSend={handleSend}
              onInterject={handleInterject}
              onStopModerator={() => void api.stopModerator(hub.activeId)}
              onExecuteCommand={(id, arg) => void handleExecuteCommand(id, arg)}
            />
          </div>

          <RightWorkspace
            open={rightOpen}
            onClose={() => setRightOpen(false)}
            conversationId={hub.activeId}
            artifacts={hub.artifacts}
            memories={hub.memories}
            tasks={hub.tasks}
            skills={hub.skills}
            openTabs={openTabs}
            activeTabId={activeTabId}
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
            onSelectSkill={(s) => {
              setActiveSkill(s);
              hub.showToast(`已选中技能 /${s.name}，直接输入需求发送即可`);
            }}
            onToast={hub.showToast}
          />
        </div>
      </div>

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={hub.settings}
        networkInfo={hub.networkInfo}
        agents={hub.agents}
        egressIp={hub.egressIp}
        checkingIp={checkingIp}
        onCheckIp={() => void handleCheckIp()}
        onTogglePower={(id, p) => void handleTogglePower(id, p)}
        onRefreshSettings={hub.refreshSettings}
        onToast={hub.showToast}
      />

      {hub.toast && (
        <div
          className="fixed bottom-20 left-1/2 z-50 -translate-x-1/2 rounded-full px-4 py-2 text-xs font-medium text-white shadow-lg"
          style={{ background: "rgba(24, 28, 36, 0.9)" }}
        >
          {hub.toast}
        </div>
      )}
    </div>
  );
}
