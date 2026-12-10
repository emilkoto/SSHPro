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
//
// En macOS, ⌘T, ⌘N y ⌘W los recoge además el menú nativo (evento `menu_command`),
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
  | { type: "toggle_sidebar" };

export const SHORTCUT_LABEL = isMac
  ? {
      newTab: "⌘T",
      newWindow: "⌘N",
      closeTab: "⌘W",
      splitRight: "⌘D",
      splitDown: "⇧⌘D",
      sidebar: "⌘B",
    }
  : {
      newTab: "Ctrl+Shift+T",
      newWindow: "Ctrl+Shift+N",
      closeTab: "Ctrl+Shift+W",
      splitRight: "Ctrl+Shift+D",
      splitDown: "Ctrl+Shift+E",
      sidebar: "Ctrl+Shift+B",
    };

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
