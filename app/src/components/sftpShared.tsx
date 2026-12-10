// Lo que comparten los dos listados del explorador SFTP (servidor y «Este equipo»):
// orden, icono de cada entrada y selección múltiple con ratón y teclado.
import {
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import { getLanguage, type Language } from "../i18n";
import { IconFile, IconFileText, IconFolder, IconLink } from "../icons";
import type { FileEntry } from "../ipc";
import { isMac } from "../shortcuts";
import { isTextLike } from "../sftpUtil";

export type SortKey = "name" | "size" | "modified" | "permissions";
export type Sort = { key: SortKey; asc: boolean };

const collators = new Map<Language, Intl.Collator>();
/** Orden alfabético del idioma activo (un `Collator` por idioma). */
function nameCollator(): Intl.Collator {
  const language = getLanguage();
  let collator = collators.get(language);
  if (!collator) {
    collator = new Intl.Collator(language, { numeric: true, sensitivity: "base" });
    collators.set(language, collator);
  }
  return collator;
}

export function compareEntries(a: FileEntry, b: FileEntry, sort: Sort): number {
  // Las carpetas van siempre primero, como en el listado del servidor.
  const dirs = Number(b.kind === "dir") - Number(a.kind === "dir");
  if (dirs !== 0) return dirs;
  let diff = 0;
  if (sort.key === "size") diff = a.size - b.size;
  else if (sort.key === "modified") diff = (a.modified ?? 0) - (b.modified ?? 0);
  else if (sort.key === "permissions") diff = (a.permissions ?? 0) - (b.permissions ?? 0);
  if (diff === 0) return nameCollator().compare(a.name, b.name) * (sort.key === "name" && !sort.asc ? -1 : 1);
  return sort.asc ? diff : -diff;
}

export function EntryIcon({ entry }: { entry: FileEntry }) {
  if (entry.kind === "dir") return <IconFolder />;
  if (entry.kind === "symlink") return <IconLink />;
  return isTextLike(entry) ? <IconFileText /> : <IconFile />;
}

/**
 * Selección de un listado: clic, Mayús+clic (rango), Cmd/Ctrl+clic (alternar) y cursor de
 * teclado. `rowsRef` son las filas visibles, en el orden en que se pintan.
 */
export function useFileSelection(rowsRef: RefObject<FileEntry[]>) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [cursor, setCursor] = useState<string | null>(null);
  const anchorRef = useRef<string | null>(null);

  const selectOnly = (path: string) => {
    setSelected(new Set([path]));
    setCursor(path);
    anchorRef.current = path;
  };

  const selectRange = (to: string) => {
    const list = rowsRef.current;
    const a = list.findIndex((e) => e.path === (anchorRef.current ?? to));
    const b = list.findIndex((e) => e.path === to);
    if (b < 0) return;
    const [lo, hi] = a < 0 ? [b, b] : a < b ? [a, b] : [b, a];
    setSelected(new Set(list.slice(lo, hi + 1).map((e) => e.path)));
    setCursor(to);
  };

  const clear = () => {
    setSelected(new Set());
    setCursor(null);
    anchorRef.current = null;
  };

  /** Tras volver a listar la misma carpeta: se conserva lo que siga existiendo. */
  const keepOnly = (paths: ReadonlySet<string>) => {
    setSelected((prev) => new Set([...prev].filter((p) => paths.has(p))));
    setCursor((prev) => (prev !== null && paths.has(prev) ? prev : null));
  };

  const onRowClick = (e: ReactMouseEvent, entry: FileEntry) => {
    e.stopPropagation();
    const toggle = isMac ? e.metaKey : e.ctrlKey;
    if (e.shiftKey) selectRange(entry.path);
    else if (toggle) {
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(entry.path)) next.delete(entry.path);
        else next.add(entry.path);
        return next;
      });
      setCursor(entry.path);
      anchorRef.current = entry.path;
    } else selectOnly(entry.path);
  };

  const moveCursor = (to: number, extend: boolean) => {
    const list = rowsRef.current;
    if (list.length === 0) return;
    const entry = list[Math.max(0, Math.min(list.length - 1, to))];
    if (extend) selectRange(entry.path);
    else selectOnly(entry.path);
  };

  /** Teclas de movimiento y selección; devuelve si la tecla era suya. */
  const onNavKey = (e: ReactKeyboardEvent): boolean => {
    const list = rowsRef.current;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    const index = cursor === null ? -1 : list.findIndex((x) => x.path === cursor);
    if (e.key === "ArrowDown" && !mod && !e.altKey) moveCursor(index + 1, e.shiftKey);
    else if (e.key === "ArrowUp" && !mod && !e.altKey) moveCursor(index < 0 ? list.length - 1 : index - 1, e.shiftKey);
    else if (e.key === "Home") moveCursor(0, e.shiftKey);
    else if (e.key === "End") moveCursor(list.length - 1, e.shiftKey);
    else if (e.key === "PageDown") moveCursor(index + 12, e.shiftKey);
    else if (e.key === "PageUp") moveCursor(Math.max(0, index - 12), e.shiftKey);
    else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "a") {
      setSelected(new Set(list.map((x) => x.path)));
    } else if (e.key === "Escape" && selected.size > 0) {
      setSelected(new Set());
    } else return false;
    return true;
  };

  return { selected, cursor, selectOnly, clear, keepOnly, onRowClick, onNavKey };
}
