import { useEffect, useState, type ReactNode } from "react";
import {
  ACCENTS,
  ThemeContext,
  type ThemeAccent,
  type ThemeCtx,
  type ThemeMode,
} from "./theme-context";
import { ACCENT_KEY, MODE_KEY } from "./theme-init";

export type { ThemeAccent, ThemeMode } from "./theme-context";

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>("dark");
  const [accent, setAccentState] = useState<ThemeAccent>("star");

  // Hydrate from localStorage after mount (SSR-safe)
  useEffect(() => {
    try {
      const m = localStorage.getItem(MODE_KEY) as ThemeMode | null;
      const a = localStorage.getItem(ACCENT_KEY) as ThemeAccent | null;
      if (m === "dark" || m === "light") setModeState(m);
      if (a && ACCENTS.some((x) => x.id === a)) setAccentState(a);
    } catch {}
  }, []);

  // Apply to <html>
  useEffect(() => {
    const html = document.documentElement;
    html.classList.toggle("dark", mode === "dark");
    html.classList.toggle("light", mode === "light");
    html.setAttribute("data-accent", accent);
    try {
      localStorage.setItem(MODE_KEY, mode);
      localStorage.setItem(ACCENT_KEY, accent);
    } catch {}
  }, [mode, accent]);

  const value: ThemeCtx = {
    mode,
    accent,
    setMode: setModeState,
    setAccent: setAccentState,
    toggleMode: () => setModeState((m) => (m === "dark" ? "light" : "dark")),
  };

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}
