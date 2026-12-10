// Árbol de distribución de una pestaña: nodos divididos y paneles hoja.
// Los paneles se pintan en una lista plana con posiciones absolutas calculadas
// desde este árbol, de modo que reorganizarlo nunca desmonta un terminal.

export type PaneId = string;
export type SplitDir = "row" | "column"; // row = lado a lado; column = uno sobre otro

export type LayoutNode =
  | { kind: "leaf"; pane: PaneId }
  | { kind: "split"; id: string; dir: SplitDir; ratio: number; a: LayoutNode; b: LayoutNode };

/** Rectángulo en fracciones (0..1) del contenedor de la pestaña. */
export type Rect = { x: number; y: number; w: number; h: number };

export type Divider = {
  splitId: string;
  dir: SplitDir;
  /** Rectángulo del nodo dividido completo. */
  area: Rect;
  ratio: number;
  node: LayoutNode;
};

export type Direction = "left" | "right" | "up" | "down";

/** Tamaño mínimo de un panel en píxeles. */
export const MIN_PANE_W = 180;
export const MIN_PANE_H = 110;

let splitSeq = 0;

export const leaf = (pane: PaneId): LayoutNode => ({ kind: "leaf", pane });

export function leafIds(node: LayoutNode): PaneId[] {
  return node.kind === "leaf" ? [node.pane] : [...leafIds(node.a), ...leafIds(node.b)];
}

/** Sustituye la hoja `target` por una división que la contiene junto a `added`. */
export function splitLeaf(
  node: LayoutNode,
  target: PaneId,
  dir: SplitDir,
  added: PaneId,
): LayoutNode {
  return insertBeside(node, target, dir === "row" ? "right" : "down", leaf(added));
}

/**
 * Divide la hoja `target` a partes iguales y pone el subárbol `added` en su lado `side`.
 * `added` puede ser un panel suelto o la distribución entera de otra pestaña.
 */
export function insertBeside(
  node: LayoutNode,
  target: PaneId,
  side: Direction,
  added: LayoutNode,
): LayoutNode {
  if (node.kind === "leaf") {
    if (node.pane !== target) return node;
    const dir: SplitDir = side === "left" || side === "right" ? "row" : "column";
    const first = side === "left" || side === "up";
    return {
      kind: "split",
      id: `s${++splitSeq}`,
      dir,
      ratio: 0.5,
      a: first ? added : node,
      b: first ? node : added,
    };
  }
  const a = insertBeside(node.a, target, side, added);
  const b = a === node.a ? insertBeside(node.b, target, side, added) : node.b;
  return a === node.a && b === node.b ? node : { ...node, a, b };
}

/** Cambia el panel de cada hoja según `rename`; el resto del árbol queda igual. */
export function renameLeaves(node: LayoutNode, rename: (pane: PaneId) => PaneId): LayoutNode {
  if (node.kind === "leaf") {
    const pane = rename(node.pane);
    return pane === node.pane ? node : leaf(pane);
  }
  const a = renameLeaves(node.a, rename);
  const b = renameLeaves(node.b, rename);
  return a === node.a && b === node.b ? node : { ...node, a, b };
}

/** Intercambia de sitio dos paneles. */
export function swapLeaves(node: LayoutNode, x: PaneId, y: PaneId): LayoutNode {
  return renameLeaves(node, (pane) => (pane === x ? y : pane === y ? x : pane));
}

/** Quita una hoja; su hermana ocupa el sitio del nodo padre. null si no queda nada. */
export function removeLeaf(node: LayoutNode, target: PaneId): LayoutNode | null {
  if (node.kind === "leaf") return node.pane === target ? null : node;
  const a = removeLeaf(node.a, target);
  if (a === null) return node.b;
  const b = removeLeaf(node.b, target);
  if (b === null) return a;
  return a === node.a && b === node.b ? node : { ...node, a, b };
}

export function setRatio(node: LayoutNode, splitId: string, ratio: number): LayoutNode {
  if (node.kind === "leaf") return node;
  if (node.id === splitId) return node.ratio === ratio ? node : { ...node, ratio };
  const a = setRatio(node.a, splitId, ratio);
  const b = setRatio(node.b, splitId, ratio);
  return a === node.a && b === node.b ? node : { ...node, a, b };
}

export function computeLayout(root: LayoutNode): {
  rects: Map<PaneId, Rect>;
  dividers: Divider[];
} {
  const rects = new Map<PaneId, Rect>();
  const dividers: Divider[] = [];
  const walk = (node: LayoutNode, r: Rect) => {
    if (node.kind === "leaf") {
      rects.set(node.pane, r);
      return;
    }
    dividers.push({ splitId: node.id, dir: node.dir, area: r, ratio: node.ratio, node });
    if (node.dir === "row") {
      const wa = r.w * node.ratio;
      walk(node.a, { ...r, w: wa });
      walk(node.b, { ...r, x: r.x + wa, w: r.w - wa });
    } else {
      const ha = r.h * node.ratio;
      walk(node.a, { ...r, h: ha });
      walk(node.b, { ...r, y: r.y + ha, h: r.h - ha });
    }
  };
  walk(root, { x: 0, y: 0, w: 1, h: 1 });
  return { rects, dividers };
}

