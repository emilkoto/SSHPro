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
  type Vault,
} from "./ipc";
import { IconClose, IconWindow } from "./icons";
import { AccountDialog } from "./components/AccountDialog";
import { AdminDialog, type AdminTab } from "./components/AdminDialog";
import { CategoryDialog } from "./components/CategoryDialog";
import { ContextMenu, type MenuState } from "./components/ContextMenu";
import { ForcePasswordDialog } from "./components/ForcePasswordDialog";
import { HomeView } from "./components/HomeView";
import { HostEditor } from "./components/HostEditor";
import { KeysDialog } from "./components/KeysDialog";
import { ConfirmDialog } from "./components/Modal";
import { Sidebar } from "./components/Sidebar";
import { SplitView, type Pane } from "./components/SplitView";
import { TabBar } from "./components/TabBar";
import { TeamCreateDialog, TeamManageDialog } from "./components/TeamsDialog";
import type { TabState } from "./components/TerminalPane";
import {
  computeLayout,
  leaf,
  leafIds,
  neighbor,
  remapLayout,
  removeLeaf,
  setRatio,
  splitLeaf,
  type LayoutNode,
  type PaneId,
  type SplitDir,
} from "./layout";
import { matchPaneCommand } from "./shortcuts";
import { detachPane, isTabTransfer, type TabTransfer } from "./tabTransfer";

type Tab = {
  key: string;
  layout: LayoutNode;
  /** Paneles en orden de creación. */
  panes: Pane[];
  focused: PaneId;
};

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
/** Número de creación de una pestaña ("t12" → 12). */
const tabSeq = (tab: Tab) => Number(tab.key.slice(1));

/** Cómo nombrar otra ventana en un menú, a partir de su título. */
const windowName = (title: string): string =>
  title.endsWith(TITLE_SUFFIX)
    ? `la ventana de «${title.slice(0, -TITLE_SUFFIX.length)}»`
    : "la ventana sin sesiones";

