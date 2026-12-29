import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AgentConfig,
  AgentId,
  Artifact,
  Conversation,
  EgressIpInfo,
  HorseRaceRun,
  HubEvent,
  Message,
  ModelListResult,
  Project,
  TaskRun,
  TerminalSnapshot,
} from "../../../server/types";
import {
  api,
  type AutostartStatus,
  type BridgeInfo,
  type HubSettings,
  type LocalSkill,
  type NetworkInfo,
} from "../api/client";

const TERMINAL_RING_MAX_CHARS = 65_536;

function sortConversations(list: Conversation[]): Conversation[] {
  return [...list].sort((a, b) => {
    if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

function appendTerminalRing(prev: string, chunk: string): string {
  const combined = prev + chunk;
  if (combined.length <= TERMINAL_RING_MAX_CHARS) return combined;
  const sliced = combined.slice(combined.length - TERMINAL_RING_MAX_CHARS);
  const nl = sliced.indexOf("\n");
  return nl >= 0 && nl < 256 ? sliced.slice(nl + 1) : sliced;
}

function isTerminalFinished(status: TerminalSnapshot["status"]): boolean {
  return status === "exited" || status === "stopped" || status === "error";
}

function mergeTerminalSnapshot(
  prev: TerminalSnapshot | undefined,
  snap: TerminalSnapshot
): TerminalSnapshot {
  if (!prev) return snap;

  // Do not regress an active or completed run back to an empty idle snapshot
  if (snap.status === "idle" && !snap.startedAt && prev.status !== "idle") {
    return prev;
  }

  // Strictly older run arriving late -> ignore
  if (prev.startedAt && snap.startedAt && snap.startedAt < prev.startedAt) {
    return prev;
  }

  // Strictly newer run -> replace cleanly
  if (prev.startedAt && snap.startedAt && snap.startedAt > prev.startedAt) {
    return snap;
  }

  // Synthetic placeholder created by terminal.output before first server snapshot
  if (!prev.startedAt && snap.startedAt) {
    const detectedUrls = Array.from(new Set([...prev.detectedUrls, ...snap.detectedUrls]));
    return {
      ...snap,
      output: snap.output.length >= prev.output.length ? snap.output : prev.output,
      detectedUrls,
    };
  }

  // Same run (same startedAt): monotonic merge so late HTTP start response never overwrites newer SSE output/exit state
  const keepFinishedStatus = isTerminalFinished(prev.status) && snap.status === "running";
  const status = keepFinishedStatus ? prev.status : snap.status;
  const exitCode = keepFinishedStatus ? prev.exitCode : (snap.exitCode ?? prev.exitCode);
  const durationMs = keepFinishedStatus ? prev.durationMs : (snap.durationMs ?? prev.durationMs);
  const output = snap.output.length >= prev.output.length ? snap.output : prev.output;
  const detectedUrls = Array.from(new Set([...prev.detectedUrls, ...snap.detectedUrls]));

  return {
    ...prev,
    ...snap,
    status,
    exitCode,
    durationMs,
    output,
    detectedUrls,
  };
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
  const conversationsRef = useRef<Conversation[]>([]);
  conversationsRef.current = conversations;

  const [projects, setProjects] = useState<Project[]>([]);
  const [activeId, setActiveId] = useState<string>(() => {
    try {
      return sessionStorage.getItem("hub_active_conv_id") || "";
    } catch {
      return "";
    }
  });
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  useEffect(() => {
    try {
      if (activeId) sessionStorage.setItem("hub_active_conv_id", activeId);
      else sessionStorage.removeItem("hub_active_conv_id");
    } catch {
      /* ignore */
    }
  }, [activeId]);

  const [messages, setMessages] = useState<Message[]>([]);
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [tasks, setTasks] = useState<TaskRun[]>([]);
  const [races, setRaces] = useState<HorseRaceRun[]>([]);
  const [autostart, setAutostart] = useState<AutostartStatus | null>(null);
  const [worktreeTick, setWorktreeTick] = useState(0);
  const [projectMemoryTick, setProjectMemoryTick] = useState(0);
  const [terminalByConv, setTerminalByConv] = useState<Record<string, TerminalSnapshot>>({});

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

  const loadConversation = useCallback(
    async (id: string) => {
      if (!id) {
        setMessages([]);
        setArtifacts([]);
        setTasks([]);
        setRaces([]);
        return;
      }
      try {
        const detail = await api.getConversation(id);
        if (activeIdRef.current !== id) return;
        setMessages(detail.messages);
        setArtifacts(detail.artifacts);
        setTasks(detail.tasks);
        setRaces(detail.races ?? []);
      } catch (err) {
        showToast(err instanceof Error ? err.message : "加载会话失败");
      }
    },
    [showToast]
  );

  const refreshProjects = useCallback(async () => {
    try {
      const res = await api.listProjects();
      setProjects(res.projects);
    } catch {
      // ignore
    }
  }, []);

  const syncTerminalSnapshot = useCallback((snap: TerminalSnapshot) => {
    setTerminalByConv((prev) => {
      const merged = mergeTerminalSnapshot(prev[snap.conversationId], snap);
      if (merged === prev[snap.conversationId]) return prev;
      return { ...prev, [snap.conversationId]: merged };
    });
  }, []);

  const clearTerminalOutput = useCallback((convId: string) => {
    setTerminalByConv((prev) => {
      const cur = prev[convId];
      if (!cur) return prev;
      return { ...prev, [convId]: { ...cur, output: "" } };
    });
  }, []);

  const bootstrap = useCallback(async () => {
    const [aRes, cRes, pRes, sRes, nRes, skRes, bRes] = await Promise.all([
      api.listAgents(),
      api.listConversations(),
      api.listProjects(),
      api.getSettings(),
      api.networkInfo(),
      api.listSkills(),
      api.bridgeStatus(),
    ]);
    setAgents(aRes.agents);
    let sorted = sortConversations(cRes.conversations);
    if (sorted.length === 0) {
      try {
        const created = await api.createConversation({ title: "新任务" });
        sorted = [created.conversation];
      } catch {
        /* leave empty if creation fails */
      }
    }
    setConversations(sorted);
    setProjects(pRes.projects);
    setSettings(sRes);
    document.documentElement.dataset.theme = sRes.theme;
    setNetworkInfo(nRes);
    if (nRes.lastEgressIp) setEgressIp(nRes.lastEgressIp);
    setSkills(skRes.skills);
    setBridgeInfo(bRes);
    if (sRes.directLoopback) {
      void api
        .getAutostartStatus()
        .then(setAutostart)
        .catch(() => {});
    }

    const targetId = sorted.some((c) => c.id === activeIdRef.current)
      ? activeIdRef.current
      : sorted[0]?.id ?? "";
    setActiveId(targetId);
    activeIdRef.current = targetId;
    if (targetId) {
      await loadConversation(targetId);
    }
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

  // Clear unread title indicator on return
  useEffect(() => {
    if (!authenticated) return;
    const clearTitle = () => {
      if (document.title.startsWith("(●)")) document.title = "AgentDesk";
    };
    const onVisibility = () => {
      if (!document.hidden) clearTitle();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", clearTitle);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", clearTitle);
    };
  }, [authenticated]);

  // Live SSE sync across PC & mobile clients
  useEffect(() => {
    if (!authenticated) return;
    let openedOnce = false;
    const es = new EventSource("/api/events");
    es.onopen = () => {
      if (openedOnce && activeIdRef.current) {
        void loadConversation(activeIdRef.current);
      }
      openedOnce = true;
    };
    es.onerror = () => {
      void api
        .authStatus()
        .then((st) => {
          if (!st.authenticated) setAuthenticated(false);
        })
        .catch(() => {});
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
        const remaining = conversationsRef.current.filter((c) => c.id !== parsed.conversationId);
        setConversations(remaining);
        setTerminalByConv((prev) => {
          if (!(parsed.conversationId in prev)) return prev;
          const copy = { ...prev };
          delete copy[parsed.conversationId];
          return copy;
        });
        if (activeIdRef.current === parsed.conversationId) {
          const fallbackId = remaining[0]?.id ?? "";
          activeIdRef.current = fallbackId;
          setActiveId(fallbackId);
          void loadConversation(fallbackId);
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
        // Bump worktree tick when a domestic worker finishes editing files so main diff refreshes cleanly
        if (parsed.message.role === "assistant" && parsed.message.status === "done") {
          setWorktreeTick((n) => n + 1);
        }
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
        setProjectMemoryTick((n) => n + 1);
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
      } else if (parsed.type === "bridge.changed") {
        setBridgeInfo((prev) => (prev ? { ...prev, ...parsed.status } : null));
      } else if (parsed.type === "terminal.output") {
        setTerminalByConv((prev) => {
          const existing = prev[parsed.conversationId];
          const next: TerminalSnapshot = existing
            ? { ...existing, output: appendTerminalRing(existing.output, parsed.chunk) }
            : {
                conversationId: parsed.conversationId,
                status: "running",
                command: null,
                cwd: null,
                output: appendTerminalRing("", parsed.chunk),
                detectedUrls: [],
                exitCode: null,
                durationMs: null,
                startedAt: null,
              };
          return { ...prev, [parsed.conversationId]: next };
        });
      } else if (parsed.type === "terminal.state") {
        setTerminalByConv((prev) => {
          const merged = mergeTerminalSnapshot(prev[parsed.snapshot.conversationId], parsed.snapshot);
          if (merged === prev[parsed.snapshot.conversationId]) return prev;
          return { ...prev, [parsed.snapshot.conversationId]: merged };
        });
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

  const upsertConversationLocal = useCallback((conv: Conversation) => {
    setConversations((prev) => {
      const exists = prev.some((c) => c.id === conv.id);
      const next = exists ? prev.map((c) => (c.id === conv.id ? conv : c)) : [...prev, conv];
      return sortConversations(next);
    });
  }, []);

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

  const activeConversation = conversations.find((c) => c.id === activeId) ?? conversations[0] ?? null;
  const activeTerminal = activeConversation ? terminalByConv[activeConversation.id] ?? null : null;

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
    upsertConversationLocal,
    messages,
    artifacts,
    setArtifacts,
    tasks,
    races,
    autostart,
    setAutostart,
    worktreeTick,
    projectMemoryTick,
    activeTerminal,
    syncTerminalSnapshot,
    clearTerminalOutput,
    toast,
    showToast,
    dismissToast,
  };
}
