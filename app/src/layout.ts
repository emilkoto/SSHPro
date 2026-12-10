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
  if (node.kind === "leaf") {
    if (node.pane !== target) return node;
    return { kind: "split", id: `s${++splitSeq}`, dir, ratio: 0.5, a: node, b: leaf(added) };
  }
  const a = splitLeaf(node.a, target, dir, added);
  const b = a === node.a ? splitLeaf(node.b, target, dir, added) : node.b;
  return a === node.a && b === node.b ? node : { ...node, a, b };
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

/** Copia del árbol con otros ids de panel y de división: para una pestaña que llega de otra ventana. */
export function remapLayout(node: LayoutNode, panes: Map<PaneId, PaneId>): LayoutNode {
  if (node.kind === "leaf") return leaf(panes.get(node.pane) ?? node.pane);
  return {
    ...node,
    id: `s${++splitSeq}`,
    a: remapLayout(node.a, panes),
    b: remapLayout(node.b, panes),
  };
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
