import { useCallback, useEffect, useRef, useState } from "react";
import {
  backend,
  errorMessage,
  type AppInfo,
  type Category,
  type Host,
  type Id,
  type Vault,
} from "./ipc";
import { IconClose, IconGrid } from "./icons";
import { CategoryDialog } from "./components/CategoryDialog";
import { HomeView } from "./components/HomeView";
import { HostEditor } from "./components/HostEditor";
import { KeysDialog } from "./components/KeysDialog";
import { ConfirmDialog } from "./components/Modal";
import { Sidebar } from "./components/Sidebar";
import { SplitView, type Pane } from "./components/SplitView";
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
const tabTitle = (tab: Tab): string =>
  (tab.panes.find((p) => p.id === tab.focused) ?? tab.panes[0])?.title ?? "";

const paneTitle = (host: Host, endpointId: Id | null): string => {
  const endpoint = endpointId ? host.endpoints.find((e) => e.id === endpointId) : undefined;
  return endpoint ? `${host.name} · ${endpoint.label || endpoint.address}` : host.name;
};

type Dialog =
  | { kind: "host"; host: Host | null; categoryId: Id | null }
  | { kind: "category"; category: Category | null; parentId: Id | null }
  | { kind: "keys" }
  | { kind: "confirm"; title: string; message: string; confirmLabel: string; run: () => Promise<void> };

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
  const nextTab = useRef(1);
  const nextPane = useRef(1);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeKeyRef = useRef(activeKey);
  activeKeyRef.current = activeKey;
  const dialogOpenRef = useRef(false);
  dialogOpenRef.current = dialog !== null;

  const reload = useCallback(async () => {
    try {
      const v = await backend.vaultGet();
      setVault({ ...v, keys: v.keys ?? [] });
      setLoadError(null);
    } catch (e) {
      setLoadError(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    void reload();
    backend.appInfo().then(setInfo, () => setInfo(null));
  }, [reload]);

  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 6000);
    return () => window.clearTimeout(t);
  }, [notice]);

  const newPane = (host: Host, endpointId: Id | null): Pane => ({
    id: `p${nextPane.current++}`,
    hostId: host.id,
    endpointId,
    title: paneTitle(host, endpointId),
    state: "connecting",
  });

  const openHost = useCallback((host: Host, endpointId: Id | null) => {
    const key = `t${nextTab.current++}`;
    const pane = newPane(host, endpointId);
    setTabs((prev) => [...prev, { key, layout: leaf(pane.id), panes: [pane], focused: pane.id }]);
    setActiveKey(key);
  }, []);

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

  /** Divide `paneId` y pone al lado un panel nuevo (mismo host salvo que se indique otro). */
  const splitPane = useCallback(
    (tabKey: string, paneId: PaneId, dir: SplitDir, other?: Host) => {
      const id = `p${nextPane.current++}`;
      updateTab(tabKey, (tab) => {
        const source = tab.panes.find((p) => p.id === paneId);
        if (!source || tab.panes.some((p) => p.id === id)) return tab;
        const pane: Pane = other
          ? { id, hostId: other.id, endpointId: null, title: paneTitle(other, null), state: "connecting" }
          : { ...source, id, state: "connecting" };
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

  if (!vault) {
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

  const hostActions = {
    onOpenHost: openHost,
    onEditHost: (host: Host) => setDialog({ kind: "host", host, categoryId: host.category_id }),
    onDeleteHost: askDeleteHost,
    onOpenHostInSplit: activeKey !== null ? openHostInSplit : undefined,
  };
  const newHost = (categoryId: Id | null) => setDialog({ kind: "host", host: null, categoryId });

  const footer = info ? `SSHPro ${info.version} · núcleo ${info.core_version}` : "SSHPro";

  return (
    <div className="app">
      <Sidebar
        vault={vault}
        footer={footer}
        {...hostActions}
        onNewHost={newHost}
        onNewCategory={(parentId) => setDialog({ kind: "category", category: null, parentId })}
        onEditCategory={(category) =>
          setDialog({ kind: "category", category, parentId: category.parent_id })
        }
        onDeleteCategory={askDeleteCategory}
        keyCount={vault.keys.length}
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
            const title = tabTitle(tab);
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
                  title={`${title} — ${STATE_LABEL[state]}${count > 1 ? ` · ${count} paneles` : ""}`}
                  onClick={() => setActiveKey(tab.key)}
                >
                  <span className={`dot dot--${state}`} aria-hidden="true" />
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
            vault={vault}
            hidden={activeKey !== null}
            {...hostActions}
            onNewHost={newHost}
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
          categories={vault.categories}
          keys={vault.keys}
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
          categories={vault.categories}
          onSaved={() => {
            setDialog(null);
            void reload();
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "keys" && (
        <KeysDialog
          keys={vault.keys}
          hosts={vault.hosts}
          onChanged={reload}
          onClose={() => setDialog(null)}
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
