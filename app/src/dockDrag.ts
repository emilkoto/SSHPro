// Reorganizar pestañas y paneles arrastrando.
//
//   · Una pestaña arrastrada por la barra se reordena en vivo; soltada sobre un lado de un
//     panel de la pestaña a la vista, se funde en ella por ese lado.
//   · Un panel (se coge por su cabecera) soltado sobre un lado de otro panel se coloca ahí;
//     sobre el centro, los dos se intercambian; sobre la barra de pestañas, pasa a una
//     pestaña propia en ese hueco.
//   · Quedarse un momento sobre el título de otra pestaña la trae al frente, para soltar en ella.
//
// Mientras se arrastra se enseña dónde quedará lo que se suelta: es el rectángulo que resulta
// de aplicar de verdad el movimiento (tabs.ts) a la distribución actual. Si algún panel
// quedara por debajo del tamaño mínimo, esa zona no se ofrece.
//
// El estado del arrastre va en un almacén propio (no en el de App): cada movimiento del
// puntero solo repinta la capa `DockOverlay`, no los paneles.
import type { PointerEvent as ReactPointerEvent } from "react";
import { bounds, computeLayout, dropZone, fitsMin, type PaneId, type Rect } from "./layout";
import { startPointerDrag } from "./pointerDrag";
import {
  moveTab,
  orderTabs,
  planDrop,
  tabOfPane,
  type DockSource,
  type DockTarget,
  type Tab,
} from "./tabs";

/** Tiempo sobre el título de otra pestaña hasta que pasa al frente. */
const SWITCH_MS = 600;

/** Rectángulo en píxeles de la ventana. */
export type Box = { left: number; top: number; width: number; height: number };

export type DockDragView = {
  label: string;
  x: number;
  y: number;
  /** Se puede soltar aquí. */
  ok: boolean;
  /** Dónde quedará lo arrastrado. */
  preview: Box | null;
  /** El panel que se está moviendo, si está a la vista. */
  origin: Box | null;
  /** Hueco de la barra de pestañas donde se crearía la pestaña nueva. */
  marker: { left: number; top: number; height: number } | null;
};

type Env = {
  tabs: () => Tab[];
  activeKey: () => string | null;
  setTabs: (update: (prev: Tab[]) => Tab[]) => void;
  setActiveKey: (key: string) => void;
  tabbar: () => HTMLElement | null;
  /** Contenedor de los paneles de la pestaña a la vista. */
  stage: () => HTMLElement | null;
  newTabKey: () => string;
  /** Empieza (o termina, con null) un arrastre. */
  onSource: (source: DockSource | null) => void;
};

export type DockDrag = {
  subscribe: (listener: () => void) => () => void;
  get: () => DockDragView | null;
  /** Llamar desde `onPointerDown` de una pestaña o de la cabecera de un panel. */
  start: (e: ReactPointerEvent, source: DockSource, label: string) => void;
};

const inside = (r: DOMRect, x: number, y: number) =>
  x >= r.left && x < r.right && y >= r.top && y < r.bottom;
const middle = (r: DOMRect) => r.left + r.width / 2;

const toBox = (r: Rect, stage: DOMRect): Box => ({
  left: stage.left + r.x * stage.width,
  top: stage.top + r.y * stage.height,
  width: r.w * stage.width,
  height: r.h * stage.height,
});

