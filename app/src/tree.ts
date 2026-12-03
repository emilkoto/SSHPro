import type { Category, Id } from "./ipc";

export type FlatCategory = { category: Category; depth: number };

const byName = (a: Category, b: Category) => a.name.localeCompare(b.name, "es");

/** Hijas directas de `parentId`. Una categoría cuyo padre no existe se trata como raíz. */
export function childCategories(categories: Category[], parentId: Id | null): Category[] {
  const ids = new Set(categories.map((c) => c.id));
  return categories
    .filter((c) => {
      const parent = c.parent_id !== null && ids.has(c.parent_id) ? c.parent_id : null;
      return parent === parentId;
    })
    .sort(byName);
}

/** Árbol aplanado en orden de recorrido; `excludeSubtreeOf` omite una categoría y sus descendientes. */
export function flattenCategories(categories: Category[], excludeSubtreeOf?: Id): FlatCategory[] {
  const out: FlatCategory[] = [];
  const seen = new Set<Id>();
  const walk = (parentId: Id | null, depth: number) => {
    for (const category of childCategories(categories, parentId)) {
      if (category.id === excludeSubtreeOf || seen.has(category.id)) continue;
      seen.add(category.id);
      out.push({ category, depth });
      walk(category.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}
