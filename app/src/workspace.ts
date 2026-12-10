// Área de trabajo de una ventana: grupos de pestañas repartidos en pantalla dividida,
// como los grupos de editores de VS Code. Cada pestaña es una sesión (un panel);
// un grupo muestra una de las suyas y varios grupos se ven a la vez.
//
// Todo aquí son funciones puras sobre `Workspace`. Mover una pestaña de grupo no
// toca su panel: la interfaz pinta los paneles en una lista plana y solo cambia
// dónde se ven, así que la sesión sigue abierta.
import type { Id, SessionKind } from "./ipc";
import {
  leaf,
  leafIds,
  removeLeaf,
  setRatio,
  splitLeaf,
  type LayoutNode,
  type PaneId,
  type SplitDir,
} from "./layout";
import type { PaneSnapshot } from "./tabTransfer";
import type { TabState } from "./useSession";

export type Pane = {
  id: PaneId;
  kind: SessionKind;
  hostId: Id;
  endpointId: Id | null;
  title: string;
  state: TabState;
  /** El panel llegó de otra ventana con esta instantánea. */
  adopt?: PaneSnapshot;
};

export type GroupId = string;

export type Group = {
  id: GroupId;
  /** Pestañas en el orden de la barra. */
  tabs: PaneId[];
  /** La que se ve. null: ninguna (el primer grupo muestra entonces la vista "Hosts"). */
  active: PaneId | null;
};

export type Workspace = {
  /** Las hojas del árbol son ids de grupo. */
  layout: LayoutNode;
  groups: Group[];
  /** Paneles en orden de creación. */
  panes: Pane[];
  /** Grupo que tiene el teclado. */
  focused: GroupId;
};

export type Side = "left" | "right" | "top" | "bottom";

/** Dónde poner una pestaña: en un grupo (al final o en `index`) o en un grupo nuevo a un lado de otro. */
export type Place = { group: GroupId; index?: number } | { group: GroupId; side: Side };

let groupSeq = 0;
const newGroup = (tabs: PaneId[] = []): Group => ({
  id: `g${++groupSeq}`,
  tabs,
  active: tabs[0] ?? null,
});

export function emptyWorkspace(): Workspace {
  const group = newGroup();
  return { layout: leaf(group.id), groups: [group], panes: [], focused: group.id };
}

/** El grupo de arriba a la izquierda: el único que ofrece la vista "Hosts". */
export const firstGroupId = (ws: Workspace): GroupId => leafIds(ws.layout)[0];

export const groupOf = (ws: Workspace, pane: PaneId): Group | undefined =>
  ws.groups.find((g) => g.tabs.includes(pane));

export const focusedGroup = (ws: Workspace): Group =>
  ws.groups.find((g) => g.id === ws.focused) ?? ws.groups[0];

/** El panel que tiene el teclado, si lo hay. */
export function focusedPane(ws: Workspace): Pane | undefined {
  const active = focusedGroup(ws).active;
  return active === null ? undefined : ws.panes.find((p) => p.id === active);
}

const mapGroup = (ws: Workspace, id: GroupId, fn: (g: Group) => Group): Group[] =>
  ws.groups.map((g) => (g.id === id ? fn(g) : g));

/** Deja el área coherente: sin grupos vacíos de más, con foco y pestaña activa válidos. */
function settle(ws: Workspace): Workspace {
  let { layout, groups, focused } = ws;
  for (const group of ws.groups) {
    if (group.tabs.length > 0 || groups.length === 1) continue;
    const order = leafIds(layout);
    const next = removeLeaf(layout, group.id);
    if (!next) continue;
    if (focused === group.id) {
      const i = order.indexOf(group.id);
      focused = order[i - 1] ?? order[i + 1] ?? focused;
    }
    layout = next;
    groups = groups.filter((g) => g.id !== group.id);
  }
  const first = leafIds(layout)[0];
  groups = groups.map((g) => {
    const valid = g.active !== null && g.tabs.includes(g.active);
    // Solo el primer grupo puede no enseñar ninguna pestaña teniendo alguna.
    if (valid || (g.active === null && (g.id === first || g.tabs.length === 0))) return g;
    return { ...g, active: g.tabs[0] ?? null };
  });
  if (!groups.some((g) => g.id === focused)) focused = groups[0].id;
  return { ...ws, layout, groups, focused };
}

const DIR: Record<Side, SplitDir> = { left: "row", right: "row", top: "column", bottom: "column" };

