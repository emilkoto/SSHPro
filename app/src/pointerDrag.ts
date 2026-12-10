// Arrastre con eventos de puntero, común a la barra lateral (hosts), SFTP (archivos) y
// pestañas/paneles.
//
// No se usa el arrastre HTML5: en Tauri el webview intercepta el arrastre nativo para los
// archivos que llegan de Finder/Explorer (dragDrop.ts) y `dragover`/`drop` no son fiables.

/** Píxeles que hay que mover el puntero para que un clic pase a ser un arrastre. */
export const DRAG_THRESHOLD = 6;

type Options = {
  /** Clase de `body` mientras dura el arrastre (cursor). */
  bodyClass: string;
  /** El clic ha pasado a ser un arrastre. */
  onStart?: () => void;
  /** Cada movimiento, ya como arrastre. */
  onMove: (ev: PointerEvent) => void;
  /** Fin del arrastre: el evento al soltar, o null si se canceló (Escape, ventana sin foco…). */
  onEnd: (ev: PointerEvent | null) => void;
};

/**
 * Llamar desde `onPointerDown`. No hace nada hasta que el puntero pasa el umbral, así que un
 * clic normal sigue siendo un clic. El `click` que sigue a soltar un arrastre se descarta.
 */
export function startPointerDrag(e: { clientX: number; clientY: number }, options: Options) {
  const startX = e.clientX;
  const startY = e.clientY;
  let active = false;

  const onMove = (ev: PointerEvent) => {
    if (!active) {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD) return;
      active = true;
      document.body.classList.add(options.bodyClass);
      options.onStart?.();
    }
    options.onMove(ev);
  };

  const finish = (ev: PointerEvent | null) => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("blur", onCancel);
    if (!active) return;
    document.body.classList.remove(options.bodyClass);
    // El `click` que sigue a soltar no debe seleccionar ni abrir nada.
    const swallow = (click: Event) => {
      click.stopPropagation();
      click.preventDefault();
    };
    window.addEventListener("click", swallow, true);
    window.setTimeout(() => window.removeEventListener("click", swallow, true), 0);
    options.onEnd(ev);
  };
  const onUp = (ev: PointerEvent) => finish(ev);
  const onCancel = () => finish(null);
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape" || !active) return;
    ev.preventDefault();
    ev.stopPropagation();
    finish(null);
  };

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onCancel);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("blur", onCancel);
}
