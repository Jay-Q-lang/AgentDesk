import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AgentConfig,
  AgentId,
  Artifact,
  BotSuggestion,
  BriefingSnapshot,
  Conversation,
  EgressIpInfo,
  HorseRaceRun,
  HubEvent,
  LedgerTask,
  Memory,
  Message,
  ModelListResult,
  ModeratorStatus,
  OrchestrationRun,
  Project,
  TaskRun,
} from "../../../server/types";
import {
  api,
  type AutostartStatus,
  type BridgeInfo,
  type HubSettings,
  type LocalSkill,
  type NetworkInfo,
} from "../api/client";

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
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeId, setActiveId] = useState<string>(() => {
    try {
      return sessionStorage.getItem("hub_active_conv_id") || "hall";
    } catch {
      return "hall";
    }
  });
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  useEffect(() => {
    try {
      sessionStorage.setItem("hub_active_conv_id", activeId);
    } catch {
      /* ignore */
    }
  }, [activeId]);

  const [messages, setMessages] = useState<Message[]>([]);
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [memories, setMemories] = useState<Memory[]>([]);
  const [tasks, setTasks] = useState<TaskRun[]>([]);
  const [ledgerTasks, setLedgerTasks] = useState<LedgerTask[]>([]);
  const [briefing, setBriefing] = useState<BriefingSnapshot | null>(null);
  const [autostart, setAutostart] = useState<AutostartStatus | null>(null);
  const [orchestrations, setOrchestrations] = useState<OrchestrationRun[]>([]);
  const [races, setRaces] = useState<HorseRaceRun[]>([]);
  const [botSuggestions, setBotSuggestions] = useState<BotSuggestion[]>([]);
  const [worktreeTick, setWorktreeTick] = useState(0);
  const [moderatorStatus, setModeratorStatus] = useState<ModeratorStatus>({
    conversationId: "hall",
    running: false,
    round: 0,
    maxRounds: 5,
  });

  const [toast, setToast] = useState<{ text: string; sticky?: boolean } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const showToast = useCallback((msg: string, opts?: { sticky?: boolean }) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    const sticky = Boolean(opts?.sticky);
    setToast({ text: msg, sticky });
    if (!sticky) {
      toastTimerRef.current = window.setTimeout(() => {
        toastTimerRef.current = null;
        setToast((cur) => (cur?.text === msg ? null : cur));
      }, 3600);
    }
  }, []);
  const dismissToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(null);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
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
      setRaces(detail.races ?? []);
      setModeratorStatus(detail.moderatorStatus);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "加载会话失败");
    }
  }, [showToast]);

  const refreshProjects = useCallback(async () => {
    try {
      const res = await api.listProjects();
      setProjects(res.projects);
    } catch {
      // ignore
    }
  }, []);

  const bootstrap = useCallback(async () => {
    const [aRes, cRes, pRes, sRes, nRes, skRes, bRes, lRes, brRes, sugRes] = await Promise.all([
      api.listAgents(),
      api.listConversations(),
      api.listProjects(),
      api.getSettings(),
      api.networkInfo(),
      api.listSkills(),
      api.bridgeStatus(),
      api.listLedger("all"),
      api.getBriefing(),
      api.listBotSuggestions({ status: "all" }).catch(() => ({ suggestions: [] })),
    ]);
    setAgents(aRes.agents);
    const sorted = sortConversations(cRes.conversations);
    setConversations(sorted);
    setProjects(pRes.projects);
    setSettings(sRes);
    document.documentElement.dataset.theme = sRes.theme;
    setNetworkInfo(nRes);
    if (nRes.lastEgressIp) setEgressIp(nRes.lastEgressIp);
    setSkills(skRes.skills);
    setBridgeInfo(bRes);
    setLedgerTasks(lRes.items);
    setBriefing(brRes.briefing);
    setBotSuggestions(sugRes.suggestions);
    if (sRes.directLoopback) {
      void api
        .getAutostartStatus()
        .then(setAutostart)
        .catch(() => {});
    }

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

  // Clear unread tab title & refresh briefing after long away/sleep when user returns to browser tab
  useEffect(() => {
    if (!authenticated) return;
    let hiddenAt = 0;
    const onVisibility = () => {
      if (document.hidden) {
        hiddenAt = Date.now();
      } else {
        if (document.title.startsWith("(●)")) document.title = "AI 协作室";
        if (hiddenAt && Date.now() - hiddenAt >= 10 * 60_000) {
          void Promise.all([api.listLedger("all"), api.getBriefing()])
            .then(([l, b]) => {
              setLedgerTasks(l.items);
              setBriefing(b.briefing);
            })
            .catch(() => {});
        }
        hiddenAt = 0;
      }
    };
    const onFocus = () => {
      if (document.title.startsWith("(●)")) document.title = "AI 协作室";
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
    };
  }, [authenticated]);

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
      } else if (parsed.type === "race.upsert") {
        if (parsed.race.conversationId !== activeIdRef.current) return;
        setRaces((prev) => {
          const idx = prev.findIndex((r) => r.id === parsed.race.id);
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = parsed.race;
            return copy;
          }
          return [...prev, parsed.race];
        });
      } else if (parsed.type === "worktree.upsert") {
        if (parsed.worktree.conversationId === activeIdRef.current) {
          setWorktreeTick((n) => n + 1);
        }
      } else if (parsed.type === "bot.suggestion.upsert") {
        setBotSuggestions((prev) => {
          const idx = prev.findIndex((s) => s.id === parsed.suggestion.id);
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = parsed.suggestion;
            return copy;
          }
          return [parsed.suggestion, ...prev];
        });
      } else if (parsed.type === "bot.suggestion.delete") {
        setBotSuggestions((prev) => prev.filter((s) => s.id !== parsed.id));
      } else if (parsed.type === "bridge.changed") {
        setBridgeInfo((prev) => (prev ? { ...prev, ...parsed.status } : null));
      } else if (parsed.type === "ledger.upsert") {
        setLedgerTasks((prev) => {
          const idx = prev.findIndex((t) => t.id === parsed.item.id);
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = parsed.item;
            return copy;
          }
          return [parsed.item, ...prev];
        });
      } else if (parsed.type === "ledger.delete") {
        setLedgerTasks((prev) => prev.filter((t) => t.id !== parsed.id));
      } else if (parsed.type === "briefing.updated") {
        setBriefing(parsed.briefing);
      } else if (parsed.type === "notify") {
        if (document.hidden) {
          document.title = `(●) ${parsed.title}`;
          if (typeof Notification !== "undefined" && Notification.permission === "granted") {
            try {
              const n = new Notification(parsed.title, { body: parsed.body });
              n.onclick = () => {
                window.focus();
                if (parsed.conversationId && parsed.conversationId !== activeIdRef.current) {
                  activeIdRef.current = parsed.conversationId;
                  setActiveId(parsed.conversationId);
                  void loadConversation(parsed.conversationId);
                }
                n.close();
              };
            } catch {
              /* ignore */
            }
          }
        } else {
          showToast(`${parsed.title}：${parsed.body.slice(0, 80)}`, { sticky: true });
        }
      }
    };
    return () => es.close();
  }, [authenticated, loadConversation, showToast]);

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
    if (s.directLoopback) {
      void api
        .getAutostartStatus()
        .then(setAutostart)
        .catch(() => {});
    }
  }, []);

  const refreshBriefing = useCallback(async (useAiSummary = false) => {
    const [b, l] = await Promise.all([api.refreshBriefing(useAiSummary), api.listLedger("all")]);
    setBriefing(b.briefing);
    setLedgerTasks(l.items);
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
    projects,
    setProjects,
    refreshProjects,
    activeId,
    activeConversation,
    selectConversation,
    messages,
    artifacts,
    setArtifacts,
    memories,
    tasks,
    ledgerTasks,
    briefing,
    autostart,
    setAutostart,
    refreshBriefing,
    orchestrations,
    races,
    botSuggestions,
    worktreeTick,
    moderatorStatus,
    toast,
    showToast,
    dismissToast,
  };
}