/** Coloca en `place` una pestaña que no está en ningún grupo; queda a la vista y con el foco. */
function insert(ws: Workspace, pane: PaneId, place: Place): Workspace {
  if (!ws.groups.some((g) => g.id === place.group)) place = { group: ws.focused };
  if ("side" in place) {
    const group = newGroup([pane]);
    const before = place.side === "left" || place.side === "top";
    return {
      ...ws,
      layout: splitLeaf(ws.layout, place.group, DIR[place.side], group.id, before),
      groups: [...ws.groups, group],
      focused: group.id,
    };
  }
  const { group, index } = place;
  return {
    ...ws,
    groups: mapGroup(ws, group, (g) => {
      const tabs = [...g.tabs];
      tabs.splice(index ?? tabs.length, 0, pane);
      return { ...g, tabs, active: pane };
    }),
    focused: group,
  };
}

/** Saca la pestaña de su grupo; la que se ve pasa a ser su vecina. */
function detach(ws: Workspace, pane: PaneId): Workspace {
  const group = groupOf(ws, pane);
  if (!group) return ws;
  const i = group.tabs.indexOf(pane);
  const tabs = group.tabs.filter((t) => t !== pane);
  const active = group.active === pane ? (tabs[i] ?? tabs[i - 1] ?? null) : group.active;
  return { ...ws, groups: mapGroup(ws, group.id, (g) => ({ ...g, tabs, active })) };
}

/** Pestaña nueva; sin `place`, en el grupo que tiene el foco. */
export function addPane(ws: Workspace, pane: Pane, place?: Place): Workspace {
  if (ws.panes.some((p) => p.id === pane.id)) return ws;
  const next = { ...ws, panes: [...ws.panes, pane] };
  return settle(insert(next, pane.id, place ?? { group: ws.focused }));
}

export function removePane(ws: Workspace, pane: PaneId): Workspace {
  if (!ws.panes.some((p) => p.id === pane)) return ws;
  return settle({ ...detach(ws, pane), panes: ws.panes.filter((p) => p.id !== pane) });
}

/** Lleva una pestaña a otro sitio de la barra, a otro grupo o a un grupo nuevo al lado de uno. */
export function movePane(ws: Workspace, pane: PaneId, place: Place): Workspace {
  const from = groupOf(ws, pane);
  if (!from || !ws.groups.some((g) => g.id === place.group)) return ws;
  if ("side" in place) {
    // Partir un grupo para quedarse con su única pestaña no cambia nada.
    if (from.id === place.group && from.tabs.length === 1) return ws;
  } else if (from.id === place.group) {
    const at = from.tabs.indexOf(pane);
    let index = place.index ?? from.tabs.length;
    if (index > at) index--; // el hueco que deja ella misma
    if (index === at) return activate(ws, from.id, pane);
    place = { group: from.id, index };
  }
  return settle(insert(detach(ws, pane), pane, place));
}

/** Enseña una pestaña (o "Hosts" con null, solo en el primer grupo) y da el foco a su grupo. */
export function activate(ws: Workspace, group: GroupId, pane: PaneId | null): Workspace {
  const target = ws.groups.find((g) => g.id === group);
  if (!target) return ws;
  if (pane === null ? group !== firstGroupId(ws) : !target.tabs.includes(pane)) return ws;
  if (target.active === pane && ws.focused === group) return ws;
  return { ...ws, groups: mapGroup(ws, group, (g) => ({ ...g, active: pane })), focused: group };
}

export function focusGroup(ws: Workspace, group: GroupId): Workspace {
  return ws.focused === group || !ws.groups.some((g) => g.id === group)
    ? ws
    : { ...ws, focused: group };
}

export function updatePane(ws: Workspace, pane: PaneId, fn: (p: Pane) => Pane): Workspace {
  let changed = false;
  const panes = ws.panes.map((p) => {
    if (p.id !== pane) return p;
    const next = fn(p);
    if (next !== p) changed = true;
    return next;
  });
  return changed ? { ...ws, panes } : ws;
}

export function resize(ws: Workspace, split: string, ratio: number): Workspace {
  const layout = setRatio(ws.layout, split, ratio);
  return layout === ws.layout ? ws : { ...ws, layout };
}

/** Pestaña siguiente (o anterior) del grupo con el foco, dando la vuelta. */
export function cycleTab(ws: Workspace, delta: 1 | -1): Workspace {
  const group = focusedGroup(ws);
  if (group.tabs.length === 0) return ws;
  const i = group.active === null ? (delta > 0 ? -1 : 0) : group.tabs.indexOf(group.active);
  const next = group.tabs[(i + delta + group.tabs.length) % group.tabs.length];
  return activate(ws, group.id, next);
}

/** Pestaña número `index` (desde 0) del grupo con el foco; pasado el final, la última. */
export function selectTab(ws: Workspace, index: number): Workspace {
  const group = focusedGroup(ws);
  const pane = group.tabs[Math.min(index, group.tabs.length - 1)];
  return pane ? activate(ws, group.id, pane) : ws;
}
