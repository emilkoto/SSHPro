// Atajos de paneles. Regla: Ctrl+D a secas SIEMPRE llega al shell remoto.
//   macOS:          ⌘D dividir a la derecha · ⇧⌘D dividir abajo · ⇧⌘W cerrar panel · ⌥⌘flechas foco
//   Windows/Linux:  Ctrl+Shift+D derecha · Ctrl+Shift+E abajo · Ctrl+Shift+W cerrar · Ctrl+Alt+flechas foco
import type { Direction } from "./layout";

export const isMac =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform);

export type PaneCommand =
  | { type: "split"; dir: "row" | "column" }
  | { type: "close" }
  | { type: "focus"; dir: Direction };

export const SHORTCUT_LABEL = isMac
  ? { splitRight: "⌘D", splitDown: "⇧⌘D", close: "⇧⌘W" }
  : { splitRight: "Ctrl+Shift+D", splitDown: "Ctrl+Shift+E", close: "Ctrl+Shift+W" };

const ARROWS: Record<string, Direction> = {
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
};

export function matchPaneCommand(e: KeyboardEvent): PaneCommand | null {
  const arrow = ARROWS[e.key];
  if (isMac) {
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
