import { useCallback, useEffect, useState } from "react";

export type SurfaceMaterial = "liquid" | "frosted" | "solid";
export type AccentPreset = "nebula" | "amethyst" | "emerald" | "amber";

const KEY_SURFACE = "agentdesk:surface";
const KEY_ACCENT = "agentdesk:accent";
const KEY_THEME = "agentdesk:theme";
const EVT_CHANGE = "hub:appearance-change";

export const SURFACE_OPTIONS: Array<{
  id: SurfaceMaterial;
  label: string;
  shortLabel: string;
  desc: string;
}> = [
  {
    id: "liquid",
    label: "液态玻璃",
    shortLabel: "液态玻璃",
    desc: "通透高折射磨砂 + 细腻顶边高光与柔光氛围底色",
  },
  {
    id: "frosted",
    label: "轻柔磨砂",
    shortLabel: "轻柔磨砂",
    desc: "丝绸半透明磨砂，高清晰度与通透质感兼顾",
  },
  {
    id: "solid",
    label: "纯净实体",
    shortLabel: "纯净实体",
    desc: "零模糊高对比实体面板，极省 GPU 渲染开销",
  },
];

export const ACCENT_OPTIONS: Array<{
  id: AccentPreset;
  label: string;
  swatchLight: string;
  swatchDark: string;
  ring: string;
}> = [
  { id: "nebula", label: "星云蓝", swatchLight: "#2563EB", swatchDark: "#5B8CFF", ring: "rgba(37, 99, 235, 0.35)" },
  { id: "amethyst", label: "紫晶梦", swatchLight: "#7C3AED", swatchDark: "#A78BFA", ring: "rgba(124, 58, 237, 0.35)" },
  { id: "emerald", label: "苍翠玉", swatchLight: "#059669", swatchDark: "#34D399", ring: "rgba(5, 150, 105, 0.35)" },
  { id: "amber", label: "暖琥珀", swatchLight: "#D97706", swatchDark: "#FBBF24", ring: "rgba(217, 119, 6, 0.35)" },
];

function isValidSurface(v: string | null): v is SurfaceMaterial {
  return v === "liquid" || v === "frosted" || v === "solid";
}

function isValidAccent(v: string | null): v is AccentPreset {
  return v === "nebula" || v === "amethyst" || v === "emerald" || v === "amber";
}

export function getStoredSurface(): SurfaceMaterial {
  try {
    const v = localStorage.getItem(KEY_SURFACE);
    if (isValidSurface(v)) return v;
  } catch {
    /* ignore */
  }
  return "liquid";
}

export function getStoredAccent(): AccentPreset {
  try {
    const v = localStorage.getItem(KEY_ACCENT);
    if (isValidAccent(v)) return v;
  } catch {
    /* ignore */
  }
  return "nebula";
}

export function syncThemeDom(theme: "light" | "dark"): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(KEY_THEME, theme);
  } catch {
    /* ignore */
  }
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) {
    meta.content = theme === "dark" ? "#0B0E16" : "#EEF3FB";
  }
}

export function applyAppearanceToDom(opts?: {
  surface?: SurfaceMaterial;
  accent?: AccentPreset;
  theme?: "light" | "dark";
}): void {
  if (typeof document === "undefined") return;
  const surface = opts?.surface ?? getStoredSurface();
  const accent = opts?.accent ?? getStoredAccent();
  document.documentElement.dataset.surface = surface;
  document.documentElement.dataset.accent = accent;
  if (opts?.theme) syncThemeDom(opts.theme);
}

export function setStoredSurface(surface: SurfaceMaterial): void {
  try {
    localStorage.setItem(KEY_SURFACE, surface);
  } catch {
    /* ignore */
  }
  applyAppearanceToDom({ surface });
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(EVT_CHANGE));
  }
}

export function setStoredAccent(accent: AccentPreset): void {
  try {
    localStorage.setItem(KEY_ACCENT, accent);
  } catch {
    /* ignore */
  }
  applyAppearanceToDom({ accent });
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(EVT_CHANGE));
  }
}

export function useAppearance() {
  const [surface, setSurfaceState] = useState<SurfaceMaterial>(() => getStoredSurface());
  const [accent, setAccentState] = useState<AccentPreset>(() => getStoredAccent());

  useEffect(() => {
    applyAppearanceToDom({ surface, accent });
    const onSync = () => {
      setSurfaceState(getStoredSurface());
      setAccentState(getStoredAccent());
    };
    window.addEventListener(EVT_CHANGE, onSync);
    return () => window.removeEventListener(EVT_CHANGE, onSync);
  }, [surface, accent]);

  const setSurface = useCallback((next: SurfaceMaterial) => {
    setSurfaceState(next);
    setStoredSurface(next);
  }, []);

  const setAccent = useCallback((next: AccentPreset) => {
    setAccentState(next);
    setStoredAccent(next);
  }, []);

  return { surface, accent, setSurface, setAccent };
}
