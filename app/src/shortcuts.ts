// Atajos de teclado. Regla: Ctrl+letra a secas SIEMPRE llega al shell remoto.
//
//                         macOS        Windows/Linux
//   Nueva pestaña         ⌘T           Ctrl+Shift+T
//   Nueva ventana         ⌘N           Ctrl+Shift+N
//   Cerrar pestaña        ⌘W           Ctrl+Shift+W
//   Pestaña siguiente     ⇧⌘] o ⌃Tab   Ctrl+Tab
//   Pestaña anterior      ⇧⌘[ o ⌃⇧Tab  Ctrl+Shift+Tab
//   Pestaña n.º 1-9       ⌘1…⌘9        Alt+1…Alt+9
//   Dividir a la derecha  ⌘D           Ctrl+Shift+D
//   Dividir abajo         ⇧⌘D          Ctrl+Shift+E
//   Foco a otro grupo     ⌥⌘flechas    Ctrl+Alt+flechas
//   Barra lateral         ⌘B           Ctrl+Shift+B
//   Ajustes               ⌘,           Ctrl+,
//
// En macOS, ⌘T, ⌘N, ⌘W y ⌘, los recoge además el menú nativo (evento `menu_command`),
// que también tiene ⇧⌘W para cerrar la ventana.
import type { Direction } from "./layout";

export const isMac =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform);

export type Command =
  | { type: "new_tab" }
  | { type: "new_window" }
  | { type: "close_tab" }
  | { type: "cycle"; delta: 1 | -1 }
  /** Pestaña en esa posición (desde 0) del grupo con el foco. */
  | { type: "select"; index: number }
  | { type: "split"; dir: "row" | "column" }
  | { type: "focus"; dir: Direction }
  | { type: "toggle_sidebar" }
  | { type: "settings" };

export const SHORTCUT_LABEL = isMac
  ? {
      newTab: "⌘T",
      newWindow: "⌘N",
      closeTab: "⌘W",
      splitRight: "⌘D",
      splitDown: "⇧⌘D",
      sidebar: "⌘B",
      settings: "⌘,",
    }
  : {
      newTab: "Ctrl+Shift+T",
      newWindow: "Ctrl+Shift+N",
      closeTab: "Ctrl+Shift+W",
      splitRight: "Ctrl+Shift+D",
      splitDown: "Ctrl+Shift+E",
      sidebar: "Ctrl+Shift+B",
      settings: "Ctrl+,",
    };

export const PLATFORM = isMac ? "macOS" : "Windows / Linux";

/** Todos los atajos del sistema en el que corre la app, para enseñarlos en Ajustes. */
export const SHORTCUT_LIST: { group: string; items: { label: string; keys: string[] }[] }[] = [
  {
    group: "Pestañas y ventanas",
    items: [
      { label: "Nueva pestaña (buscar un host)", keys: [SHORTCUT_LABEL.newTab] },
      { label: "Nueva ventana", keys: [SHORTCUT_LABEL.newWindow] },
      { label: "Cerrar pestaña", keys: [SHORTCUT_LABEL.closeTab] },
      ...(isMac ? [{ label: "Cerrar ventana", keys: ["⇧⌘W"] }] : []),
      { label: "Pestaña siguiente", keys: isMac ? ["⇧⌘]", "⌃Tab"] : ["Ctrl+Tab"] },
      { label: "Pestaña anterior", keys: isMac ? ["⇧⌘[", "⌃⇧Tab"] : ["Ctrl+Shift+Tab"] },
      { label: "Ir a la pestaña 1…9", keys: [isMac ? "⌘1 … ⌘9" : "Alt+1 … Alt+9"] },
    ],
  },
  {
    group: "Pantalla dividida",
    items: [
      { label: "Poner la pestaña a la derecha", keys: [SHORTCUT_LABEL.splitRight] },
      { label: "Poner la pestaña abajo", keys: [SHORTCUT_LABEL.splitDown] },
      { label: "Pasar el foco a otro grupo", keys: [isMac ? "⌥⌘ + flechas" : "Ctrl+Alt + flechas"] },
    ],
  },
  {
    group: "Aplicación",
    items: [
      { label: "Mostrar u ocultar la barra lateral", keys: [SHORTCUT_LABEL.sidebar] },
      { label: "Ajustes", keys: [SHORTCUT_LABEL.settings] },
    ],
  },
];

const ARROWS: Record<string, Direction> = {
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
};

/** "Digit3" → 2; null si no es un dígito del 1 al 9. */
function digit(code: string): number | null {
  const m = /^Digit([1-9])$/.exec(code);
  return m ? Number(m[1]) - 1 : null;
}

export function matchCommand(e: KeyboardEvent): Command | null {
  // Ctrl+Tab no lo usa ningún shell: vale en todas partes.
  if (e.code === "Tab" && e.ctrlKey && !e.metaKey && !e.altKey) {
    return { type: "cycle", delta: e.shiftKey ? -1 : 1 };
  }
  // Ctrl+, tampoco: es un atajo de ajustes en todas partes.
  const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (e.code === "Comma" && mod && !e.altKey && !e.shiftKey) return { type: "settings" };
  const arrow = ARROWS[e.key];
  const n = digit(e.code);
  if (isMac) {
    if (!e.metaKey || e.ctrlKey) return null;
    if (arrow) return e.altKey && !e.shiftKey ? { type: "focus", dir: arrow } : null;
    if (e.altKey) return null;
    if (e.shiftKey) {
      if (e.code === "BracketRight") return { type: "cycle", delta: 1 };
      if (e.code === "BracketLeft") return { type: "cycle", delta: -1 };
      if (e.code === "KeyD") return { type: "split", dir: "column" };
      return null;
    }
    if (n !== null) return { type: "select", index: n };
    switch (e.code) {
      case "KeyT":
        return { type: "new_tab" };
      case "KeyN":
        return { type: "new_window" };
      case "KeyW":
        return { type: "close_tab" };
      case "KeyD":
        return { type: "split", dir: "row" };
      case "KeyB":
        return { type: "toggle_sidebar" };
      default:
        return null;
    }
  }
  if (e.metaKey) return null;
  if (e.altKey && !e.ctrlKey && !e.shiftKey && n !== null) return { type: "select", index: n };
  if (!e.ctrlKey) return null;
  if (arrow) return e.altKey && !e.shiftKey ? { type: "focus", dir: arrow } : null;
  if (!e.shiftKey || e.altKey) return null;
  switch (e.code) {
    case "KeyT":
      return { type: "new_tab" };
    case "KeyN":
      return { type: "new_window" };
    case "KeyW":
      return { type: "close_tab" };
    case "KeyD":
      return { type: "split", dir: "row" };
    case "KeyE":
      return { type: "split", dir: "column" };
    case "KeyB":
      return { type: "toggle_sidebar" };
    default:
      return null;
  }
}
