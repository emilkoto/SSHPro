import { useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import type { AccountState, Category, Host, Id, SyncStatus, Team, Vault } from "../ipc";
import {
  IconChevron,
  IconClose,
  IconEdit,
  IconFolder,
  IconFolderPlus,
  IconHost,
  IconKey,
  IconMore,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconShieldUser,
  IconSidebar,
  IconTrash,
  IconUser,
} from "../icons";
import { hostMatches } from "../hostSort";
import { SHORTCUT_LABEL } from "../shortcuts";
import { getLanguage, t } from "../i18n";
import { startPointerDrag } from "../pointerDrag";
import { childCategories } from "../tree";
import type { ManualCheck } from "../updater";
import { ContextMenu, type MenuItem, type MenuState } from "./ContextMenu";
import { connectMenuItems, hostMenuItems, type HostActions } from "./hostMenu";
import { SyncIndicator } from "./SyncIndicator";
import { TeamSwitcher } from "./TeamSwitcher";

type Props = HostActions & {
  /** Solo el contenido del team seleccionado; `teams` va completo. */
  vault: Vault;
  /** null solo si el núcleo no devuelve teams. */
  team: Team | null;
  /** El team seleccionado es de solo lectura: sin altas ni cambios. */
  readonly: boolean;
  onSelectTeam: (id: Id) => void;
  onNewTeam: () => void;
  onManageTeam: () => void;
  account: AccountState | null;
  sync: SyncStatus | null;
  onOpenAccount: () => void;
  /** Panel de administración: solo se ofrece al administrador del servidor. */
  onOpenAdmin: () => void;
  onOpenSettings: () => void;
  footer: string;
  /** Versión de la app, para «Estás al día (versión X)». */
  version: string | null;
  /** Versión nueva ya encontrada (se muestra junto a «Buscar actualizaciones»), o null. */
  updateVersion: string | null;
  /** Estado de la comprobación manual de actualizaciones. */
  updateCheck: ManualCheck;
  onCheckUpdate: () => void;
  onNewHost: (categoryId: Id | null) => void;
  onNewCategory: (parentId: Id | null) => void;
  onEditCategory: (category: Category) => void;
  onDeleteCategory: (category: Category) => void;
  keyCount: number;
  onOpenKeys: () => void;
  /** Ventana estrecha: queda una tira de iconos y el panel completo se abre por encima. */
  narrow: boolean;
  /** Recogida a mano (en ventana ancha): también queda en la tira de iconos. */
  collapsed: boolean;
  onCollapsed: (collapsed: boolean) => void;
  /** El panel completo está desplegado sobre el contenido (solo con la tira de iconos). */
  overlay: boolean;
  onOverlay: (open: boolean) => void;
  /** Arrastrar un host a otra categoría (null = sin categoría). undefined = no se puede mover. */
  onMoveHost?: (host: Host, categoryId: Id | null) => void;
};

const UNCATEGORIZED = "__sin_categoria__";
/** Valor de `data-host-drop` para «sin categoría». */
const ROOT_DROP = "";
/** Tiempo sobre una categoría plegada hasta que se despliega sola. */
const EXPAND_MS = 650;

/** Arrastre en curso. `target`: id de categoría, ROOT_DROP, o null si ahí no se puede soltar. */
type Drag = { host: Host; x: number; y: number; target: string | null };

export function Sidebar(raw: Props) {
  const { narrow, onCollapsed, overlay, onOverlay } = raw;
  const compact = narrow || raw.collapsed;
  const open = compact && overlay;
  const setOpen = onOverlay;
  const searchRef = useRef<HTMLInputElement>(null);
  const focusSearch = useRef(false);

  useEffect(() => {
    if (!open) return;
    if (focusSearch.current) searchRef.current?.focus();
    focusSearch.current = false;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  // Abrir una sesión desde el panel desplegado lo recoge: lo que importa pasa a ser la pestaña.
  const props = useMemo<Props>(() => {
    if (!compact) return raw;
    const { onOpenHostInSplit } = raw;
    return {
      ...raw,
      onOpenHost: (host, endpointId) => {
        setOpen(false);
        raw.onOpenHost(host, endpointId);
      },
      onOpenSftp: (host, endpointId) => {
        setOpen(false);
        raw.onOpenSftp(host, endpointId);
      },
      onOpenHostInSplit: onOpenHostInSplit
        ? (host) => {
            setOpen(false);
            onOpenHostInSplit(host);
          }
        : undefined,
    };
  }, [raw, compact, setOpen]);

  const { vault, team, readonly, account, sync } = props;
  const { onOpenHost, onNewHost, onNewCategory, onEditCategory, onDeleteCategory } = props;
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<Id | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const treeRef = useRef<HTMLElement>(null);
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  const onMoveHost = readonly ? undefined : props.onMoveHost;

  const q = query.trim().toLowerCase();
  const searching = q.length > 0;

  const { hostsByCategory, visibleCategories, total } = useMemo(() => {
    const categoryIds = new Set(vault.categories.map((c) => c.id));
    const map = new Map<string, Host[]>();
    let count = 0;
    for (const host of vault.hosts) {
      if (searching && !hostMatches(host, q)) continue;
      count++;
      const key =
        host.category_id !== null && categoryIds.has(host.category_id)
          ? host.category_id
          : UNCATEGORIZED;
      const list = map.get(key);
      if (list) list.push(host);
      else map.set(key, [host]);
    }
    for (const list of map.values()) list.sort((a, b) => a.name.localeCompare(b.name, getLanguage()));

    // Al buscar solo se muestran las categorías con algún resultado en su subárbol.
    const visible = new Set<Id>();
    const parentOf = new Map(vault.categories.map((c) => [c.id, c.parent_id]));
    for (const key of map.keys()) {
      let cur: Id | null | undefined = key === UNCATEGORIZED ? null : key;
      while (cur && !visible.has(cur)) {
        visible.add(cur);
        cur = parentOf.get(cur);
      }
    }
    return { hostsByCategory: map, visibleCategories: visible, total: count };
  }, [vault, q, searching]);

  const toggle = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const openMenu = (e: MouseEvent, items: MenuItem[], anchor = false) => {
    e.preventDefault();
    e.stopPropagation();
    if (anchor) {
      const r = e.currentTarget.getBoundingClientRect();
      setMenu({ x: r.left, y: r.bottom + 4, items });
    } else {
      setMenu({ x: e.clientX, y: e.clientY, items });
    }
  };

  // Arrastrar un host a una categoría (con eventos de puntero: ver pointerDrag.ts).
  const startDrag = (e: PointerEvent, host: Host) => {
    if (!onMoveHost || e.button !== 0 || !e.isPrimary) return;
    if ((e.target as HTMLElement).closest("button")) return;
    const categoryIds = new Set(vault.categories.map((c) => c.id));
    const current =
      host.category_id !== null && categoryIds.has(host.category_id)
        ? host.category_id
        : ROOT_DROP;
    let hoverKey: string | null = null;
    let expandTimer: number | undefined;

    const targetAt = (x: number, y: number): string | null => {
      const tree = treeRef.current;
      const zone = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-host-drop]");
      if (!tree || !zone || !tree.contains(zone)) return null;
      const key = zone.dataset.hostDrop ?? ROOT_DROP;
      if (key === current) return null; // ya está ahí
      // Solo categorías del mismo team que el host.
      if (key !== ROOT_DROP) {
        const category = vault.categories.find((c) => c.id === key);
        if (!category || category.team_id !== host.team_id) return null;
      }
      return key;
    };

    startPointerDrag(e, {
      bodyClass: "is-dragging-host",
      onStart: () => setMenu(null),
      onMove: (ev) => {
        const tree = treeRef.current;
        if (tree) {
          // Desplazamiento automático cerca de los bordes del árbol.
          const r = tree.getBoundingClientRect();
          if (ev.clientX >= r.left && ev.clientX <= r.right) {
            if (ev.clientY < r.top + 28) tree.scrollTop -= 14;
            else if (ev.clientY > r.bottom - 28) tree.scrollTop += 14;
          }
        }
        const target = targetAt(ev.clientX, ev.clientY);
        if (target !== hoverKey) {
          hoverKey = target;
          window.clearTimeout(expandTimer);
          if (target && collapsedRef.current.has(target)) {
            expandTimer = window.setTimeout(() => {
              setCollapsed((prev) => {
                const next = new Set(prev);
                next.delete(target);
                return next;
              });
            }, EXPAND_MS);
          }
        }
        setDrag({ host, x: ev.clientX, y: ev.clientY, target });
      },
      onEnd: (ev) => {
        window.clearTimeout(expandTimer);
        setDrag(null);
        const target = ev ? targetAt(ev.clientX, ev.clientY) : null;
        if (target !== null) onMoveHost(host, target === ROOT_DROP ? null : target);
      },
    });
  };

  const categoryItems = (c: Category): MenuItem[] => [
    { label: t("sidebar.newHostHere"), icon: <IconPlus />, onSelect: () => onNewHost(c.id) },
    { label: t("sidebar.newSubcategory"), icon: <IconFolderPlus />, onSelect: () => onNewCategory(c.id) },
    { kind: "separator" },
    { label: t("sidebar.renameEllipsis"), icon: <IconEdit />, onSelect: () => onEditCategory(c) },
    { label: t("common.deleteEllipsis"), icon: <IconTrash />, danger: true, onSelect: () => onDeleteCategory(c) },
  ];

  const renderHost = (host: Host, depth: number) => {
    const first = host.endpoints[0];
    return (
      <li key={host.id}>
        <div
          className={`row row--host${selected === host.id ? " is-selected" : ""}${
            drag?.host.id === host.id ? " is-dragging" : ""
          }`}
          style={{ paddingLeft: 10 + depth * 14 }}
          tabIndex={0}
          role="button"
          aria-label={t("sidebar.hostAria", { name: host.name })}
          title={
            onMoveHost ? t("sidebar.hostTitleDrag") : t("sidebar.hostTitle")
          }
          onPointerDown={(e) => startDrag(e, host)}
          onClick={() => setSelected(host.id)}
          onFocus={() => setSelected(host.id)}
          onDoubleClick={() => onOpenHost(host, null)}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === "Enter") onOpenHost(host, null);
          }}
          onContextMenu={(e) => openMenu(e, hostMenuItems(host, props))}
        >
          <span className="row__icon row__icon--host">
            <IconHost />
          </span>
          <span className="row__text">
            <span className="row__name">{host.name}</span>
            <span className="row__sub">
              {host.username}@{first ? first.address : "—"}
            </span>
          </span>
          {host.endpoints.length > 1 && (
            <button
              className="chip-btn"
              title={t("sidebar.chooseEndpoint")}
              aria-label={t("sidebar.chooseEndpointOf", { name: host.name, total: host.endpoints.length })}
              onClick={(e) => openMenu(e, connectMenuItems(host, props), true)}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              {host.endpoints.length}
            </button>
          )}
          <button
            className="icon-btn row__more"
            title={t("common.actions")}
            aria-label={t("sidebar.actionsOf", { name: host.name })}
            onClick={(e) => openMenu(e, hostMenuItems(host, props), true)}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <IconMore />
          </button>
        </div>
      </li>
    );
  };

  const renderCategory = (c: Category, depth: number) => {
    if (searching && !visibleCategories.has(c.id)) return null;
    const open = searching || !collapsed.has(c.id);
    const hosts = hostsByCategory.get(c.id) ?? [];
    const children = childCategories(vault.categories, c.id);
    return (
      <li key={c.id} data-host-drop={c.id}>
        <div
          className={`row row--category${drag?.target === c.id ? " is-drop" : ""}`}
          style={{ paddingLeft: 6 + depth * 14 }}
          onContextMenu={readonly ? undefined : (e) => openMenu(e, categoryItems(c))}
        >
          <button className="row__toggle" aria-expanded={open} onClick={() => toggle(c.id)}>
            <span className={`chevron${open ? " is-open" : ""}`}>
              <IconChevron size={14} />
            </span>
            <span className="row__icon">
              <IconFolder />
            </span>
            <span className="row__name">{c.name}</span>
          </button>
          {!readonly && (
            <button
              className="icon-btn row__more"
              title={t("common.actions")}
              aria-label={t("sidebar.categoryActions", { name: c.name })}
              onClick={(e) => openMenu(e, categoryItems(c), true)}
            >
              <IconMore />
            </button>
          )}
        </div>
        {open && (
          <ul className="tree">
            {children.map((child) => renderCategory(child, depth + 1))}
            {hosts.map((h) => renderHost(h, depth + 1))}
            {children.length === 0 && hosts.length === 0 && (
              <li className="tree__empty" style={{ paddingLeft: 30 + depth * 14 }}>
                {t("sidebar.emptyCategory")}
              </li>
            )}
          </ul>
        )}
      </li>
    );
  };

  const loose = hostsByCategory.get(UNCATEGORIZED) ?? [];
  const looseOpen = searching || !collapsed.has(UNCATEGORIZED);

  const hidden = compact && !open;
  // En ventana estrecha el panel solo cabe por encima; en ancha, vuelve a su sitio.
  const expand = () => (narrow ? setOpen(!open) : onCollapsed(false));
  const collapse = () => (narrow ? setOpen(false) : onCollapsed(true));
  const accountTitle = account?.email
    ? t("sidebar.accountTitle", { email: account.email })
    : t("sidebar.noAccountTitle");

  return (
    <>
      {compact && (
        <div className="rail">
          <button
            className="icon-btn rail__btn"
            title={t("sidebar.show", { shortcut: SHORTCUT_LABEL.sidebar })}
            aria-label={t("sidebar.showAria")}
            aria-expanded={open}
            onClick={expand}
          >
            <IconSidebar />
          </button>
          <button
            className="icon-btn rail__btn"
            title={t("sidebar.search")}
            aria-label={t("sidebar.search")}
            onClick={() => {
              focusSearch.current = true;
              setOpen(true);
            }}
          >
            <IconSearch />
          </button>
          <span className="rail__gap" />
          <button
            className="icon-btn rail__btn"
            title={t("settings.keys")}
            aria-label={t("settings.keys")}
            onClick={props.onOpenKeys}
          >
            <IconKey />
          </button>
          {account?.signed_in && account.is_server_admin && (
            <button
              className="icon-btn rail__btn"
              title={t("sidebar.admin")}
              aria-label={t("sidebar.admin")}
              onClick={props.onOpenAdmin}
            >
              <IconShieldUser />
            </button>
          )}
          <button
            className="icon-btn rail__btn"
            title={t("sidebar.settingsHint", { shortcut: SHORTCUT_LABEL.settings })}
            aria-label={t("sidebar.settings")}
            onClick={props.onOpenSettings}
          >
            <IconSettings />
          </button>
          {account && sync && (
            <button
              className="icon-btn rail__btn rail__account"
              title={sync.message ?? accountTitle}
              aria-label={
                account.email
                  ? t("sidebar.accountAria", { email: account.email })
                  : t("sidebar.accountAriaNone")
              }
              onClick={props.onOpenAccount}
            >
              <IconUser />
              <SyncIndicator status={sync} />
            </button>
          )}
        </div>
      )}
      {compact && open && <div className="sidebar-backdrop" onMouseDown={() => setOpen(false)} />}
    <aside className={`sidebar${compact ? " sidebar--overlay" : ""}`} hidden={hidden}>
      <div className="sidebar__top">
        <div className="sidebar__head">
          {team && (
            <TeamSwitcher
              teams={vault.teams}
              team={team}
              onSelect={props.onSelectTeam}
              onNewTeam={props.onNewTeam}
              onManageTeam={props.onManageTeam}
            />
          )}
          <button
            className="icon-btn sidebar__collapse"
            title={t("sidebar.hide", { shortcut: SHORTCUT_LABEL.sidebar })}
            aria-label={t("sidebar.hideAria")}
            onClick={collapse}
          >
            <IconSidebar />
          </button>
        </div>
        <label className="search">
          <IconSearch />
          <input
            type="search"
            placeholder={t("sidebar.searchPlaceholder")}
            aria-label={t("sidebar.search")}
            ref={searchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setQuery("");
            }}
          />
          {query && (
            <button className="icon-btn" aria-label={t("sidebar.clearSearch")} onClick={() => setQuery("")}>
              <IconClose size={14} />
            </button>
          )}
        </label>
        {readonly ? (
          <p className="sidebar__readonly">{t("sidebar.readonly")}</p>
        ) : (
          <div className="sidebar__actions">
            <button className="btn btn--primary btn--sm" onClick={() => onNewHost(null)}>
              <IconPlus /> {t("sidebar.newHost")}
            </button>
            <button className="btn btn--sm" onClick={() => onNewCategory(null)}>
              <IconFolderPlus /> {t("common.category")}
            </button>
          </div>
        )}
      </div>

      <nav
        ref={treeRef}
        className={`sidebar__tree${drag?.target === ROOT_DROP ? " is-drop" : ""}`}
        aria-label={t("common.hosts")}
        data-host-drop={ROOT_DROP}
      >
        <ul className="tree">
          {childCategories(vault.categories, null).map((c) => renderCategory(c, 0))}
          {(loose.length > 0 || (drag !== null && total > 0)) && (
            <li data-host-drop={ROOT_DROP}>
              <div
                className={`row row--category${drag?.target === ROOT_DROP ? " is-drop" : ""}`}
                style={{ paddingLeft: 6 }}
              >
                <button
                  className="row__toggle"
                  aria-expanded={looseOpen}
                  onClick={() => toggle(UNCATEGORIZED)}
                >
                  <span className={`chevron${looseOpen ? " is-open" : ""}`}>
                    <IconChevron size={14} />
                  </span>
                  <span className="row__name row__name--muted">{t("common.noCategory")}</span>
                </button>
              </div>
              {looseOpen && <ul className="tree">{loose.map((h) => renderHost(h, 1))}</ul>}
            </li>
          )}
        </ul>
        {total === 0 && (
          <p className="sidebar__empty">
            {searching
              ? t("sidebar.noMatch")
              : vault.teams.length > 1
                ? t("sidebar.teamNoHosts")
                : t("sidebar.noHosts")}
          </p>
        )}
      </nav>

      <button className="sidebar__keys" onClick={props.onOpenKeys}>
        <IconKey />
        <span>{t("common.sshKeys")}</span>
        <span className="sidebar__count">{props.keyCount}</span>
      </button>
      {account?.signed_in && account.is_server_admin && (
        <button
          className="sidebar__keys"
          onClick={props.onOpenAdmin}
          title={t("sidebar.adminTitle")}
        >
          <IconShieldUser />
          <span>{t("sidebar.admin")}</span>
        </button>
      )}
      <button
        className="sidebar__keys"
        onClick={props.onOpenSettings}
        title={t("sidebar.settingsHint", { shortcut: SHORTCUT_LABEL.settings })}
      >
        <IconSettings />
        <span>{t("sidebar.settings")}</span>
      </button>
      {account && sync && (
        <button
          className="sidebar__keys sidebar__account"
          onClick={props.onOpenAccount}
          title={
            sync.message ??
            (account.email
              ? t("sidebar.accountTitle", { email: account.email })
              : t("sidebar.noAccountTitle"))
          }
          aria-label={
            account.email
              ? t("sidebar.accountAria", { email: account.email })
              : t("sidebar.accountAriaNone")
          }
        >
          <IconUser />
          <span className="sidebar__email">{account.email ?? t("sidebar.noAccount")}</span>
          <SyncIndicator status={sync} />
        </button>
      )}
      <button
        className="sidebar__keys"
        title={t("update.checkTitle")}
        disabled={props.updateCheck?.state === "checking"}
        onClick={props.onCheckUpdate}
      >
        <IconRefresh />
        <span>{props.updateCheck?.state === "checking" ? t("update.checking") : t("update.check")}</span>
        {props.updateVersion !== null && props.updateCheck?.state !== "checking" && (
          <span className="sidebar__value sidebar__value--new">{props.updateVersion}</span>
        )}
      </button>
      {props.updateCheck?.state === "upToDate" && (
        <p className="sidebar__update" role="status">
          {t("update.upToDate", { version: props.version ?? "—" })}
        </p>
      )}
      {props.updateCheck?.state === "error" && (
        <p className="sidebar__update sidebar__update--error" role="alert">
          {t("update.checkFailed", { error: props.updateCheck.message })}
        </p>
      )}
      <div className="sidebar__footer">{props.footer}</div>

      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
      {drag && (
        <div
          className={`drag-ghost${drag.target !== null ? " is-ok" : ""}`}
          style={{ left: drag.x + 12, top: drag.y + 10 }}
          aria-hidden="true"
        >
          <IconHost size={14} />
          <span>{drag.host.name}</span>
        </div>
      )}
    </aside>
    </>
  );
}
