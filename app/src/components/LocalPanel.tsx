import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type Ref,
} from "react";
import { backend, errorMessage, type FileEntry } from "../ipc";
import { t, type MessageKey } from "../i18n";
import {
  IconArrowRight,
  IconComputer,
  IconCopy,
  IconDrive,
  IconEye,
  IconFolder,
  IconHome,
  IconRefresh,
  IconUp,
  IconUpload,
} from "../icons";
import { formatBytes, formatModified, localParent, localSegments, sameLocalPath } from "../sftpUtil";
import { ContextMenu, type MenuItem, type MenuState } from "./ContextMenu";
import { compareEntries, EntryIcon, useFileSelection, type Sort, type SortKey } from "./sftpShared";

/** Lo que el panel SFTP necesita del panel local. */
export type LocalPanelHandle = {
  /** Una descarga ha terminado en `localPath`: si cae en la carpeta abierta, se vuelve a listar. */
  downloaded: (localPath: string) => void;
};

type Props = {
  ref?: Ref<LocalPanelHandle>;
  showHidden: boolean;
  onToggleHidden: () => void;
  /** Se puede subir ahora: sesión conectada y carpeta del servidor abierta. */
  canUpload: boolean;
  /** Nombre de la carpeta del servidor a la que irían las subidas (para los textos). */
  uploadFolder: string | null;
  /** Sube `paths` a la carpeta abierta en el servidor. */
  onUpload: (paths: string[]) => void;
  /** Carpeta abierta (null mientras no hay ninguna utilizable): es el destino de las descargas. */
  onDirChange: (dir: string | null) => void;
  /** Empieza a arrastrar `entries` hacia el servidor. `onStart` se llama si pasa a ser un arrastre. */
  onDragStart: (e: ReactPointerEvent, entries: FileEntry[], onStart: () => void) => void;
  /** Destino de un arrastre desde el servidor: undefined = no; null = la carpeta abierta; ruta = esa fila. */
  dropDir: string | null | undefined;
  onNotice: (text: string) => void;
};

type View = { path: string; parent: string | null; entries: FileEntry[]; error: string | null };

const DIR_KEY = "sshpro.sftp.localDir";
// Sin la columna de permisos: en este equipo no aportan y en Windows no existen.
const COLUMNS = [
  { key: "name", label: "sftp.col.name", sortBy: "sftp.sortBy.name", className: "sftp-col--name" },
  { key: "size", label: "sftp.col.size", sortBy: "sftp.sortBy.size", className: "sftp-col--size" },
  {
    key: "modified",
    label: "sftp.col.modified",
    sortBy: "sftp.sortBy.modified",
    className: "sftp-col--modified",
  },
] as const satisfies { key: SortKey; label: MessageKey; sortBy: MessageKey; className: string }[];

