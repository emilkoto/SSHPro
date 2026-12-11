// Ajustes de la interfaz. Se guardan en este equipo (localStorage) y valen para
// todas las ventanas: un cambio en una llega a las demás por el evento `storage`.
import { useSyncExternalStore } from "react";

export type CursorStyle = "block" | "bar" | "underline";

export type AppTheme = "system" | "dark" | "light";
export const APP_THEMES: AppTheme[] = ["system", "dark", "light"];

export type Settings = {
  /** Tema de la interfaz (el del terminal va aparte). */
  appTheme: AppTheme;
  /** Id de un tema de `terminalThemes.ts`. */
  terminalTheme: string;
  /** Id de una fuente de `TERMINAL_FONTS`. */
  terminalFont: string;
  /** Píxeles. */
  fontSize: number;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  /** Líneas de historial que guarda cada terminal. */
  scrollback: number;
  /** Preguntar antes de cerrar una pestaña con la sesión conectada. */
  confirmClose: boolean;
  /** La barra lateral queda en la tira de iconos. */
  sidebarCollapsed: boolean;
  /** Teléfono: letras de las combinaciones Ctrl de un toque, separadas por espacios. */
  quickKeys: string;
  /** Teléfono: pedir Face ID / huella al abrir la app. */
  lockEnabled: boolean;
};

export const DEFAULT_QUICK_KEYS = "C D Z L R A E K U W";

/** Letras válidas de `quickKeys`, sin repetir y en mayúsculas. */
export function parseQuickKeys(text: string): string[] {
  const seen = new Set<string>();
  for (const ch of text.toUpperCase()) {
    if (/[A-Z\[\]\\^_@]/.test(ch)) seen.add(ch);
  }
  return [...seen];
}

export const FONT_SIZE = { min: 10, max: 22 };
export const SCROLLBACK_CHOICES = [1000, 5000, 10000, 50000, 100000];

/** Cada pila acaba en las fuentes del sistema: si la primera no está instalada, se usa la siguiente. */
const SYSTEM_MONO = 'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace';
export const TERMINAL_FONTS: { id: string; label: string; stack: string }[] = [
  { id: "system", label: "Del sistema", stack: SYSTEM_MONO },
  { id: "menlo", label: "Menlo", stack: `Menlo, ${SYSTEM_MONO}` },
  { id: "monaco", label: "Monaco", stack: `Monaco, ${SYSTEM_MONO}` },
  { id: "jetbrains", label: "JetBrains Mono", stack: `"JetBrains Mono", ${SYSTEM_MONO}` },
  { id: "fira", label: "Fira Code", stack: `"Fira Code", ${SYSTEM_MONO}` },
  { id: "cascadia", label: "Cascadia Code", stack: `"Cascadia Code", ${SYSTEM_MONO}` },
  { id: "consolas", label: "Consolas", stack: `Consolas, ${SYSTEM_MONO}` },
  { id: "courier", label: "Courier New", stack: `"Courier New", ${SYSTEM_MONO}` },
];

export const fontStack = (id: string): string =>
  (TERMINAL_FONTS.find((f) => f.id === id) ?? TERMINAL_FONTS[0]).stack;

export const DEFAULT_SETTINGS: Settings = {
  appTheme: "dark",
  terminalTheme: "sshpro",
  terminalFont: "system",
  fontSize: 13,
  cursorStyle: "block",
  cursorBlink: true,
  scrollback: 10000,
  confirmClose: true,
  sidebarCollapsed: false,
  quickKeys: DEFAULT_QUICK_KEYS,
  lockEnabled: true,
};

const KEY = "sshpro.settings";
/** Donde se guardaba antes el estado de la barra lateral. */
const LEGACY_SIDEBAR_KEY = "sshpro.sidebar.collapsed";

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

/** Lo guardado puede ser de otra versión o estar a medias: se queda solo lo que vale. */
function parse(raw: string | null): Settings {
  const out = { ...DEFAULT_SETTINGS };
  if (raw === null) {
    out.sidebarCollapsed = localStorage.getItem(LEGACY_SIDEBAR_KEY) === "1";
    return out;
  }
  let saved: Partial<Record<keyof Settings, unknown>>;
  try {
    saved = JSON.parse(raw) ?? {};
  } catch {
    return out;
  }
  if (APP_THEMES.includes(saved.appTheme as AppTheme)) out.appTheme = saved.appTheme as AppTheme;
  if (typeof saved.terminalTheme === "string") out.terminalTheme = saved.terminalTheme;
  if (typeof saved.terminalFont === "string") out.terminalFont = saved.terminalFont;
  if (typeof saved.fontSize === "number") {
    out.fontSize = clamp(Math.round(saved.fontSize), FONT_SIZE.min, FONT_SIZE.max);
  }
  if (saved.cursorStyle === "block" || saved.cursorStyle === "bar" || saved.cursorStyle === "underline") {
    out.cursorStyle = saved.cursorStyle;
  }
  if (typeof saved.cursorBlink === "boolean") out.cursorBlink = saved.cursorBlink;
  if (typeof saved.scrollback === "number") out.scrollback = clamp(saved.scrollback, 100, 1000000);
  if (typeof saved.confirmClose === "boolean") out.confirmClose = saved.confirmClose;
  if (typeof saved.sidebarCollapsed === "boolean") out.sidebarCollapsed = saved.sidebarCollapsed;
  if (typeof saved.quickKeys === "string") out.quickKeys = saved.quickKeys.slice(0, 80);
  if (typeof saved.lockEnabled === "boolean") out.lockEnabled = saved.lockEnabled;
  return out;
}

let current: Settings = parse(localStorage.getItem(KEY));
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());

window.addEventListener("storage", (e) => {
  if (e.key !== KEY) return;
  current = parse(e.newValue);
  notify();
});

export const getSettings = (): Settings => current;

export function updateSettings(patch: Partial<Settings>) {
  current = { ...current, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    /* sin sitio: el ajuste vale hasta cerrar */
  }
  notify();
}

export const resetSettings = () =>
  updateSettings({
    ...DEFAULT_SETTINGS,
    sidebarCollapsed: current.sidebarCollapsed,
    lockEnabled: current.lockEnabled,
  });

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Avisa de cada cambio de ajustes, también de los que llegan de otra ventana. */
export const onSettingsChange = subscribe;

export const useSettings = (): Settings => useSyncExternalStore(subscribe, getSettings);
