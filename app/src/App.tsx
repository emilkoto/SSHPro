import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  type Vault,
} from "./ipc";
import { IconClose, IconGrid, IconSftp } from "./icons";
import { AccountDialog } from "./components/AccountDialog";
import { AdminDialog, type AdminTab } from "./components/AdminDialog";
import { CategoryDialog } from "./components/CategoryDialog";
import { ForcePasswordDialog } from "./components/ForcePasswordDialog";
import { HomeView } from "./components/HomeView";
import { HostEditor } from "./components/HostEditor";
import { KeysDialog } from "./components/KeysDialog";
import { ConfirmDialog } from "./components/Modal";
import { Sidebar } from "./components/Sidebar";
import { SplitView, type Pane } from "./components/SplitView";
import { TeamCreateDialog, TeamManageDialog } from "./components/TeamsDialog";
import type { TabState } from "./components/TerminalPane";
import {
  computeLayout,
  leaf,
  leafIds,
  neighbor,
  removeLeaf,
  setRatio,
  splitLeaf,
  type LayoutNode,
  type PaneId,
  type SplitDir,
} from "./layout";
import { matchPaneCommand } from "./shortcuts";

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

const STATE_LABEL: Record<TabState, string> = {
  connecting: "Conectando",
  attention: "Esperando tu respuesta",
  connected: "Conectado",
  closed: "Desconectado",
};

export function App() {
  const [vault, setVault] = useState<Vault | null>(null);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null); // null = vista "Hosts"
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [account, setAccount] = useState<AccountState | null>(null);
  const [sync, setSync] = useState<SyncStatus | null>(null);
  const [teamId, setTeamId] = useState<Id | null>(() => localStorage.getItem(TEAM_KEY));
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
          : { ...source, ...change, id, state: "connecting" };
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
        <div className="tabbar" role="tablist" aria-label="Sesiones">
          <button
            role="tab"
            aria-selected={activeKey === null}
            className={`tab tab--home${activeKey === null ? " is-active" : ""}`}
            onClick={() => setActiveKey(null)}
          >
            <IconGrid /> Hosts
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
                className={`tab${activeKey === tab.key ? " is-active" : ""}`}
                onAuxClick={(e) => {
                  if (e.button === 1) closeTab(tab.key);
                }}
              >
                <button
                  role="tab"
                  aria-selected={activeKey === tab.key}
                  className="tab__select"
                  title={`${title}${sftp ? " (SFTP)" : ""} — ${STATE_LABEL[state]}${count > 1 ? ` · ${count} paneles` : ""}`}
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
                    <span className="tab__count" aria-label={`${count} paneles`}>
                      {count}
                    </span>
                  )}
                  <span className="sr-only"> ({STATE_LABEL[state]})</span>
                </button>
                <button
                  className="icon-btn tab__close"
                  aria-label={`Cerrar ${title}`}
                  title={count > 1 ? "Cerrar pestaña y sus paneles" : "Cerrar sesión"}
                  onClick={() => closeTab(tab.key)}
                >
                  <IconClose size={12} />
                </button>
              </div>
            );
          })}
        </div>

        <div className="main__body">
          <HomeView
            vault={view}
            hidden={activeKey !== null}
            teamName={teamName}
            {...hostActions}
            onNewHost={readonly ? undefined : newHost}
          />
          {tabs.map((tab) => (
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
