import { ACCENTS } from "./theme-context";

export const MODE_KEY = "vard-theme-mode";
export const ACCENT_KEY = "vard-theme-accent";

/** Applies the saved theme to <html> before React mounts, so there's no flash of the wrong theme. */
export function applySavedTheme(): void {
  try {
    const m = localStorage.getItem(MODE_KEY);
    const a = localStorage.getItem(ACCENT_KEY);
    const html = document.documentElement;
    html.classList.toggle("light", m === "light");
    html.classList.toggle("dark", m !== "light");
    html.setAttribute("data-accent", a && ACCENTS.some((x) => x.id === a) ? a : "star");
  } catch {
    // Preferences are optional; defaults apply.
  }
}
