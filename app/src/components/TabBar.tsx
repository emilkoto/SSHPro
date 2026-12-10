// Barra de pestañas. Una pestaña se arrastra para reordenarla y, si se saca de
// la barra, para llevársela a otra ventana (o a una nueva), como en un navegador.
import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import type { ScreenPoint } from "../ipc";
import { IconClose, IconGrid, IconSftp } from "../icons";
import type { TabState } from "../useSession";

export type TabView = {
  key: string;
  title: string;
  state: TabState;
  sftp: boolean;
  /** Paneles de la pestaña. */
  count: number;
};

type Props = {
  tabs: TabView[];
  /** null = vista "Hosts". */
  activeKey: string | null;
  /** Una pestaña arrastrada desde otra ventana está sobre esta barra. */
  dropTarget: boolean;
  onSelect: (key: string | null) => void;
  onClose: (key: string) => void;
  /** Mueve la pestaña a la posición `index`. */
  onReorder: (key: string, index: number) => void;
  /** La pestaña se soltó fuera de la barra, en ese punto de la pantalla. */
  onDropOutside: (key: string, point: ScreenPoint) => void;
  /** Se está arrastrando fuera de la barra; null cuando vuelve a ella o se cancela. */
  onDragOutside: (point: ScreenPoint | null) => void;
  onMenu: (key: string, e: MouseEvent) => void;
};

const STATE_LABEL: Record<TabState, string> = {
  connecting: "Conectando",
  attention: "Esperando tu respuesta",
  connected: "Conectado",
  closed: "Desconectado",
};

/** Píxeles que hay que mover el puntero para que un clic pase a ser un arrastre. */
const DRAG_START = 6;
/** Margen alrededor de la barra dentro del cual la pestaña sigue en ella. */
const BAR_SLACK = 28;
/** Cada cuánto se avisa de por dónde va un arrastre fuera de la barra. */
const OUTSIDE_INTERVAL = 80;

type Drag = { key: string; out: boolean; x: number; y: number };

