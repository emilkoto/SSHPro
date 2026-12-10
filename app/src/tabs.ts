// Pestañas y sus paneles, y las operaciones para reorganizarlos: mover un panel junto a
// otro, intercambiar dos, fundir una pestaña en otra, sacar un panel a una pestaña propia.
//
// Son funciones puras sobre la lista de pestañas. Mover un panel solo cambia a qué pestaña
// pertenece y qué sitio ocupa en la distribución: el componente del panel (su sesión y su
// terminal) sigue montado, porque todos los paneles se pintan en una única lista plana
// (SplitView).
import type { Id, SessionKind } from "./ipc";
import {
  insertBeside,
  leaf,
  leafIds,
  removeLeaf,
  renameLeaves,
  swapLeaves,
  type Direction,
  type LayoutNode,
  type PaneId,
} from "./layout";
import type { TabState } from "./useSession";

export type Pane = {
  id: PaneId;
  kind: SessionKind;
  hostId: Id;
  endpointId: Id | null;
  title: string;
  state: TabState;
};

export type Tab = {
  key: string;
  layout: LayoutNode;
  /** Paneles de la pestaña, sin orden significativo (el sitio lo da `layout`). */
  panes: Pane[];
  focused: PaneId;
};

/** Qué se mueve: una pestaña entera o un panel. */
export type DockSource = { kind: "tab"; key: string } | { kind: "pane"; id: PaneId };

/** Dónde se suelta: un lado (o el centro) de un panel, o un hueco de la barra de pestañas. */
export type DockTarget =
  | { kind: "pane"; pane: PaneId; zone: Direction | "center" }
  | { kind: "tabbar"; index: number };

/** Resultado de un movimiento: las pestañas nuevas, la que queda a la vista y qué se movió. */
export type DockResult = { tabs: Tab[]; active: string; moved: PaneId[] };

export const tabOfPane = (tabs: Tab[], pane: PaneId): Tab | undefined =>
  tabs.find((t) => t.panes.some((p) => p.id === pane));

/** La pestaña sin ese panel; null si era el último. */
function withoutPane(tab: Tab, pane: PaneId): Tab | null {
  const layout = removeLeaf(tab.layout, pane);
  if (!layout) return null;
  return {
    ...tab,
    layout,
    panes: tab.panes.filter((p) => p.id !== pane),
    focused: tab.focused === pane ? leafIds(layout)[0] : tab.focused,
  };
}

/** Sustituye (o quita, con null) las pestañas indicadas por clave. */
function replaceTabs(tabs: Tab[], changes: Map<string, Tab | null>): Tab[] {
  const next: Tab[] = [];
  for (const tab of tabs) {
    const change = changes.get(tab.key);
    if (change === undefined) next.push(tab);
    else if (change !== null) next.push(change);
  }
  return next;
}

/** Mueve `pane` al lado `side` de `target` (de la misma pestaña o de otra). */
export function movePaneBeside(
  tabs: Tab[],
  pane: PaneId,
  target: PaneId,
  side: Direction,
): DockResult | null {
  const from = tabOfPane(tabs, pane);
  const to = tabOfPane(tabs, target);
  if (!from || !to || pane === target) return null;
  if (from === to) {
    const rest = removeLeaf(from.layout, pane);
    if (!rest) return null;
    const layout = insertBeside(rest, target, side, leaf(pane));
    return {
      tabs: replaceTabs(tabs, new Map([[from.key, { ...from, layout, focused: pane }]])),
      active: from.key,
      moved: [pane],
    };
  }
  const moved = from.panes.find((p) => p.id === pane)!;
  const dest: Tab = {
    ...to,
    layout: insertBeside(to.layout, target, side, leaf(pane)),
    panes: [...to.panes, moved],
    focused: pane,
  };
  return {
    tabs: replaceTabs(
      tabs,
      new Map([
        [from.key, withoutPane(from, pane)],
        [to.key, dest],
      ]),
    ),
    active: to.key,
    moved: [pane],
  };
}

