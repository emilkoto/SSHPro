// Atajos de teclado. Reglas fijas:
//   · Ctrl+C en macOS SIEMPRE envía ^C (SIGINT) al shell remoto; copiar es ⌘C.
//   · Ctrl+D a secas SIEMPRE llega al shell remoto (EOF).
//   · En Windows/Linux, Ctrl+C copia solo si hay texto seleccionado (y quita la
//     selección, de modo que un segundo Ctrl+C ya envía ^C); sin selección envía ^C.
//
// ┌──────────────────────────┬───────────────────┬──────────────────────────────────┐
// │ Acción                   │ macOS             │ Windows / Linux                  │
// ├──────────────────────────┼───────────────────┼──────────────────────────────────┤
// │ Terminal (TerminalPane, con el foco en el terminal)                             │
// │ Copiar selección         │ ⌘C                │ Ctrl+Shift+C · Ctrl+Insert       │
// │                          │                   │ Ctrl+C (solo si hay selección)   │
// │ Pegar                    │ ⌘V                │ Ctrl+V · Ctrl+Shift+V            │
// │                          │                   │ Shift+Insert                     │
// │ Seleccionar todo         │ ⌘A                │ Ctrl+Shift+A                     │
// │ Limpiar pantalla         │ ⌘K                │ —                                │
// │ Interrumpir (^C, SIGINT) │ Ctrl+C            │ Ctrl+C (sin selección)           │
// │ EOF (^D)                 │ Ctrl+D            │ Ctrl+D                           │
// ├──────────────────────────┼───────────────────┼──────────────────────────────────┤
// │ Pestañas, grupos y ventanas (App, en captura: no llegan al shell) — `matchCommand` │
// │ Pestaña nueva (selector) │ ⌘T                │ Ctrl+Shift+T                     │
// │ Ventana nueva            │ ⌘N                │ Ctrl+Shift+N                     │
// │ Cerrar pestaña           │ ⌘W                │ Ctrl+Shift+W                     │
// │ Pestaña siguiente        │ ⇧⌘] · ⌃Tab        │ Ctrl+Tab                         │
// │ Pestaña anterior         │ ⇧⌘[ · ⌃⇧Tab       │ Ctrl+Shift+Tab                   │
// │ Pestaña n.º 1-9          │ ⌘1…⌘9             │ Alt+1…Alt+9                      │
// │ Poner a la derecha       │ ⌘D                │ Ctrl+Shift+D                     │
// │ Poner abajo              │ ⇧⌘D               │ Ctrl+Shift+E                     │
// │ Foco a otro grupo        │ ⌥⌘flechas         │ Ctrl+Alt+flechas                 │
// │ Barra lateral            │ ⌘B                │ Ctrl+Shift+B                     │
// │ Ajustes                  │ ⌘,                │ Ctrl+,                           │
// └──────────────────────────┴───────────────────┴──────────────────────────────────┘
//
// En macOS, ⌘T, ⌘N, ⌘W y ⌘, los recoge además el menú nativo (evento `menu_command`),
// que también tiene ⇧⌘W para cerrar la ventana.
//
// Sin colisiones: los atajos de terminal usan C, V, A, K e Insert; los de paneles, T, D, E, W
// y flechas. En Windows/Linux Ctrl+A, Ctrl+K, Ctrl+T, Ctrl+W… a secas siguen llegando al shell
// (readline, tmux), por eso allí «seleccionar todo» lleva Shift y no hay «limpiar».
import type { Direction } from "./layout";

export const isMac =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform);

export type PaneCommand =
  | { type: "split"; dir: "row" | "column" }
  | { type: "close" }
  | { type: "focus"; dir: Direction };

export const SHORTCUT_LABEL = isMac
  ? {
      splitRight: "⌘D",
      splitDown: "⇧⌘D",
      close: "⌘W",
      closeTab: "⌘W",
      newTab: "⌘T",
      newWindow: "⌘N",
      sidebar: "⌘B",
      settings: "⌘,",
      copy: "⌘C",
      paste: "⌘V",
      selectAll: "⌘A",
      clear: "⌘K",
    }
  : {
      splitRight: "Ctrl+Shift+D",
      splitDown: "Ctrl+Shift+E",
      close: "Ctrl+Shift+W",
      closeTab: "Ctrl+Shift+W",
      newTab: "Ctrl+Shift+T",
      newWindow: "Ctrl+Shift+N",
      sidebar: "Ctrl+Shift+B",
      settings: "Ctrl+,",
      copy: "Ctrl+Shift+C",
      paste: "Ctrl+Shift+V",
      selectAll: "Ctrl+Shift+A",
      clear: "",
    };

const ARROWS: Record<string, Direction> = {
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
};

/** Lo que estas funciones miran de un `KeyboardEvent` (permite probarlas con objetos sueltos). */
export type KeyLike = Pick<
  KeyboardEvent,
  "key" | "code" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey"
>;

