import { useSyncExternalStore } from "react";
import { THEME_KEY as KEY } from "./theme-script";

export const THEMES = ["light", "dark", "system"] as const;
export type Theme = (typeof THEMES)[number];
const isTheme = (value: unknown): value is Theme => THEMES.includes(value as Theme);
const listeners = new Set<() => void>();
let current: Theme | null = null;
const snapshot = (): Theme => (current ??= isTheme(document.documentElement.dataset.theme)
  ? document.documentElement.dataset.theme : "light");

export function syncThemeColor() {
  const raw = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
  if (!raw) return;
  const bg = /^#[0-9a-f]{3}$/i.test(raw) ? `#${[...raw.slice(1)].map((c) => c + c).join("")}` : raw;
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.content = bg;
}

function apply(theme: Theme) {
  current = theme;
  document.documentElement.dataset.theme = theme;
  syncThemeColor();
  for (const listener of listeners) listener();
}

export function setTheme(theme: Theme) {
  try { localStorage.setItem(KEY, theme); } catch { /* ignore storage errors */ }
  apply(theme);
}

export function watchTheme(): () => void {
  const onStorage = (e: StorageEvent) => { if (e.key === KEY || e.key === null) apply(isTheme(e.newValue) ? e.newValue : "light"); };
  const scheme = window.matchMedia("(prefers-color-scheme: dark)");
  window.addEventListener("storage", onStorage);
  scheme.addEventListener("change", syncThemeColor);
  syncThemeColor();
  return () => { window.removeEventListener("storage", onStorage); scheme.removeEventListener("change", syncThemeColor); };
}

const subscribe = (onChange: () => void) => { listeners.add(onChange); return () => listeners.delete(onChange); };
export const useTheme = (): Theme => useSyncExternalStore(subscribe, snapshot, () => "light");
