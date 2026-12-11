import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import type { AccountState, Category, Id, SyncStatus, Team, Vault } from "../ipc";
import {
  IconChevron,
  IconClose,
  IconEdit,
  IconFolder,
  IconFolderPlus,
  IconGrid,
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
import { SHORTCUT_LABEL } from "../shortcuts";
import { t } from "../i18n";
import { childCategories } from "../tree";
import type { ManualCheck } from "../updater";
import { ContextMenu, type MenuItem, type MenuState } from "./ContextMenu";
import { SyncIndicator } from "./SyncIndicator";
import { TeamSwitcher } from "./TeamSwitcher";

type Props = {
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
  /** Categoría que enseña la vista «Hosts»; null = todos. */
  categoryId: Id | null;
  onSelectCategory: (categoryId: Id | null) => void;
  /** Búsqueda: filtra las tarjetas de la vista «Hosts». */
  query: string;
  onQuery: (query: string) => void;
};

export function Sidebar(props: Props) {
  const { narrow, onCollapsed, overlay, onOverlay } = props;
  const compact = narrow || props.collapsed;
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

  const { vault, team, readonly, account, sync } = props;
  const { onNewHost, onNewCategory, onEditCategory, onDeleteCategory, query } = props;
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<MenuState | null>(null);

  // La categoría elegida puede haber desaparecido (se borró, se cambió de team).
  const activeId =
    props.categoryId !== null && vault.categories.some((c) => c.id === props.categoryId)
      ? props.categoryId
      : null;

  /** Hosts de cada categoría contando sus subcategorías. */
  const hostCount = useMemo(() => {
    const byId = new Map(vault.categories.map((c) => [c.id, c]));
    const count = new Map<Id, number>();
    for (const host of vault.hosts) {
      const seen = new Set<Id>();
      let cur = host.category_id !== null ? byId.get(host.category_id) : undefined;
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        count.set(cur.id, (count.get(cur.id) ?? 0) + 1);
        cur = cur.parent_id !== null ? byId.get(cur.parent_id) : undefined;
      }
    }
    return count;
  }, [vault.hosts, vault.categories]);

  // Elegir una categoría enseña sus hosts en la vista «Hosts» y recoge el panel desplegado.
  const select = (categoryId: Id | null) => {
    if (compact) setOpen(false);
    props.onSelectCategory(categoryId);
  };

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

  const categoryItems = (c: Category): MenuItem[] => [
    { label: t("sidebar.newHostHere"), icon: <IconPlus />, onSelect: () => onNewHost(c.id) },
    { label: t("sidebar.newSubcategory"), icon: <IconFolderPlus />, onSelect: () => onNewCategory(c.id) },
    { kind: "separator" },
    { label: t("sidebar.renameEllipsis"), icon: <IconEdit />, onSelect: () => onEditCategory(c) },
    { label: t("common.deleteEllipsis"), icon: <IconTrash />, danger: true, onSelect: () => onDeleteCategory(c) },
  ];

  const renderCategory = (c: Category, depth: number) => {
    const children = childCategories(vault.categories, c.id);
    const open = !collapsed.has(c.id);
    return (
      <li key={c.id}>
        <div
          className={`row row--category${activeId === c.id ? " is-selected" : ""}`}
          style={{ paddingLeft: 4 + depth * 14 }}
          onContextMenu={readonly ? undefined : (e) => openMenu(e, categoryItems(c))}
        >
          {children.length > 0 ? (
            <button
              className="row__chevron"
              aria-expanded={open}
              aria-label={t(open ? "sidebar.collapse" : "sidebar.expand", { name: c.name })}
              onClick={() => toggle(c.id)}
            >
              <span className={`chevron${open ? " is-open" : ""}`}>
                <IconChevron size={14} />
              </span>
            </button>
          ) : (
            <span className="row__chevron" aria-hidden="true" />
          )}
          <button
            className="row__toggle"
            aria-current={activeId === c.id ? "page" : undefined}
            onClick={() => select(c.id)}
          >
            <span className="row__icon">
              <IconFolder />
            </span>
            <span className="row__name">{c.name}</span>
          </button>
          <span className="row__count">{hostCount.get(c.id) ?? 0}</span>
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
        {open && children.length > 0 && (
          <ul className="tree">{children.map((child) => renderCategory(child, depth + 1))}</ul>
        )}
      </li>
    );
  };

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
            onChange={(e) => props.onQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") props.onQuery("");
              // Los resultados salen en la vista «Hosts», bajo el panel desplegado.
              else if (e.key === "Enter" && compact) setOpen(false);
            }}
          />
          {query && (
            <button className="icon-btn" aria-label={t("sidebar.clearSearch")} onClick={() => props.onQuery("")}>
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

      <nav className="sidebar__tree" aria-label={t("home.categories")}>
        <ul className="tree">
          <li>
            <div className={`row row--category${activeId === null ? " is-selected" : ""}`} style={{ paddingLeft: 4 }}>
              <span className="row__chevron" aria-hidden="true" />
              <button
                className="row__toggle"
                aria-current={activeId === null ? "page" : undefined}
                onClick={() => select(null)}
              >
                <span className="row__icon">
                  <IconGrid />
                </span>
                <span className="row__name">{t("tabs.allHosts")}</span>
              </button>
              <span className="row__count">{vault.hosts.length}</span>
            </div>
          </li>
          {childCategories(vault.categories, null).map((c) => renderCategory(c, 0))}
        </ul>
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
    </aside>
    </>
  );
}