/** Panel «Este equipo» de la vista dividida: lista carpetas locales y sirve de origen y destino. */
export function LocalPanel({
  ref,
  showHidden,
  onToggleHidden,
  canUpload,
  uploadFolder,
  onUpload,
  onDirChange,
  onDragStart,
  dropDir,
  onNotice,
}: Props) {
  const listRef = useRef<HTMLDivElement>(null);
  const crumbsRef = useRef<HTMLDivElement>(null);
  const [home, setHome] = useState<string | null>(null);
  const [roots, setRoots] = useState<string[]>([]);
  const [view, setView] = useState<View | null>(null);
  const [loading, setLoading] = useState(false);
  const [sort, setSort] = useState<Sort>({ key: "name", asc: true });
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [pathDraft, setPathDraft] = useState<string | null>(null); // no nulo = editando la ruta

  const rowsRef = useRef<FileEntry[]>([]);
  const selection = useFileSelection(rowsRef);
  const { selected, cursor } = selection;
  const loadSeq = useRef(0);
  const viewRef = useRef(view);
  viewRef.current = view;
  const refreshTimer = useRef<number | undefined>(undefined);
  const onDirChangeRef = useRef(onDirChange);
  onDirChangeRef.current = onDirChange;
  const onNoticeRef = useRef(onNotice);
  onNoticeRef.current = onNotice;

  /** Lista `path` y lo muestra. `keep`: es un refresco, conservar selección y cursor. */
  const load = useCallback(async (path: string, keep = false): Promise<boolean> => {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const listing = await backend.localList(path);
      if (seq !== loadSeq.current) return false;
      const same = keep && viewRef.current?.path === listing.path;
      setView({ ...listing, error: null });
      if (same) selection.keepOnly(new Set(listing.entries.map((e) => e.path)));
      else {
        selection.clear();
        listRef.current?.scrollTo({ top: 0 });
      }
      try {
        localStorage.setItem(DIR_KEY, listing.path);
      } catch {
        // Sin almacenamiento, la próxima vez se empieza en la carpeta personal.
      }
      return true;
    } catch (e) {
      if (seq !== loadSeq.current) return false;
      if (keep && viewRef.current && !viewRef.current.error) {
        // Un refresco fallido no borra lo que ya se veía.
        onNoticeRef.current(t("sftp.refreshFailed", { error: errorMessage(e) }));
      } else {
        setView({ path, parent: localParent(path), entries: [], error: errorMessage(e) });
        selection.clear();
      }
      return false;
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
    // `selection` cambia en cada render, pero sus funciones solo usan setters y refs estables.
  }, []);

  // Arranque: carpeta personal y unidades; se vuelve a la última carpeta visitada si sigue ahí.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [homeDir, rootList] = await Promise.all([
        backend.localHome().catch(() => null),
        backend.localRoots().catch(() => [] as string[]),
      ]);
      if (cancelled) return;
      setHome(homeDir);
      setRoots(rootList);
      let saved: string | null = null;
      try {
        saved = localStorage.getItem(DIR_KEY);
      } catch {
        saved = null;
      }
      const fallback = homeDir ?? rootList[0] ?? "/";
      if (saved && saved !== fallback) {
        // La carpeta guardada puede haber desaparecido: sin mostrar el error, a la personal.
        try {
          await backend.localList(saved);
          if (!cancelled) void load(saved);
          return;
        } catch {
          // Sigue con la carpeta personal.
        }
      }
      if (!cancelled) void load(fallback);
    })();
    return () => {
      cancelled = true;
      loadSeq.current++;
      window.clearTimeout(refreshTimer.current);
    };
  }, [load]);

  const usableDir = view && !view.error ? view.path : null;
  useEffect(() => {
    onDirChangeRef.current(usableDir);
  }, [usableDir]);
  useEffect(() => () => onDirChangeRef.current(null), []);

  const refresh = useCallback(() => {
    const current = viewRef.current;
    if (current) void load(current.path, !current.error);
  }, [load]);

  useImperativeHandle(
    ref,
    () => ({
      downloaded(localPath) {
        const current = viewRef.current;
        const folder = localParent(localPath);
        if (!current || current.error || folder === null || !sameLocalPath(folder, current.path)) return;
        window.clearTimeout(refreshTimer.current);
        refreshTimer.current = window.setTimeout(refresh, 250);
      },
    }),
    [refresh],
  );

  // ── Filas visibles ────────────────────────────────────

  const rows = useMemo(() => {
    const entries = view?.entries ?? [];
    const shown = showHidden ? entries : entries.filter((e) => !e.name.startsWith("."));
    return [...shown].sort((a, b) => compareEntries(a, b, sort));
  }, [view, showHidden, sort]);
  rowsRef.current = rows;
  const hiddenCount = (view?.entries.length ?? 0) - rows.length;
  const selectedEntries = useMemo(() => rows.filter((e) => selected.has(e.path)), [rows, selected]);

  // El cursor siempre a la vista.
  useEffect(() => {
    if (cursor === null) return;
    const i = rowsRef.current.findIndex((e) => e.path === cursor);
    listRef.current?.querySelector(`[data-index="${i}"]`)?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  // Las migas muestran siempre el final de la ruta, también al cambiar el ancho del panel.
  useEffect(() => {
    const el = crumbsRef.current;
    if (!el) return;
    const toEnd = () => {
      el.scrollLeft = el.scrollWidth;
    };
    toEnd();
    const observer = new ResizeObserver(toEnd);
    observer.observe(el);
    return () => observer.disconnect();
  }, [view?.path, pathDraft]);

  // ── Acciones ──────────────────────────────────────────

  const focusList = () => listRef.current?.focus({ preventScroll: true });

  const navigate = (path: string) => {
    setPathDraft(null);
    void load(path);
    focusList();
  };

  const parent = view ? (view.error ? localParent(view.path) : view.parent) : null;
  const goUp = () => {
    if (parent !== null) navigate(parent);
  };

  const upload = (entries: FileEntry[]) => {
    if (entries.length > 0) onUpload(entries.map((e) => e.path));
  };

  const copyPath = (path: string) => {
    navigator.clipboard.writeText(path).catch(() => onNotice(t("sftp.copyPathFailed", { path })));
  };

  const openRootsMenu = (e: ReactMouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    setMenu({
      x: r.left,
      y: r.bottom + 4,
      items: [
        { kind: "heading", label: t("sftp.local.roots") },
        ...roots.map((root) => ({ label: root, icon: <IconDrive />, onSelect: () => navigate(root) })),
      ],
    });
  };

  const openRowMenu = (e: ReactMouseEvent, entry: FileEntry) => {
    e.preventDefault();
    e.stopPropagation();
    const group = selected.has(entry.path) ? selectedEntries : [entry];
    if (!selected.has(entry.path)) selection.selectOnly(entry.path);
    const many = group.length > 1;
    const items: MenuItem[] = [
      {
        label: many ? t("sftp.local.uploadMany", { count: group.length }) : t("sftp.local.upload"),
        icon: <IconUpload />,
        disabled: !canUpload,
        onSelect: () => upload(group),
      },
      ...(!many && entry.kind === "dir"
        ? ([{ label: t("sftp.open"), icon: <IconFolder />, onSelect: () => navigate(entry.path) }] satisfies MenuItem[])
        : []),
      { kind: "separator" },
      {
        label: many ? t("sftp.copyPaths") : t("sftp.copyPath"),
        icon: <IconCopy />,
        onSelect: () => copyPath(group.map((x) => x.path).join("\n")),
      },
    ];
    setMenu({ x: e.clientX, y: e.clientY, items });
  };

  const openFolderMenu = (e: ReactMouseEvent) => {
    e.preventDefault();
    if (!view) return;
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: t("sftp.refresh"), icon: <IconRefresh />, onSelect: refresh },
        { label: t("sftp.copyPath"), icon: <IconCopy />, onSelect: () => copyPath(view.path) },
      ],
    });
  };

  const onListKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    const current = cursor === null ? null : (rows.find((x) => x.path === cursor) ?? null);
    let handled = true;
    if (selection.onNavKey(e)) handled = true;
    else if (e.key === "Enter" && current?.kind === "dir") navigate(current.path);
    else if (e.key === "Backspace" && !e.ctrlKey && !e.altKey && !e.metaKey) goUp();
    else handled = false;
    if (handled) e.preventDefault();
  };

  // ── Vista ─────────────────────────────────────────────

  const segments = view ? localSegments(view.path) : [];
  const separator = view?.path.startsWith("/") ? "/" : "\\";
  const total = view?.entries.length ?? 0;
  const selectionSize = selectedEntries.reduce((sum, e) => sum + (e.kind === "dir" ? 0 : e.size), 0);
  const uploadReady = canUpload && selectedEntries.length > 0;

  return (
    <div
      className={`sftp-side sftp-side--local${dropDir !== undefined ? " is-drop-zone" : ""}`}
      role="group"
      aria-label={t("sftp.local.aria")}
      data-file-zone="local"
    >
      <div className="sftp-side__head">
        <IconComputer size={14} />
        <span className="sftp-side__title">{t("sftp.split.toggle")}</span>
        <button
          className="btn btn--sm sftp-copy-btn"
          disabled={!uploadReady}
          title={
            uploadReady && uploadFolder !== null
              ? t("sftp.split.uploadTitle", { folder: uploadFolder })
              : t("sftp.split.uploadNone")
          }
          onClick={() => upload(selectedEntries)}
        >
          {t("sftp.split.upload")}
          <span className="sftp-arrow" aria-hidden="true">
            <IconArrowRight size={14} />
          </span>
        </button>
      </div>

      <div className="sftp-bar">
        <button
          className="icon-btn"
          title={t("sftp.upTitle")}
          aria-label={t("sftp.up")}
          disabled={parent === null}
          onClick={goUp}
        >
          <IconUp size={14} />
        </button>
        <button
          className="icon-btn"
          title={t("sftp.local.home")}
          aria-label={t("sftp.local.homeAria")}
          disabled={!home}
          onClick={() => home && navigate(home)}
        >
          <IconHome size={14} />
        </button>
        <button
          className="icon-btn"
          title={t("sftp.refresh")}
          aria-label={t("sftp.refreshAria")}
          disabled={!view}
          onClick={refresh}
        >
          <IconRefresh size={14} />
        </button>
        {roots.length > 1 && (
          <button
            className="icon-btn"
            title={t("sftp.local.rootsTitle")}
            aria-label={t("sftp.local.rootsTitle")}
            aria-haspopup="menu"
            onClick={openRootsMenu}
          >
            <IconDrive size={14} />
          </button>
        )}

        {pathDraft !== null ? (
          <input
            className="sftp-path__input mono"
            value={pathDraft}
            aria-label={t("sftp.pathInput")}
            autoCapitalize="off"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setPathDraft(e.target.value)}
            onBlur={() => setPathDraft(null)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                const target = pathDraft.trim();
                if (target) navigate(target);
                else setPathDraft(null);
              } else if (e.key === "Escape") {
                e.stopPropagation();
                setPathDraft(null);
                focusList();
              }
            }}
          />
        ) : (
          <div className="sftp-path" ref={crumbsRef}>
            <nav className="sftp-path__crumbs" aria-label={t("sftp.path")}>
              {segments.map((s, i) => (
                <span key={s.path} className="sftp-path__segment">
                  {i > 1 && <span className="sftp-path__sep">{separator}</span>}
                  <button
                    className="sftp-path__crumb"
                    title={s.path}
                    aria-current={i === segments.length - 1 ? "location" : undefined}
                    onClick={() => navigate(s.path)}
                  >
                    {s.name}
                  </button>
                </span>
              ))}
            </nav>
            <button
              className="sftp-path__edit"
              title={t("sftp.typePath")}
              aria-label={t("sftp.typePath")}
              disabled={!view}
              onClick={() => view && setPathDraft(view.path)}
            />
          </div>
        )}

        <button
          className={`icon-btn${showHidden ? " is-on" : ""}`}
          title={showHidden ? t("sftp.hideHidden") : t("sftp.showHidden")}
          aria-label={t("sftp.showHiddenAria")}
          aria-pressed={showHidden}
          onClick={onToggleHidden}
        >
          <IconEye size={14} />
        </button>
      </div>

      <div className="terminal-pane__screen sftp-body">
        <div
          ref={listRef}
          className="sftp-list"
          tabIndex={0}
          role="group"
          aria-label={view ? t("sftp.local.contentsOf", { path: view.path }) : t("sftp.local.aria")}
          aria-busy={loading}
          onKeyDown={onListKeyDown}
          onClick={selection.clear}
          onContextMenu={openFolderMenu}
        >
          {view && !view.error && (
            <table className="sftp-table">
              <thead>
                <tr>
                  {COLUMNS.map((c) => {
                    const active = sort.key === c.key;
                    return (
                      <th
                        key={c.key}
                        className={c.className}
                        aria-sort={active ? (sort.asc ? "ascending" : "descending") : "none"}
                      >
                        <button
                          tabIndex={-1}
                          title={t(c.sortBy)}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSort((prev) =>
                              prev.key === c.key ? { key: c.key, asc: !prev.asc } : { key: c.key, asc: true },
                            );
                            focusList();
                          }}
                        >
                          {t(c.label)}
                          <span className="sftp-table__arrow" aria-hidden="true">
                            {active ? (sort.asc ? "▲" : "▼") : ""}
                          </span>
                        </button>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {rows.map((entry, i) => {
                  const isSelected = selected.has(entry.path);
                  const isDir = entry.kind === "dir";
                  return (
                    <tr
                      key={entry.path}
                      data-index={i}
                      data-zone-dir={isDir ? entry.path : undefined}
                      className={
                        (isSelected ? "is-selected" : "") +
                        (cursor === entry.path ? " is-cursor" : "") +
                        (dropDir === entry.path ? " is-drop-row" : "") +
                        (entry.name.startsWith(".") ? " is-dotfile" : "")
                      }
                      aria-selected={isSelected}
                      onPointerDown={(e) =>
                        onDragStart(e, isSelected ? selectedEntries : [entry], () => {
                          if (!isSelected) selection.selectOnly(entry.path);
                        })
                      }
                      onClick={(e) => selection.onRowClick(e, entry)}
                      onDoubleClick={() => {
                        if (isDir) navigate(entry.path);
                      }}
                      onContextMenu={(e) => openRowMenu(e, entry)}
                    >
                      <td className="sftp-col--name">
                        <span className="sftp-name">
                          <span className={`sftp-name__icon sftp-name__icon--${entry.kind}`}>
                            <EntryIcon entry={entry} />
                          </span>
                          <span className="sftp-name__text" title={entry.name}>
                            {entry.name}
                          </span>
                        </span>
                      </td>
                      <td className="sftp-col--size">{isDir ? "—" : formatBytes(entry.size)}</td>
                      <td className="sftp-col--modified">{formatModified(entry.modified)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}

          {view && !view.error && rows.length === 0 && !loading && (
            <div className="sftp-state">
              <IconFolder size={32} />
              <strong>{total === 0 ? t("sftp.emptyFolder") : t("sftp.onlyHidden")}</strong>
              <span className="muted">
                {total === 0 ? t("sftp.local.emptyHint") : t("sftp.hiddenItems", { count: hiddenCount })}
              </span>
              {total > 0 && (
                <button className="btn btn--sm" onClick={onToggleHidden}>
                  {t("sftp.showHidden")}
                </button>
              )}
            </div>
          )}

          {view?.error && !loading && (
            <div className="sftp-state sftp-state--error" role="alert">
              <IconFolder size={32} />
              <strong>{t("sftp.openFailed")}</strong>
              <span className="muted sftp-state__reason">{view.error}</span>
              <div className="sftp-state__actions">
                <button className="btn btn--sm" onClick={refresh}>
                  <IconRefresh /> {t("common.retry")}
                </button>
                {parent !== null && (
                  <button className="btn btn--sm" onClick={goUp}>
                    <IconUp /> {t("sftp.up")}
                  </button>
                )}
                {home && !sameLocalPath(home, view.path) && (
                  <button className="btn btn--sm" onClick={() => navigate(home)}>
                    <IconHome /> {t("sftp.local.home")}
                  </button>
                )}
              </div>
            </div>
          )}

          {!view && (
            <div className="sftp-state" role="status">
              <span className="spinner" aria-hidden="true" />
              <span className="muted">{t("sftp.local.reading")}</span>
            </div>
          )}
        </div>

        {loading && view && <div className="sftp-loading" role="status" aria-label={t("sftp.loadingFolder")} />}

        {view && !view.error && (
          <footer className="sftp-status">
            <span>
              {selectedEntries.length > 0
                ? selectionSize > 0
                  ? t("sftp.selectedSize", {
                      selected: selectedEntries.length,
                      total: rows.length,
                      size: formatBytes(selectionSize),
                    })
                  : t("sftp.selected", { selected: selectedEntries.length, total: rows.length })
                : t("sftp.items", { count: rows.length })}
            </span>
            {hiddenCount > 0 && <span className="muted">{t("sftp.hidden", { count: hiddenCount })}</span>}
          </footer>
        )}
      </div>

      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
    </div>
  );
}
