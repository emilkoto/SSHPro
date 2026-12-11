import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { backend, errorMessage, type FileEntry, type Id, type SessionEvent, type Transfer } from "../ipc";
import { dispatchDragDrop, registerDropTarget } from "../dragDrop";
import { startFileDrag, type FileDragPosition, type FileDrop, type FileSide } from "../fileDrag";
import { t, tRich, type MessageKey } from "../i18n";
import {
  IconArrowLeft,
  IconClose,
  IconCopy,
  IconDownload,
  IconEdit,
  IconEye,
  IconFileText,
  IconFolder,
  IconFolderPlus,
  IconHome,
  IconLink,
  IconPanels,
  IconRefresh,
  IconSearch,
  IconSftp,
  IconSplitDown,
  IconSplitRight,
  IconTrash,
  IconUp,
  IconUpload,
} from "../icons";
import type { SplitDir } from "../layout";
import { SHORTCUT_LABEL } from "../shortcuts";
import {
  baseName,
  formatBytes,
  formatModified,
  formatPermissions,
  isTextLike,
  joinPath,
  localBaseName,
  parentPath,
  pathSegments,
} from "../sftpUtil";
import { registerPane, type PaneSnapshot } from "../tabTransfer";
import { useSession, type TabState } from "../useSession";
import { ContextMenu, type MenuItem, type MenuState } from "./ContextMenu";
import { LocalPanel, type LocalPanelHandle } from "./LocalPanel";
import { Modal } from "./Modal";
import { ClosedBar, paneHeadProps, SessionOverlay } from "./SessionChrome";
import { compareEntries, EntryIcon, useFileSelection, type Sort, type SortKey } from "./sftpShared";
import { TransferPanel, type TransferView } from "./TransferPanel";

const FileEditor = lazy(() => import("./FileEditor"));

type Props = {
  paneId: string;
  /** El panel viene de otra ventana: continúa su sesión en la carpeta en la que estaba. */
  adopt?: PaneSnapshot;
  hostId: Id;
  endpointId: Id | null;
  hostName: string;
  /** La pestaña que contiene el panel está a la vista. */
  visible: boolean;
  /** Es el panel con el foco dentro de su pestaña. */
  focused: boolean;
  /** Hay más paneles en la pestaña (se marca cuál tiene el foco). */
  multi: boolean;
  /** Posición dentro de la pestaña (porcentajes). */
  style: CSSProperties;
  onFocus: () => void;
  onSplit: (dir: SplitDir) => void;
  onClose: () => void;
  /** Puntero pulsado en la cabecera: el panel se puede arrastrar desde ella. */
  onHeadPointerDown: (e: ReactPointerEvent) => void;
  /** Menú contextual de la cabecera (mover el panel). */
  onHeadMenu: (e: ReactMouseEvent) => void;
  onStateChange: (state: TabState) => void;
  /** La sesión llegó a `connected` (el llavero puede haber cambiado). */
  onConnected: () => void;
};

type View = { path: string; entries: FileEntry[]; error: string | null };
type Edit = { kind: "rename"; path: string; name: string } | { kind: "mkdir" };

/** Arrastre en curso entre los dos paneles de la vista dividida. */
type FileDrag = FileDragPosition & { source: FileSide; label: string; kind: FileEntry["kind"] | null };

const HIDDEN_KEY = "sshpro.sftp.hidden";
/** Vista dividida (este equipo ↔ servidor) activada. */
const SPLIT_KEY = "sshpro.sftp.split";
const notConnected = () => t("sftp.notConnected");
const COLUMNS = [
  { key: "name", label: "sftp.col.name", sortBy: "sftp.sortBy.name", className: "sftp-col--name" },
  { key: "size", label: "sftp.col.size", sortBy: "sftp.sortBy.size", className: "sftp-col--size" },
  {
    key: "modified",
    label: "sftp.col.modified",
    sortBy: "sftp.sortBy.modified",
    className: "sftp-col--modified",
  },
  {
    key: "permissions",
    label: "sftp.col.permissions",
    sortBy: "sftp.sortBy.permissions",
    className: "sftp-col--perms",
  },
] as const satisfies { key: SortKey; label: MessageKey; sortBy: MessageKey; className: string }[];

function validName(name: string): string | null {
  if (!name) return t("sftp.name.empty");
  if (name.includes("/")) return t("sftp.name.slash");
  if (name === "." || name === "..") return t("sftp.name.invalid");
  return null;
}

/** Campo de nombre dentro de la lista (renombrar y carpeta nueva). */
function NameInput({
  initial,
  label,
  onCommit,
  onCancel,
}: {
  initial: string;
  label: string;
  /** `fromBlur`: se confirma por perder el foco, no por Intro. */
  onCommit: (name: string, fromBlur: boolean) => void;
  onCancel: () => void;
}) {
  const done = useRef(false);
  return (
    <input
      className="sftp-name-input"
      defaultValue={initial}
      aria-label={label}
      autoCapitalize="off"
      autoComplete="off"
      spellCheck={false}
      ref={(el) => {
        if (!el || el.dataset.ready) return;
        el.dataset.ready = "1";
        el.focus();
        // Como Finder: se selecciona el nombre sin la extensión.
        const dot = initial.lastIndexOf(".");
        el.setSelectionRange(0, dot > 0 ? dot : initial.length);
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          onCommit(e.currentTarget.value.trim(), false);
        } else if (e.key === "Escape") {
          e.preventDefault();
          done.current = true;
          onCancel();
        }
      }}
      onBlur={(e) => {
        if (done.current) return;
        done.current = true;
        onCommit(e.currentTarget.value.trim(), true);
      }}
    />
  );
}

