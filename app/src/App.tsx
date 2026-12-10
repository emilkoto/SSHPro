import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import {
  backend,
  errorMessage,
  type AccountState,
  type AppInfo,
  type Category,
  type Host,
  type Id,
  type SessionKind,
  type SyncStatus,
  type Team,
  type Vault,
} from "./ipc";
import { loadHostSort, saveHostSort, type HostSort } from "./hostSort";
import { getLanguage, t, useLanguage, type PlainKey } from "./i18n";
import { IconClose, IconGrid, IconPlus, IconSftp } from "./icons";
import { AccountDialog } from "./components/AccountDialog";
import { AdminDialog, type AdminTab } from "./components/AdminDialog";
import { BackupDialog } from "./components/BackupDialog";
import { CategoryDialog } from "./components/CategoryDialog";
import { ContextMenu, type MenuItem, type MenuState } from "./components/ContextMenu";
import { DockOverlay } from "./components/DockOverlay";
import { ForcePasswordDialog } from "./components/ForcePasswordDialog";
import { HomeView } from "./components/HomeView";
import { HostEditor } from "./components/HostEditor";
import { HostPicker } from "./components/HostPicker";
import { KeysDialog } from "./components/KeysDialog";
import { ConfirmDialog } from "./components/Modal";
import { PublishDialog } from "./components/PublishDialog";
import { Sidebar } from "./components/Sidebar";
import { SplitView } from "./components/SplitView";
import { TeamCreateDialog, TeamManageDialog } from "./components/TeamsDialog";
import { UpdateBanner } from "./components/UpdateBanner";
import type { TabState } from "./components/TerminalPane";
import { createDockDrag } from "./dockDrag";
import {
  computeLayout,
  leaf,
  leafIds,
  neighbor,
  removeLeaf,
  setRatio,
  splitLeaf,
  type Direction,
  type PaneId,
  type SplitDir,
} from "./layout";
import { matchNewTab, matchPaneCommand, SHORTCUT_LABEL } from "./shortcuts";
import {
  detachPane,
  moveTab,
  swapPanes,
  tabOfPane,
  type DockResult,
  type DockSource,
  type Pane,
  type Tab,
} from "./tabs";
import { useUpdater } from "./updater";

// El estado de la pestaña es el del panel más urgente.
const URGENCY: TabState[] = ["attention", "connecting", "closed", "connected"];
const tabState = (tab: Tab): TabState =>
  URGENCY.find((s) => tab.panes.some((p) => p.state === s)) ?? "connected";
const tabPane = (tab: Tab): Pane | undefined =>
  tab.panes.find((p) => p.id === tab.focused) ?? tab.panes[0];

const paneTitle = (host: Host, endpointId: Id | null): string => {
  const endpoint = endpointId ? host.endpoints.find((e) => e.id === endpointId) : undefined;
  return endpoint ? `${host.name} · ${endpoint.label || endpoint.address}` : host.name;
};

type Dialog =
  | { kind: "host"; host: Host | null; categoryId: Id | null }
  | { kind: "category"; category: Category | null; parentId: Id | null }
  | { kind: "keys" }
  | { kind: "backup" }
  | { kind: "publish"; host: Host }
  // Selector de host para una pestaña nueva.
  | { kind: "picker" }
  | { kind: "account" }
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

const STATE_LABEL: Record<TabState, PlainKey> = {
  connecting: "app.state.connecting",
  attention: "app.state.attention",
  connected: "app.state.connected",
  closed: "app.state.closed",
};

