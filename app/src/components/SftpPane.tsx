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
} from "react";
import { backend, errorMessage, type FileEntry, type Id, type SessionEvent, type Transfer } from "../ipc";
import { dispatchDragDrop, registerDropTarget } from "../dragDrop";
import {
  IconClose,
  IconCopy,
  IconDownload,
  IconEdit,
  IconEye,
  IconFile,
  IconFileText,
  IconFolder,
  IconFolderPlus,
  IconHome,
  IconLink,
  IconRefresh,
  IconSftp,
  IconSplitDown,
  IconSplitRight,
  IconTrash,
  IconUp,
  IconUpload,
} from "../icons";
import type { SplitDir } from "../layout";
import { isMac, SHORTCUT_LABEL } from "../shortcuts";
import {
  baseName,
  formatBytes,
  formatModified,
  formatPermissions,
  isTextLike,
  joinPath,
  parentPath,
  pathSegments,
} from "../sftpUtil";
import { registerPane, type PaneSnapshot } from "../tabTransfer";
import { useSession, type TabState } from "../useSession";
import { ContextMenu, type MenuItem, type MenuState } from "./ContextMenu";
import { Modal } from "./Modal";
import { ClosedBar, SessionOverlay } from "./SessionChrome";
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
  onStateChange: (state: TabState) => void;
  /** La sesión llegó a `connected` (el llavero puede haber cambiado). */
  onConnected: () => void;
};

type View = { path: string; entries: FileEntry[]; error: string | null };
type SortKey = "name" | "size" | "modified" | "permissions";
type Sort = { key: SortKey; asc: boolean };
type Edit = { kind: "rename"; path: string; name: string } | { kind: "mkdir" };

const HIDDEN_KEY = "sshpro.sftp.hidden";
const NOT_CONNECTED = "La sesión SFTP no está conectada.";
const COLUMNS: { key: SortKey; label: string; className: string }[] = [
  { key: "name", label: "Nombre", className: "sftp-col--name" },
  { key: "size", label: "Tamaño", className: "sftp-col--size" },
  { key: "modified", label: "Modificado", className: "sftp-col--modified" },
  { key: "permissions", label: "Permisos", className: "sftp-col--perms" },
];

const collator = new Intl.Collator("es", { numeric: true, sensitivity: "base" });

function compare(a: FileEntry, b: FileEntry, sort: Sort): number {
  // Las carpetas van siempre primero, como en el listado del servidor.
  const dirs = Number(b.kind === "dir") - Number(a.kind === "dir");
  if (dirs !== 0) return dirs;
  let diff = 0;
  if (sort.key === "size") diff = a.size - b.size;
  else if (sort.key === "modified") diff = (a.modified ?? 0) - (b.modified ?? 0);
  else if (sort.key === "permissions") diff = (a.permissions ?? 0) - (b.permissions ?? 0);
  if (diff === 0) return collator.compare(a.name, b.name) * (sort.key === "name" && !sort.asc ? -1 : 1);
  return sort.asc ? diff : -diff;
}

function validName(name: string): string | null {
  if (!name) return "El nombre no puede estar vacío.";
  if (name.includes("/")) return "El nombre no puede contener «/».";
  if (name === "." || name === "..") return "Ese nombre no es válido.";
  return null;
}

