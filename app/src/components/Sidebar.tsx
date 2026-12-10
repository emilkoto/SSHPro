import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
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
  IconSearch,
  IconSettings,
  IconShieldUser,
  IconSidebar,
  IconTrash,
  IconUser,
} from "../icons";
import { hostMatches } from "../hostSearch";
import { SHORTCUT_LABEL } from "../shortcuts";
import { childCategories } from "../tree";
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
};

const UNCATEGORIZED = "__sin_categoria__";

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
    for (const list of map.values()) list.sort((a, b) => a.name.localeCompare(b.name, "es"));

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

  const categoryItems = (c: Category): MenuItem[] => [
    { label: "Nuevo host aquí…", icon: <IconPlus />, onSelect: () => onNewHost(c.id) },
    { label: "Nueva subcategoría…", icon: <IconFolderPlus />, onSelect: () => onNewCategory(c.id) },
    { kind: "separator" },
    { label: "Renombrar…", icon: <IconEdit />, onSelect: () => onEditCategory(c) },
    { label: "Eliminar…", icon: <IconTrash />, danger: true, onSelect: () => onDeleteCategory(c) },
  ];

  const renderHost = (host: Host, depth: number) => {
    const first = host.endpoints[0];
    return (
      <li key={host.id}>
        <div
          className={`row row--host${selected === host.id ? " is-selected" : ""}`}
          style={{ paddingLeft: 10 + depth * 14 }}
          tabIndex={0}
          role="button"
          aria-label={`${host.name}. Intro para conectar.`}
          title="Doble clic o Intro para conectar"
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
              title="Elegir endpoint"
              aria-label={`Elegir endpoint de ${host.name} (${host.endpoints.length})`}
              onClick={(e) => openMenu(e, connectMenuItems(host, props), true)}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              {host.endpoints.length}
            </button>
          )}
          <button
            className="icon-btn row__more"
            title="Acciones"
            aria-label={`Acciones de ${host.name}`}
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
      <li key={c.id}>
        <div
          className="row row--category"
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
              title="Acciones"
              aria-label={`Acciones de la categoría ${c.name}`}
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
                Vacía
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
    ? `${account.email} · cuenta y sincronización`
    : "Sin cuenta: todo se guarda en este equipo";

  return (
    <>
      {compact && (
        <div className="rail">
          <button
            className="icon-btn rail__btn"
            title={`Mostrar la barra lateral (${SHORTCUT_LABEL.sidebar})`}
            aria-label="Mostrar la barra lateral"
            aria-expanded={open}
            onClick={expand}
          >
            <IconSidebar />
          </button>
          <button
            className="icon-btn rail__btn"
            title="Buscar hosts"
            aria-label="Buscar hosts"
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
            title="Claves SSH"
            aria-label="Claves SSH"
            onClick={props.onOpenKeys}
          >
            <IconKey />
          </button>
          {account?.signed_in && account.is_server_admin && (
            <button
              className="icon-btn rail__btn"
              title="Administración"
              aria-label="Administración"
              onClick={props.onOpenAdmin}
            >
              <IconShieldUser />
            </button>
          )}
          <button
            className="icon-btn rail__btn"
            title={`Ajustes (${SHORTCUT_LABEL.settings})`}
            aria-label="Ajustes"
            onClick={props.onOpenSettings}
          >
            <IconSettings />
          </button>
          {account && sync && (
            <button
              className="icon-btn rail__btn rail__account"
              title={sync.message ?? accountTitle}
              aria-label={`Cuenta: ${account.email ?? "sin cuenta"}`}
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
            title={`Ocultar la barra lateral (${SHORTCUT_LABEL.sidebar})`}
            aria-label="Ocultar la barra lateral"
            onClick={collapse}
          >
            <IconSidebar />
          </button>
        </div>
        <label className="search">
          <IconSearch />
          <input
            type="search"
            placeholder="Buscar hosts…"
            aria-label="Buscar hosts"
            ref={searchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setQuery("");
            }}
          />
          {query && (
            <button className="icon-btn" aria-label="Borrar búsqueda" onClick={() => setQuery("")}>
              <IconClose size={14} />
            </button>
          )}
        </label>
        {readonly ? (
          <p className="sidebar__readonly">Team de solo lectura: puedes conectarte, no modificar.</p>
        ) : (
          <div className="sidebar__actions">
            <button className="btn btn--primary btn--sm" onClick={() => onNewHost(null)}>
              <IconPlus /> Host
            </button>
            <button className="btn btn--sm" onClick={() => onNewCategory(null)}>
              <IconFolderPlus /> Categoría
            </button>
          </div>
        )}
      </div>

      <nav className="sidebar__tree" aria-label="Hosts">
        <ul className="tree">
          {childCategories(vault.categories, null).map((c) => renderCategory(c, 0))}
          {loose.length > 0 && (
            <li>
              <div className="row row--category" style={{ paddingLeft: 6 }}>
                <button
                  className="row__toggle"
                  aria-expanded={looseOpen}
                  onClick={() => toggle(UNCATEGORIZED)}
                >
                  <span className={`chevron${looseOpen ? " is-open" : ""}`}>
                    <IconChevron size={14} />
                  </span>
                  <span className="row__name row__name--muted">Sin categoría</span>
                </button>
              </div>
              {looseOpen && <ul className="tree">{loose.map((h) => renderHost(h, 1))}</ul>}
            </li>
          )}
        </ul>
        {total === 0 && (
          <p className="sidebar__empty">
            {searching
              ? "Ningún host coincide con la búsqueda."
              : vault.teams.length > 1
                ? "Este team todavía no tiene hosts."
                : "Todavía no hay hosts."}
          </p>
        )}
      </nav>

      <button className="sidebar__keys" onClick={props.onOpenKeys}>
        <IconKey />
        <span>Claves SSH</span>
        <span className="sidebar__count">{props.keyCount}</span>
      </button>
      {account?.signed_in && account.is_server_admin && (
        <button
          className="sidebar__keys"
          onClick={props.onOpenAdmin}
          title="Usuarios y teams del servidor"
        >
          <IconShieldUser />
          <span>Administración</span>
        </button>
      )}
      <button
        className="sidebar__keys"
        onClick={props.onOpenSettings}
        title={`Ajustes (${SHORTCUT_LABEL.settings})`}
      >
        <IconSettings />
        <span>Ajustes</span>
      </button>
      {account && sync && (
        <button
          className="sidebar__keys sidebar__account"
          onClick={props.onOpenAccount}
          title={sync.message ?? accountTitle}
          aria-label={`Cuenta: ${account.email ?? "sin cuenta"}`}
        >
          <IconUser />
          <span className="sidebar__email">{account.email ?? "Sin cuenta"}</span>
          <SyncIndicator status={sync} />
        </button>
      )}
      <div className="sidebar__footer">{props.footer}</div>

      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
    </aside>
    </>
  );
}