export function createDockDrag(env: Env): DockDrag {
  let view: DockDragView | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: DockDragView | null) => {
    view = next;
    for (const listener of [...listeners]) listener();
  };

  const tabElements = () => {
    const els = [...(env.tabbar()?.querySelectorAll<HTMLElement>("[data-tab-key]") ?? [])];
    return els.map((el) => ({ key: el.dataset.tabKey ?? "", rect: el.getBoundingClientRect() }));
  };

  /** Dónde se soltaría `source` con el puntero en (x, y), y qué enseñar. */
  const hover = (source: DockSource, x: number, y: number) => {
    const none = { target: null as DockTarget | null, preview: null as Box | null, marker: null as DockDragView["marker"] };
    const tabs = env.tabs();
    const bar = env.tabbar()?.getBoundingClientRect();
    if (bar && inside(bar, x, y)) {
      if (source.kind !== "pane") return none;
      const els = tabElements();
      if (els.length === 0) return none;
      const index = els.filter((el) => x > middle(el.rect)).length;
      const target: DockTarget = { kind: "tabbar", index };
      if (!planDrop(tabs, source, target, "")) return none;
      const left = index < els.length ? els[index].rect.left : els[els.length - 1].rect.right;
      return { ...none, target, marker: { left, top: bar.top, height: bar.height } };
    }

    const stage = env.stage()?.getBoundingClientRect();
    const active = tabs.find((t) => t.key === env.activeKey());
    if (!stage || !active || stage.width <= 0 || stage.height <= 0 || !inside(stage, x, y)) {
      return none;
    }
    const u = (x - stage.left) / stage.width;
    const v = (y - stage.top) / stage.height;
    const { rects } = computeLayout(active.layout);
    for (const [pane, r] of rects) {
      if (u < r.x || u >= r.x + r.w || v < r.y || v >= r.y + r.h) continue;
      // Una pestaña no se intercambia con un panel: sin zona central.
      const zone = dropZone((u - r.x) / r.w, (v - r.y) / r.h, source.kind === "pane");
      const target: DockTarget = { kind: "pane", pane, zone };
      const plan = planDrop(tabs, source, target, "");
      const result = plan?.tabs.find((t) => t.key === plan.active);
      if (!plan || !result) return none;
      const after = computeLayout(result.layout).rects;
      // Un intercambio deja cada sitio con el tamaño que ya tenía: no hay nada que comprobar.
      if (zone !== "center" && !fitsMin(after, [...plan.moved, pane], stage.width, stage.height)) {
        return none;
      }
      const landing = bounds(after, plan.moved);
      return { ...none, target, preview: landing && toBox(landing, stage) };
    }
    return none;
  };

  /** Rectángulo en pantalla del panel que se arrastra, si su pestaña está a la vista. */
  const originBox = (pane: PaneId): Box | null => {
    const stage = env.stage()?.getBoundingClientRect();
    const tab = tabOfPane(env.tabs(), pane);
    if (!stage || !tab || tab.key !== env.activeKey()) return null;
    const r = computeLayout(tab.layout).rects.get(pane);
    return r ? toBox(r, stage) : null;
  };

  const start: DockDrag["start"] = (e, source, label) => {
    if (e.button !== 0 || !e.isPrimary || e.ctrlKey) return;
    const order = env.tabs().map((t) => t.key);
    let switchKey: string | null = null;
    let switchTimer: number | undefined;

    /** Pestaña arrastrada por la barra: ocupa el hueco que marca el puntero. */
    const reorder = (key: string, x: number) => {
      const els = tabElements();
      const at = els.findIndex((el) => el.key === key);
      if (at < 0) return;
      let to = at;
      while (to + 1 < els.length && x > middle(els[to + 1].rect)) to++;
      if (to === at) while (to > 0 && x < middle(els[to - 1].rect)) to--;
      if (to !== at) env.setTabs((prev) => moveTab(prev, key, to));
    };

    /** Sobre el título de otra pestaña: al rato pasa al frente. */
    const dwell = (x: number, y: number) => {
      const bar = env.tabbar()?.getBoundingClientRect();
      const over = bar && inside(bar, x, y) ? tabElements().find((el) => inside(el.rect, x, y)) : undefined;
      const key =
        over && over.key !== env.activeKey() && !(source.kind === "tab" && over.key === source.key)
          ? over.key
          : null;
      if (key === switchKey) return;
      switchKey = key;
      window.clearTimeout(switchTimer);
      if (key !== null) switchTimer = window.setTimeout(() => env.setActiveKey(key), SWITCH_MS);
    };

    startPointerDrag(e, {
      bodyClass: "is-dragging-dock",
      onStart: () => env.onSource(source),
      onMove: (ev) => {
        const { clientX: x, clientY: y } = ev;
        const bar = env.tabbar()?.getBoundingClientRect();
        const onBar = Boolean(bar && inside(bar, x, y));
        if (source.kind === "tab" && onBar) reorder(source.key, x);
        dwell(x, y);
        const { target, preview, marker } = hover(source, x, y);
        publish({
          label,
          x,
          y,
          // Una pestaña sobre la barra siempre se puede soltar: ya está reordenada.
          ok: target !== null || (source.kind === "tab" && onBar),
          preview,
          marker,
          origin: source.kind === "pane" ? originBox(source.id) : null,
        });
      },
      onEnd: (ev) => {
        window.clearTimeout(switchTimer);
        publish(null);
        env.onSource(null);
        const bar = env.tabbar()?.getBoundingClientRect();
        const target = ev ? hover(source, ev.clientX, ev.clientY).target : null;
        if (target) {
          const key = target.kind === "tabbar" ? env.newTabKey() : "";
          const plan = planDrop(env.tabs(), source, target, key);
          if (plan) {
            env.setTabs((prev) => planDrop(prev, source, target, key)?.tabs ?? prev);
            env.setActiveKey(plan.active);
            return;
          }
        }
        // Cancelado, o soltado fuera de la barra sin destino: las pestañas vuelven a su orden.
        const keep = source.kind === "tab" && ev && bar && inside(bar, ev.clientX, ev.clientY);
        if (source.kind === "tab" && !keep) env.setTabs((prev) => orderTabs(prev, order));
      },
    });
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get: () => view,
    start,
  };
}