function EntryIcon({ entry }: { entry: FileEntry }) {
  if (entry.kind === "dir") return <IconFolder />;
  if (entry.kind === "symlink") return <IconLink />;
  return isTextLike(entry) ? <IconFileText /> : <IconFile />;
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
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [cursor, setCursor] = useState<string | null>(null);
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

  const anchorRef = useRef<string | null>(null);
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
    if (!promise) return Promise.reject(NOT_CONNECTED);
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
        if (same) {
          const paths = new Set(listing.entries.map((e) => e.path));
          setSelected((prev) => new Set([...prev].filter((p) => paths.has(p))));
          setCursor((prev) => (prev !== null && paths.has(prev) ? prev : null));
        } else {
          setSelected(new Set());
          setCursor(null);
          anchorRef.current = null;
          listRef.current?.scrollTo({ top: 0 });
        }
        return true;
      } catch (e) {
        if (seq !== loadSeq.current) return false;
        if (keep && viewRef.current && !viewRef.current.error) {
          // Un refresco fallido no borra lo que ya se veía.
          setNotice(`No se pudo actualizar: ${errorMessage(e)}`);
        } else {
          setView({ path, entries: [], error: errorMessage(e) });
          setSelected(new Set());
          setCursor(null);
        }
        return false;
      } finally {
        if (seq === loadSeq.current) setLoading(false);
      }
    },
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
    (t: Transfer) => {
      const now = performance.now();
      let speed: number | null = null;
      if (t.state === "running") {
        const list = samples.current.get(t.id) ?? [];
        list.push({ t: now, b: t.transferred });
        while (list.length > 2 && now - list[0].t > 4000) list.shift();
        samples.current.set(t.id, list);
        const first = list[0];
        const dt = (now - first.t) / 1000;
        if (dt >= 0.4) speed = Math.max(0, (t.transferred - first.b) / dt);
      } else if (t.state !== "queued") {
        samples.current.delete(t.id);
      }

      setTransfers((prev) => {
        const i = prev.findIndex((x) => x.id === t.id);
        if (i < 0) return [...prev, { ...t, speed }];
        const next = [...prev];
        next[i] = { ...t, speed: speed ?? (t.state === "running" ? prev[i].speed : null) };
        return next;
      });
      if (!seen.current.has(t.id)) {
        seen.current.add(t.id);
        setTransfersOpen(true); // una transferencia nueva despliega la cola
      }

      // Una subida terminada en la carpeta que se está viendo: volver a listar.
      if (t.direction === "upload" && t.state === "done") {
        const current = viewRef.current;
        if (current && (parentPath(t.remote_path) === current.path || t.remote_path === current.path)) {
          window.clearTimeout(refreshTimer.current);
          refreshTimer.current = window.setTimeout(refresh, 250);
        }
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

  const rows = useMemo(() => {
    const entries = view?.entries ?? [];
    const shown = showHidden ? entries : entries.filter((e) => !e.name.startsWith("."));
    return [...shown].sort((a, b) => compare(a, b, sort));
  }, [view, showHidden, sort]);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const hiddenCount = (view?.entries.length ?? 0) - rows.length;

  const selectedEntries = useMemo(() => rows.filter((e) => selected.has(e.path)), [rows, selected]);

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
    if (!usable) return setNotice(NOT_CONNECTED);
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

  const pickUpload = (dir: string) => {
    sftp((id) => backend.sftpPickUpload(id, dir)).catch(fail);
  };

  const upload = useCallback(
    (paths: string[], dir: string | null) => {
      const target = dir ?? viewRef.current?.path;
      if (!target || viewRef.current?.error) {
        setNotice("No hay una carpeta abierta a la que subir.");
        return;
      }
      sftp((id) => backend.sftpUpload(id, paths, target)).catch((e) => setNotice(errorMessage(e)));
    },
    [sftp],
  );

  const openEntry = async (entry: FileEntry) => {
    if (!usable) return setNotice(NOT_CONNECTED);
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
        setSelected(new Set());
        setCursor(null);
        anchorRef.current = null;
        return;
      } catch {
        setLoading(false);
      }
    }
    if (isTextLike(entry)) setEditorPath(entry.path);
    else download([entry.path]);
  };

  const copyPath = (path: string) => {
    navigator.clipboard.writeText(path).catch(() => setNotice(`No se pudo copiar. La ruta es ${path}`));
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
          ? `No se pudo eliminar ${errors[0]}`
          : `No se pudieron eliminar ${errors.length} elementos. ${errors[0]}`,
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
    const element = rootRef.current;
    if (!element || !visible || !usable) return;
    const unregister = registerDropTarget({ element, onHover: setDropHover, onDrop: upload });
    return () => {
      unregister();
      setDropHover(null);
    };
  }, [visible, usable, upload]);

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
            { label: "Nueva carpeta", icon: <IconFolderPlus />, onSelect: startMkdir },
            { label: "Subir archivos…", icon: <IconUpload />, onSelect: () => pickUpload(view.path) },
          ] satisfies MenuItem[])),
      { label: "Actualizar", icon: <IconRefresh />, onSelect: refresh },
      { label: "Copiar ruta", icon: <IconCopy />, onSelect: () => copyPath(view.path) },
      ...(backend.isMock && !blocked
        ? ([
            { kind: "separator" },
            { label: "Simular arrastre desde Finder (demo)", icon: <IconUpload />, onSelect: simulateDrop },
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
        ? [{ label: "Abrir", icon: <IconFolder />, onSelect: () => void openEntry(entry) }]
        : [
            ...(entry.kind === "symlink"
              ? ([{ label: "Abrir", icon: <IconLink />, onSelect: () => void openEntry(entry) }] satisfies MenuItem[])
              : []),
            { label: "Editar", icon: <IconFileText />, onSelect: () => setEditorPath(entry.path) },
          ];
    return [
      ...single,
      {
        label: many ? `Descargar ${group.length} elementos` : "Descargar",
        icon: <IconDownload />,
        onSelect: () => download(paths),
      },
      ...(many
        ? []
        : ([{ label: "Renombrar", icon: <IconEdit />, onSelect: () => startRename(entry) }] satisfies MenuItem[])),
      {
        label: many ? `Eliminar ${group.length} elementos…` : "Eliminar…",
        icon: <IconTrash />,
        danger: true,
        onSelect: () => askDelete(group),
      },
      { kind: "separator" },
      { label: "Nueva carpeta", icon: <IconFolderPlus />, onSelect: startMkdir },
      {
        label: "Subir archivos…",
        icon: <IconUpload />,
        onSelect: () => view && pickUpload(view.path),
      },
      {
        label: many ? "Copiar rutas" : "Copiar ruta",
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

  const onListKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || !usable) return;
    const list = rows;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    const index = cursor === null ? -1 : list.findIndex((x) => x.path === cursor);
    const current = index >= 0 ? list[index] : null;
    let handled = true;

    if (e.key === "ArrowDown" && !mod && !e.altKey) moveCursor(index + 1, e.shiftKey);
    else if (e.key === "ArrowUp" && !mod && !e.altKey) moveCursor(index < 0 ? list.length - 1 : index - 1, e.shiftKey);
    else if (e.key === "Home") moveCursor(0, e.shiftKey);
    else if (e.key === "End") moveCursor(list.length - 1, e.shiftKey);
    else if (e.key === "PageDown") moveCursor(index + 12, e.shiftKey);
    else if (e.key === "PageUp") moveCursor(Math.max(0, index - 12), e.shiftKey);
    else if (e.key === "Enter" && current) void openEntry(current);
    else if (e.key === "Delete" || (e.key === "Backspace" && e.metaKey)) askDelete(selectedEntries);
    else if (e.key === "Backspace" && !e.ctrlKey && !e.altKey) goUp();
    else if (e.key === "F2" && current) startRename(current);
    else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "a") {
      setSelected(new Set(list.map((x) => x.path)));
    } else if (e.key === "Escape" && selected.size > 0) {
      setSelected(new Set());
    } else handled = false;

    if (handled) e.preventDefault();
  };

  // ── Vista ─────────────────────────────────────────────

  const segments = view ? pathSegments(view.path) : [];
  const dropDir = dropHover ? (dropHover.dir ?? view?.path ?? null) : null;
  const canWrite = usable && view !== null && !view.error;
  const total = view?.entries.length ?? 0;
  const selectionSize = selectedEntries.reduce((sum, e) => sum + (e.kind === "dir" ? 0 : e.size), 0);

  return (
    <section
      ref={rootRef}
      className={`terminal-pane sftp-pane${multi && focused ? " is-focused" : ""}${dropHover ? " is-drop" : ""}`}
      style={style}
      aria-label={`Archivos de ${hostName}`}
      data-drop-pane=""
      onMouseDownCapture={onFocus}
      onFocusCapture={onFocus}
    >
      <header className="pane-head">
        <span className={`dot dot--${tabState}`} aria-hidden="true" />
        <span className="pane-head__kind" title="Panel SFTP">
          <IconSftp size={14} />
        </span>
        <span className="pane-head__title">{hostName}</span>
        <button
          className="icon-btn"
          title={`Poner a la derecha, en pantalla dividida (${SHORTCUT_LABEL.splitRight})`}
          aria-label={`Dividir a la derecha el panel de ${hostName}`}
          onClick={() => onSplit("row")}
        >
          <IconSplitRight size={14} />
        </button>
        <button
          className="icon-btn"
          title={`Poner abajo, en pantalla dividida (${SHORTCUT_LABEL.splitDown})`}
          aria-label={`Dividir abajo el panel de ${hostName}`}
          onClick={() => onSplit("column")}
        >
          <IconSplitDown size={14} />
        </button>
        <button
          className="icon-btn"
          title={`Cerrar pestaña (${SHORTCUT_LABEL.closeTab})`}
          aria-label={`Cerrar la pestaña de ${hostName}`}
          onClick={onClose}
        >
          <IconClose size={12} />
        </button>
      </header>

      <div className="sftp-bar">
        <button
          className="icon-btn"
          title="Subir un nivel (Retroceso)"
          aria-label="Subir un nivel"
          disabled={!usable || !view || view.path === "/"}
          onClick={goUp}
        >
          <IconUp size={14} />
        </button>
        <button
          className="icon-btn"
          title="Carpeta inicial"
          aria-label="Ir a la carpeta inicial"
          disabled={!usable || !home}
          onClick={() => home && navigate(home)}
        >
          <IconHome size={14} />
        </button>
        <button
          className="icon-btn"
          title="Actualizar"
          aria-label="Actualizar el listado"
          disabled={!usable || !view}
          onClick={refresh}
        >
          <IconRefresh size={14} />
        </button>

        {pathDraft !== null ? (
          <input
            className="sftp-path__input mono"
            value={pathDraft}
            aria-label="Ruta de la carpeta"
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
            <nav className="sftp-path__crumbs" aria-label="Ruta">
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
              title="Escribir una ruta"
              aria-label="Escribir una ruta"
              disabled={!usable || !view}
              onClick={() => view && setPathDraft(view.path)}
            />
          </div>
        )}

        <button
          className={`icon-btn${showHidden ? " is-on" : ""}`}
          title={showHidden ? "Ocultar los archivos ocultos" : "Mostrar los archivos ocultos"}
          aria-label="Mostrar archivos ocultos"
          aria-pressed={showHidden}
          onClick={toggleHidden}
        >
          <IconEye size={14} />
        </button>
        <button
          className="icon-btn"
          title="Nueva carpeta"
          aria-label="Nueva carpeta"
          disabled={!canWrite}
          onClick={startMkdir}
        >
          <IconFolderPlus size={14} />
        </button>
        <button
          className="icon-btn"
          title="Subir archivos…"
          aria-label="Subir archivos"
          disabled={!canWrite}
          onClick={() => view && pickUpload(view.path)}
        >
          <IconUpload size={14} />
        </button>
      </div>

      <div className="terminal-pane__screen sftp-body">
        {notice && (
          <div className="sftp-notice" role="alert">
            <span>{notice}</span>
            <button className="icon-btn" aria-label="Cerrar aviso" onClick={() => setNotice(null)}>
              <IconClose size={12} />
            </button>
          </div>
        )}

        <div
          ref={listRef}
          className={`sftp-list${usable ? "" : " is-stale"}`}
          tabIndex={0}
          role="group"
          aria-label={view ? `Contenido de ${view.path}` : "Archivos"}
          aria-busy={loading}
          onKeyDown={onListKeyDown}
          onClick={() => {
            if (edit) return;
            setSelected(new Set());
            setCursor(null);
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
                          title={`Ordenar por ${c.label.toLowerCase()}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSort((prev) =>
                              prev.key === c.key ? { key: c.key, asc: !prev.asc } : { key: c.key, asc: true },
                            );
                            focusList();
                          }}
                        >
                          {c.label}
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
                          initial="carpeta nueva"
                          label="Nombre de la carpeta nueva"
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
                      className={
                        (isSelected ? "is-selected" : "") +
                        (cursor === entry.path ? " is-cursor" : "") +
                        (dropHover?.dir === entry.path ? " is-drop-row" : "") +
                        (entry.name.startsWith(".") ? " is-dotfile" : "")
                      }
                      aria-selected={isSelected}
                      onClick={(e) => onRowClick(e, entry)}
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
                              label={`Nuevo nombre de ${entry.name}`}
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
              <strong>{total === 0 ? "La carpeta está vacía" : "Solo hay archivos ocultos"}</strong>
              <span className="muted">
                {total === 0
                  ? "Arrastra archivos aquí desde tu equipo o usa «Subir archivos…»."
                  : `${hiddenCount} ${hiddenCount === 1 ? "elemento oculto" : "elementos ocultos"}.`}
              </span>
              {total > 0 && (
                <button className="btn btn--sm" onClick={toggleHidden}>
                  Mostrar los archivos ocultos
                </button>
              )}
            </div>
          )}

          {view?.error && !loading && (
            <div className="sftp-state sftp-state--error" role="alert">
              <IconFolder size={32} />
              <strong>No se pudo abrir la carpeta</strong>
              <span className="muted sftp-state__reason">{view.error}</span>
              <div className="sftp-state__actions">
                <button className="btn btn--sm" disabled={!usable} onClick={refresh}>
                  <IconRefresh /> Reintentar
                </button>
                {view.path !== "/" && (
                  <button
                    className="btn btn--sm"
                    disabled={!usable}
                    onClick={() => navigate(parentPath(view.path))}
                  >
                    <IconUp /> Subir un nivel
                  </button>
                )}
                {home && home !== view.path && (
                  <button className="btn btn--sm" disabled={!usable} onClick={() => navigate(home)}>
                    <IconHome /> Carpeta inicial
                  </button>
                )}
              </div>
            </div>
          )}

          {!view && usable && (
            <div className="sftp-state" role="status">
              <span className="spinner" aria-hidden="true" />
              <span className="muted">Leyendo la carpeta inicial…</span>
            </div>
          )}
        </div>

        {loading && view && <div className="sftp-loading" role="status" aria-label="Cargando la carpeta" />}

        {view && !view.error && (
          <footer className="sftp-status">
            <span>
              {selectedEntries.length > 0
                ? `${selectedEntries.length} de ${rows.length} seleccionados${selectionSize > 0 ? ` · ${formatBytes(selectionSize)}` : ""}`
                : `${rows.length} ${rows.length === 1 ? "elemento" : "elementos"}`}
            </span>
            {hiddenCount > 0 && (
              <span className="muted">
                {hiddenCount} {hiddenCount === 1 ? "oculto" : "ocultos"}
              </span>
            )}
          </footer>
        )}

        {dropHover && dropDir && (
          <div className="sftp-drop" aria-live="polite">
            <IconUpload size={18} />
            <span>
              Suelta para subir a <strong>{dropDir === "/" ? "/" : baseName(dropDir)}</strong>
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
            title={deleting.length === 1 ? "Eliminar del servidor" : `Eliminar ${deleting.length} elementos`}
            width={440}
            onClose={() => !deleteBusy && setDeleting(null)}
            footer={
              <>
                <button className="btn" disabled={deleteBusy} onClick={() => setDeleting(null)} data-autofocus>
                  Cancelar
                </button>
                <button className="btn btn--danger" disabled={deleteBusy} onClick={() => void runDelete()}>
                  {deleteBusy ? "Eliminando…" : "Eliminar"}
                </button>
              </>
            }
          >
            <p className="modal__text">
              Se eliminará de <span className="mono">{view?.path}</span> y no se puede deshacer.
              {deleting.some((e) => e.kind === "dir") && " Las carpetas se borran con todo su contenido."}
            </p>
            <ul className="sftp-delete-list">
              {deleting.slice(0, 8).map((e) => (
                <li key={e.path}>
                  <span className={`sftp-name__icon sftp-name__icon--${e.kind}`}>
                    <EntryIcon entry={e} />
                  </span>
                  <span className="sftp-name__text">{e.name}</span>
                  <span className="muted">{e.kind === "dir" ? "carpeta" : formatBytes(e.size)}</span>
                </li>
              ))}
              {deleting.length > 8 && <li className="muted">…y {deleting.length - 8} más</li>}
            </ul>
          </Modal>
        )}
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

      {editorPath && (
        <Suspense
          fallback={
            <div className="modal-backdrop modal-backdrop--window" role="status">
              <span className="spinner" aria-label="Cargando el editor" />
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
