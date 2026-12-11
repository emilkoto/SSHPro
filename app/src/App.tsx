import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  backend,
  errorMessage,
  type AccountState,
  type AppInfo,
  type Category,
  type Host,
  type Id,
  type ScreenPoint,
  type SessionKind,
  type SyncStatus,
  type Team,
  type Vault,
} from "./ipc";
import { loadHostSort, saveHostSort, type HostSort } from "./hostSort";
import { getLanguage, t, useLanguage } from "./i18n";
import { IconClose, IconSplitDown, IconSplitRight, IconWindow } from "./icons";
import { AccountDialog } from "./components/AccountDialog";
import { AdminDialog, type AdminTab } from "./components/AdminDialog";
import { BackupDialog } from "./components/BackupDialog";
import { CategoryDialog } from "./components/CategoryDialog";
import { ContextMenu, type MenuState } from "./components/ContextMenu";
import { ForcePasswordDialog } from "./components/ForcePasswordDialog";
import { HomeView } from "./components/HomeView";
import { HostEditor } from "./components/HostEditor";
import { KeysDialog } from "./components/KeysDialog";
import { ConfirmDialog } from "./components/Modal";
import { PublishDialog } from "./components/PublishDialog";
import { Sidebar } from "./components/Sidebar";
import { HostPicker } from "./components/HostPicker";
import { Settings, type SettingsSection } from "./components/Settings";
import { TeamCreateDialog, TeamManageDialog } from "./components/TeamsDialog";
import { UpdateBanner } from "./components/UpdateBanner";
import { Workspace } from "./components/Workspace";
import { computeLayout, neighbor, type PaneId, type SplitDir } from "./layout";
import { getSettings, updateSettings, useSettings } from "./settings";
import { matchCommand, type Command } from "./shortcuts";
import { detachPane, isTabTransfer, type TabTransfer } from "./tabTransfer";
import { useUpdater } from "./updater";
import type { TabState } from "./useSession";
import {
  activate,
  addPane,
  cycleTab,
  emptyWorkspace,
  firstGroupId,
  focusGroup,
  focusedPane,
  groupOf,
  movePane,
  removePane,
  resize,
  selectTab,
  updatePane,
  type GroupId,
  type Pane,
  type Place,
  type Side,
  type Workspace as WorkspaceState,
} from "./workspace";

const paneTitle = (host: Host, endpointId: Id | null): string => {
  const endpoint = endpointId ? host.endpoints.find((e) => e.id === endpointId) : undefined;
  return endpoint ? `${host.name} · ${endpoint.label || endpoint.address}` : host.name;
};

type Dialog =
  | { kind: "host"; host: Host | null; categoryId: Id | null }
  | { kind: "category"; category: Category | null; parentId: Id | null }
  | { kind: "backup" }
  | { kind: "publish"; host: Host }
  | { kind: "admin"; tab: AdminTab }
  // `teamId` ausente = el team seleccionado. `fromAdmin`: al cerrar se vuelve al panel de administración.
  | { kind: "team"; mode: "create" | "manage"; teamId?: Id; fromAdmin?: boolean }
  | { kind: "confirm"; title: string; message: string; confirmLabel: string; run: () => Promise<void> };

const TEAM_KEY = "sshpro.team";

/** Contenido de un solo team (`teams` va completo). Sin team no se filtra. */
function teamSlice(vault: Vault, teamId: Id | null): Vault {
  if (teamId === null) return vault;
  return {
    teams: vault.teams,
    categories: vault.categories.filter((c) => c.team_id === teamId),
    hosts: vault.hosts.filter((h) => h.team_id === teamId),
    keys: vault.keys.filter((k) => k.team_id === teamId),
  };
}

/** Por debajo de este ancho de ventana la barra lateral se recoge en una tira de iconos. */
const COMPACT_QUERY = "(max-width: 760px)";

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = () => setMatches(media.matches);
    onChange();
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

const APP_TITLE = "SSHPro";
const TITLE_SUFFIX = ` — ${APP_TITLE}`;
/** Cómo nombrar otra ventana en un menú, a partir de su título. */
const windowName = (title: string): string =>
  title.endsWith(TITLE_SUFFIX)
    ? t("windows.named", { title: title.slice(0, -TITLE_SUFFIX.length) })
    : t("windows.empty");

