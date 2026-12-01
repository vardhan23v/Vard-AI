import { EASINGS, type EasingId, type Motion } from "./motion-context";

export const KEY = "vard-motion";

export function easingValue(id: EasingId): string {
  return EASINGS.find((e) => e.id === id)?.value ?? "cubic-bezier(0.2, 0.8, 0.2, 1)";
}

/** Applies the saved motion settings to <html> before React mounts. */
export function applySavedMotion(): void {
  try {
    const raw = localStorage.getItem(KEY);
    const m: Partial<Motion> = raw ? JSON.parse(raw) : {};
    const d = m.enabled === false ? 0 : typeof m.duration === "number" ? m.duration : 450;
    const html = document.documentElement;
    html.style.setProperty("--route-duration", `${d}ms`);
    html.style.setProperty(
      "--motion-scale",
      String(d === 0 ? 0 : Math.max(0.3, Math.min(2, d / 450))),
    );
    html.style.setProperty("--route-ease", easingValue(m.easing ?? "smooth"));
    html.setAttribute("data-reduced-motion", m.reducedMotion || "system");
    html.setAttribute("data-transition", m.preset || "lift");
  } catch {
    // Preferences are optional; defaults apply.
  }
}
