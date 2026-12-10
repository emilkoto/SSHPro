// Arrastrar archivos entre los dos paneles de la vista dividida de SFTP (este equipo ↔ servidor).
//
// Con eventos de puntero y no con el arrastre HTML5: en Tauri el webview intercepta el
// arrastre nativo para los archivos que llegan de Finder/Explorer (dragDrop.ts) y los eventos
// `dragover`/`drop` de HTML5 no son fiables (ver pointerDrag.ts).
//
// Cada panel lleva `data-file-zone="local" | "remote"`, y sus filas de carpeta
// `data-zone-dir="<ruta>"`: soltar sobre el panel es soltar en su carpeta actual (`dir: null`).
import type { PointerEvent as ReactPointerEvent } from "react";
import { startPointerDrag } from "./pointerDrag";

export type FileSide = "local" | "remote";
/** Dónde se suelta: `dir` es la carpeta de la fila bajo el puntero, o null = la carpeta abierta. */
export type FileDrop = { side: FileSide; dir: string | null };
export type FileDragPosition = { x: number; y: number; target: FileDrop | null };

type Options = {
  source: FileSide;
  /** Contenedor de los dos paneles: solo se puede soltar dentro de él. */
  root: () => HTMLElement | null;
  /** ¿Se puede soltar ahí ahora mismo? (sesión conectada, carpeta abierta…) */
  canDrop: (target: FileDrop) => boolean;
  /** El clic ha pasado a ser un arrastre. */
  onStart: () => void;
  /** Cada movimiento; null al terminar (se suelte o se cancele). */
  onChange: (position: FileDragPosition | null) => void;
  onDrop: (target: FileDrop) => void;
};

/** Llamar desde `onPointerDown` de una fila. No hace nada hasta que el puntero se mueve. */
export function startFileDrag(e: ReactPointerEvent, options: Options) {
  if (e.button !== 0 || !e.isPrimary || e.ctrlKey) return;
  if ((e.target as HTMLElement).closest("input, button")) return;
  const zoneAt = (x: number, y: number): { zone: HTMLElement; target: FileDrop } | null => {
    const root = options.root();
    const el = document.elementFromPoint(x, y);
    const zone = el?.closest<HTMLElement>("[data-file-zone]");
    if (!root || !el || !zone || !root.contains(zone)) return null;
    const side = zone.dataset.fileZone as FileSide;
    if (side === options.source) return null; // dentro del mismo panel no se mueve nada
    const row = el.closest<HTMLElement>("[data-zone-dir]");
    const target = { side, dir: row && zone.contains(row) ? (row.dataset.zoneDir ?? null) : null };
    return options.canDrop(target) ? { zone, target } : null;
  };

  startPointerDrag(e, {
    bodyClass: "is-dragging-files",
    onStart: options.onStart,
    onMove: (ev) => {
      const hit = zoneAt(ev.clientX, ev.clientY);
      const list = hit?.zone.querySelector<HTMLElement>(".sftp-list");
      if (list) {
        // Desplazamiento automático cerca de los bordes del listado de destino.
        const r = list.getBoundingClientRect();
        if (ev.clientY < r.top + 28) list.scrollTop -= 14;
        else if (ev.clientY > r.bottom - 28) list.scrollTop += 14;
      }
      options.onChange({ x: ev.clientX, y: ev.clientY, target: hit?.target ?? null });
    },
    onEnd: (ev) => {
      options.onChange(null);
      const hit = ev ? zoneAt(ev.clientX, ev.clientY) : null;
      if (hit) options.onDrop(hit.target);
    },
  });
}
