// Orden de los hosts en la vista «Hosts» y en el selector de pestaña nueva.
import { getLanguage, t } from "./i18n";
import type { Category, Host, Id, Vault } from "./ipc";

/** recent = último uso · name = alfabético · order = el orden en que los devuelve la bóveda. */
export type HostSort = "recent" | "name" | "order";

export const HOST_SORTS: HostSort[] = ["recent", "name", "order"];

const SORT_KEY = "sshpro.hostSort";

export function loadHostSort(): HostSort {
  const saved = localStorage.getItem(SORT_KEY);
  return HOST_SORTS.includes(saved as HostSort) ? (saved as HostSort) : "recent";
}

export function saveHostSort(sort: HostSort) {
  localStorage.setItem(SORT_KEY, sort);
}

const byName = (a: Host, b: Host) => a.name.localeCompare(b.name, getLanguage(), { numeric: true });

/** Copia ordenada. «Último uso»: los nunca usados al final, por nombre. */
export function sortHosts(hosts: Host[], sort: HostSort): Host[] {
  if (sort === "order") return [...hosts];
  if (sort === "name") return [...hosts].sort(byName);
  return [...hosts].sort((a, b) => {
    const ta = a.last_connected;
    const tb = b.last_connected;
    if (ta !== tb) {
      if (ta === null) return 1;
      if (tb === null) return -1;
      return tb - ta;
    }
    return byName(a, b);
  });
}

/** Ruta de una categoría ("Producción / Bases de datos"), o null si no existe. */
export function categoryPath(categories: Category[], id: Id | null): string | null {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const names: string[] = [];
  const seen = new Set<Id>();
  let cur = id !== null ? byId.get(id) : undefined;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    names.unshift(cur.name);
    cur = cur.parent_id !== null ? byId.get(cur.parent_id) : undefined;
  }
  return names.length > 0 ? names.join(" / ") : null;
}

/** Texto secundario de un host: team (si hay varios) y categoría. */
export function hostPlace(vault: Vault, host: Host): string {
  const team =
    vault.teams.length > 1 ? vault.teams.find((other) => other.id === host.team_id)?.name : null;
  const category = categoryPath(vault.categories, host.category_id) ?? t("common.noCategory");
  return team ? `${team} · ${category}` : category;
}

/** Busca por nombre, dirección, etiqueta de endpoint, tag y usuario; todas las palabras deben aparecer. */
export function hostMatches(host: Host, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = [
    host.name,
    host.username,
    ...host.tags,
    ...host.endpoints.flatMap((e) => [e.label, e.address]),
  ]
    .join("\n")
    .toLowerCase();
  return q.split(/\s+/).every((word) => hay.includes(word));
}