export function App() {
  const [vault, setVault] = useState<Vault | null>(null);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null); // null = vista "Hosts"
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [tabMenu, setTabMenu] = useState<MenuState | null>(null);
  /** Una pestaña arrastrada desde otra ventana está sobre la barra de esta. */
  const [dropTarget, setDropTarget] = useState(false);
  /** Pestañas que se están entregando a otra ventana. */
  const moving = useRef(new Set<string>());
  const [account, setAccount] = useState<AccountState | null>(null);
  const [sync, setSync] = useState<SyncStatus | null>(null);
  const [teamId, setTeamId] = useState<Id | null>(() => localStorage.getItem(TEAM_KEY));
  const compact = useMediaQuery(COMPACT_QUERY);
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

  useEffect(() => {
    void reloadSession();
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

  const newPane = (host: Host, endpointId: Id | null, kind: SessionKind): Pane => ({
    id: `p${nextPane.current++}`,
    kind,
    hostId: host.id,
    endpointId,
    title: paneTitle(host, endpointId),
    state: "connecting",
  });

  const openSession = useCallback((host: Host, endpointId: Id | null, kind: SessionKind) => {
    const key = `t${nextTab.current++}`;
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

  const updateTab = useCallback((key: string, fn: (tab: Tab) => Tab) => {
    setTabs((prev) => {
      let changed = false;
      const next = prev.map((t) => {
        if (t.key !== key) return t;
        const u = fn(t);
        if (u !== t) changed = true;
        return u;
      });
      return changed ? next : prev;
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

  const reorderTab = useCallback((key: string, index: number) => {
    setTabs((prev) => {
      const from = prev.findIndex((t) => t.key === key);
      if (from < 0 || from === index) return prev;
      const next = [...prev];
      next.splice(index, 0, ...next.splice(from, 1));
      return next;
    });
  }, []);

  // ── Pestañas entre ventanas ───────────────────────────

  /** Monta una pestaña que llega de otra ventana: sus sesiones siguen abiertas en el núcleo. */
  const adoptTab = useCallback((value: unknown) => {
    if (!isTabTransfer(value)) return;
    // Los ids son de la ventana de origen: aquí pueden estar ya en uso.
    const ids = new Map<PaneId, PaneId>();
    const panes: Pane[] = value.panes.map((p) => {
      const id = `p${nextPane.current++}`;
      ids.set(p.id, id);
      return {
        id,
        kind: p.kind,
        hostId: p.hostId,
        endpointId: p.endpointId,
        title: p.title,
        state: p.state,
        adopt: p.snapshot,
      };
    });
    const layout = remapLayout(value.layout, ids);
    const leaves = leafIds(layout);
    if (leaves.length !== panes.length || !panes.every((p) => leaves.includes(p.id))) return;
    const key = `t${nextTab.current++}`;
    const focused = ids.get(value.focused) ?? panes[0].id;
    setTabs((prev) => [...prev, { key, layout, panes, focused }]);
    setActiveKey(key);
  }, []);

  useEffect(() => {
    // Una ventana abierta para recibir una pestaña la recoge al arrancar.
    backend.windowTakeTab().then(adoptTab, () => {});
    const subscriptions = [
      backend.onTabIncoming(adoptTab),
      backend.onTabDragTarget((label) => setDropTarget(label === backend.windowLabel)),
    ];
    return () => {
      for (const s of subscriptions) s.then((unlisten) => unlisten(), () => {});
    };
  }, [adoptTab]);

  /** Lleva la pestaña a otra ventana (`window`) o a una nueva (`at`: dónde se soltó, si se arrastró). */
  const moveTab = useCallback(
    async (key: string, to: { window: string } | { at: ScreenPoint | null }) => {
      const tab = tabsRef.current.find((t) => t.key === key);
      if (!tab || moving.current.has(key)) return;
      moving.current.add(key);
      try {
        // Cada panel suelta su sesión (no la cierra) y entrega lo que hace falta para seguirla.
        const snapshots = await Promise.all(tab.panes.map((p) => detachPane(p.id)));
        const transfer: TabTransfer = {
          kind: "sshpro.tab",
          layout: tab.layout,
          focused: tab.focused,
          panes: tab.panes.map((p, i) => ({
            id: p.id,
            kind: p.kind,
            hostId: p.hostId,
            endpointId: p.endpointId,
            title: p.title,
            state: p.state,
            snapshot: snapshots[i],
          })),
        };
        try {
          if ("window" in to) await backend.windowSendTab(to.window, transfer);
          else await backend.windowOpen(transfer, to.at);
        } catch (e) {
          // No ha salido de aquí: se vuelve a montar con las mismas sesiones.
          closeTab(key);
          adoptTab(transfer);
          setNotice(errorMessage(e));
          return;
        }
        const last = tabsRef.current.every((t) => t.key === key);
        closeTab(key);
        // Una ventana secundaria que se queda sin pestañas ya no hace falta.
        if (last && backend.windowLabel !== "main") void backend.windowClose().catch(() => {});
      } finally {
        moving.current.delete(key);
      }
    },
    [adoptTab, closeTab],
  );

  /** Pestaña soltada fuera de su barra: sobre la barra de otra ventana se une a ella; si no, ventana nueva. */
  const dropTabOutside = useCallback(
    async (key: string, point: ScreenPoint) => {
      const hit = await backend.tabDrag(point, true).catch(() => null);
      await moveTab(key, hit && !hit.current && hit.strip ? { window: hit.label } : { at: point });
    },
    [moveTab],
  );

  const dragTabOutside = useCallback((point: ScreenPoint | null) => {
    // Sin punto: la pestaña volvió a su barra. Ningún sitio de la pantalla queda señalado.
    void backend.tabDrag(point ?? { x: 0, y: 0 }, point === null).catch(() => {});
  }, []);

  const openTabMenu = useCallback(
    async (key: string, e: { preventDefault: () => void; clientX: number; clientY: number }) => {
      e.preventDefault();
      const { clientX: x, clientY: y } = e;
      const windows = await backend.windowList().catch(() => []);
      setTabMenu({
        x,
        y,
        items: [
          {
            label: "Mover a una ventana nueva",
            icon: <IconWindow />,
            onSelect: () => void moveTab(key, { at: null }),
          },
          ...windows
            .filter((w) => !w.current)
            .map((w) => ({
              label: `Mover a ${windowName(w.title)}`,
              onSelect: () => void moveTab(key, { window: w.label }),
            })),
          { kind: "separator" },
          { label: "Cerrar pestaña", icon: <IconClose />, onSelect: () => closeTab(key) },
        ],
      });
    },
    [moveTab, closeTab],
  );

  // El título de la ventana dice qué sesión tiene delante: así se distingue en los menús.
  const titleTab = tabs.find((t) => t.key === activeKey) ?? tabs[0];
  const titlePane = titleTab && tabPane(titleTab);
  const windowTitle = titlePane ? `${titlePane.title}${TITLE_SUFFIX}` : APP_TITLE;
  useEffect(() => {
    void backend.windowSetTitle(windowTitle).catch(() => {});
  }, [windowTitle]);

  /**
   * Divide `paneId` y pone al lado un panel nuevo: una copia del original (mismo host,
   * endpoint y tipo), un terminal de otro host, o lo que indique `change`.
   */
  const splitPane = useCallback(
    (
      tabKey: string,
      paneId: PaneId,
      dir: SplitDir,
      other?: Host,
      change?: Partial<Pick<Pane, "kind" | "endpointId" | "title">>,
    ) => {
      const id = `p${nextPane.current++}`;
      updateTab(tabKey, (tab) => {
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
          : // Copia del panel, pero con sesión propia: no hereda la que el original trajo de otra ventana.
            { ...source, ...change, id, state: "connecting", adopt: undefined };
        return {
          ...tab,
          layout: splitLeaf(tab.layout, paneId, dir, id),
          panes: [...tab.panes, pane],
          focused: id,
        };
      });
    },
    [updateTab],
  );

  const closePane = useCallback(
    (tabKey: string, paneId: PaneId) => {
      const tab = tabsRef.current.find((t) => t.key === tabKey);
      if (!tab || !tab.panes.some((p) => p.id === paneId)) return;
      if (tab.panes.length === 1) {
        closeTab(tabKey); // el último panel se lleva la pestaña
        return;
      }
      updateTab(tabKey, (t) => {
        const layout = removeLeaf(t.layout, paneId);
        if (!layout) return t;
        // El foco pasa al panel anterior en el orden del árbol (o al siguiente).
        const order = leafIds(t.layout);
        const i = order.indexOf(paneId);
        const focused = t.focused === paneId ? (order[i - 1] ?? order[i + 1]) : t.focused;
        return { ...t, layout, panes: t.panes.filter((p) => p.id !== paneId), focused };
      });
    },
    [closeTab, updateTab],
  );

  const focusPane = useCallback(
    (tabKey: string, paneId: PaneId) =>
      updateTab(tabKey, (t) => (t.focused === paneId ? t : { ...t, focused: paneId })),
    [updateTab],
  );

  const setPaneState = useCallback(
    (tabKey: string, paneId: PaneId, state: TabState) =>
      updateTab(tabKey, (t) =>
        t.panes.some((p) => p.id === paneId && p.state !== state)
          ? { ...t, panes: t.panes.map((p) => (p.id === paneId ? { ...p, state } : p)) }
          : t,
      ),
    [updateTab],
  );

  /** SFTP junto a un terminal conectado: mismo host y, si se puede saber, mismo endpoint. */
  const openSftpBeside = useCallback(
    (tabKey: string, paneId: PaneId, endpointLabel: string | null) => {
      const source = tabsRef.current.find((t) => t.key === tabKey)?.panes.find((p) => p.id === paneId);
      if (!source) return;
      const host = vaultRef.current?.hosts.find((h) => h.id === source.hostId);
      // Un terminal en automático solo conoce la etiqueta del endpoint que eligió el núcleo:
      // vale si identifica a uno solo; si no, el panel SFTP también va en automático.
      let endpointId = source.endpointId;
      if (endpointId === null && host && endpointLabel !== null) {
        const matches = host.endpoints.filter((e) => e.label === endpointLabel);
        if (matches.length === 1) endpointId = matches[0].id;
      }
      splitPane(tabKey, paneId, "row", undefined, {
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
      if (tab) splitPane(tab.key, tab.focused, "row", host);
      else openHost(host, null);
    },
    [openHost, splitPane],
  );

  // Atajos de paneles. En captura, para que xterm no los envíe al shell remoto.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const command = matchPaneCommand(e);
      if (!command || dialogOpenRef.current) return;
      // Con un diálogo de ventana abierto (p. ej. el editor de archivos) las teclas son suyas.
      if (document.querySelector(".modal-backdrop--window")) return;
      const tab = tabsRef.current.find((t) => t.key === activeKeyRef.current);
      if (!tab) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      if (command.type === "split") splitPane(tab.key, tab.focused, command.dir);
      else if (command.type === "close") closePane(tab.key, tab.focused);
      else {
        const target = neighbor(computeLayout(tab.layout).rects, tab.focused, command.dir);
        if (target) focusPane(tab.key, target);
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

  const askDeleteHost = (host: Host) =>
    setDialog({
      kind: "confirm",
      title: "Eliminar host",
      message: `¿Eliminar «${host.name}»? Esta acción no se puede deshacer.`,
      confirmLabel: "Eliminar",
      run: async () => {
        await backend.hostDelete(host.id);
        await reload();
      },
    });

  const askDeleteCategory = (category: Category) =>
    setDialog({
      kind: "confirm",
      title: "Eliminar categoría",
      message: `¿Eliminar la categoría «${category.name}»? Sus hosts y subcategorías pasarán al nivel superior.`,
      confirmLabel: "Eliminar",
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
            <p className="splash__error">No se pudo contactar con el núcleo: {loadError}</p>
            <button className="btn" onClick={() => void reload()}>
              Reintentar
            </button>
          </>
        ) : (
          <p>Cargando…</p>
        )}
      </main>
    );
  }

  const readonly = team?.role === "readonly";
  const hostActions = {
    onOpenHost: openHost,
    onOpenSftp: openSftp,
    onEditHost: readonly
      ? undefined
      : (host: Host) => setDialog({ kind: "host", host, categoryId: host.category_id }),
    onDeleteHost: readonly ? undefined : askDeleteHost,
    onOpenHostInSplit: activeKey !== null ? openHostInSplit : undefined,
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

  const footer = info ? `SSHPro ${info.version} · núcleo ${info.core_version}` : "SSHPro";

  return (
    <div className={`app${compact ? " app--compact" : ""}`}>
      <Sidebar
        compact={compact}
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
        {...hostActions}
        onNewHost={newHost}
        onNewCategory={(parentId) => setDialog({ kind: "category", category: null, parentId })}
        onEditCategory={(category) =>
          setDialog({ kind: "category", category, parentId: category.parent_id })
        }
        onDeleteCategory={askDeleteCategory}
        keyCount={view.keys.length}
        onOpenKeys={() => setDialog({ kind: "keys" })}
      />

      <main className="main">
        <TabBar
          tabs={tabs.map((tab) => {
            const pane = tabPane(tab);
            return {
              key: tab.key,
              title: pane?.title ?? "",
              state: tabState(tab),
              sftp: pane?.kind === "sftp",
              count: tab.panes.length,
            };
          })}
          activeKey={activeKey}
          dropTarget={dropTarget}
          onSelect={setActiveKey}
          onClose={closeTab}
          onReorder={reorderTab}
          onDropOutside={(key, point) => void dropTabOutside(key, point)}
          onDragOutside={dragTabOutside}
          onMenu={(key, e) => void openTabMenu(key, e)}
        />

        <div className="main__body">
          <HomeView
            vault={view}
            hidden={activeKey !== null}
            teamName={teamName}
            {...hostActions}
            onNewHost={readonly ? undefined : newHost}
          />
          {/* En orden de creación, no el de la barra: reordenar pestañas no mueve los terminales en el DOM. */}
          {[...tabs]
            .sort((a, b) => tabSeq(a) - tabSeq(b))
            .map((tab) => (
            <SplitView
              key={tab.key}
              layout={tab.layout}
              panes={tab.panes}
              focused={tab.focused}
              visible={activeKey === tab.key}
              onFocusPane={(pane) => focusPane(tab.key, pane)}
              onSplitPane={(pane, dir) => splitPane(tab.key, pane, dir)}
              onClosePane={(pane) => closePane(tab.key, pane)}
              onOpenSftp={(pane, label) => openSftpBeside(tab.key, pane, label)}
              onRatio={(splitId, ratio) =>
                updateTab(tab.key, (t) => {
                  const layout = setRatio(t.layout, splitId, ratio);
                  return layout === t.layout ? t : { ...t, layout };
                })
              }
              onPaneState={(pane, state) => setPaneState(tab.key, pane, state)}
              onConnected={() => void reload()}
            />
          ))}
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

      {tabMenu && <ContextMenu menu={tabMenu} onClose={() => setTabMenu(null)} />}

      {notice && (
        <div className="toast" role="alert">
          <span>{notice}</span>
          <button className="icon-btn" aria-label="Cerrar aviso" onClick={() => setNotice(null)}>
            <IconClose size={12} />
          </button>
        </div>
      )}
    </div>
  );
}