export function SftpPane({
  paneId,
  adopt,
  hostId,
  endpointId,
  hostName,
  visible,
  focused,
  multi,
  style,
  onFocus,
  onSplit,
  onClose,
  onHeadPointerDown,
  onHeadMenu,
  onStateChange,
  onConnected,
}: Props) {
  const rootRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const crumbsRef = useRef<HTMLDivElement>(null);
  const hasFocus = visible && focused;

  /** Solo cuenta la instantánea del montaje, y solo si trae sesión. */
  const adoptRef = useRef(adopt?.session ? adopt : undefined);
  const inherited = adoptRef.current?.sftp;
  const [ready, setReady] = useState(
    () => Boolean(inherited?.ready && adoptRef.current?.session?.sessionId),
  );
  const [home, setHome] = useState<string | null>(inherited?.home ?? null);
  // La carpeta heredada se lista al engancharse (o al reconectar, si llegó cerrada).
  const [view, setView] = useState<View | null>(() =>
    inherited?.path ? { path: inherited.path, entries: [], error: null } : null,
  );
  const [loading, setLoading] = useState(false);
  const [showHidden, setShowHidden] = useState(() => localStorage.getItem(HIDDEN_KEY) === "1");
  const [sort, setSort] = useState<Sort>({ key: "name", asc: true });
  // Buscador de la carpeta: null = cerrado. Filtra por nombre lo ya listado.
  const [filter, setFilter] = useState<string | null>(null);
  const rowsRef = useRef<FileEntry[]>([]);
  const selection = useFileSelection(rowsRef);
  const { selected, cursor, selectOnly } = selection;
  const [edit, setEdit] = useState<Edit | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [deleting, setDeleting] = useState<FileEntry[] | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [editorPath, setEditorPath] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pathDraft, setPathDraft] = useState<string | null>(null); // no nulo = editando la ruta
  const [transfers, setTransfers] = useState<TransferView[]>([]);
  const [transfersOpen, setTransfersOpen] = useState(false);
  const [dropHover, setDropHover] = useState<{ dir: string | null } | null>(null);
  // Vista dividida: a la izquierda este equipo, a la derecha el servidor.
  const [split, setSplit] = useState(() => localStorage.getItem(SPLIT_KEY) === "1");
  /** Carpeta abierta en el panel local (destino de las descargas); null si no hay ninguna utilizable. */
  const [localDir, setLocalDir] = useState<string | null>(null);
  const [drag, setDrag] = useState<FileDrag | null>(null);
  const splitRef = useRef<HTMLDivElement>(null);
  const remoteRef = useRef<HTMLDivElement>(null);
  const localRef = useRef<LocalPanelHandle>(null);

  const loadSeq = useRef(0);
  const viewRef = useRef(view);
  viewRef.current = view;
  const homeRef = useRef(home);
  homeRef.current = home;
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;
  /** Muestras recientes de cada transferencia, para la velocidad. */
  const samples = useRef(new Map<Id, { t: number; b: number }[]>());
  const seen = useRef(new Set<Id>());
  const refreshTimer = useRef<number | undefined>(undefined);
  const commitBusy = useRef(false);

  // ── Sesión ────────────────────────────────────────────

  // `load` y `onTransfer` se declaran más abajo: los eventos llegan después del primer render.
  const session = useSession({
    hostId,
    endpointId,
    kind: "sftp",
    adopt: adoptRef.current?.session ?? undefined,
    onStateChange,
    onAttempt: () => setReady(false),
    onEvent: (ev: SessionEvent) => {
      if (ev.type === "status" && ev.stage === "connected") onConnectedRef.current();
      else if (ev.type === "sftp_ready") {
        setHome(ev.home);
        setReady(true);
        // Tras reconectar se vuelve a la carpeta en la que se estaba.
        void load(viewRef.current?.path ?? ev.home);
      } else if (ev.type === "transfer") onTransfer(ev.transfer);
    },
  });
  const { sessionRef, status, closed, hostKey, secret, connected, tabState } = session;
  const usable = ready && !closed;


  // ── Listado ───────────────────────────────────────────

  /** Ejecuta un comando SFTP contra la sesión viva; rechaza si no la hay. */
  const sftp = useCallback(<T,>(fn: (sessionId: Id) => Promise<T>): Promise<T> => {
    const promise = sessionRef.current;
    if (!promise) return Promise.reject(notConnected());
    return promise.then(fn);
  }, [sessionRef]);

  /** Lista `path` y lo muestra. `keep`: es un refresco, conservar selección y cursor. */
  const load = useCallback(
    async (path: string, keep = false): Promise<boolean> => {
      const seq = ++loadSeq.current;
      setLoading(true);
      if (!keep) setEdit(null);
      try {
        const listing = await sftp((id) => backend.sftpList(id, path));
        if (seq !== loadSeq.current) return false;
        const same = keep && viewRef.current?.path === listing.path;
        setView({ path: listing.path, entries: listing.entries, error: null });
        if (same) selection.keepOnly(new Set(listing.entries.map((e) => e.path)));
        else {
          selection.clear();
          listRef.current?.scrollTo({ top: 0 });
        }
        return true;
      } catch (e) {
        if (seq !== loadSeq.current) return false;
        if (keep && viewRef.current && !viewRef.current.error) {
          // Un refresco fallido no borra lo que ya se veía.
          setNotice(t("sftp.refreshFailed", { error: errorMessage(e) }));
        } else {
          setView({ path, entries: [], error: errorMessage(e) });
          selection.clear();
        }
        return false;
      } finally {
        if (seq === loadSeq.current) setLoading(false);
      }
    },
    // Las funciones de `selection` solo usan setters y refs estables.
    [sftp],
  );

  const refresh = useCallback(() => {
    const current = viewRef.current;
    if (current) void load(current.path, !current.error);
  }, [load]);

  // Sesión heredada ya lista: no habrá `sftp_ready`, así que se lista aquí. El temporizador
  // va detrás del de `useSession`, que es el que engancha la sesión.
  useEffect(() => {
    const snapshot = adoptRef.current;
    const path = snapshot?.sftp?.path ?? snapshot?.sftp?.home;
    if (!snapshot?.session?.sessionId || !snapshot.sftp?.ready || !path) return;
    const timer = window.setTimeout(() => void load(path), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  // Para mover la pestaña a otra ventana.
  const readyRef = useRef(ready);
  readyRef.current = ready;
  const { detach } = session;
  useEffect(
    () =>
      registerPane(paneId, async () => ({
        session: await detach(),
        sftp: {
          home: homeRef.current,
          path: viewRef.current?.path ?? null,
          ready: readyRef.current,
        },
      })),
    [paneId, detach],
  );

  // ── Transferencias ────────────────────────────────────

  const onTransfer = useCallback(
    (transfer: Transfer) => {
      const now = performance.now();
      let speed: number | null = null;
      if (transfer.state === "running") {
        const list = samples.current.get(transfer.id) ?? [];
        list.push({ t: now, b: transfer.transferred });
        while (list.length > 2 && now - list[0].t > 4000) list.shift();
        samples.current.set(transfer.id, list);
        const first = list[0];
        const dt = (now - first.t) / 1000;
        if (dt >= 0.4) speed = Math.max(0, (transfer.transferred - first.b) / dt);
      } else if (transfer.state !== "queued") {
        samples.current.delete(transfer.id);
      }

      setTransfers((prev) => {
        const i = prev.findIndex((x) => x.id === transfer.id);
        if (i < 0) return [...prev, { ...transfer, speed }];
        const next = [...prev];
        next[i] = { ...transfer, speed: speed ?? (transfer.state === "running" ? prev[i].speed : null) };
        return next;
      });
      if (!seen.current.has(transfer.id)) {
        seen.current.add(transfer.id);
        setTransfersOpen(true); // una transferencia nueva despliega la cola
      }

      // Una subida terminada en la carpeta que se está viendo: volver a listar.
      if (transfer.direction === "upload" && transfer.state === "done") {
        const current = viewRef.current;
        if (current && (parentPath(transfer.remote_path) === current.path || transfer.remote_path === current.path)) {
          window.clearTimeout(refreshTimer.current);
          refreshTimer.current = window.setTimeout(refresh, 250);
        }
      }
      // Una descarga terminada: el panel local vuelve a listar si cayó en la carpeta que muestra.
      if (transfer.direction === "download" && transfer.state === "done") {
        localRef.current?.downloaded(transfer.local_path);
      }
    },
    [refresh],
  );

  // Sesión cerrada: el núcleo cancela lo que estuviera en curso.
  useEffect(() => {
    if (!closed) return;
    setReady(false);
    setLoading(false);
    loadSeq.current++;
    setTransfers((prev) =>
      prev.some((t) => t.state === "queued" || t.state === "running")
        ? prev.map((t) =>
            t.state === "queued" || t.state === "running"
              ? { ...t, state: "cancelled", speed: null }
              : t,
          )
        : prev,
    );
  }, [closed]);

  useEffect(() => () => window.clearTimeout(refreshTimer.current), []);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 8000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // ── Filas visibles, selección y cursor ────────────────

  const needle = (filter ?? "").trim().toLowerCase();
  const { rows, hiddenCount } = useMemo(() => {
    const entries = view?.entries ?? [];
    const shown = showHidden ? entries : entries.filter((e) => !e.name.startsWith("."));
    const matching = needle ? shown.filter((e) => e.name.toLowerCase().includes(needle)) : shown;
    return {
      rows: [...matching].sort((a, b) => compareEntries(a, b, sort)),
      hiddenCount: entries.length - shown.length,
    };
  }, [view, showHidden, sort, needle]);
  rowsRef.current = rows;

  // Cada carpeta empieza sin filtro.
  const viewPath = view?.path;
  useEffect(() => setFilter(null), [viewPath]);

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

  // El panel con el foco lleva el teclado a la lista.
  const promptOpen = Boolean(hostKey || secret);
  const busyElsewhere = promptOpen || deleting !== null || editorPath !== null || edit !== null;
  useEffect(() => {
    if (!hasFocus || busyElsewhere || !usable) return;
    const frame = requestAnimationFrame(() => {
      if (document.querySelector(".modal-backdrop--window")) return;
      if (rootRef.current?.contains(document.activeElement)) return;
      listRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [hasFocus, busyElsewhere, usable]);

  const focusList = () => listRef.current?.focus({ preventScroll: true });

  // ── Acciones ──────────────────────────────────────────

  const fail = (e: unknown) => setNotice(errorMessage(e));

  const navigate = (path: string) => {
    if (!usable) return setNotice(notConnected());
    setPathDraft(null);
    void load(path);
    focusList();
  };

  const goUp = () => {
    if (view && view.path !== "/") navigate(parentPath(view.path));
  };

  const download = (paths: string[]) => {
    if (paths.length === 0) return;
    sftp((id) => backend.sftpDownload(id, paths)).catch(fail);
  };

  /** Sin selector: a una carpeta de este equipo (la del panel local, o una fila suya). */
  const downloadTo = (paths: string[], dir: string | null) => {
    if (paths.length === 0) return;
    if (dir === null) return setNotice(t("sftp.noDownloadFolder"));
    sftp((id) => backend.sftpDownloadTo(id, paths, dir)).catch(fail);
  };

  const toggleSplit = () => {
    const next = !split;
    setSplit(next);
    localStorage.setItem(SPLIT_KEY, next ? "1" : "0");
    if (!next) requestAnimationFrame(focusList);
  };

  const pickUpload = (dir: string) => {
    sftp((id) => backend.sftpPickUpload(id, dir)).catch(fail);
  };

  const upload = useCallback(
    (paths: string[], dir: string | null) => {
      const target = dir ?? viewRef.current?.path;
      if (!target || viewRef.current?.error) {
        setNotice(t("sftp.noUploadFolder"));
        return;
      }
      sftp((id) => backend.sftpUpload(id, paths, target)).catch((e) => setNotice(errorMessage(e)));
    },
    [sftp],
  );

  const openEntry = async (entry: FileEntry) => {
    if (!usable) return setNotice(notConnected());
    if (entry.kind === "dir") return navigate(entry.path);
    if (entry.kind === "symlink") {
      // Un enlace puede apuntar a una carpeta: se prueba a listarlo antes de tratarlo como archivo.
      try {
        const seq = ++loadSeq.current;
        setLoading(true);
        const listing = await sftp((id) => backend.sftpList(id, entry.path));
        if (seq !== loadSeq.current) return;
        setLoading(false);
        setView({ path: listing.path, entries: listing.entries, error: null });
        selection.clear();
        return;
      } catch {
        setLoading(false);
      }
    }
    if (isTextLike(entry)) setEditorPath(entry.path);
    else download([entry.path]);
  };

  const copyPath = (path: string) => {
    navigator.clipboard.writeText(path).catch(() => setNotice(t("sftp.copyPathFailed", { path })));
  };

  const startRename = (entry: FileEntry) => {
    selectOnly(entry.path);
    setEdit({ kind: "rename", path: entry.path, name: entry.name });
  };

  const startMkdir = () => {
    if (!usable || !view || view.error) return;
    setEdit({ kind: "mkdir" });
    listRef.current?.scrollTo({ top: 0 });
  };

  /** Confirma el campo de nombre. Con Intro y un error, el campo sigue abierto. */
  const commitEdit = async (name: string, fromBlur: boolean) => {
    const current = edit;
    const dir = viewRef.current?.path;
    if (!current || !dir || commitBusy.current) return;
    const unchanged = current.kind === "rename" && name === current.name;
    if (unchanged || (fromBlur && !name)) {
      setEdit(null);
      if (!fromBlur) focusList();
      return;
    }
    const problem = validName(name);
    if (problem) {
      setNotice(problem);
      if (fromBlur) setEdit(null);
      return;
    }
    const target = joinPath(dir, name);
    commitBusy.current = true;
    try {
      if (current.kind === "rename") {
        await sftp((id) => backend.sftpRename(id, current.path, target));
      } else {
        await sftp((id) => backend.sftpMkdir(id, target));
      }
      setEdit(null);
      setNotice(null);
      if (await load(dir, true)) selectOnly(target);
      if (!fromBlur) focusList();
    } catch (e) {
      fail(e);
      if (fromBlur) setEdit(null);
    } finally {
      commitBusy.current = false;
    }
  };

  const askDelete = (entries: FileEntry[]) => {
    if (entries.length > 0 && usable) setDeleting(entries);
  };

  const runDelete = async () => {
    const entries = deleting;
    if (!entries) return;
    setDeleteBusy(true);
    const errors: string[] = [];
    for (const entry of entries) {
      try {
        await sftp((id) => backend.sftpDelete(id, entry.path));
      } catch (e) {
        errors.push(`${entry.name}: ${errorMessage(e)}`);
      }
    }
    setDeleteBusy(false);
    setDeleting(null);
    if (errors.length > 0) {
      setNotice(
        errors.length === 1
          ? t("sftp.deleteFailedOne", { detail: errors[0] })
          : t("sftp.deleteFailedMany", { count: errors.length, detail: errors[0] }),
      );
    }
    refresh();
    focusList();
  };

  const cancelTransfer = (id: Id) => {
    sftp((sid) => backend.sftpCancel(sid, id)).catch(fail);
  };

  const toggleHidden = () => {
    const next = !showHidden;
    setShowHidden(next);
    localStorage.setItem(HIDDEN_KEY, next ? "1" : "0");
  };

  // ── Arrastrar desde Finder/Explorer ───────────────────

  useEffect(() => {
    // Con la vista dividida solo el lado del servidor recibe lo que llega de Finder/Explorer.
    const element = split ? remoteRef.current : rootRef.current;
    if (!element || !visible || !usable) return;
    const unregister = registerDropTarget({ element, onHover: setDropHover, onDrop: upload });
    return () => {
      unregister();
      setDropHover(null);
    };
  }, [visible, usable, upload, split]);

  // ── Arrastrar entre los dos paneles (vista dividida) ──

  const canWriteRef = useRef(false);
  const localDirRef = useRef(localDir);
  localDirRef.current = localDir;

  /** Desde `onPointerDown` de una fila de cualquiera de los dos paneles. */
  const beginDrag = (e: ReactPointerEvent, source: FileSide, entries: FileEntry[], onStart: () => void) => {
    if (!split || entries.length === 0) return;
    const paths = entries.map((x) => x.path);
    const label = entries.length === 1 ? entries[0].name : t("sftp.items", { count: entries.length });
    const kind = entries.length === 1 ? entries[0].kind : null;
    startFileDrag(e, {
      source,
      root: () => splitRef.current,
      canDrop: (target: FileDrop) =>
        target.side === "remote" ? canWriteRef.current : localDirRef.current !== null,
      onStart: () => {
        setMenu(null);
        onStart();
      },
      onChange: (position) => setDrag(position && { ...position, source, label, kind }),
      onDrop: (target) => {
        if (target.side === "remote") upload(paths, target.dir);
        else downloadTo(paths, target.dir ?? localDirRef.current);
      },
    });
  };

  /** Solo con el núcleo simulado: reproduce un arrastre sobre este panel. */
  const simulateDrop = () => {
    const box = listRef.current?.getBoundingClientRect();
    if (!box) return;
    const x = box.left + box.width / 2;
    const y = box.bottom - 24;
    dispatchDragDrop({ type: "enter", x, y });
    window.setTimeout(() => {
      dispatchDragDrop({
        type: "drop",
        x,
        y,
        paths: ["/Users/simulado/informe-anual.pdf", "/Users/simulado/fotos", "/Users/simulado/con-error.zip"],
      });
    }, 1200);
  };

  // ── Menús ─────────────────────────────────────────────

  const folderItems = (): MenuItem[] => {
    if (!view) return [];
    const blocked = Boolean(view.error);
    return [
      ...(blocked
        ? []
        : ([
            { label: t("sftp.newFolder"), icon: <IconFolderPlus />, onSelect: startMkdir },
            { label: t("sftp.uploadFiles"), icon: <IconUpload />, onSelect: () => pickUpload(view.path) },
          ] satisfies MenuItem[])),
      { label: t("sftp.refresh"), icon: <IconRefresh />, onSelect: refresh },
      { label: t("sftp.copyPath"), icon: <IconCopy />, onSelect: () => copyPath(view.path) },
      ...(backend.isMock && !blocked
        ? ([
            { kind: "separator" },
            { label: t("sftp.simulateDrop"), icon: <IconUpload />, onSelect: simulateDrop },
          ] satisfies MenuItem[])
        : []),
    ];
  };

  const entryItems = (entry: FileEntry, group: FileEntry[]): MenuItem[] => {
    const many = group.length > 1;
    const paths = group.map((e) => e.path);
    const single: MenuItem[] = many
      ? []
      : entry.kind === "dir"
        ? [{ label: t("sftp.open"), icon: <IconFolder />, onSelect: () => void openEntry(entry) }]
        : [
            ...(entry.kind === "symlink"
              ? ([{ label: t("sftp.open"), icon: <IconLink />, onSelect: () => void openEntry(entry) }] satisfies MenuItem[])
              : []),
            { label: t("sftp.edit"), icon: <IconFileText />, onSelect: () => setEditorPath(entry.path) },
          ];
    return [
      ...single,
      ...(split && localDir !== null
        ? ([
            {
              label: many
                ? t("sftp.downloadHereMany", { count: group.length, folder: localBaseName(localDir) })
                : t("sftp.downloadHere", { folder: localBaseName(localDir) }),
              icon: <IconArrowLeft />,
              onSelect: () => downloadTo(paths, localDir),
            },
          ] satisfies MenuItem[])
        : []),
      {
        label: many ? t("sftp.downloadPickMany", { count: group.length }) : t("sftp.downloadPick"),
        icon: <IconDownload />,
        onSelect: () => download(paths),
      },
      ...(many
        ? []
        : ([{ label: t("common.rename"), icon: <IconEdit />, onSelect: () => startRename(entry) }] satisfies MenuItem[])),
      {
        label: many ? t("sftp.deleteMany", { count: group.length }) : t("common.deleteEllipsis"),
        icon: <IconTrash />,
        danger: true,
        onSelect: () => askDelete(group),
      },
      { kind: "separator" },
      { label: t("sftp.newFolder"), icon: <IconFolderPlus />, onSelect: startMkdir },
      {
        label: t("sftp.uploadFiles"),
        icon: <IconUpload />,
        onSelect: () => view && pickUpload(view.path),
      },
      {
        label: many ? t("sftp.copyPaths") : t("sftp.copyPath"),
        icon: <IconCopy />,
        onSelect: () => copyPath(paths.join("\n")),
      },
    ];
  };

  const openRowMenu = (e: ReactMouseEvent, entry: FileEntry) => {
    e.preventDefault();
    e.stopPropagation();
    if (!usable) return;
    const group = selected.has(entry.path) ? selectedEntries : [entry];
    if (!selected.has(entry.path)) selectOnly(entry.path);
    setMenu({ x: e.clientX, y: e.clientY, items: entryItems(entry, group) });
  };

  const openFolderMenu = (e: ReactMouseEvent) => {
    e.preventDefault();
    if (!usable || !view) return;
    setMenu({ x: e.clientX, y: e.clientY, items: folderItems() });
  };

  // ── Ratón y teclado en la lista ───────────────────────

  const onListKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || !usable) return;
    const current = cursor === null ? null : (rows.find((x) => x.path === cursor) ?? null);
    let handled = true;

    if (selection.onNavKey(e)) handled = true;
    else if (e.key === "Enter" && current) void openEntry(current);
    else if (e.key === "Delete" || (e.key === "Backspace" && e.metaKey)) askDelete(selectedEntries);
    else if (e.key === "Backspace" && !e.ctrlKey && !e.altKey) goUp();
    else if (e.key === "F2" && current) startRename(current);
    else handled = false;

    if (handled) e.preventDefault();
  };

  // ── Vista ─────────────────────────────────────────────

  const segments = view ? pathSegments(view.path) : [];
  const dropDir = dropHover ? (dropHover.dir ?? view?.path ?? null) : null;
  const canWrite = usable && view !== null && !view.error;
  canWriteRef.current = canWrite;
  /** Fila o panel del servidor sobre el que se soltaría lo que se arrastra desde este equipo. */
  const remoteDrop = drag?.target?.side === "remote" ? drag.target.dir : undefined;
  const localDrop = drag?.target?.side === "local" ? drag.target.dir : undefined;
  const dragFolder = !drag?.target
    ? null
    : drag.target.side === "remote"
      ? baseName(drag.target.dir ?? view?.path ?? "/")
      : localBaseName(drag.target.dir ?? localDir ?? "");
  const downloadReady = usable && localDir !== null && selectedEntries.length > 0;
  const total = view?.entries.length ?? 0;
  const selectionSize = selectedEntries.reduce((sum, e) => sum + (e.kind === "dir" ? 0 : e.size), 0);

  return (
    <section
      ref={rootRef}
      className={`terminal-pane sftp-pane${multi && focused ? " is-focused" : ""}${dropHover ? " is-drop" : ""}`}
      style={style}
      aria-label={t("sftp.aria", { host: hostName })}
      data-drop-pane=""
      onMouseDownCapture={onFocus}
      onFocusCapture={onFocus}
    >
      <header className="pane-head" {...paneHeadProps(onHeadPointerDown, onHeadMenu)}>
        <span className={`dot dot--${tabState}`} aria-hidden="true" />
        <span className="pane-head__kind" title={t("sftp.paneKind")}>
          <IconSftp size={14} />
        </span>
        <span className="pane-head__title" title={t("dock.dragPane")}>
          {hostName}
        </span>
        <button
          className={`pane-head__toggle${split ? " is-on" : ""}`}
          title={split ? t("sftp.split.hide") : t("sftp.split.show")}
          aria-pressed={split}
          onClick={toggleSplit}
        >
          <IconPanels size={14} />
          <span>{t("sftp.split.toggle")}</span>
        </button>
        <button
          className="icon-btn"
          title={t("split.right", { shortcut: SHORTCUT_LABEL.splitRight })}
          aria-label={t("split.rightAria", { host: hostName })}
          onClick={() => onSplit("row")}
        >
          <IconSplitRight size={14} />
        </button>
        <button
          className="icon-btn"
          title={t("split.down", { shortcut: SHORTCUT_LABEL.splitDown })}
          aria-label={t("split.downAria", { host: hostName })}
          onClick={() => onSplit("column")}
        >
          <IconSplitDown size={14} />
        </button>
        <button
          className="icon-btn"
          title={t("split.close", { shortcut: SHORTCUT_LABEL.close })}
          aria-label={t("split.closeAria", { host: hostName })}
          onClick={onClose}
        >
          <IconClose size={12} />
        </button>
      </header>

      <div ref={splitRef} className={`sftp-split${split ? " is-split" : ""}`}>
      {split && (
        <LocalPanel
          ref={localRef}
          showHidden={showHidden}
          onToggleHidden={toggleHidden}
          canUpload={canWrite}
          uploadFolder={view && !view.error ? baseName(view.path) : null}
          onUpload={(paths) => upload(paths, null)}
          onDirChange={setLocalDir}
          onDragStart={(e, entries, onStart) => beginDrag(e, "local", entries, onStart)}
          dropDir={localDrop}
          onNotice={setNotice}
        />
      )}
      <div
        ref={remoteRef}
        className={`sftp-side sftp-side--remote${remoteDrop !== undefined ? " is-drop-zone" : ""}`}
        data-file-zone="remote"
      >
      {split && (
        <div className="sftp-side__head">
          <button
            className="btn btn--sm sftp-copy-btn"
            disabled={!downloadReady}
            title={
              downloadReady && localDir !== null
                ? t("sftp.split.downloadTitle", { folder: localBaseName(localDir) })
                : t("sftp.split.downloadNone")
            }
            onClick={() => downloadTo(selectedEntries.map((x) => x.path), localDir)}
          >
            <span className="sftp-arrow" aria-hidden="true">
              <IconArrowLeft size={14} />
            </span>
            {t("sftp.download")}
          </button>
          <span className="sftp-side__title">{t("common.server")}</span>
          <IconSftp size={14} />
        </div>
      )}
      <div className="sftp-bar">
        <button
          className="icon-btn"
          title={t("sftp.upTitle")}
          aria-label={t("sftp.up")}
          disabled={!usable || !view || view.path === "/"}
          onClick={goUp}
        >
          <IconUp size={14} />
        </button>
        <button
          className="icon-btn"
          title={t("sftp.home")}
          aria-label={t("sftp.homeAria")}
          disabled={!usable || !home}
          onClick={() => home && navigate(home)}
        >
          <IconHome size={14} />
        </button>
        <button
          className="icon-btn"
          title={t("sftp.refresh")}
          aria-label={t("sftp.refreshAria")}
          disabled={!usable || !view}
          onClick={refresh}
        >
          <IconRefresh size={14} />
        </button>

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
                  {i > 1 && <span className="sftp-path__sep">/</span>}
                  <button
                    className="sftp-path__crumb"
                    title={s.path}
                    aria-current={i === segments.length - 1 ? "location" : undefined}
                    disabled={!usable}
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
              disabled={!usable || !view}
              onClick={() => view && setPathDraft(view.path)}
            />
          </div>
        )}

        <button
          className={`icon-btn${filter !== null ? " is-on" : ""}`}
          title={t("sftp.filter")}
          aria-label={t("sftp.filter")}
          aria-pressed={filter !== null}
          disabled={!view || !!view.error}
          onClick={() => setFilter(filter === null ? "" : null)}
        >
          <IconSearch size={14} />
        </button>
        <button
          className={`icon-btn${showHidden ? " is-on" : ""}`}
          title={showHidden ? t("sftp.hideHidden") : t("sftp.showHidden")}
          aria-label={t("sftp.showHiddenAria")}
          aria-pressed={showHidden}
          onClick={toggleHidden}
        >
          <IconEye size={14} />
        </button>
        <button
          className="icon-btn"
          title={t("sftp.newFolder")}
          aria-label={t("sftp.newFolder")}
          disabled={!canWrite}
          onClick={startMkdir}
        >
          <IconFolderPlus size={14} />
        </button>
        <button
          className="icon-btn"
          title={t("sftp.uploadFiles")}
          aria-label={t("sftp.uploadFilesAria")}
          disabled={!canWrite}
          onClick={() => view && pickUpload(view.path)}
        >
          <IconUpload size={14} />
        </button>
      </div>

      {filter !== null && (
        <div className="sftp-filter">
          <IconSearch size={14} />
          <input
            type="search"
            value={filter}
            placeholder={t("sftp.filterPlaceholder")}
            aria-label={t("sftp.filter")}
            autoCapitalize="off"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                setFilter(null);
                focusList();
              } else if (e.key === "Enter" || e.key === "ArrowDown") {
                e.preventDefault();
                focusList();
              }
            }}
          />
          <button className="icon-btn" aria-label={t("sftp.filterClose")} title={t("sftp.filterClose")} onClick={() => setFilter(null)}>
            <IconClose size={12} />
          </button>
        </div>
      )}

      <div className="terminal-pane__screen sftp-body">
        {notice && (
          <div className="sftp-notice" role="alert">
            <span>{notice}</span>
            <button className="icon-btn" aria-label={t("common.closeNotice")} onClick={() => setNotice(null)}>
              <IconClose size={12} />
            </button>
          </div>
        )}

        <div
          ref={listRef}
          className={`sftp-list${usable ? "" : " is-stale"}`}
          tabIndex={0}
          role="group"
          aria-label={view ? t("sftp.contentsOf", { path: view.path }) : t("sftp.files")}
          aria-busy={loading}
          onKeyDown={onListKeyDown}
          onClick={() => {
            if (!edit) selection.clear();
          }}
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
                {edit?.kind === "mkdir" && (
                  <tr className="is-selected">
                    <td className="sftp-col--name">
                      <span className="sftp-name">
                        <span className="sftp-name__icon sftp-name__icon--dir">
                          <IconFolder />
                        </span>
                        <NameInput
                          initial={t("sftp.newFolderDefault")}
                          label={t("sftp.newFolderName")}
                          onCommit={(name, blur) => void commitEdit(name, blur)}
                          onCancel={() => {
                            setEdit(null);
                            focusList();
                          }}
                        />
                      </span>
                    </td>
                    <td className="sftp-col--size" />
                    <td className="sftp-col--modified" />
                    <td className="sftp-col--perms" />
                  </tr>
                )}
                {rows.map((entry, i) => {
                  const isSelected = selected.has(entry.path);
                  const isDir = entry.kind === "dir";
                  const renaming = edit?.kind === "rename" && edit.path === entry.path;
                  return (
                    <tr
                      key={entry.path}
                      data-index={i}
                      data-drop-dir={isDir ? entry.path : undefined}
                      data-zone-dir={isDir ? entry.path : undefined}
                      className={
                        (isSelected ? "is-selected" : "") +
                        (cursor === entry.path ? " is-cursor" : "") +
                        (dropHover?.dir === entry.path || remoteDrop === entry.path ? " is-drop-row" : "") +
                        (entry.name.startsWith(".") ? " is-dotfile" : "")
                      }
                      aria-selected={isSelected}
                      onPointerDown={(e) => {
                        if (!usable || renaming) return;
                        beginDrag(e, "remote", isSelected ? selectedEntries : [entry], () => {
                          if (!isSelected) selectOnly(entry.path);
                        });
                      }}
                      onClick={(e) => selection.onRowClick(e, entry)}
                      onDoubleClick={() => void openEntry(entry)}
                      onContextMenu={(e) => openRowMenu(e, entry)}
                    >
                      <td className="sftp-col--name">
                        <span className="sftp-name">
                          <span className={`sftp-name__icon sftp-name__icon--${entry.kind}`}>
                            <EntryIcon entry={entry} />
                          </span>
                          {renaming ? (
                            <NameInput
                              initial={entry.name}
                              label={t("sftp.newNameOf", { name: entry.name })}
                              onCommit={(name, blur) => void commitEdit(name, blur)}
                              onCancel={() => {
                                setEdit(null);
                                focusList();
                              }}
                            />
                          ) : (
                            <span className="sftp-name__text" title={entry.name}>
                              {entry.name}
                            </span>
                          )}
                        </span>
                      </td>
                      <td className="sftp-col--size">{isDir ? "—" : formatBytes(entry.size)}</td>
                      <td className="sftp-col--modified">{formatModified(entry.modified)}</td>
                      <td className="sftp-col--perms mono">{formatPermissions(entry.permissions)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}

          {view && !view.error && rows.length === 0 && edit?.kind !== "mkdir" && !loading && (
            <div className="sftp-state">
              <IconFolder size={32} />
              <strong>
                {needle ? t("sftp.filterNone") : total === 0 ? t("sftp.emptyFolder") : t("sftp.onlyHidden")}
              </strong>
              <span className="muted">
                {needle
                  ? t("sftp.filterNoneHint", { text: (filter ?? "").trim() })
                  : total === 0
                    ? t("sftp.emptyHint")
                    : t("sftp.hiddenItems", { count: hiddenCount })}
              </span>
              {!needle && total > 0 && (
                <button className="btn btn--sm" onClick={toggleHidden}>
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
                <button className="btn btn--sm" disabled={!usable} onClick={refresh}>
                  <IconRefresh /> {t("common.retry")}
                </button>
                {view.path !== "/" && (
                  <button
                    className="btn btn--sm"
                    disabled={!usable}
                    onClick={() => navigate(parentPath(view.path))}
                  >
                    <IconUp /> {t("sftp.up")}
                  </button>
                )}
                {home && home !== view.path && (
                  <button className="btn btn--sm" disabled={!usable} onClick={() => navigate(home)}>
                    <IconHome /> {t("sftp.home")}
                  </button>
                )}
              </div>
            </div>
          )}

          {!view && usable && (
            <div className="sftp-state" role="status">
              <span className="spinner" aria-hidden="true" />
              <span className="muted">{t("sftp.readingHome")}</span>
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
            {hiddenCount > 0 && (
              <span className="muted">{t("sftp.hidden", { count: hiddenCount })}</span>
            )}
          </footer>
        )}

        {dropHover && dropDir && (
          <div className="sftp-drop" aria-live="polite">
            <IconUpload size={18} />
            <span>
              {tRich("sftp.dropTo", { folder: <strong>{dropDir === "/" ? "/" : baseName(dropDir)}</strong> })}
            </span>
          </div>
        )}

        <SessionOverlay
          hostName={hostName}
          visible={visible}
          focused={focused}
          connected={connected}
          closed={closed}
          status={status}
          hostKey={hostKey}
          secret={secret}
          onCancel={session.cancel}
          onAnswerHostKey={session.answerHostKey}
          onAnswerSecret={session.answerSecret}
        />

        {visible && deleting && (
          <Modal
            scope="pane"
            active={focused}
            tone="danger"
            icon={<IconTrash size={20} />}
            title={
              deleting.length === 1
                ? t("sftp.delete.titleOne")
                : t("sftp.delete.titleMany", { count: deleting.length })
            }
            width={440}
            onClose={() => !deleteBusy && setDeleting(null)}
            footer={
              <>
                <button className="btn" disabled={deleteBusy} onClick={() => setDeleting(null)} data-autofocus>
                  {t("common.cancel")}
                </button>
                <button className="btn btn--danger" disabled={deleteBusy} onClick={() => void runDelete()}>
                  {deleteBusy ? t("common.deleting") : t("common.delete")}
                </button>
              </>
            }
          >
            <p className="modal__text">
              {tRich(deleting.some((e) => e.kind === "dir") ? "sftp.delete.bodyDirs" : "sftp.delete.body", {
                path: <span className="mono">{view?.path}</span>,
              })}
            </p>
            <ul className="sftp-delete-list">
              {deleting.slice(0, 8).map((e) => (
                <li key={e.path}>
                  <span className={`sftp-name__icon sftp-name__icon--${e.kind}`}>
                    <EntryIcon entry={e} />
                  </span>
                  <span className="sftp-name__text">{e.name}</span>
                  <span className="muted">{e.kind === "dir" ? t("sftp.delete.folder") : formatBytes(e.size)}</span>
                </li>
              ))}
              {deleting.length > 8 && <li className="muted">{t("sftp.delete.more", { count: deleting.length - 8 })}</li>}
            </ul>
          </Modal>
        )}
      </div>
      </div>
      </div>

      <TransferPanel
        transfers={transfers}
        open={transfersOpen}
        onToggle={() => setTransfersOpen((v) => !v)}
        onCancel={cancelTransfer}
        onClear={() =>
          setTransfers((prev) => prev.filter((t) => t.state === "queued" || t.state === "running"))
        }
      />

      {closed && (
        <ClosedBar
          closed={closed}
          autoFocus={hasFocus && editorPath === null}
          onReconnect={session.reconnect}
        />
      )}

      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}

      {drag && (
        <div
          className={`drag-ghost${drag.target !== null ? " is-ok" : ""}`}
          style={{ left: drag.x + 12, top: drag.y + 10 }}
          aria-hidden="true"
        >
          {drag.kind === "dir" ? <IconFolder size={14} /> : <IconFileText size={14} />}
          <span>
            {dragFolder !== null ? t("sftp.drag.target", { what: drag.label, folder: dragFolder }) : drag.label}
          </span>
        </div>
      )}

      {editorPath && (
        <Suspense
          fallback={
            <div className="modal-backdrop modal-backdrop--window" role="status">
              <span className="spinner" aria-label={t("sftp.loadingEditor")} />
            </div>
          }
        >
          <FileEditor
            key={editorPath}
            path={editorPath}
            read={(path) => sftp((id) => backend.sftpReadText(id, path))}
            write={(path, content) => sftp((id) => backend.sftpWriteText(id, path, content))}
            onSaved={refresh}
            onDownload={() => download([editorPath])}
            onClose={() => {
              setEditorPath(null);
              requestAnimationFrame(focusList);
            }}
          />
        </Suspense>
      )}
    </section>
  );
}
