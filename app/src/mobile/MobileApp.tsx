// Interfaz de teléfono (iOS y Android): lista de hosts, terminales a pantalla completa
// y ajustes. Usa el mismo núcleo y los mismos diálogos de edición que el escritorio;
// no tiene SFTP, divisiones ni ventanas.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  backend,
  insideTauri,
  errorMessage,
  type AccountState,
  type AppInfo,
  type Category,
  type Host,
  type Id,
  type SyncStatus,
  type Vault,
} from "../ipc";
import { syncLabel } from "../account";
import { AccountDialog } from "../components/AccountDialog";
import { CategoryDialog } from "../components/CategoryDialog";
import { ForcePasswordDialog } from "../components/ForcePasswordDialog";
import { HostEditor } from "../components/HostEditor";
import { KeysDialog } from "../components/KeysDialog";
import { ConfirmDialog, ModalEmbed } from "../components/Modal";
import { hostMatches, hostPlace, loadHostSort, sortHosts } from "../hostSort";
import { getLanguage, t, useLanguage } from "../i18n";
import {
  IconArrowLeft,
  IconChevron,
  IconClose,
  IconFolder,
  IconHost,
  IconKey,
  IconLock,
  IconMore,
  IconPlus,
  IconSearch,
  IconSettings,
  IconTerminal,
  IconUser,
} from "../icons";
import { getSettings, useSettings } from "../settings";
import { flattenCategories } from "../tree";
import type { TabState } from "../useSession";
import { lockAvailable, unlock } from "./lock";
import { GeneralSettings, TerminalSettings } from "./MobileSettings";
import { MobileTerminal } from "./MobileTerminal";
import { isAndroid } from "../platform";
import { useBackButton } from "./useBackButton";
import "./mobile.css";

type Session = { id: string; hostId: Id; endpointId: Id | null; title: string; state: TabState };

type SettingsPage = "menu" | "account" | "keys" | "terminal" | "general";

type Dialog =
  | { kind: "host"; host: Host | null; categoryId: Id | null }
  | { kind: "category"; category: Category | null; parentId: Id | null }
  | { kind: "confirm"; title: string; message: string; confirmLabel: string; run: () => Promise<void> };

type SheetItem = { label: string; danger?: boolean; onSelect: () => void };
type Sheet = { title?: string; items: SheetItem[] };

const TEAM_KEY = "sshpro.team";
/** Fuera de la app más de este tiempo: al volver se pide desbloquear. */
const LOCK_AFTER_MS = 60_000;

const sessionTitle = (host: Host, endpointId: Id | null): string => {
  const endpoint = endpointId ? host.endpoints.find((e) => e.id === endpointId) : undefined;
  return endpoint ? `${host.name} · ${endpoint.label || endpoint.address}` : host.name;
};

const hostAddress = (host: Host): string => {
  const first = host.endpoints[0];
  if (!first) return host.username;
  const more = host.endpoints.length > 1 ? ` +${host.endpoints.length - 1}` : "";
  return `${host.username ? `${host.username}@` : ""}${first.address}${more}`;
};

/**
 * La app ocupa lo que deja libre el teclado: en iOS el teclado tapa la página en vez
 * de encogerla, así que la altura sale del `visualViewport`.
 */
function useViewport() {
  useEffect(() => {
    const root = document.documentElement;
    root.classList.add("mobile");
    document
      .querySelector('meta[name="viewport"]')
      ?.setAttribute(
        "content",
        "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover",
      );
    const viewport = window.visualViewport;
    const apply = () => {
      const height = viewport?.height ?? window.innerHeight;
      root.style.setProperty("--vvh", `${height}px`);
      // Con el teclado fuera no hace falta el margen del indicador de inicio.
      root.classList.toggle("keyboard-open", window.innerHeight - height > 120);
      // iOS desplaza la página para enseñar el campo enfocado; aquí no hace falta.
      if (viewport && viewport.offsetTop > 0) window.scrollTo(0, 0);
    };
    // Usuarios, direcciones y etiquetas: ni mayúscula inicial ni autocorrector.
    const plainInput = (event: FocusEvent) => {
      const el = event.target;
      if (!(el instanceof HTMLInputElement) || el.hasAttribute("autocapitalize")) return;
      el.setAttribute("autocapitalize", "none");
      el.setAttribute("autocorrect", "off");
      el.spellcheck = false;
    };
    document.addEventListener("focusin", plainInput, true);
    apply();
    viewport?.addEventListener("resize", apply);
    viewport?.addEventListener("scroll", apply);
    window.addEventListener("resize", apply);
    return () => {
      document.removeEventListener("focusin", plainInput, true);
      viewport?.removeEventListener("resize", apply);
      viewport?.removeEventListener("scroll", apply);
      window.removeEventListener("resize", apply);
    };
  }, []);
}

