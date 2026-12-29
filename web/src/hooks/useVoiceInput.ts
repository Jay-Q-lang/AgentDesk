import { useCallback, useEffect, useRef, useState } from "react";
import { mergeVoiceDraft, normalizeVoiceText } from "../utils/voiceNormalize";

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}

interface SpeechRecognitionErrorEventLike {
  error: string;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

const AUTO_SEND_KEY = "hub_voice_auto_send";
const AUTO_POLISH_KEY = "hub_voice_auto_polish";
const AUTO_SEND_DELAY_MS = 1800;

export interface UseVoiceInputOptions {
  currentText: string;
  onChangeText: (next: string) => void;
  onAutoSend: (finalText: string, opts: { autoPolish: boolean }) => void;
  onSpeechDone?: (finalText: string) => void;
  disabled?: boolean;
}

export function useVoiceInput({ currentText, onChangeText, onAutoSend, onSpeechDone, disabled }: UseVoiceInputOptions) {
  const supported = getSpeechRecognitionCtor() !== null;
  const [listening, setListening] = useState(false);
  const [interimText, setInterimText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [autoSendPending, setAutoSendPending] = useState(false);
  const [autoSend, setAutoSendState] = useState<boolean>(() => {
    try {
      return localStorage.getItem(AUTO_SEND_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [autoPolish, setAutoPolishState] = useState<boolean>(() => {
    try {
      // Enabled by default so fast speech / stuttering is auto-cleaned for user review
      return localStorage.getItem(AUTO_POLISH_KEY) !== "0";
    } catch {
      return true;
    }
  });

  const recRef = useRef<SpeechRecognitionLike | null>(null);
  const baseTextRef = useRef("");
  const committedRef = useRef("");
  const latestMergedRef = useRef("");
  const hadSpeechRef = useRef(false);
  const autoSendRef = useRef(autoSend);
  const autoPolishRef = useRef(autoPolish);
  const autoSendTimerRef = useRef<number | null>(null);
  const currentTextRef = useRef(currentText);
  const onChangeTextRef = useRef(onChangeText);
  const onAutoSendRef = useRef(onAutoSend);
  const onSpeechDoneRef = useRef(onSpeechDone);

  currentTextRef.current = currentText;
  onChangeTextRef.current = onChangeText;
  onAutoSendRef.current = onAutoSend;
  onSpeechDoneRef.current = onSpeechDone;
  autoSendRef.current = autoSend;
  autoPolishRef.current = autoPolish;

  const clearAutoSendTimer = useCallback(() => {
    if (autoSendTimerRef.current !== null) {
      window.clearTimeout(autoSendTimerRef.current);
      autoSendTimerRef.current = null;
    }
    setAutoSendPending(false);
  }, []);

  const setAutoSend = useCallback(
    (next: boolean) => {
      setAutoSendState(next);
      autoSendRef.current = next;
      if (!next) clearAutoSendTimer();
      try {
        localStorage.setItem(AUTO_SEND_KEY, next ? "1" : "0");
      } catch {
        // ignore storage errors
      }
    },
    [clearAutoSendTimer]
  );

  const setAutoPolish = useCallback((next: boolean) => {
    setAutoPolishState(next);
    autoPolishRef.current = next;
    try {
      localStorage.setItem(AUTO_POLISH_KEY, next ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }, []);

  const stop = useCallback(
    (opts?: { triggerPolish?: boolean }) => {
      clearAutoSendTimer();
      const rec = recRef.current;
      recRef.current = null;
      const shouldPolish = Boolean(opts?.triggerPolish && hadSpeechRef.current && autoPolishRef.current);
      const captured = latestMergedRef.current.trim();
      hadSpeechRef.current = false;
      if (rec) {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        try {
          rec.stop();
        } catch {
          // ignore
        }
      }
      setListening(false);
      setInterimText("");
      if (shouldPolish && captured) {
        onSpeechDoneRef.current?.(captured);
      }
    },
    [clearAutoSendTimer]
  );

  const start = useCallback(() => {
    if (disabled) return;
    setError(null);
    clearAutoSendTimer();

    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setError("当前浏览器不支持原生语音识别，请使用 Edge、Chrome 或 Safari 打开。");
      return;
    }
    if (typeof window !== "undefined" && !window.isSecureContext) {
      setError("当前为非 HTTPS 远程地址，浏览器禁止开麦；请在本机 127.0.0.1 或通过 Tailscale HTTPS 访问使用。");
      return;
    }

    stop();

    const rec = new Ctor();
    rec.lang = "zh-CN";
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    baseTextRef.current = currentTextRef.current;
    committedRef.current = "";
    latestMergedRef.current = currentTextRef.current;
    hadSpeechRef.current = false;

    rec.onstart = () => {
      setListening(true);
      setError(null);
    };

    rec.onresult = (event) => {
      let finalChunk = "";
      let interimChunk = "";
      // Rebuild full transcript from results[0..n] to avoid mobile/Edge duplicate index bugs
      for (let i = 0; i < event.results.length; i++) {
        const res = event.results[i];
        const piece = res[0]?.transcript ?? "";
        if (!piece) continue;
        if (res.isFinal) finalChunk += piece;
        else interimChunk += piece;
      }

      const normalizedFinal = normalizeVoiceText(finalChunk);
      const normalizedInterim = normalizeVoiceText(interimChunk);
      if (normalizedFinal.trim() || normalizedInterim.trim()) {
        hadSpeechRef.current = true;
      }
      committedRef.current = normalizedFinal;
      setInterimText(normalizedInterim);

      const merged = mergeVoiceDraft(baseTextRef.current, normalizedFinal, normalizedInterim);
      latestMergedRef.current = merged;
      onChangeTextRef.current(merged);

      clearAutoSendTimer();
      if (autoSendRef.current && normalizedFinal.trim() && !normalizedInterim.trim()) {
        setAutoSendPending(true);
        autoSendTimerRef.current = window.setTimeout(() => {
          autoSendTimerRef.current = null;
          setAutoSendPending(false);
          const toSend = latestMergedRef.current.trim();
          stop({ triggerPolish: false });
          if (toSend) onAutoSendRef.current(toSend, { autoPolish: autoPolishRef.current });
        }, AUTO_SEND_DELAY_MS);
      }
    };

    rec.onerror = (event) => {
      const code = event.error;
      if (code === "aborted") return;
      if (code === "not-allowed" || code === "service-not-allowed") {
        setError("麦克风权限被拒绝，请在浏览器地址栏左侧允许麦克风权限后重试。");
      } else if (code === "audio-capture") {
        setError("未检测到可用麦克风，请检查电脑/手机录音设备。");
      } else if (code === "no-speech") {
        setError("未检测到说话声音，已自动结束收音。");
      } else if (code === "network") {
        setError("浏览器语音识别服务连接失败（Edge/Safari 可国内直连，Chrome 需代理）。");
      } else {
        setError(`语音识别异常（${code}），请重试。`);
      }
      stop();
    };

    rec.onend = () => {
      if (recRef.current === rec) {
        recRef.current = null;
        clearAutoSendTimer();
        const shouldPolish = Boolean(hadSpeechRef.current && autoPolishRef.current);
        const captured = latestMergedRef.current.trim();
        hadSpeechRef.current = false;
        setListening(false);
        setInterimText("");
        if (shouldPolish && captured) {
          onSpeechDoneRef.current?.(captured);
        }
      }
    };

    recRef.current = rec;
    try {
      rec.start();
    } catch {
      recRef.current = null;
      setError("无法启动麦克风，请稍后再试。");
    }
  }, [clearAutoSendTimer, disabled, stop]);

  const toggle = useCallback(() => {
    if (listening) stop({ triggerPolish: true });
    else start();
  }, [listening, start, stop]);

  const clearError = useCallback(() => setError(null), []);

  // Desktop hands-free shortcut: Alt + V toggles voice dictation
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key.toLowerCase() === "v") {
        e.preventDefault();
        toggle();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggle]);

  useEffect(() => () => stop(), [stop]);

  return {
    supported,
    listening,
    interimText,
    error,
    autoSend,
    autoSendPending,
    setAutoSend,
    autoPolish,
    setAutoPolish,
    start,
    stop,
    toggle,
    clearAutoSendTimer,
    clearError,
  };
}