export function TabBar({
  tabs,
  activeKey,
  dropTarget,
  onSelect,
  onClose,
  onReorder,
  onDropOutside,
  onDragOutside,
  onMenu,
}: Props) {
  const barRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  /** El clic que sigue a soltar un arrastre no debe seleccionar nada. */
  const swallowClick = useRef(false);
  const stopDrag = useRef<(() => void) | null>(null);
  const handlers = useRef({ onReorder, onDropOutside, onDragOutside });
  handlers.current = { onReorder, onDropOutside, onDragOutside };

  useEffect(() => () => stopDrag.current?.(), []);

  const startDrag = (e: PointerEvent<HTMLDivElement>, key: string) => {
    if (e.button !== 0 || (e.target as Element).closest(".tab__close")) return;
    stopDrag.current?.();
    const tab = e.currentTarget;
    const pointer = e.pointerId;
    const origin = { x: e.clientX, y: e.clientY };
    let dragging = false;
    let outside = false;
    let lastReport = 0;

    const stop = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey, true);
      if (tab.hasPointerCapture(pointer)) tab.releasePointerCapture(pointer);
      stopDrag.current = null;
      setDrag(null);
    };

    const cancel = () => {
      stop();
      if (outside) handlers.current.onDragOutside(null);
    };

    const onMove = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== pointer) return;
      if (!dragging) {
        if (Math.hypot(ev.clientX - origin.x, ev.clientY - origin.y) < DRAG_START) return;
        dragging = true;
        // Con la captura, los eventos siguen llegando con el puntero fuera de la ventana.
        try {
          tab.setPointerCapture(pointer);
        } catch {
          /* el puntero ya se soltó */
        }
      }
      const bar = barRef.current?.getBoundingClientRect();
      if (!bar) return;
      const inWindow =
        ev.clientX >= 0 &&
        ev.clientY >= 0 &&
        ev.clientX < window.innerWidth &&
        ev.clientY < window.innerHeight;
      const inBar =
        inWindow && ev.clientY >= bar.top - BAR_SLACK && ev.clientY <= bar.bottom + BAR_SLACK;
      setDrag({ key, out: !inBar, x: ev.clientX, y: ev.clientY });

      if (!inBar) {
        outside = true;
        const now = performance.now();
        if (now - lastReport >= OUTSIDE_INTERVAL) {
          lastReport = now;
          handlers.current.onDragOutside({ x: ev.screenX, y: ev.screenY });
        }
        return;
      }
      if (outside) {
        outside = false;
        handlers.current.onDragOutside(null);
      }
      // Dentro de la barra: la pestaña cambia de sitio al pasar la mitad de su vecina.
      const items = [...(barRef.current?.querySelectorAll<HTMLElement>("[data-tab]") ?? [])];
      const from = items.findIndex((el) => el.dataset.tab === key);
      if (from < 0) return;
      const middle = (el: HTMLElement) => {
        const r = el.getBoundingClientRect();
        return r.left + r.width / 2;
      };
      let to = from;
      while (to > 0 && ev.clientX < middle(items[to - 1])) to--;
      while (to < items.length - 1 && ev.clientX > middle(items[to + 1])) to++;
      if (to !== from) handlers.current.onReorder(key, to);
    };

    const onUp = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== pointer) return;
      const wasOutside = outside;
      stop();
      if (!dragging) return;
      swallowClick.current = true;
      window.setTimeout(() => (swallowClick.current = false), 0);
      if (wasOutside) handlers.current.onDropOutside(key, { x: ev.screenX, y: ev.screenY });
    };

    const onCancel = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId === pointer) cancel();
    };

    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || !dragging) return;
      ev.preventDefault();
      ev.stopPropagation();
      cancel();
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey, true);
    stopDrag.current = stop;
  };

  const dragged = drag ? tabs.find((t) => t.key === drag.key) : undefined;

  return (
    <div
      ref={barRef}
      className={`tabbar${dropTarget ? " is-drop-target" : ""}`}
      role="tablist"
      aria-label="Sesiones"
      onClickCapture={(e) => {
        if (!swallowClick.current) return;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <button
        role="tab"
        aria-selected={activeKey === null}
        className={`tab tab--home${activeKey === null ? " is-active" : ""}`}
        onClick={() => onSelect(null)}
      >
        <IconGrid /> Hosts
      </button>
      {tabs.map((tab) => {
        const { state, title, sftp, count } = tab;
        const dragging = drag?.key === tab.key;
        return (
          <div
            key={tab.key}
            data-tab={tab.key}
            className={`tab${activeKey === tab.key ? " is-active" : ""}${dragging ? " is-dragging" : ""}${dragging && drag.out ? " is-out" : ""}`}
            onPointerDown={(e) => startDrag(e, tab.key)}
            onContextMenu={(e) => onMenu(tab.key, e)}
            onAuxClick={(e) => {
              if (e.button === 1) onClose(tab.key);
            }}
          >
            <button
              role="tab"
              aria-selected={activeKey === tab.key}
              className="tab__select"
              title={`${title}${sftp ? " (SFTP)" : ""} — ${STATE_LABEL[state]}${count > 1 ? ` · ${count} paneles` : ""}`}
              onClick={() => onSelect(tab.key)}
            >
              <span className={`dot dot--${state}`} aria-hidden="true" />
              {sftp && (
                <span className="tab__kind">
                  <IconSftp size={14} />
                  <span className="sr-only">SFTP: </span>
                </span>
              )}
              <span className="tab__title">{title}</span>
              {count > 1 && (
                <span className="tab__count" aria-label={`${count} paneles`}>
                  {count}
                </span>
              )}
              <span className="sr-only"> ({STATE_LABEL[state]})</span>
            </button>
            <button
              className="icon-btn tab__close"
              aria-label={`Cerrar ${title}`}
              title={count > 1 ? "Cerrar pestaña y sus paneles" : "Cerrar sesión"}
              onClick={() => onClose(tab.key)}
            >
              <IconClose size={12} />
            </button>
          </div>
        );
      })}
      {dropTarget && <div className="tabbar__drop">Suelta aquí para traer la pestaña</div>}

      {drag?.out && dragged && (
        <div className="tab-ghost" style={{ left: drag.x + 14, top: drag.y + 16 }} aria-hidden="true">
          <span className={`dot dot--${dragged.state}`} />
          <span className="tab-ghost__title">{dragged.title}</span>
          <span className="tab-ghost__hint">Suelta para moverla a otra ventana</span>
        </div>
      )}
    </div>
  );
}
