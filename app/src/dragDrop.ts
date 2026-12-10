// Arrastrar archivos desde Finder/Explorer a un panel SFTP.
//
// En Tauri las rutas locales llegan por `onDragDropEvent` (una suscripción para
// toda la ventana); aquí se reparte cada evento al panel que hay bajo el cursor.
// La posición llega en píxeles físicos en Windows (se divide entre
// `devicePixelRatio`) pero en puntos lógicos en macOS, aunque Tauri la declare
// física: wry pasa tal cual las coordenadas de la vista. Dividirla allí la deja
// a la mitad en pantallas Retina y el archivo cae fuera del panel.
//
// En el navegador (núcleo simulado) no hay rutas locales: se aceptan los
// arrastres HTML5 inventando una ruta por archivo, y `window.__sshproDrop`
// permite simular la secuencia completa desde la consola:
//   __sshproDrop(["/tmp/a.txt", "/tmp/fotos"], 900, 400)   // x, y en píxeles CSS
import { backend, insideTauri } from "./ipc";
import { isMac } from "./shortcuts";

export type DropTarget = {
  /** Raíz del panel; lleva `data-drop-pane`. Las filas de carpeta llevan `data-drop-dir`. */
  element: HTMLElement;
  /** Mientras se arrastra por encima: `dir` es la carpeta de la fila bajo el cursor, o null. */
  onHover: (hover: { dir: string | null } | null) => void;
  onDrop: (paths: string[], dir: string | null) => void;
};

export type DragDropInput =
  | { type: "enter" | "over"; x: number; y: number } // píxeles CSS
  | { type: "drop"; x: number; y: number; paths: string[] }
  | { type: "leave" };

const targets = new Set<DropTarget>();
let hovered: DropTarget | null = null;
let hoveredDir: string | null = null;
let stop: (() => void) | null = null;

function hitTest(x: number, y: number): { target: DropTarget; dir: string | null } | null {
  // `elementFromPoint` respeta lo que haya encima (un diálogo, otra pestaña oculta).
  const el = document.elementFromPoint(x, y);
  if (el) {
    for (const target of targets) {
      if (!target.element.contains(el)) continue;
      const row = el.closest<HTMLElement>("[data-drop-dir]");
      return { target, dir: row && target.element.contains(row) ? (row.dataset.dropDir ?? null) : null };
    }
    return null;
  }
  // Sin elemento bajo el punto (fuera del documento): rectángulos de los paneles.
  for (const target of targets) {
    const r = target.element.getBoundingClientRect();
    if (r.width > 0 && x >= r.left && x < r.right && y >= r.top && y < r.bottom) {
      return { target, dir: null };
    }
  }
  return null;
}

function setHover(target: DropTarget | null, dir: string | null) {
  if (hovered === target && hoveredDir === dir) return;
  if (hovered && hovered !== target) hovered.onHover(null);
  hovered = target;
  hoveredDir = dir;
  target?.onHover({ dir });
}

/** Punto de entrada común a Tauri, al arrastre HTML5 del navegador y al simulador. */
export function dispatchDragDrop(ev: DragDropInput) {
  if (ev.type === "leave") {
    setHover(null, null);
    return;
  }
  const hit = hitTest(ev.x, ev.y);
  if (ev.type === "drop") {
    setHover(null, null);
    if (hit && ev.paths.length > 0) hit.target.onDrop(ev.paths, hit.dir);
    return;
  }
  setHover(hit?.target ?? null, hit?.dir ?? null);
}

function listenTauri(): () => void {
  let unlisten: (() => void) | null = null;
  let cancelled = false;
  void import("@tauri-apps/api/webview")
    .then(({ getCurrentWebview }) =>
      getCurrentWebview().onDragDropEvent(({ payload }) => {
        if (payload.type === "leave") return dispatchDragDrop({ type: "leave" });
        const scale = isMac ? 1 : window.devicePixelRatio || 1;
        const x = payload.position.x / scale;
        const y = payload.position.y / scale;
        if (payload.type === "drop") dispatchDragDrop({ type: "drop", x, y, paths: payload.paths });
        else dispatchDragDrop({ type: payload.type, x, y });
      }),
    )
    .then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    })
    .catch(() => {});
  return () => {
    cancelled = true;
    unlisten?.();
  };
}

/** Solo con el núcleo simulado: arrastre HTML5 y un gancho para la consola. */
function listenBrowser(): () => void {
  const hasFiles = (e: DragEvent) => Boolean(e.dataTransfer?.types.includes("Files"));
  const onOver = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dispatchDragDrop({ type: "over", x: e.clientX, y: e.clientY });
  };
  const onDrop = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    const paths = [...(e.dataTransfer?.files ?? [])].map((f) => `/simulado/${f.name}`);
    dispatchDragDrop({ type: "drop", x: e.clientX, y: e.clientY, paths });
  };
  const onLeave = (e: DragEvent) => {
    if (e.relatedTarget === null) dispatchDragDrop({ type: "leave" });
  };
  window.addEventListener("dragover", onOver);
  window.addEventListener("drop", onDrop);
  window.addEventListener("dragleave", onLeave);

  const simulate = (paths: string[], x: number, y: number, hoverMs = 600) => {
    dispatchDragDrop({ type: "enter", x, y });
    window.setTimeout(() => dispatchDragDrop({ type: "drop", x, y, paths }), hoverMs);
  };
  const hook = window as unknown as Record<string, unknown>;
  hook.__sshproDrop = simulate;
  hook.__sshproDragDrop = dispatchDragDrop;

  return () => {
    window.removeEventListener("dragover", onOver);
    window.removeEventListener("drop", onDrop);
    window.removeEventListener("dragleave", onLeave);
    delete hook.__sshproDrop;
    delete hook.__sshproDragDrop;
  };
}

/** Registra un panel como destino mientras esté conectado y a la vista. */
export function registerDropTarget(target: DropTarget): () => void {
  targets.add(target);
  if (!stop) {
    if (insideTauri) stop = listenTauri();
    else if (backend.isMock) stop = listenBrowser();
  }
  return () => {
    targets.delete(target);
    if (hovered === target) {
      hovered = null;
      hoveredDir = null;
    }
    if (targets.size === 0 && stop) {
      stop();
      stop = null;
    }
  };
}