/** Mínimo en píxeles que necesita un subárbol a lo largo de `dir`. */
export function minSize(node: LayoutNode, dir: SplitDir): number {
  if (node.kind === "leaf") return dir === "row" ? MIN_PANE_W : MIN_PANE_H;
  const a = minSize(node.a, dir);
  const b = minSize(node.b, dir);
  return node.dir === dir ? a + b : Math.max(a, b);
}

/** Limita la proporción para que ningún panel baje de su mínimo. */
export function clampRatio(divider: Divider, ratio: number, sizePx: number): number {
  if (divider.node.kind !== "split" || sizePx <= 0) return ratio;
  const lo = minSize(divider.node.a, divider.dir) / sizePx;
  const hi = 1 - minSize(divider.node.b, divider.dir) / sizePx;
  if (lo > hi) return divider.ratio; // no cabe: no se mueve
  return Math.min(hi, Math.max(lo, ratio));
}

/** Panel vecino en una dirección, para mover el foco con el teclado. */
export function neighbor(rects: Map<PaneId, Rect>, from: PaneId, dir: Direction): PaneId | null {
  const r = rects.get(from);
  if (!r) return null;
  const eps = 1e-6;
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  let best: PaneId | null = null;
  let bestScore = Infinity;
  for (const [id, o] of rects) {
    if (id === from) continue;
    const touches =
      dir === "left"
        ? Math.abs(o.x + o.w - r.x) < eps
        : dir === "right"
          ? Math.abs(o.x - (r.x + r.w)) < eps
          : dir === "up"
            ? Math.abs(o.y + o.h - r.y) < eps
            : Math.abs(o.y - (r.y + r.h)) < eps;
    if (!touches) continue;
    const horizontal = dir === "left" || dir === "right";
    const overlap = horizontal
      ? Math.min(o.y + o.h, r.y + r.h) - Math.max(o.y, r.y)
      : Math.min(o.x + o.w, r.x + r.w) - Math.max(o.x, r.x);
    if (overlap <= eps) continue;
    // Preferir el que queda frente al centro del panel actual.
    const score = horizontal
      ? Math.abs(o.y + o.h / 2 - cy) - (o.y <= cy && cy <= o.y + o.h ? 1 : 0)
      : Math.abs(o.x + o.w / 2 - cx) - (o.x <= cx && cx <= o.x + o.w ? 1 : 0);
    if (score < bestScore) {
      bestScore = score;
      best = id;
    }
  }
  return best;
}

/** Rectángulo que envuelve a los paneles `ids`; null si no hay ninguno. */
export function bounds(rects: Map<PaneId, Rect>, ids: PaneId[]): Rect | null {
  const found = ids.flatMap((id) => rects.get(id) ?? []);
  if (found.length === 0) return null;
  const x = Math.min(...found.map((r) => r.x));
  const y = Math.min(...found.map((r) => r.y));
  return {
    x,
    y,
    w: Math.max(...found.map((r) => r.x + r.w)) - x,
    h: Math.max(...found.map((r) => r.y + r.h)) - y,
  };
}

/** ¿Llegan los paneles `ids` al tamaño mínimo en un contenedor de `width`×`height` píxeles? */
export function fitsMin(
  rects: Map<PaneId, Rect>,
  ids: PaneId[],
  width: number,
  height: number,
): boolean {
  return ids.every((id) => {
    const r = rects.get(id);
    // Medio píxel de margen por el redondeo de las fracciones.
    return !r || (r.w * width >= MIN_PANE_W - 0.5 && r.h * height >= MIN_PANE_H - 0.5);
  });
}

/** Fracción del panel, desde cada borde, que cuenta como «acoplar a ese lado». */
export const DOCK_EDGE = 0.25;

/**
 * Zona de un panel bajo el puntero, con `u`,`v` en 0..1 dentro del panel: el rectángulo
 * central (del 25 % al 75 % en los dos ejes) es «center»; fuera de él gana el borde más
 * cercano. Sin centro (`center: false`) siempre gana el borde más cercano.
 */
export function dropZone(u: number, v: number, center: boolean): Direction | "center" {
  const edges: [number, Direction][] = [
    [u, "left"],
    [1 - u, "right"],
    [v, "up"],
    [1 - v, "down"],
  ];
  const [distance, side] = edges.reduce((best, edge) => (edge[0] < best[0] ? edge : best));
  return center && distance >= DOCK_EDGE ? "center" : side;
}