export function App() {
  // Suscribe la raíz al idioma: al cambiarlo se repinta todo el árbol.
  const language = useLanguage();
  const [vault, setVault] = useState<Vault | null>(null);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** Aviso de algo que salió bien y no se ve en pantalla (p. ej. un host copiado a otro team). */
  const [okNotice, setOkNotice] = useState<string | null>(null);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null); // null = vista "Hosts"
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [account, setAccount] = useState<AccountState | null>(null);
  const [sync, setSync] = useState<SyncStatus | null>(null);
  const [teamId, setTeamId] = useState<Id | null>(() => localStorage.getItem(TEAM_KEY));
  const [sort, setSort] = useState<HostSort>(loadHostSort);
  const updater = useUpdater();
  const nextTab = useRef(1);
  const nextPane = useRef(1);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeKeyRef = useRef(activeKey);
  activeKeyRef.current = activeKey;
  // Contraseña temporal: la app queda bloqueada hasta elegir una propia. `forcing` mantiene
  // el diálogo hasta que se guarda la clave de recuperación (la cuenta ya no lo pide entonces).
  const [forcing, setForcing] = useState(false);
  const mustChangePassword = Boolean(account?.signed_in && account.must_change_password);
  const locked = forcing || mustChangePassword;
  const dialogOpenRef = useRef(false);
  dialogOpenRef.current = dialog !== null || locked;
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

  const newPane = (host: Host, endpointId: Id | null, kind: SessionKind): Pane => ({
    id: `p${nextPane.current++}`,
    kind,
    hostId: host.id,
    endpointId,
    title: paneTitle(host, endpointId),
    state: "connecting",
  });

  const newTabKey = useCallback(() => `t${nextTab.current++}`, []);

  const openSession = useCallback((host: Host, endpointId: Id | null, kind: SessionKind) => {
    const key = newTabKey();
    const pane = newPane(host, endpointId, kind);
    setTabs((prev) => [...prev, { key, layout: leaf(pane.id), panes: [pane], focused: pane.id }]);
    setActiveKey(key);
  }, []);
  const openHost = useCallback(
    (host: Host, endpointId: Id | null) => openSession(host, endpointId, "terminal"),
    [openSession],
  );
  const openSftp = useCallback(
    (host: Host, endpointId: Id | null) => openSession(host, endpointId, "sftp"),
    [openSession],
  );

  /** Cambia la pestaña que contiene `paneId` (un panel puede cambiar de pestaña: se busca cada vez). */
  const updateTabOf = useCallback((paneId: PaneId, fn: (tab: Tab) => Tab) => {
    setTabs((prev) => {
      const tab = tabOfPane(prev, paneId);
      const next = tab && fn(tab);
      return !tab || next === tab ? prev : prev.map((t) => (t === tab ? next! : t));
    });
  }, []);

  // Desmontar un TerminalPane cierra su sesión (session_close).
  const closeTab = useCallback((key: string) => {
    const prev = tabsRef.current;
    const i = prev.findIndex((t) => t.key === key);
    if (i < 0) return;
    const next = prev.filter((t) => t.key !== key);
    setTabs(next);
    setActiveKey((cur) => (cur === key ? (next[i]?.key ?? next[i - 1]?.key ?? null) : cur));
  }, []);

  /**
   * Divide `paneId` y pone al lado un panel nuevo: una copia del original (mismo host,
   * endpoint y tipo), un terminal de otro host, o lo que indique `change`.
   */
  const splitPane = useCallback(
    (
      paneId: PaneId,
      dir: SplitDir,
      other?: Host,
      change?: Partial<Pick<Pane, "kind" | "endpointId" | "title">>,
    ) => {
      const id = `p${nextPane.current++}`;
      updateTabOf(paneId, (tab) => {
        const source = tab.panes.find((p) => p.id === paneId);
        if (!source || tab.panes.some((p) => p.id === id)) return tab;
        const pane: Pane = other
          ? {
              id,
              kind: "terminal",
              hostId: other.id,
              endpointId: null,
              title: paneTitle(other, null),
              state: "connecting",
            }
          : { ...source, ...change, id, state: "connecting" };
        return {
          ...tab,
          layout: splitLeaf(tab.layout, paneId, dir, id),
          panes: [...tab.panes, pane],
          focused: id,
        };
      });
    },
    [updateTabOf],
  );

  const closePane = useCallback(
    (paneId: PaneId) => {
      const tab = tabOfPane(tabsRef.current, paneId);
      if (!tab) return;
      if (tab.panes.length === 1) {
        closeTab(tab.key); // el último panel se lleva la pestaña
        return;
      }
      updateTabOf(paneId, (t) => {
        const layout = removeLeaf(t.layout, paneId);
        if (!layout) return t;
        // El foco pasa al panel anterior en el orden del árbol (o al siguiente).
        const order = leafIds(t.layout);
        const i = order.indexOf(paneId);
        const focused = t.focused === paneId ? (order[i - 1] ?? order[i + 1]) : t.focused;
        return { ...t, layout, panes: t.panes.filter((p) => p.id !== paneId), focused };
      });
    },
    [closeTab, updateTabOf],
  );

  const focusPane = useCallback(
    (paneId: PaneId) =>
      updateTabOf(paneId, (t) => (t.focused === paneId ? t : { ...t, focused: paneId })),
    [updateTabOf],
  );

  const setPaneState = useCallback(
    (paneId: PaneId, state: TabState) =>
      updateTabOf(paneId, (t) =>
        t.panes.some((p) => p.id === paneId && p.state !== state)
          ? { ...t, panes: t.panes.map((p) => (p.id === paneId ? { ...p, state } : p)) }
          : t,
      ),
    [updateTabOf],
  );

  const setSplitRatio = useCallback((splitId: string, ratio: number) => {
    setTabs((prev) => {
      let changed = false;
      const next = prev.map((t) => {
        const layout = setRatio(t.layout, splitId, ratio);
        if (layout === t.layout) return t;
        changed = true;
        return { ...t, layout };
      });
      return changed ? next : prev;
    });
  }, []);

  /** SFTP junto a un terminal conectado: mismo host y, si se puede saber, mismo endpoint. */
  const openSftpBeside = useCallback(
    (paneId: PaneId, endpointLabel: string | null) => {
      const source = tabOfPane(tabsRef.current, paneId)?.panes.find((p) => p.id === paneId);
      if (!source) return;
      const host = vaultRef.current?.hosts.find((h) => h.id === source.hostId);
      // Un terminal en automático solo conoce la etiqueta del endpoint que eligió el núcleo:
      // vale si identifica a uno solo; si no, el panel SFTP también va en automático.
      let endpointId = source.endpointId;
      if (endpointId === null && host && endpointLabel !== null) {
        const matches = host.endpoints.filter((e) => e.label === endpointLabel);
        if (matches.length === 1) endpointId = matches[0].id;
      }
      splitPane(paneId, "row", undefined, {
        kind: "sftp",
        endpointId,
        title: host ? paneTitle(host, endpointId) : source.title,
      });
    },
    [splitPane],
  );

  const openHostInSplit = useCallback(
    (host: Host) => {
      const tab = tabsRef.current.find((t) => t.key === activeKeyRef.current);
      if (tab) splitPane(tab.focused, "row", host);
      else openHost(host, null);
    },
    [openHost, splitPane],
  );

  // ── Reorganizar pestañas y paneles: arrastrando (dockDrag.ts) o desde el menú contextual ──
  const tabbarRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  /** Lo que se está arrastrando, para atenuarlo en la barra de pestañas. */
  const [dragging, setDragging] = useState<DockSource | null>(null);
  const [dock] = useState(() =>
    createDockDrag({
      tabs: () => tabsRef.current,
      activeKey: () => activeKeyRef.current,
      setTabs,
      setActiveKey,
      tabbar: () => tabbarRef.current,
      stage: () => stageRef.current,
      newTabKey,
      onSource: (source) => {
        if (source) setMenu(null);
        setDragging(source);
      },
    }),
  );

  const applyDock = (result: DockResult | null) => {
    if (!result) return;
    setTabs(result.tabs);
    setActiveKey(result.active);
  };

  const openTabMenu = (e: MouseEvent, tab: Tab) => {
    e.preventDefault();
    const i = tabsRef.current.findIndex((other) => other.key === tab.key);
    const move = (to: number) => setTabs((prev) => moveTab(prev, tab.key, to));
    const items: MenuItem[] = [
      { label: t("dock.moveLeft"), disabled: i <= 0, onSelect: () => move(i - 1) },
      {
        label: t("dock.moveRight"),
        disabled: i >= tabsRef.current.length - 1,
        onSelect: () => move(i + 1),
      },
      { kind: "separator" },
      { label: t("dock.closeTab"), onSelect: () => closeTab(tab.key) },
    ];
    setMenu({ x: e.clientX, y: e.clientY, items });
  };

  /** Menú de la cabecera de un panel: lo mismo que se hace arrastrándolo. */
  const openPaneMenu = (e: MouseEvent, pane: Pane) => {
    const tab = tabOfPane(tabsRef.current, pane.id);
    if (!tab) return;
    const rects = computeLayout(tab.layout).rects;
    // «Mover a la izquierda» cambia el sitio con el panel vecino de ese lado.
    const swap = (dir: Direction, label: string): MenuItem => {
      const other = neighbor(rects, pane.id, dir);
      return {
        label,
        disabled: other === null,
        onSelect: () => other && applyDock(swapPanes(tabsRef.current, pane.id, other)),
      };
    };
    const items: MenuItem[] = [
      {
        label: t("dock.toNewTab"),
        disabled: tab.panes.length < 2,
        onSelect: () => {
          const current = tabsRef.current;
          const at = current.findIndex((other) => other.panes.some((p) => p.id === pane.id));
          applyDock(detachPane(current, pane.id, at + 1, newTabKey()));
        },
      },
      { kind: "separator" },
      swap("left", t("dock.moveLeft")),
      swap("right", t("dock.moveRight")),
      swap("up", t("dock.moveUp")),
      swap("down", t("dock.moveDown")),
    ];
    setMenu({ x: e.clientX, y: e.clientY, items });
  };

  // Atajos de paneles. En captura, para que xterm no los envíe al shell remoto.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const newTab = matchNewTab(e);
      const command = newTab ? null : matchPaneCommand(e);
      if ((!newTab && !command) || dialogOpenRef.current) return;
      // Con un diálogo de ventana abierto (p. ej. el editor de archivos) las teclas son suyas.
      if (document.querySelector(".modal-backdrop--window")) return;
      if (newTab) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat && vaultRef.current) setDialog({ kind: "picker" });
        return;
      }
      if (!command) return;
      const tab = tabsRef.current.find((t) => t.key === activeKeyRef.current);
      if (!tab) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      if (command.type === "split") splitPane(tab.focused, command.dir);
      else if (command.type === "close") closePane(tab.focused);
      else {
        const target = neighbor(computeLayout(tab.layout).rects, tab.focused, command.dir);
        if (target) focusPane(target);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [splitPane, closePane, focusPane]);

  const upsertHost = useCallback((host: Host) => {
    setVault((v) =>
      v && {
        ...v,
        hosts: v.hosts.some((h) => h.id === host.id)
          ? v.hosts.map((h) => (h.id === host.id ? host : h))
          : [...v.hosts, host],
      },
    );
    setTabs((prev) =>
      prev.map((t) =>
        t.panes.some((p) => p.hostId === host.id)
          ? {
              ...t,
              panes: t.panes.map((p) =>
                p.hostId === host.id ? { ...p, title: paneTitle(host, p.endpointId) } : p,
              ),
            }
          : t,
      ),
    );
  }, []);

  const duplicateHost = (host: Host) => {
    backend.hostDuplicate(host.id, t("app.copyName", { name: host.name })).then(upsertHost, (e) =>
      setNotice(errorMessage(e)),
    );
  };

  const moveHost = (host: Host, categoryId: Id | null) => {
    backend.hostSetCategory(host.id, categoryId).then(upsertHost, (e) =>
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
    onOpenHostInSplit: activeKey !== null ? openHostInSplit : undefined,
  };
  const newHost = (categoryId: Id | null) => setDialog({ kind: "host", host: null, categoryId });
  // El nombre del team solo aporta algo cuando hay más de uno.
  const teamName = team && vault.teams.length > 1 ? team.name : null;
  const signedIn = account?.signed_in ?? false;
  const teamDialog = dialog?.kind === "team" ? dialog : null;
  const managedTeam = teamDialog?.teamId
    ? (vault.teams.find((other) => other.id === teamDialog.teamId) ?? null)
    : team;
  /** Cierra el diálogo de team; si se abrió desde administración, vuelve allí. */
  const closeTeamDialog = () =>
    setDialog(teamDialog?.fromAdmin ? { kind: "admin", tab: "teams" } : null);

  // Reiniciar corta las sesiones abiertas (terminales y SFTP): se avisa antes de instalar.
  const openSessions = tabs.reduce((sum, tab) => sum + tab.panes.length, 0);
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
    <div className="app">
      <Sidebar
        vault={view}
        team={team}
        readonly={readonly}
        onSelectTeam={selectTeam}
        onNewTeam={() => setDialog({ kind: "team", mode: "create" })}
        onManageTeam={() => setDialog({ kind: "team", mode: "manage" })}
        account={account}
        sync={sync}
        onOpenAccount={() => setDialog({ kind: "account" })}
        onOpenAdmin={() => setDialog({ kind: "admin", tab: "users" })}
        footer={footer}
        version={info?.version ?? null}
        updateVersion={updater.info?.version ?? null}
        updateCheck={updater.manual}
        onCheckUpdate={updater.check}
        {...hostActions}
        onNewHost={newHost}
        onNewCategory={(parentId) => setDialog({ kind: "category", category: null, parentId })}
        onEditCategory={(category) =>
          setDialog({ kind: "category", category, parentId: category.parent_id })
        }
        onDeleteCategory={askDeleteCategory}
        keyCount={view.keys.length}
        onOpenKeys={() => setDialog({ kind: "keys" })}
        onOpenBackup={() => setDialog({ kind: "backup" })}
        onMoveHost={moveHost}
      />

      <main className="main">
        <div ref={tabbarRef} className="tabbar" role="tablist" aria-label={t("app.sessions")}>
          <button
            role="tab"
            aria-selected={activeKey === null}
            className={`tab tab--home${activeKey === null ? " is-active" : ""}`}
            onClick={() => setActiveKey(null)}
          >
            <IconGrid /> {t("common.hosts")}
          </button>
          {tabs.map((tab) => {
            const state = tabState(tab);
            const pane = tabPane(tab);
            const title = pane?.title ?? "";
            const sftp = pane?.kind === "sftp";
            const count = tab.panes.length;
            return (
              <div
                key={tab.key}
                data-tab-key={tab.key}
                className={`tab${activeKey === tab.key ? " is-active" : ""}${
                  dragging?.kind === "tab" && dragging.key === tab.key ? " is-dragging" : ""
                }`}
                onPointerDown={(e) => {
                  if ((e.target as HTMLElement).closest(".tab__close")) return;
                  const label = count > 1 ? `${title} · ${t("app.panes", { count })}` : title;
                  dock.start(e, { kind: "tab", key: tab.key }, label);
                }}
                onContextMenu={(e) => openTabMenu(e, tab)}
                onAuxClick={(e) => {
                  if (e.button === 1) closeTab(tab.key);
                }}
              >
                <button
                  role="tab"
                  aria-selected={activeKey === tab.key}
                  className="tab__select"
                  title={`${title}${sftp ? " (SFTP)" : ""} — ${t(STATE_LABEL[state])}${count > 1 ? ` · ${t("app.panes", { count })}` : ""}`}
                  onClick={() => setActiveKey(tab.key)}
                >
                  <span className={`dot dot--${state}`} aria-hidden="true" />
                  {sftp && (
                    <span className="tab__kind">
                      <IconSftp size={14} />
                      <span className="sr-only">SFTP: </span>
                    </span>
                  )}
                  <span className="tab__title">{title}</span>
                  {count > 1 && (
                    <span className="tab__count" aria-label={t("app.panes", { count })}>
                      {count}
                    </span>
                  )}
                  <span className="sr-only"> ({t(STATE_LABEL[state])})</span>
                </button>
                <button
                  className="icon-btn tab__close"
                  aria-label={t("app.closeTab", { title })}
                  title={count > 1 ? t("app.closeTabPanes") : t("app.closeSession")}
                  onClick={() => closeTab(tab.key)}
                >
                  <IconClose size={12} />
                </button>
              </div>
            );
          })}
          <button
            className="icon-btn tab-new"
            title={t("app.newTabHint", { shortcut: SHORTCUT_LABEL.newTab })}
            aria-label={t("app.newTab")}
            onClick={() => setDialog({ kind: "picker" })}
          >
            <IconPlus />
          </button>
        </div>

        {updater.visible && updater.info && (
          <UpdateBanner
            info={updater.info}
            install={updater.install}
            onInstall={installUpdate}
            onLater={updater.dismiss}
          />
        )}

        <div className="main__body">
          <HomeView
            vault={view}
            hidden={activeKey !== null}
            teamName={teamName}
            {...hostActions}
            onNewHost={readonly ? undefined : newHost}
            sort={sort}
            onSortChange={changeSort}
          />
          <SplitView
            tabs={tabs}
            activeKey={activeKey}
            rootRef={stageRef}
            onFocusPane={focusPane}
            onSplitPane={splitPane}
            onClosePane={closePane}
            onOpenSftp={openSftpBeside}
            onRatio={setSplitRatio}
            onPaneState={setPaneState}
            onConnected={() => void reload()}
            onHeadPointerDown={(e, pane) => dock.start(e, { kind: "pane", id: pane.id }, pane.title)}
            onHeadMenu={openPaneMenu}
          />
        </div>
      </main>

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
      {dialog?.kind === "keys" && (
        <KeysDialog
          keys={view.keys}
          hosts={view.hosts}
          teamId={team?.id ?? null}
          teamName={teamName}
          readonly={readonly}
          onChanged={reload}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "backup" && (
        <BackupDialog teams={vault.teams} onImported={reload} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === "publish" && (
        <PublishDialog
          host={dialog.host}
          teams={writableTeams.filter((t) => t.id !== dialog.host.team_id)}
          onPublished={(copy, target) => {
            upsertHost(copy);
            setDialog(null);
            setOkNotice(t("app.published", { name: copy.name, team: target.name }));
            void reload(); // la clave copiada
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "picker" && (
        <HostPicker
          vault={vault}
          sort={sort}
          onPick={(host) => {
            setDialog(null);
            openHost(host, null);
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {!locked && dialog?.kind === "account" && account && sync && (
        <AccountDialog
          account={account}
          sync={sync}
          onAccount={setAccount}
          onSessionChanged={reloadSession}
          onOpenAdmin={() => setDialog({ kind: "admin", tab: "users" })}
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
          onOpenAccount={() => setDialog({ kind: "account" })}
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
          onOpenAccount={() => setDialog({ kind: "account" })}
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

      <DockOverlay drag={dock} />
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}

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