export function MobileApp() {
  const language = useLanguage();
  useViewport();
  const settings = useSettings();

  const [vault, setVault] = useState<Vault | null>(null);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [account, setAccount] = useState<AccountState | null>(null);
  const [sync, setSync] = useState<SyncStatus | null>(null);
  const [teamId, setTeamId] = useState<Id | null>(() => localStorage.getItem(TEAM_KEY));
  const [notice, setNotice] = useState<string | null>(null);

  const [sessions, setSessions] = useState<Session[]>([]);
  /** Sesión en pantalla; null = lista de hosts o ajustes. */
  const [active, setActive] = useState<string | null>(null);
  const [settingsPage, setSettingsPage] = useState<SettingsPage | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Set<Id>>(() => new Set());
  const nextSession = useRef(1);

  const [forcing, setForcing] = useState(false);
  const mustChangePassword = Boolean(account?.signed_in && account.must_change_password);
  const passwordLocked = forcing || mustChangePassword;
  const accountRef = useRef(account);
  accountRef.current = account;

  // ── Carga y sincronización ────────────────────────────

  const reload = useCallback(async () => {
    try {
      const v = await backend.vaultGet();
      setVault({ ...v, keys: v.keys ?? [], teams: v.teams ?? [] });
      setLoadError(null);
    } catch (e) {
      setLoadError(errorMessage(e));
    }
  }, []);

  const reloadSession = useCallback(async () => {
    await Promise.all([
      backend.accountGet().then(setAccount, () => {}),
      backend.syncStatus().then(setSync, () => {}),
      reload(),
    ]);
  }, [reload]);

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

  useEffect(() => {
    const onSync = (status: SyncStatus) => {
      setSync(status);
      const current = accountRef.current;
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

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 6000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // ── Bloqueo y regreso desde segundo plano ─────────────

  /** null: aún no se sabe si el dispositivo puede bloquear. */
  const [locked, setLocked] = useState<boolean | null>(null);
  const unlockingRef = useRef(false);
  const hiddenAtRef = useRef<number | null>(null);

  const tryUnlock = useCallback(async () => {
    if (unlockingRef.current) return;
    unlockingRef.current = true;
    const ok = await unlock();
    unlockingRef.current = false;
    if (ok) setLocked(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void lockAvailable().then((available) => {
      if (cancelled) return;
      const lock = available && getSettings().lockEnabled;
      setLocked(lock);
      if (lock) void tryUnlock();
    });
    return () => {
      cancelled = true;
    };
  }, [tryUnlock]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== "visible") {
        // La propia petición de Face ID puede dejar la app en segundo plano un instante.
        if (!unlockingRef.current) hiddenAtRef.current = Date.now();
        return;
      }
      const hiddenAt = hiddenAtRef.current;
      hiddenAtRef.current = null;
      // Lo que haya cambiado en otros dispositivos mientras tanto.
      void backend.syncNow().catch(() => {});
      void reloadSession();
      if (hiddenAt === null || Date.now() - hiddenAt < LOCK_AFTER_MS) return;
      if (!getSettings().lockEnabled) return;
      void lockAvailable().then((available) => {
        if (!available) return;
        setLocked(true);
        void tryUnlock();
      });
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [reloadSession, tryUnlock]);

  // ── Teams y hosts ─────────────────────────────────────

  const team = useMemo(
    () => vault?.teams.find((other) => other.id === teamId) ?? vault?.teams[0] ?? null,
    [vault, teamId],
  );
  const view = useMemo<Vault | null>(() => {
    if (!vault) return null;
    if (!team) return vault;
    return {
      teams: vault.teams,
      categories: vault.categories.filter((c) => c.team_id === team.id),
      hosts: vault.hosts.filter((h) => h.team_id === team.id),
      keys: vault.keys.filter((k) => k.team_id === team.id),
    };
  }, [vault, team]);

  const upsertHost = useCallback((host: Host) => {
    setVault((v) =>
      v && {
        ...v,
        hosts: v.hosts.some((h) => h.id === host.id)
          ? v.hosts.map((h) => (h.id === host.id ? host : h))
          : [...v.hosts, host],
      },
    );
    setSessions((prev) =>
      prev.map((s) => (s.hostId === host.id ? { ...s, title: sessionTitle(host, s.endpointId) } : s)),
    );
  }, []);

  const openHost = useCallback((host: Host, endpointId: Id | null) => {
    const id = `s${nextSession.current++}`;
    setSessions((prev) => [
      ...prev,
      { id, hostId: host.id, endpointId, title: sessionTitle(host, endpointId), state: "connecting" },
    ]);
    setSettingsPage(null);
    setActive(id);
  }, []);

  const closeSession = useCallback((id: string) => {
    // Quitarla desmonta su terminal, y eso cierra la sesión en el núcleo.
    setSessions((prev) => prev.filter((s) => s.id !== id));
    setActive((current) => (current === id ? null : current));
  }, []);

  const requestClose = (session: Session) => {
    if (session.state !== "connected" || !settings.confirmClose) {
      closeSession(session.id);
      return;
    }
    setDialog({
      kind: "confirm",
      title: t("mobile.close.title"),
      message: t("mobile.close.message", { title: session.title }),
      confirmLabel: t("tabs.close.confirm"),
      run: async () => closeSession(session.id),
    });
  };

  const setSessionState = useCallback(
    (id: string, state: TabState) =>
      setSessions((prev) => prev.map((s) => (s.id === id && s.state !== state ? { ...s, state } : s))),
    [],
  );

  const runConfirm = async (run: () => Promise<void>) => {
    setDialog(null);
    try {
      await run();
    } catch (e) {
      setNotice(errorMessage(e));
    }
  };

  // Los hooks, antes del primer `return`.
  // Android solo mantiene vivas las sesiones en segundo plano mientras un servicio
  // muestre su notificación; el resto de sistemas no hace nada con este aviso.
  const connected = sessions.filter((s) => s.state === "connected" || s.state === "attention").length;
  useEffect(() => {
    const text = connected ? t("mobile.sessionsNotice", { count: connected }) : "";
    backend.mobileSessions(connected, "SSHPro", text).catch(() => {});
  }, [connected]);

  // «Atrás» de Android: deshace lo último abierto, de fuera hacia dentro; sin nada
  // que deshacer, la app pasa a segundo plano en vez de cerrarse con sus sesiones.
  useBackButton(isAndroid && insideTauri, () => {
    if (locked) void backend.mobileBackground();
    else if (sheet) setSheet(null);
    else if (dialog) setDialog(null);
    else if (settingsPage) setSettingsPage(settingsPage === "menu" ? null : "menu");
    else if (active) setActive(null);
    else void backend.mobileBackground();
  });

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
  const teamName = team && vault.teams.length > 1 ? team.name : null;
  const activeSession = sessions.find((s) => s.id === active) ?? null;

  // ── Menús (hojas inferiores) ──────────────────────────

  const hostSheet = (host: Host) => {
    const items: SheetItem[] = [];
    if (host.endpoints.length > 1) {
      for (const endpoint of host.endpoints) {
        items.push({
          label: t("mobile.connectVia", { label: endpoint.label || endpoint.address }),
          onSelect: () => openHost(host, endpoint.id),
        });
      }
    } else {
      items.push({ label: t("mobile.connect"), onSelect: () => openHost(host, null) });
    }
    if (!readonly) {
      items.push(
        {
          label: t("mobile.edit"),
          onSelect: () => setDialog({ kind: "host", host, categoryId: host.category_id }),
        },
        {
          label: t("mobile.duplicate"),
          onSelect: () =>
            void backend
              .hostDuplicate(host.id, t("app.copyName", { name: host.name }))
              .then(upsertHost, (e) => setNotice(errorMessage(e))),
        },
        {
          label: t("common.delete"),
          danger: true,
          onSelect: () =>
            setDialog({
              kind: "confirm",
              title: t("app.deleteHost.title"),
              message: t("app.deleteHost.message", { name: host.name }),
              confirmLabel: t("common.delete"),
              run: async () => {
                await backend.hostDelete(host.id);
                await reload();
              },
            }),
        },
      );
    }
    setSheet({ title: host.name, items });
  };

  const categorySheet = (category: Category) =>
    setSheet({
      title: category.name,
      items: [
        {
          label: t("home.newHost"),
          onSelect: () => setDialog({ kind: "host", host: null, categoryId: category.id }),
        },
        {
          label: t("common.rename"),
          onSelect: () => setDialog({ kind: "category", category, parentId: category.parent_id }),
        },
        {
          label: t("common.delete"),
          danger: true,
          onSelect: () =>
            setDialog({
              kind: "confirm",
              title: t("app.deleteCategory.title"),
              message: t("app.deleteCategory.message", { name: category.name }),
              confirmLabel: t("common.delete"),
              run: async () => {
                await backend.categoryDelete(category.id);
                await reload();
              },
            }),
        },
      ],
    });

  const addSheet = () =>
    setSheet({
      items: [
        {
          label: t("home.newHost"),
          onSelect: () => setDialog({ kind: "host", host: null, categoryId: null }),
        },
        {
          label: t("mobile.newCategory"),
          onSelect: () => setDialog({ kind: "category", category: null, parentId: null }),
        },
      ],
    });

  const teamSheet = () =>
    setSheet({
      title: t("common.teams"),
      items: vault.teams.map((other) => ({
        label: other.id === team?.id ? `✓ ${other.name}` : other.name,
        onSelect: () => {
          setTeamId(other.id);
          localStorage.setItem(TEAM_KEY, other.id);
        },
      })),
    });

  const sessionsSheet = () =>
    setSheet({
      title: t("mobile.sessions"),
      items: [
        ...sessions.map((s) => ({
          label: s.id === active ? `✓ ${s.title}` : s.title,
          onSelect: () => setActive(s.id),
        })),
        { label: t("common.hosts"), onSelect: () => setActive(null) },
      ],
    });

  // ── Lista de hosts ────────────────────────────────────

  const sort = loadHostSort();
  const hostRow = (host: Host, place?: string) => (
    <li key={host.id} className="m-row">
      <button className="m-row__main" onClick={() => openHost(host, null)}>
        <span className="m-row__icon">
          <IconHost size={18} />
        </span>
        <span className="m-row__text">
          <span className="m-row__title">{host.name}</span>
          <span className="m-row__sub">{place ? `${hostAddress(host)} · ${place}` : hostAddress(host)}</span>
        </span>
      </button>
      <button
        className="m-row__more"
        aria-label={t("mobile.hostActions", { name: host.name })}
        onClick={() => hostSheet(host)}
      >
        <IconMore size={18} />
      </button>
    </li>
  );

  let list: ReactNode;
  if (query.trim()) {
    const found = sortHosts(view.hosts.filter((h) => hostMatches(h, query)), sort);
    list =
      found.length > 0 ? (
        <ul className="m-list">{found.map((h) => hostRow(h, hostPlace(view, h)))}</ul>
      ) : (
        <p className="m-empty">{t("mobile.noMatches")}</p>
      );
  } else if (view.hosts.length === 0 && view.categories.length === 0) {
    list = <p className="m-empty">{t("home.empty")}</p>;
  } else {
    const known = new Set(view.categories.map((c) => c.id));
    const loose = sortHosts(
      view.hosts.filter((h) => h.category_id === null || !known.has(h.category_id)),
      sort,
    );
    // Una categoría plegada esconde también sus subcategorías.
    const hiddenUnder: Id[] = [];
    list = (
      <>
        {loose.length > 0 && <ul className="m-list">{loose.map((h) => hostRow(h))}</ul>}
        {flattenCategories(view.categories).map(({ category, depth }) => {
          while (hiddenUnder.length > depth) hiddenUnder.pop();
          const hidden = hiddenUnder.some(Boolean);
          const closed = collapsed.has(category.id);
          hiddenUnder[depth] = closed ? category.id : "";
          if (hidden) return null;
          const hosts = sortHosts(view.hosts.filter((h) => h.category_id === category.id), sort);
          return (
            <section key={category.id} style={{ paddingLeft: Math.min(depth, 3) * 12 }}>
              <header className="m-group">
                <button
                  className="m-group__toggle"
                  aria-expanded={!closed}
                  onClick={() =>
                    setCollapsed((prev) => {
                      const next = new Set(prev);
                      if (!next.delete(category.id)) next.add(category.id);
                      return next;
                    })
                  }
                >
                  <span className={`m-group__chevron${closed ? "" : " is-open"}`}>
                    <IconChevron size={14} />
                  </span>
                  <IconFolder size={16} />
                  <span className="m-group__name">{category.name}</span>
                  <span className="m-group__count">{hosts.length}</span>
                </button>
                {!readonly && (
                  <button
                    className="m-row__more"
                    aria-label={t("mobile.categoryActions", { name: category.name })}
                    onClick={() => categorySheet(category)}
                  >
                    <IconMore size={18} />
                  </button>
                )}
              </header>
              {!closed && hosts.length > 0 && <ul className="m-list">{hosts.map((h) => hostRow(h))}</ul>}
            </section>
          );
        })}
      </>
    );
  }

  const settingsTitle: Record<SettingsPage, string> = {
    menu: t("settings.title"),
    account: t("common.account"),
    keys: t("common.sshKeys"),
    terminal: t("settings.terminal"),
    general: t("settings.general"),
  };
  const closeSettings = () => setSettingsPage(null);

  return (
    <div className="m-app">
      {/* Hosts */}
      <div className="m-screen" hidden={active !== null || settingsPage !== null}>
        <header className="m-bar">
          {vault.teams.length > 1 ? (
            <button className="m-bar__team" onClick={teamSheet}>
              <span className="m-bar__title">{team?.name ?? "SSHPro"}</span>
              <IconChevron size={14} />
            </button>
          ) : (
            <h1 className="m-bar__title m-bar__title--left">SSHPro</h1>
          )}
          {readonly && <span className="m-badge">{t("mobile.readonly")}</span>}
          <span className="m-bar__spacer" />
          {sync && (
            <button
              className="m-bar__sync"
              aria-label={syncLabel(sync)}
              onClick={() => setSettingsPage("account")}
            >
              <span className={`dot dot--sync-${sync.state}`} aria-hidden="true" />
            </button>
          )}
          <button
            className="m-bar__icon"
            aria-label={t("settings.title")}
            onClick={() => setSettingsPage("menu")}
          >
            <IconSettings size={20} />
          </button>
        </header>

        <div className="m-search">
          <IconSearch size={16} />
          <input
            type="search"
            value={query}
            placeholder={t("mobile.search")}
            aria-label={t("mobile.search")}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        <div className="m-scroll">
          {sessions.length > 0 && (
            <section>
              <h2 className="m-heading">{t("mobile.sessions")}</h2>
              <ul className="m-list">
                {sessions.map((s) => (
                  <li key={s.id} className="m-row">
                    <button className="m-row__main" onClick={() => setActive(s.id)}>
                      <span className="m-row__icon">
                        <IconTerminal size={18} />
                      </span>
                      <span className="m-row__text">
                        <span className="m-row__title">{s.title}</span>
                      </span>
                      <span className={`dot dot--${s.state}`} aria-hidden="true" />
                    </button>
                    <button
                      className="m-row__more"
                      aria-label={t("mobile.closeSession", { title: s.title })}
                      onClick={() => requestClose(s)}
                    >
                      <IconClose size={16} />
                    </button>
                  </li>
                ))}
              </ul>
              <h2 className="m-heading">{t("common.hosts")}</h2>
            </section>
          )}
          {list}
        </div>

        {!readonly && (
          <button className="m-fab" aria-label={t("mobile.add")} onClick={addSheet}>
            <IconPlus size={22} />
          </button>
        )}
      </div>

      {/* Sesiones: todas montadas, solo una a la vista */}
      <div className="m-screen" hidden={active === null}>
        <header className="m-bar">
          <button className="m-bar__icon" aria-label={t("common.hosts")} onClick={() => setActive(null)}>
            <IconArrowLeft size={20} />
          </button>
          <button className="m-bar__session" onClick={sessionsSheet}>
            {activeSession && <span className={`dot dot--${activeSession.state}`} aria-hidden="true" />}
            <span className="m-bar__title">{activeSession?.title}</span>
            {sessions.length > 1 && (
              <span className="m-badge" aria-label={t("mobile.showSessions", { count: sessions.length })}>
                {sessions.length}
              </span>
            )}
          </button>
          <button
            className="m-bar__icon"
            aria-label={activeSession ? t("mobile.closeSession", { title: activeSession.title }) : undefined}
            onClick={() => activeSession && requestClose(activeSession)}
          >
            <IconClose size={18} />
          </button>
        </header>
        <div className="m-sessions">
          {sessions.map((s) => (
            <MobileTerminal
              key={s.id}
              hostId={s.hostId}
              endpointId={s.endpointId}
              hostName={s.title}
              visible={s.id === active && !locked}
              onStateChange={(state) => setSessionState(s.id, state)}
              onConnected={() => void reload()}
            />
          ))}
        </div>
      </div>

      {/* Ajustes */}
      {settingsPage && !passwordLocked && (
        <div className="m-screen">
          <header className="m-bar">
            <button
              className="m-bar__icon"
              aria-label={t("common.back")}
              onClick={() => setSettingsPage(settingsPage === "menu" ? null : "menu")}
            >
              <IconArrowLeft size={20} />
            </button>
            <h1 className="m-bar__title m-bar__title--left">{settingsTitle[settingsPage]}</h1>
          </header>
          <div className="m-scroll m-settings">
            {settingsPage === "menu" && (
              <>
                <ul className="m-list">
                  <SettingsLink
                    icon={<IconUser size={18} />}
                    label={t("common.account")}
                    value={account?.signed_in ? (account.email ?? "") : sync ? syncLabel(sync) : ""}
                    onClick={() => setSettingsPage("account")}
                  />
                  <SettingsLink
                    icon={<IconKey size={18} />}
                    label={t("common.sshKeys")}
                    value={String(view.keys.length)}
                    onClick={() => setSettingsPage("keys")}
                  />
                  <SettingsLink
                    icon={<IconTerminal size={18} />}
                    label={t("settings.terminal")}
                    onClick={() => setSettingsPage("terminal")}
                  />
                  <SettingsLink
                    icon={<IconSettings size={18} />}
                    label={t("settings.general")}
                    onClick={() => setSettingsPage("general")}
                  />
                </ul>
                <p className="m-about">
                  {info ? t("app.footer", { version: info.version, core: info.core_version }) : "SSHPro"}
                </p>
              </>
            )}
            {settingsPage === "account" &&
              (account && sync ? (
                <ModalEmbed.Provider value={true}>
                  <AccountDialog
                    account={account}
                    sync={sync}
                    onAccount={setAccount}
                    onSessionChanged={reloadSession}
                    onOpenAdmin={() => {}}
                    onClose={closeSettings}
                  />
                </ModalEmbed.Provider>
              ) : (
                <p className="muted">{t("common.loading")}</p>
              ))}
            {settingsPage === "keys" && (
              <ModalEmbed.Provider value={true}>
                <KeysDialog
                  keys={view.keys}
                  hosts={view.hosts}
                  teamId={team?.id ?? null}
                  teamName={teamName}
                  readonly={readonly}
                  onChanged={reload}
                  onClose={closeSettings}
                />
              </ModalEmbed.Provider>
            )}
            {settingsPage === "terminal" && <TerminalSettings />}
            {settingsPage === "general" && <GeneralSettings />}
          </div>
        </div>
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
      {passwordLocked && (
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

      {sheet && (
        <div className="m-sheet-backdrop" onClick={() => setSheet(null)}>
          <div className="m-sheet" role="menu" onClick={(e) => e.stopPropagation()}>
            {sheet.title && <div className="m-sheet__title">{sheet.title}</div>}
            {sheet.items.map((item, i) => (
              <button
                key={i}
                role="menuitem"
                className={`m-sheet__item${item.danger ? " m-sheet__item--danger" : ""}`}
                onClick={() => {
                  setSheet(null);
                  item.onSelect();
                }}
              >
                {item.label}
              </button>
            ))}
            <button className="m-sheet__item m-sheet__item--cancel" onClick={() => setSheet(null)}>
              {t("common.cancel")}
            </button>
          </div>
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

      {locked !== false && (
        <div className="m-lock" role="dialog" aria-label={t("mobile.lock.title")}>
          {locked && (
            <>
              <IconLock size={40} />
              <h1>{t("mobile.lock.title")}</h1>
              <button className="btn btn--primary m-lock__btn" onClick={() => void tryUnlock()}>
                {t("mobile.lock.unlock")}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function SettingsLink({
  icon,
  label,
  value,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  value?: string;
  onClick: () => void;
}) {
  return (
    <li className="m-row">
      <button className="m-row__main" onClick={onClick}>
        <span className="m-row__icon">{icon}</span>
        <span className="m-row__text">
          <span className="m-row__title">{label}</span>
        </span>
        {value && <span className="m-row__value">{value}</span>}
        <span className="m-group__chevron">
          <IconChevron size={14} />
        </span>
      </button>
    </li>
  );
}