export function App() {
  // Suscribe la raíz al idioma: al cambiarlo se repinta todo el árbol.
  const language = useLanguage();
  const [vault, setVault] = useState<Vault | null>(null);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** Aviso de algo que salió bien y no se ve en pantalla (p. ej. un host copiado a otro team). */
  const [okNotice, setOkNotice] = useState<string | null>(null);
  const [ws, setWs] = useState<WorkspaceState>(emptyWorkspace);
  /** Buscador de hosts abierto, y dónde irá la pestaña que se elija. */
  const [picker, setPicker] = useState<{ place: Place } | null>(null);
  const settings = useSettings();
  const collapsed = settings.sidebarCollapsed;
  /** Página de ajustes abierta, y en qué sección. */
  const [settingsPage, setSettingsPage] = useState<SettingsSection | null>(null);
  /** Con la barra lateral recogida: el panel completo está desplegado por encima. */
  const [overlay, setOverlay] = useState(false);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [tabMenu, setTabMenu] = useState<MenuState | null>(null);
  /** Una pestaña arrastrada desde otra ventana está sobre la barra de esta. */
  const [dropTarget, setDropTarget] = useState(false);
  /** Pestañas que se están entregando a otra ventana. */
  const moving = useRef(new Set<string>());
  const [account, setAccount] = useState<AccountState | null>(null);
  const [sync, setSync] = useState<SyncStatus | null>(null);
  const [teamId, setTeamId] = useState<Id | null>(() => localStorage.getItem(TEAM_KEY));
  const [sort, setSort] = useState<HostSort>(loadHostSort);
  // Lo que enseña la vista «Hosts»: lo eligen la barra lateral (categoría, búsqueda) y la propia vista.
  const [homeCategory, setHomeCategory] = useState<Id | null>(null);
  const [hostQuery, setHostQuery] = useState("");
  const showHome = () => setWs((prev) => activate(prev, firstGroupId(prev), null));
  const updater = useUpdater();
  const narrow = useMediaQuery(COMPACT_QUERY);
  const narrowRef = useRef(narrow);
  narrowRef.current = narrow;
  const nextPane = useRef(1);
  const wsRef = useRef(ws);
  wsRef.current = ws;
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  // Contraseña temporal: la app queda bloqueada hasta elegir una propia. `forcing` mantiene
  // el diálogo hasta que se guarda la clave de recuperación (la cuenta ya no lo pide entonces).
  const [forcing, setForcing] = useState(false);
  const mustChangePassword = Boolean(account?.signed_in && account.must_change_password);
  const locked = forcing || mustChangePassword;
  const dialogOpenRef = useRef(false);
  dialogOpenRef.current = dialog !== null || locked || picker !== null || settingsPage !== null;
  const accountRef = useRef(account);
  accountRef.current = account;
  const vaultRef = useRef(vault);
  vaultRef.current = vault;

  const reload = useCallback(async () => {
    try {
      const v = await backend.vaultGet();
      setVault({ ...v, keys: v.keys ?? [], teams: v.teams ?? [] });
      setLoadError(null);
    } catch (e) {
      setLoadError(errorMessage(e));
    }
  }, []);

  /** Cuenta, estado de sincronización y bóveda: tras iniciar o cerrar sesión. */
  const reloadSession = useCallback(async () => {
    await Promise.all([
      backend.accountGet().then(setAccount, () => {}),
      backend.syncStatus().then(setSync, () => {}),
      reload(),
    ]);
  }, [reload]);

  // El núcleo traduce sus propios mensajes y diálogos nativos: se le dice el idioma antes de
  // la primera carga y cada vez que cambia.
  const coreLanguage = useRef<Promise<void> | null>(null);
  useEffect(() => {
    coreLanguage.current = backend.appSetLanguage(language).catch(() => {});
  }, [language]);

  useEffect(() => {
    void (coreLanguage.current ?? backend.appSetLanguage(getLanguage()).catch(() => {})).then(
      () => reloadSession(),
    );
    backend.appInfo().then(setInfo, () => setInfo(null));
  }, [reloadSession]);

  // Eventos globales. `vault_changed` solo vuelve a pedir la bóveda: las pestañas
  // y sus terminales no dependen de ella y siguen como están.
  useEffect(() => {
    const onSync = (status: SyncStatus) => {
      setSync(status);
      // La sesión puede empezar o acabar sin pasar por el diálogo de cuenta.
      const current = accountRef.current;
      // Un error puede ser una sesión rechazada o una contraseña restablecida por el administrador.
      if (current && (current.signed_in === (status.state === "local") || status.state === "error")) {
        backend.accountGet().then(setAccount, () => {});
      }
    };
    const subscriptions = [backend.onSyncStatus(onSync), backend.onVaultChanged(() => void reload())];
    return () => {
      for (const s of subscriptions) s.then((unlisten) => unlisten(), () => {});
    };
  }, [reload]);

  // Otra ventana puede haber cambiado la bóveda o la cuenta: al volver a esta, se ponen al día.
  useEffect(() => {
    const onFocus = () => void reloadSession();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [reloadSession]);

  useEffect(() => {
    if (!mustChangePassword) return;
    setForcing(true);
    setDialog(null);
  }, [mustChangePassword]);

  const changeSort = useCallback((next: HostSort) => {
    setSort(next);
    saveHostSort(next);
  }, []);

  const selectTeam = useCallback((id: Id) => {
    setTeamId(id);
    localStorage.setItem(TEAM_KEY, id);
  }, []);

  // El team seleccionado puede desaparecer (cierre de sesión, sincronización): se vuelve al personal.
  const team = useMemo(
    () => vault?.teams.find((t) => t.id === teamId) ?? vault?.teams[0] ?? null,
    [vault, teamId],
  );
  const view = useMemo(() => (vault ? teamSlice(vault, team?.id ?? null) : null), [vault, team]);

  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 6000);
    return () => window.clearTimeout(t);
  }, [notice]);

  useEffect(() => {
    if (!okNotice) return;
    const t = window.setTimeout(() => setOkNotice(null), 6000);
    return () => window.clearTimeout(t);
  }, [okNotice]);

  const setSidebarCollapsed = useCallback((value: boolean) => {
    setOverlay(false);
    updateSettings({ sidebarCollapsed: value });
  }, []);

  /** Abre los ajustes en una sección, cerrando el diálogo que hubiera. */
  const openSettings = useCallback((section: SettingsSection) => {
    setDialog(null);
    setPicker(null);
    setSettingsPage(section);
  }, []);

  // ── Pestañas y grupos ─────────────────────────────────

  const newPane = (host: Host, endpointId: Id | null, kind: SessionKind): Pane => ({
    id: `p${nextPane.current++}`,
    kind,
    hostId: host.id,
    endpointId,
    title: paneTitle(host, endpointId),
    state: "connecting",
  });

  /** Abre una sesión en una pestaña nueva; sin `place`, en el grupo que tiene el foco. */
  const openSession = useCallback(
    (host: Host, endpointId: Id | null, kind: SessionKind, place?: Place) => {
      const pane = newPane(host, endpointId, kind);
      setWs((prev) => addPane(prev, pane, place));
    },
    [],
  );
  const openHost = useCallback(
    (host: Host, endpointId: Id | null) => openSession(host, endpointId, "terminal"),
    [openSession],
  );
  const openSftp = useCallback(
    (host: Host, endpointId: Id | null) => openSession(host, endpointId, "sftp"),
    [openSession],
  );
  /** En un grupo nuevo, a la derecha del que tiene el foco. */
  const openHostInSplit = useCallback(
    (host: Host) =>
      openSession(host, null, "terminal", { group: wsRef.current.focused, side: "right" }),
    [openSession],
  );

  // Quitar una pestaña desmonta su panel, y eso cierra su sesión (session_close).
  const closeTab = useCallback((pane: PaneId) => setWs((prev) => removePane(prev, pane)), []);

  /** Cerrar a petición del usuario: una sesión conectada se confirma antes, si así está ajustado. */
  const requestClose = useCallback(
    (paneId: PaneId) => {
      const pane = wsRef.current.panes.find((p) => p.id === paneId);
      if (!pane) return;
      if (pane.state !== "connected" || !getSettings().confirmClose) {
        closeTab(paneId);
        return;
      }
      setDialog({
        kind: "confirm",
        title: t("tabs.close.title"),
        message: t("tabs.close.message", { title: pane.title }),
        confirmLabel: t("tabs.close.confirm"),
        run: async () => closeTab(paneId),
      });
    },
    [closeTab],
  );

  const focusGroupById = useCallback(
    (group: GroupId) => setWs((prev) => focusGroup(prev, group)),
    [],
  );

  const setPaneState = useCallback(
    (pane: PaneId, state: TabState) =>
      setWs((prev) => updatePane(prev, pane, (p) => (p.state === state ? p : { ...p, state }))),
    [],
  );

  /**
   * "Dividir": la pestaña pasa a un grupo nuevo a ese lado y la que queda detrás sigue a la
   * vista en el suyo. Si está sola en su grupo, se elige qué host abrir a ese lado.
   */
  const splitTab = useCallback((pane: PaneId, dir: SplitDir) => {
    const group = groupOf(wsRef.current, pane);
    if (!group) return;
    const side: Side = dir === "row" ? "right" : "bottom";
    if (group.tabs.length > 1) setWs((prev) => movePane(prev, pane, { group: group.id, side }));
    else setPicker({ place: { group: group.id, side } });
  }, []);

  /** SFTP junto a un terminal conectado: mismo host y, si se puede saber, mismo endpoint. */
  const openSftpBeside = useCallback((paneId: PaneId, endpointLabel: string | null) => {
    const current = wsRef.current;
    const source = current.panes.find((p) => p.id === paneId);
    const group = groupOf(current, paneId);
    if (!source || !group) return;
    const host = vaultRef.current?.hosts.find((h) => h.id === source.hostId);
    // Un terminal en automático solo conoce la etiqueta del endpoint que eligió el núcleo:
    // vale si identifica a uno solo; si no, el SFTP también va en automático.
    let endpointId = source.endpointId;
    if (endpointId === null && host && endpointLabel !== null) {
      const matches = host.endpoints.filter((e) => e.label === endpointLabel);
      if (matches.length === 1) endpointId = matches[0].id;
    }
    const pane: Pane = {
      id: `p${nextPane.current++}`,
      kind: "sftp",
      hostId: source.hostId,
      endpointId,
      title: host ? paneTitle(host, endpointId) : source.title,
      state: "connecting",
    };
    setWs((prev) => addPane(prev, pane, { group: group.id, side: "right" }));
  }, []);

  // ── Pestañas entre ventanas ───────────────────────────

  /** Monta una pestaña que llega de otra ventana: su sesión sigue abierta en el núcleo. */
  const adoptTab = useCallback((value: unknown, place?: Place) => {
    if (!isTabTransfer(value)) return;
    const { kind, hostId, endpointId, title, state, snapshot } = value.pane;
    // El id es de esta ventana: el de origen puede estar ya en uso aquí.
    const pane: Pane = {
      id: `p${nextPane.current++}`,
      kind,
      hostId,
      endpointId,
      title,
      state,
      adopt: snapshot,
    };
    setWs((prev) => addPane(prev, pane, place));
  }, []);

  useEffect(() => {
    // Una ventana abierta para recibir una pestaña la recoge al arrancar.
    backend.windowTakeTab().then((tab) => adoptTab(tab), () => {});
    const subscriptions = [
      backend.onTabIncoming((tab) => adoptTab(tab)),
      backend.onTabDragTarget((label) => setDropTarget(label === backend.windowLabel)),
    ];
    return () => {
      for (const s of subscriptions) s.then((unlisten) => unlisten(), () => {});
    };
  }, [adoptTab]);

  /** Lleva la pestaña a otra ventana (`window`) o a una nueva (`at`: dónde se soltó, si se arrastró). */
  const moveTab = useCallback(
    async (paneId: PaneId, to: { window: string } | { at: ScreenPoint | null }) => {
      const pane = wsRef.current.panes.find((p) => p.id === paneId);
      const group = groupOf(wsRef.current, paneId);
      if (!pane || !group || moving.current.has(paneId)) return;
      moving.current.add(paneId);
      try {
        // El panel suelta su sesión (no la cierra) y entrega lo que hace falta para seguirla.
        const snapshot = await detachPane(paneId);
        const { kind, hostId, endpointId, title, state } = pane;
        const transfer: TabTransfer = {
          kind: "sshpro.tab",
          pane: { kind, hostId, endpointId, title, state, snapshot },
        };
        try {
          if ("window" in to) await backend.windowSendTab(to.window, transfer);
          else await backend.windowOpen(transfer, to.at);
        } catch (e) {
          // No ha salido de aquí: se vuelve a montar, en su sitio, con la misma sesión.
          const index = group.tabs.indexOf(paneId);
          closeTab(paneId);
          adoptTab(transfer, { group: group.id, index });
          setNotice(errorMessage(e));
          return;
        }
        const last = wsRef.current.panes.every((p) => p.id === paneId);
        closeTab(paneId);
        // Una ventana secundaria que se queda sin pestañas ya no hace falta.
        if (last && backend.windowLabel !== "main") void backend.windowClose().catch(() => {});
      } finally {
        moving.current.delete(paneId);
      }
    },
    [adoptTab, closeTab],
  );

  /** Pestaña soltada fuera de la ventana: sobre la parte de arriba de otra se une a ella; si no, ventana nueva. */
  const dropTabOutside = useCallback(
    async (pane: PaneId, point: ScreenPoint) => {
      const hit = await backend.tabDrag(point, true).catch(() => null);
      await moveTab(pane, hit && !hit.current && hit.strip ? { window: hit.label } : { at: point });
    },
    [moveTab],
  );

  const dragTabOutside = useCallback((point: ScreenPoint | null) => {
    // Sin punto: la pestaña volvió a la ventana. Ningún sitio de la pantalla queda señalado.
    void backend.tabDrag(point ?? { x: 0, y: 0 }, point === null).catch(() => {});
  }, []);

  const openTabMenu = useCallback(
    async (pane: PaneId, e: { preventDefault: () => void; clientX: number; clientY: number }) => {
      e.preventDefault();
      const { clientX: x, clientY: y } = e;
      const windows = await backend.windowList().catch(() => []);
      const group = groupOf(wsRef.current, pane);
      const alone = !group || group.tabs.length < 2;
      const toSide = (side: Side) => () =>
        setWs((prev) => {
          const g = groupOf(prev, pane);
          return g ? movePane(prev, pane, { group: g.id, side }) : prev;
        });
      setTabMenu({
        x,
        y,
        items: [
          // Partir un grupo solo tiene sentido si queda otra pestaña en él.
          ...(alone
            ? []
            : [
                { label: t("dock.moveRight"), icon: <IconSplitRight />, onSelect: toSide("right") },
                { label: t("dock.moveDown"), icon: <IconSplitDown />, onSelect: toSide("bottom") },
                { kind: "separator" } as const,
              ]),
          {
            label: t("tabs.toNewWindow"),
            icon: <IconWindow />,
            onSelect: () => void moveTab(pane, { at: null }),
          },
          ...windows
            .filter((w) => !w.current)
            .map((w) => ({
              label: t("tabs.toWindow", { window: windowName(w.title) }),
              onSelect: () => void moveTab(pane, { window: w.label }),
            })),
          { kind: "separator" },
          { label: t("dock.closeTab"), icon: <IconClose />, onSelect: () => requestClose(pane) },
        ],
      });
    },
    [moveTab, requestClose],
  );

  // El título de la ventana dice qué sesión tiene delante: así se distingue en los menús.
  const titlePane = focusedPane(ws) ?? ws.panes[0];
  const windowTitle = titlePane ? `${titlePane.title}${TITLE_SUFFIX}` : APP_TITLE;
  useEffect(() => {
    void backend.windowSetTitle(windowTitle).catch(() => {});
  }, [windowTitle]);

  // ── Atajos ────────────────────────────────────────────

  const lastCommand = useRef({ type: "", at: 0 });
  const runCommand = useCallback(
    (command: Command) => {
      // En macOS un mismo atajo puede llegar por el teclado y por el menú nativo.
      const now = performance.now();
      if (lastCommand.current.type === command.type && now - lastCommand.current.at < 200) return;
      lastCommand.current = { type: command.type, at: now };

      const current = wsRef.current;
      const pane = focusedPane(current);
      switch (command.type) {
        case "new_tab":
          setPicker({ place: { group: current.focused } });
          break;
        case "new_window":
          backend.windowOpen(null, null).catch((e) => setNotice(errorMessage(e)));
          break;
        case "close_tab":
          if (pane) requestClose(pane.id);
          break;
        case "cycle":
          setWs((prev) => cycleTab(prev, command.delta));
          break;
        case "select":
          setWs((prev) => selectTab(prev, command.index));
          break;
        case "split":
          if (pane) splitTab(pane.id, command.dir);
          break;
        case "focus": {
          const target = neighbor(computeLayout(current.layout).rects, current.focused, command.dir);
          if (target) setWs((prev) => focusGroup(prev, target));
          break;
        }
        case "toggle_sidebar":
          if (narrowRef.current) setOverlay((open) => !open);
          else setSidebarCollapsed(!collapsedRef.current);
          break;
        case "settings":
          setSettingsPage((open) => (open === null ? "general" : null));
          break;
      }
    },
    [requestClose, splitTab, setSidebarCollapsed],
  );

  // En captura, para que xterm no envíe el atajo al shell remoto.
  useEffect(() => {
    /** Con un diálogo abierto las teclas son suyas (salvo abrir otra ventana o los ajustes). */
    const allowed = (type: Command["type"]) =>
      type === "new_window" ||
      (type === "settings" && !document.querySelector(".modal-backdrop")) ||
      !(dialogOpenRef.current || document.querySelector(".modal-backdrop--window"));
    const onKeyDown = (e: KeyboardEvent) => {
      const command = matchCommand(e);
      if (!command || !allowed(command.type)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) runCommand(command);
    };
    window.addEventListener("keydown", onKeyDown, true);
    // El menú nativo (macOS) manda los suyos a la ventana que tiene el foco.
    const menu = backend.onMenuCommand((id) => {
      if (id !== "new_tab" && id !== "new_window" && id !== "close_tab" && id !== "settings") return;
      if (allowed(id)) runCommand({ type: id });
    });
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      menu.then((unlisten) => unlisten(), () => {});
    };
  }, [runCommand]);

  const upsertHost = useCallback((host: Host) => {
    setVault((v) =>
      v && {
        ...v,
        hosts: v.hosts.some((h) => h.id === host.id)
          ? v.hosts.map((h) => (h.id === host.id ? host : h))
          : [...v.hosts, host],
      },
    );
    setWs((prev) =>
      prev.panes.some((p) => p.hostId === host.id)
        ? {
            ...prev,
            panes: prev.panes.map((p) =>
              p.hostId === host.id ? { ...p, title: paneTitle(host, p.endpointId) } : p,
            ),
          }
        : prev,
    );
  }, []);

  const duplicateHost = (host: Host) => {
    backend.hostDuplicate(host.id, t("app.copyName", { name: host.name })).then(upsertHost, (e) =>
      setNotice(errorMessage(e)),
    );
  };

  const askDeleteHost = (host: Host) =>
    setDialog({
      kind: "confirm",
      title: t("app.deleteHost.title"),
      message: t("app.deleteHost.message", { name: host.name }),
      confirmLabel: t("common.delete"),
      run: async () => {
        await backend.hostDelete(host.id);
        await reload();
      },
    });

  const askDeleteCategory = (category: Category) =>
    setDialog({
      kind: "confirm",
      title: t("app.deleteCategory.title"),
      message: t("app.deleteCategory.message", { name: category.name }),
      confirmLabel: t("common.delete"),
      run: async () => {
        await backend.categoryDelete(category.id);
        await reload();
      },
    });

  const runConfirm = async (run: () => Promise<void>) => {
    setDialog(null);
    try {
      await run();
    } catch (e) {
      setNotice(errorMessage(e));
    }
  };

  if (!vault || !view) {
    return (
      <main className="splash">
        <h1>SSHPro</h1>
        {loadError ? (
          <>
            <p className="splash__error">{t("app.coreError", { error: loadError })}</p>
            <button className="btn" onClick={() => void reload()}>
              {t("common.retry")}
            </button>
          </>
        ) : (
          <p>{t("common.loading")}</p>
        )}
      </main>
    );
  }

  const readonly = team?.role === "readonly";
  const writableTeams: Team[] = vault.teams.filter((other) => other.role !== "readonly");
  const hostActions = {
    onOpenHost: openHost,
    onOpenSftp: openSftp,
    onEditHost: readonly
      ? undefined
      : (host: Host) => setDialog({ kind: "host", host, categoryId: host.category_id }),
    onDeleteHost: readonly ? undefined : askDeleteHost,
    onDuplicateHost: readonly ? undefined : duplicateHost,
    onPublishHost: readonly ? undefined : (host: Host) => setDialog({ kind: "publish", host }),
    publishTeams: writableTeams,
    onOpenHostInSplit: ws.panes.length > 0 ? openHostInSplit : undefined,
  };
  const newHost = (categoryId: Id | null) => setDialog({ kind: "host", host: null, categoryId });
  // El nombre del team solo aporta algo cuando hay más de uno.
  const teamName = team && vault.teams.length > 1 ? team.name : null;
  const signedIn = account?.signed_in ?? false;
  const teamDialog = dialog?.kind === "team" ? dialog : null;
  const managedTeam = teamDialog?.teamId
    ? (vault.teams.find((t) => t.id === teamDialog.teamId) ?? null)
    : team;
  /** Cierra el diálogo de team; si se abrió desde administración, vuelve allí. */
  const closeTeamDialog = () =>
    setDialog(teamDialog?.fromAdmin ? { kind: "admin", tab: "teams" } : null);

  // Reiniciar corta las sesiones abiertas (terminales y SFTP): se avisa antes de instalar.
  const openSessions = ws.panes.length;
  const installUpdate = () => {
    if (openSessions === 0) return updater.start();
    setDialog({
      kind: "confirm",
      title: t("update.install"),
      message: t("update.confirm.message", { count: openSessions }),
      confirmLabel: t("update.install"),
      run: async () => updater.start(),
    });
  };

  const footer = info
    ? t("app.footer", { version: info.version, core: info.core_version })
    : "SSHPro";

  return (
    <div className={`app${narrow || collapsed ? " app--compact" : ""}`}>
      <Sidebar
        narrow={narrow}
        collapsed={collapsed}
        onCollapsed={setSidebarCollapsed}
        overlay={overlay}
        onOverlay={setOverlay}
        vault={view}
        team={team}
        readonly={readonly}
        onSelectTeam={selectTeam}
        onNewTeam={() => setDialog({ kind: "team", mode: "create" })}
        onManageTeam={() => setDialog({ kind: "team", mode: "manage" })}
        account={account}
        sync={sync}
        onOpenAccount={() => openSettings("account")}
        onOpenSettings={() => openSettings("general")}
        onOpenAdmin={() => setDialog({ kind: "admin", tab: "users" })}
        footer={footer}
        version={info?.version ?? null}
        updateVersion={updater.info?.version ?? null}
        updateCheck={updater.manual}
        onCheckUpdate={updater.check}
        categoryId={homeCategory}
        onSelectCategory={(id) => {
          setHomeCategory(id);
          setHostQuery("");
          showHome();
        }}
        query={hostQuery}
        onQuery={(q) => {
          setHostQuery(q);
          // Se busca en todo el team, no solo en la categoría abierta.
          if (q.trim()) {
            setHomeCategory(null);
            showHome();
          }
        }}
        onNewHost={newHost}
        onNewCategory={(parentId) => setDialog({ kind: "category", category: null, parentId })}
        onEditCategory={(category) =>
          setDialog({ kind: "category", category, parentId: category.parent_id })
        }
        onDeleteCategory={askDeleteCategory}
        keyCount={view.keys.length}
        onOpenKeys={() => openSettings("keys")}
      />

      <main className="main">
        {updater.visible && updater.info && (
          <UpdateBanner
            info={updater.info}
            install={updater.install}
            onInstall={installUpdate}
            onLater={updater.dismiss}
          />
        )}
        <Workspace
          ws={ws}
          home={
            <HomeView
              vault={view}
              hidden={false}
              teamName={teamName}
              {...hostActions}
              onNewHost={readonly ? undefined : newHost}
              sort={sort}
              onSortChange={changeSort}
              categoryId={homeCategory}
              onCategory={setHomeCategory}
              query={hostQuery}
            />
          }
          dropTarget={dropTarget}
          onActivate={(group, pane) => setWs((prev) => activate(prev, group, pane))}
          onFocusGroup={focusGroupById}
          onClose={requestClose}
          onMove={(pane, place) => setWs((prev) => movePane(prev, pane, place))}
          onNewTab={(group) => setPicker({ place: { group } })}
          onTabMenu={(pane, e) => void openTabMenu(pane, e)}
          onDropOutside={(pane, point) => void dropTabOutside(pane, point)}
          onDragOutside={dragTabOutside}
          onSplit={splitTab}
          onOpenSftp={openSftpBeside}
          onRatio={(split, ratio) => setWs((prev) => resize(prev, split, ratio))}
          onPaneState={setPaneState}
          onConnected={() => void reload()}
        />
      </main>

      {picker && (
        <HostPicker
          vault={vault}
          sort={sort}
          onPick={(host) => {
            const { place } = picker;
            setPicker(null);
            openSession(host, null, "terminal", place);
          }}
          onClose={() => setPicker(null)}
        />
      )}

      {dialog?.kind === "host" && (
        <HostEditor
          host={dialog.host}
          defaultCategoryId={dialog.categoryId}
          teamId={team?.id ?? null}
          teamName={teamName}
          categories={view.categories}
          keys={view.keys}
          onKeysChanged={reload}
          onHostUpdated={upsertHost}
          onSaved={(host) => {
            upsertHost(host);
            setDialog(null);
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "category" && (
        <CategoryDialog
          category={dialog.category}
          defaultParentId={dialog.parentId}
          teamId={team?.id ?? null}
          categories={view.categories}
          onSaved={() => {
            setDialog(null);
            void reload();
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {settingsPage && !locked && (
        <Settings
          section={settingsPage}
          onSection={setSettingsPage}
          onClose={() => setSettingsPage(null)}
          about={footer}
          onOpenBackup={() => setDialog({ kind: "backup" })}
          keys={
            <KeysDialog
              keys={view.keys}
              hosts={view.hosts}
              teamId={team?.id ?? null}
              teamName={teamName}
              readonly={readonly}
              onChanged={reload}
              onClose={() => setSettingsPage(null)}
            />
          }
          account={
            account && sync ? (
              <AccountDialog
                account={account}
                sync={sync}
                onAccount={setAccount}
                onSessionChanged={reloadSession}
                onOpenAdmin={() => {
                  setSettingsPage(null);
                  setDialog({ kind: "admin", tab: "users" });
                }}
                onClose={() => setSettingsPage(null)}
              />
            ) : (
              <p className="muted">{t("common.loading")}</p>
            )
          }
        />
      )}
      {dialog?.kind === "backup" && (
        <BackupDialog teams={vault.teams} onImported={reload} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === "publish" && (
        <PublishDialog
          host={dialog.host}
          teams={writableTeams.filter((other) => other.id !== dialog.host.team_id)}
          onPublished={(copy, target) => {
            upsertHost(copy);
            setDialog(null);
            setOkNotice(t("app.published", { name: copy.name, team: target.name }));
            void reload(); // la clave copiada
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "admin" && account?.signed_in && account.is_server_admin && (
        <AdminDialog
          account={account}
          teams={vault.teams}
          initialTab={dialog.tab}
          onNewTeam={() => setDialog({ kind: "team", mode: "create", fromAdmin: true })}
          onManageTeam={(id) => setDialog({ kind: "team", mode: "manage", teamId: id, fromAdmin: true })}
          onClose={() => setDialog(null)}
        />
      )}
      {teamDialog?.mode === "create" && (
        <TeamCreateDialog
          signedIn={signedIn}
          onOpenAccount={() => openSettings("account")}
          onCreated={(created) => {
            if (!teamDialog.fromAdmin) selectTeam(created.id);
            closeTeamDialog();
            void reload();
          }}
          onClose={closeTeamDialog}
        />
      )}
      {teamDialog?.mode === "manage" && managedTeam && (
        <TeamManageDialog
          key={managedTeam.id}
          team={managedTeam}
          signedIn={signedIn}
          ownEmail={account?.email ?? null}
          onOpenAccount={() => openSettings("account")}
          onRenamed={() => void reload()}
          onDeleted={() => {
            closeTeamDialog();
            void reload();
          }}
          onClose={closeTeamDialog}
        />
      )}
      {locked && (
        <ForcePasswordDialog
          email={account?.email ?? null}
          onRefresh={reloadSession}
          onDone={() => setForcing(false)}
        />
      )}
      {dialog?.kind === "confirm" && (
        <ConfirmDialog
          title={dialog.title}
          message={dialog.message}
          confirmLabel={dialog.confirmLabel}
          onConfirm={() => void runConfirm(dialog.run)}
          onCancel={() => setDialog(null)}
        />
      )}

      {tabMenu && <ContextMenu menu={tabMenu} onClose={() => setTabMenu(null)} />}

      {okNotice && !notice && (
        <div className="toast toast--info" role="status">
          <span>{okNotice}</span>
          <button className="icon-btn" aria-label={t("common.closeNotice")} onClick={() => setOkNotice(null)}>
            <IconClose size={12} />
          </button>
        </div>
      )}
      {notice && (
        <div className="toast" role="alert">
          <span>{notice}</span>
          <button className="icon-btn" aria-label={t("common.closeNotice")} onClick={() => setNotice(null)}>
            <IconClose size={12} />
          </button>
        </div>
      )}
    </div>
  );
}