/** Intercambia de sitio dos paneles; `pane` es el que se mueve y se queda con el foco. */
export function swapPanes(tabs: Tab[], pane: PaneId, target: PaneId): DockResult | null {
  const from = tabOfPane(tabs, pane);
  const to = tabOfPane(tabs, target);
  if (!from || !to || pane === target) return null;
  if (from === to) {
    const layout = swapLeaves(from.layout, pane, target);
    return {
      tabs: replaceTabs(tabs, new Map([[from.key, { ...from, layout, focused: pane }]])),
      active: from.key,
      moved: [pane],
    };
  }
  const a = from.panes.find((p) => p.id === pane)!;
  const b = to.panes.find((p) => p.id === target)!;
  const source: Tab = {
    ...from,
    layout: renameLeaves(from.layout, (id) => (id === pane ? target : id)),
    panes: from.panes.map((p) => (p === a ? b : p)),
    focused: from.focused === pane ? target : from.focused,
  };
  const dest: Tab = {
    ...to,
    layout: renameLeaves(to.layout, (id) => (id === target ? pane : id)),
    panes: to.panes.map((p) => (p === b ? a : p)),
    focused: pane,
  };
  return {
    tabs: replaceTabs(
      tabs,
      new Map([
        [from.key, source],
        [to.key, dest],
      ]),
    ),
    active: to.key,
    moved: [pane],
  };
}

/**
 * Funde la pestaña `key` en la de `target`: sus paneles entran, con su distribución, al lado
 * `side` de ese panel, y la pestaña de origen desaparece.
 */
export function mergeTab(
  tabs: Tab[],
  key: string,
  target: PaneId,
  side: Direction,
): DockResult | null {
  const from = tabs.find((t) => t.key === key);
  const to = tabOfPane(tabs, target);
  if (!from || !to || from === to) return null;
  const dest: Tab = {
    ...to,
    layout: insertBeside(to.layout, target, side, from.layout),
    panes: [...to.panes, ...from.panes],
    focused: from.focused,
  };
  return {
    tabs: replaceTabs(
      tabs,
      new Map<string, Tab | null>([
        [from.key, null],
        [to.key, dest],
      ]),
    ),
    active: to.key,
    moved: from.panes.map((p) => p.id),
  };
}

/**
 * Saca `pane` a una pestaña nueva (`newKey`) colocada en `index`, contado sobre la lista
 * actual. null si no cambiaría nada (el panel ya está solo en ese sitio).
 */
export function detachPane(
  tabs: Tab[],
  pane: PaneId,
  index: number,
  newKey: string,
): DockResult | null {
  const from = tabOfPane(tabs, pane);
  if (!from) return null;
  const at = tabs.indexOf(from);
  const moved = from.panes.find((p) => p.id === pane)!;
  const rest = withoutPane(from, pane);
  if (!rest && (index === at || index === at + 1)) return null;
  const created: Tab = { key: newKey, layout: leaf(pane), panes: [moved], focused: pane };
  const next: Tab[] = [];
  tabs.forEach((tab, i) => {
    if (i === index) next.push(created);
    if (tab !== from) next.push(tab);
    else if (rest) next.push(rest);
  });
  if (index >= tabs.length) next.push(created);
  return { tabs: next, active: newKey, moved: [pane] };
}

/** Lleva la pestaña `key` a la posición `index` de la lista resultante. */
export function moveTab(tabs: Tab[], key: string, index: number): Tab[] {
  const at = tabs.findIndex((t) => t.key === key);
  const to = Math.max(0, Math.min(tabs.length - 1, index));
  if (at < 0 || at === to) return tabs;
  const next = tabs.filter((t) => t.key !== key);
  next.splice(to, 0, tabs[at]);
  return next;
}

/** Ordena las pestañas según `keys`; las que no estén en la lista van al final. */
export function orderTabs(tabs: Tab[], keys: string[]): Tab[] {
  const rank = (tab: Tab) => {
    const i = keys.indexOf(tab.key);
    return i < 0 ? keys.length : i;
  };
  const next = [...tabs].sort((a, b) => rank(a) - rank(b));
  return next.every((tab, i) => tab === tabs[i]) ? tabs : next;
}

/** El movimiento que corresponde a soltar `source` en `target`; null si no es válido. */
export function planDrop(
  tabs: Tab[],
  source: DockSource,
  target: DockTarget,
  newKey: string,
): DockResult | null {
  if (target.kind === "tabbar") {
    return source.kind === "pane" ? detachPane(tabs, source.id, target.index, newKey) : null;
  }
  if (source.kind === "tab") {
    return target.zone === "center" ? null : mergeTab(tabs, source.key, target.pane, target.zone);
  }
  return target.zone === "center"
    ? swapPanes(tabs, source.id, target.pane)
    : movePaneBeside(tabs, source.id, target.pane, target.zone);
}
