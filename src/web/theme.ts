/**
 * WebUI theme preference: "system" follows the OS color scheme,
 * "light" / "dark" pin an explicit choice. The stylesheet keys off
 * the data-theme attribute on the document root element: present
 * with "light" or "dark" selects that token set, absent follows
 * prefers-color-scheme. This module is DOM-light (no React) and
 * never throws: storage may be unavailable (private mode, SSR) and
 * the document may not exist.
 */

export type ThemePreference = "system" | "light" | "dark";

export const THEME_STORAGE_KEY = "anon.theme";

export const THEME_OPTIONS: readonly { value: ThemePreference; label: string }[] = [
  { value: "system", label: "Auto" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

export interface ThemeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ThemeRoot {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isThemeStorage(value: unknown): value is ThemeStorage {
  return (
    isRecord(value) &&
    typeof value.getItem === "function" &&
    typeof value.setItem === "function" &&
    typeof value.removeItem === "function"
  );
}

function isThemeRoot(value: unknown): value is ThemeRoot {
  return (
    isRecord(value) &&
    typeof value.setAttribute === "function" &&
    typeof value.removeAttribute === "function"
  );
}

function isThemePreference(value: unknown): value is ThemePreference {
  return value === "system" || value === "light" || value === "dark";
}

function defaultStorage(): ThemeStorage | undefined {
  try {
    const storage: unknown = (globalThis as { localStorage?: unknown }).localStorage;
    return isThemeStorage(storage) ? storage : undefined;
  } catch {
    return undefined;
  }
}

function defaultRoot(): ThemeRoot | undefined {
  try {
    const doc: unknown = (globalThis as { document?: unknown }).document;
    if (!isRecord(doc)) {
      return undefined;
    }
    const root: unknown = doc.documentElement;
    return isThemeRoot(root) ? root : undefined;
  } catch {
    return undefined;
  }
}

export function readThemePreference(
  storage?: ThemeStorage | null,
): ThemePreference {
  try {
    const target = storage ?? defaultStorage();
    if (target === undefined) {
      return "system";
    }
    const value: unknown = target.getItem(THEME_STORAGE_KEY);
    return isThemePreference(value) ? value : "system";
  } catch {
    return "system";
  }
}

export function storeThemePreference(
  preference: ThemePreference,
  storage?: ThemeStorage | null,
): void {
  try {
    const target = storage ?? defaultStorage();
    if (target === undefined) {
      return;
    }
    if (preference === "system") {
      target.removeItem(THEME_STORAGE_KEY);
    } else {
      target.setItem(THEME_STORAGE_KEY, preference);
    }
  } catch {
    // Storage unavailable (private mode, quota, SSR): keep running.
  }
}

export function applyThemePreference(
  preference: ThemePreference,
  root?: ThemeRoot | null,
): void {
  try {
    const target = root ?? defaultRoot();
    if (target === undefined) {
      return;
    }
    if (preference === "system") {
      target.removeAttribute("data-theme");
    } else {
      target.setAttribute("data-theme", preference);
    }
  } catch {
    // No usable root (SSR, detached node): nothing to apply to.
  }
}