export function matchPaneCommand(e: KeyLike, mac = isMac): PaneCommand | null {
  const arrow = ARROWS[e.key];
  if (mac) {
    if (!e.metaKey || e.ctrlKey) return null;
    if (arrow) return e.altKey && !e.shiftKey ? { type: "focus", dir: arrow } : null;
    if (e.altKey) return null;
    if (e.code === "KeyD") return { type: "split", dir: e.shiftKey ? "column" : "row" };
    if (e.code === "KeyW" && e.shiftKey) return { type: "close" };
    return null;
  }
  if (!e.ctrlKey || e.metaKey) return null;
  if (arrow) return e.altKey && !e.shiftKey ? { type: "focus", dir: arrow } : null;
  if (!e.shiftKey || e.altKey) return null;
  if (e.code === "KeyD") return { type: "split", dir: "row" };
  if (e.code === "KeyE") return { type: "split", dir: "column" };
  if (e.code === "KeyW") return { type: "close" };
  return null;
}

/**
 * Letra de la tecla. Con una distribución latina manda lo que la tecla escribe (Dvorak, AZERTY);
 * con una no latina (cirílico, griego…) `key` no es a-z y se usa la posición física.
 */
function letter(e: KeyLike): string {
  if (/^[a-z]$/i.test(e.key)) return e.key.toLowerCase();
  return /^Key[A-Z]$/.test(e.code) ? e.code.slice(3).toLowerCase() : "";
}

/** ⌘T / Ctrl+Shift+T: abre el selector de pestaña nueva. */
export function matchNewTab(e: KeyLike, mac = isMac): boolean {
  if (letter(e) !== "t" || e.altKey) return false;
  return mac ? e.metaKey && !e.ctrlKey && !e.shiftKey : e.ctrlKey && e.shiftKey && !e.metaKey;
}

/**
 * Qué hace una tecla dentro del terminal:
 *   copy / selectAll / clear → las ejecuta la app y la tecla no llega al shell;
 *   paste → la app no hace nada y deja que el webview pegue (evento `paste` nativo,
 *           que xterm recoge respetando el modo de pegado entre corchetes);
 *   null  → la tecla sigue su camino normal (xterm la envía al shell).
 */
export type TerminalKeyAction = "copy" | "paste" | "selectAll" | "clear";

export function matchTerminalKey(
  e: KeyLike,
  hasSelection: boolean,
  mac = isMac,
): TerminalKeyAction | null {
  if (e.altKey) return null;
  const k = letter(e);
  if (mac) {
    // Solo ⌘ a secas: Ctrl+C, Ctrl+V, Ctrl+A… son del shell remoto.
    if (!e.metaKey || e.ctrlKey || e.shiftKey) return null;
    if (k === "c") return "copy";
    if (k === "v") return "paste";
    if (k === "a") return "selectAll";
    if (k === "k") return "clear";
    return null;
  }
  if (e.metaKey) return null;
  if (e.key === "Insert") {
    if (e.shiftKey && !e.ctrlKey) return "paste";
    if (e.ctrlKey && !e.shiftKey) return "copy";
    return null;
  }
  if (!e.ctrlKey) return null;
  if (e.shiftKey) {
    if (k === "c") return "copy";
    if (k === "v") return "paste";
    if (k === "a") return "selectAll";
    return null;
  }
  // Ctrl+C: copia si hay selección; si no, null y xterm envía ^C.
  if (k === "c") return hasSelection ? "copy" : null;
  if (k === "v") return "paste";
  return null;
}

// --- Pestañas, grupos y ventanas --------------------------------------------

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

/** "Digit3" → 2; null si no es un dígito del 1 al 9. */
function digit(code: string): number | null {
  const m = /^Digit([1-9])$/.exec(code);
  return m ? Number(m[1]) - 1 : null;
}

export function matchCommand(e: KeyLike, mac = isMac): Command | null {
  // Ctrl+Tab no lo usa ningún shell: vale en todas partes.
  if (e.code === "Tab" && e.ctrlKey && !e.metaKey && !e.altKey) {
    return { type: "cycle", delta: e.shiftKey ? -1 : 1 };
  }
  // Ctrl+, tampoco: es el atajo de ajustes en todas partes.
  const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (e.code === "Comma" && mod && !e.altKey && !e.shiftKey) return { type: "settings" };
  if (matchNewTab(e, mac)) return { type: "new_tab" };
  const pane = matchPaneCommand(e, mac);
  if (pane?.type === "split" || pane?.type === "focus") return pane;
  const n = digit(e.code);
  const k = letter(e);
  if (mac) {
    if (!e.metaKey || e.ctrlKey || e.altKey) return null;
    if (e.shiftKey) {
      if (e.code === "BracketRight") return { type: "cycle", delta: 1 };
      if (e.code === "BracketLeft") return { type: "cycle", delta: -1 };
      return null;
    }
    if (n !== null) return { type: "select", index: n };
    if (k === "n") return { type: "new_window" };
    if (k === "w") return { type: "close_tab" };
    if (k === "b") return { type: "toggle_sidebar" };
    return null;
  }
  if (e.metaKey) return null;
  if (e.altKey && !e.ctrlKey && !e.shiftKey && n !== null) return { type: "select", index: n };
  if (!e.ctrlKey || !e.shiftKey || e.altKey) return null;
  if (k === "n") return { type: "new_window" };
  if (k === "w") return { type: "close_tab" };
  if (k === "b") return { type: "toggle_sidebar" };
  return null;
}
