import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AgentConfig,
  AgentId,
  Artifact,
  Conversation,
  EgressIpInfo,
  HubEvent,
  Memory,
  Message,
  ModelListResult,
  ModeratorStatus,
  OrchestrationRun,
  TaskRun,
} from "../../../server/types";
import { api, type BridgeInfo, type HubSettings, type LocalSkill, type NetworkInfo } from "../api/client";

function sortConversations(list: Conversation[]): Conversation[] {
  return [...list].sort((a, b) => {
    if (a.isHall !== b.isHall) return a.isHall ? -1 : 1;
    if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export function useHub() {
  const [authChecked, setAuthChecked] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [directLoopback, setDirectLoopback] = useState(true);

  const [settings, setSettings] = useState<HubSettings | null>(null);
  const [networkInfo, setNetworkInfo] = useState<NetworkInfo | null>(null);
  const [bridgeInfo, setBridgeInfo] = useState<BridgeInfo | null>(null);
  const [egressIp, setEgressIp] = useState<EgressIpInfo | null>(null);
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [modelsByAgent, setModelsByAgent] = useState<Partial<Record<AgentId, ModelListResult>>>({});
  const [skills, setSkills] = useState<LocalSkill[]>([]);

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string>("hall");
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;

  const [messages, setMessages] = useState<Message[]>([]);
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [memories, setMemories] = useState<Memory[]>([]);
  const [tasks, setTasks] = useState<TaskRun[]>([]);
  const [orchestrations, setOrchestrations] = useState<OrchestrationRun[]>([]);
  const [moderatorStatus, setModeratorStatus] = useState<ModeratorStatus>({
    conversationId: "hall",
    running: false,
    round: 0,
    maxRounds: 5,
  });

  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  const loadConversation = useCallback(async (id: string) => {
    try {
      const detail = await api.getConversation(id);
      if (activeIdRef.current !== id) return;
      setMessages(detail.messages);
      setArtifacts(detail.artifacts);
      setMemories(detail.memories);
      setTasks(detail.tasks);
      setOrchestrations(detail.orchestrations ?? []);
      setModeratorStatus(detail.moderatorStatus);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "加载会话失败");
    }
  }, [showToast]);

  const bootstrap = useCallback(async () => {
    const [aRes, cRes, sRes, nRes, skRes, bRes] = await Promise.all([
      api.listAgents(),
      api.listConversations(),
      api.getSettings(),
      api.networkInfo(),
      api.listSkills(),
      api.bridgeStatus(),
    ]);
    setAgents(aRes.agents);
    const sorted = sortConversations(cRes.conversations);
    setConversations(sorted);
    setSettings(sRes);
    document.documentElement.dataset.theme = sRes.theme;
    setNetworkInfo(nRes);
    if (nRes.lastEgressIp) setEgressIp(nRes.lastEgressIp);
    setSkills(skRes.skills);
    setBridgeInfo(bRes);

    const targetId = sorted.some((c) => c.id === activeIdRef.current) ? activeIdRef.current : sorted[0]?.id ?? "hall";
    setActiveId(targetId);
    activeIdRef.current = targetId;
    await loadConversation(targetId);
  }, [loadConversation]);

  const checkAuth = useCallback(async () => {
    try {
      const status = await api.authStatus();
      setAuthenticated(status.authenticated);
      setDirectLoopback(status.directLoopback);
      setAuthChecked(true);
      if (status.authenticated) {
        await bootstrap();
      }
    } catch {
      setAuthChecked(true);
    }
  }, [bootstrap]);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  // Live SSE sync across PC & mobile clients
  useEffect(() => {
    if (!authenticated) return;
    let openedOnce = false;
    const es = new EventSource("/api/events");
    es.onopen = () => {
      if (openedOnce) {
        // Resync active conversation after mobile sleep / reconnect
        void loadConversation(activeIdRef.current);
      }
      openedOnce = true;
    };
    es.onerror = () => {
      void api.authStatus().then((st) => {
        if (!st.authenticated) setAuthenticated(false);
      }).catch(() => {});
    };
    es.onmessage = (ev) => {
      let parsed: HubEvent;
      try {
        parsed = JSON.parse(ev.data) as HubEvent;
      } catch {
        return;
      }
      if (parsed.type === "agents.changed") {
        setAgents(parsed.agents);
      } else if (parsed.type === "conversation.upsert") {
        setConversations((prev) => {
          const exists = prev.some((c) => c.id === parsed.conversation.id);
          const next = exists
            ? prev.map((c) => (c.id === parsed.conversation.id ? parsed.conversation : c))
            : [...prev, parsed.conversation];
          return sortConversations(next);
        });
      } else if (parsed.type === "conversation.delete") {
        setConversations((prev) => prev.filter((c) => c.id !== parsed.conversationId));
        if (activeIdRef.current === parsed.conversationId) {
          activeIdRef.current = "hall";
          setActiveId("hall");
          void loadConversation("hall");
        }
      } else if (parsed.type === "message.upsert") {
        if (parsed.message.conversationId !== activeIdRef.current) return;
        setMessages((prev) => {
          const idx = prev.findIndex((m) => m.id === parsed.message.id);
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = parsed.message;
            return copy;
          }
          return [...prev, parsed.message];
        });
      } else if (parsed.type === "message.delta") {
        if (parsed.conversationId !== activeIdRef.current) return;
        setMessages((prev) =>
          prev.map((m) => (m.id === parsed.messageId ? { ...m, content: m.content + parsed.delta } : m))
        );
      } else if (parsed.type === "message.thinking") {
        if (parsed.conversationId !== activeIdRef.current) return;
        setMessages((prev) =>
          prev.map((m) =>
            m.id === parsed.messageId ? { ...m, thinking: (m.thinking ?? "") + parsed.delta } : m
          )
        );
      } else if (parsed.type === "message.step") {
        if (parsed.conversationId !== activeIdRef.current) return;
        setMessages((prev) =>
          prev.map((m) => (m.id === parsed.messageId ? { ...m, steps: [...m.steps, parsed.step] } : m))
        );
      } else if (parsed.type === "artifact.created") {
        if (parsed.artifact.conversationId !== activeIdRef.current) return;
        setArtifacts((prev) => {
          const idx = prev.findIndex((a) => a.id === parsed.artifact.id);
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = parsed.artifact;
            return copy;
          }
          return [parsed.artifact, ...prev];
        });
      } else if (parsed.type === "memory.changed") {
        const reqConvId = activeIdRef.current;
        if (parsed.conversationId && parsed.conversationId !== reqConvId) return;
        void api
          .getConversation(reqConvId)
          .then((d) => {
            if (activeIdRef.current === reqConvId) setMemories(d.memories);
          })
          .catch(() => {});
      } else if (parsed.type === "task.upsert") {
        if (parsed.task.conversationId !== activeIdRef.current) return;
        setTasks((prev) => {
          const idx = prev.findIndex((t) => t.id === parsed.task.id);
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = parsed.task;
            return copy;
          }
          return [parsed.task, ...prev];
        });
      } else if (parsed.type === "moderator.status") {
        if (parsed.status.conversationId !== activeIdRef.current) return;
        setModeratorStatus(parsed.status);
      } else if (parsed.type === "orchestration.upsert") {
        if (parsed.orchestration.conversationId !== activeIdRef.current) return;
        setOrchestrations((prev) => {
          const idx = prev.findIndex((o) => o.id === parsed.orchestration.id);
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = parsed.orchestration;
            return copy;
          }
          return [...prev, parsed.orchestration];
        });
      } else if (parsed.type === "bridge.changed") {
        setBridgeInfo((prev) => (prev ? { ...prev, ...parsed.status } : null));
      }
    };
    return () => es.close();
  }, [authenticated, loadConversation]);

  const selectConversation = useCallback(
    async (id: string) => {
      setActiveId(id);
      activeIdRef.current = id;
      await loadConversation(id);
    },
    [loadConversation]
  );

  const loadModelsForAgent = useCallback(
    async (id: AgentId, refresh = false) => {
      try {
        const res = await api.listAgentModels(id, refresh);
        setModelsByAgent((prev) => ({ ...prev, [id]: res }));
      } catch (err) {
        showToast(err instanceof Error ? err.message : "加载模型列表失败");
      }
    },
    [showToast]
  );

  const refreshSettings = useCallback(async () => {
    const [s, n, b] = await Promise.all([api.getSettings(), api.networkInfo(), api.bridgeStatus()]);
    setSettings(s);
    document.documentElement.dataset.theme = s.theme;
    setNetworkInfo(n);
    setBridgeInfo(b);
  }, []);

  const activeConversation = conversations.find((c) => c.id === activeId) ?? conversations[0] ?? null;

  return {
    authChecked,
    authenticated,
    directLoopback,
    setAuthenticated,
    bootstrap,
    settings,
    refreshSettings,
    networkInfo,
    bridgeInfo,
    egressIp,
    setEgressIp,
    agents,
    setAgents,
    modelsByAgent,
    loadModelsForAgent,
    skills,
    conversations,
    activeId,
    activeConversation,
    selectConversation,
    messages,
    artifacts,
    setArtifacts,
    memories,
    tasks,
    orchestrations,
    moderatorStatus,
    toast,
    showToast,
  };
}
