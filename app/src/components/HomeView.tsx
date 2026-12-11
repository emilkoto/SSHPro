import { useEffect, useMemo, useState, type MouseEvent } from "react";
import type { Category, Host, Id, Vault } from "../ipc";
import { hostMatches, sortHosts, type HostSort } from "../hostSort";
import { t, useLanguage, type PlainKey } from "../i18n";
import { copyText } from "../clipboard";
import {
  IconCheck,
  IconChevron,
  IconCopy,
  IconFolder,
  IconHost,
  IconMore,
  IconPlug,
  IconPlus,
} from "../icons";
import { childCategories } from "../tree";
import { ContextMenu, type MenuState } from "./ContextMenu";
import {
  connectMenuItems,
  copyAddressMenuItems,
  hostMenuItems,
  sftpMenuItems,
  type HostActions,
} from "./hostMenu";
import type { MenuItem } from "./ContextMenu";

type Props = HostActions & {
  vault: Vault;
  hidden: boolean;
  /** Nombre del team mostrado; null si solo hay uno. */
  teamName: string | null;
  /** undefined en un team de solo lectura. */
  onNewHost?: (categoryId: Id | null) => void;
  sort: HostSort;
  onSortChange: (sort: HostSort) => void;
  /** Nivel que se ve: null = raíz. Lo comparte con la barra lateral. */
  categoryId: Id | null;
  onCategory: (categoryId: Id | null) => void;
  /** Búsqueda de la barra lateral: con texto se ven los hosts que casan, de cualquier categoría. */
  query: string;
};

const SORT_OPTIONS: { value: HostSort; label: PlainKey; title: PlainKey }[] = [
  { value: "recent", label: "home.sort.recent", title: "home.sort.recentTitle" },
  { value: "name", label: "common.name", title: "home.sort.nameTitle" },
  { value: "order", label: "home.sort.order", title: "home.sort.orderTitle" },
];

export function HomeView(props: Props) {
  const { vault, hidden, onOpenHost, onNewHost, sort } = props;
  const language = useLanguage(); // el orden alfabético depende del idioma
  const [menu, setMenu] = useState<MenuState | null>(null);
  // En cada nivel van primero las categorías y debajo los hosts: en la raíz, TODOS los del
  // team (de cualquier categoría); dentro de una categoría, los suyos.
  const openId = props.categoryId;
  const setOpenId = props.onCategory;
  const query = props.query.trim();
  const searching = query.length > 0;

  const byId = useMemo(() => new Map(vault.categories.map((c) => [c.id, c])), [vault.categories]);
  // La categoría abierta puede desaparecer (se borra, se cambia de team): se vuelve a la raíz.
  const current = openId !== null ? (byId.get(openId) ?? null) : null;
  const currentId = current?.id ?? null;

  /** De la raíz a la categoría abierta. */
  const trail = useMemo(() => {
    const out: Category[] = [];
    const seen = new Set<Id>();
    let cur = current;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      out.unshift(cur);
      cur = cur.parent_id !== null ? (byId.get(cur.parent_id) ?? null) : null;
    }
    return out;
  }, [current, byId]);

  const categories = useMemo(
    () => (searching ? [] : childCategories(vault.categories, currentId)),
    [vault.categories, currentId, searching],
  );

  /** Hosts de cada categoría contando sus subcategorías. */
  const hostCount = useMemo(() => {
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
  }, [vault.hosts, byId]);

  const hosts = useMemo(
    () =>
      sortHosts(
        searching
          ? vault.hosts.filter((h) => hostMatches(h, query))
          : currentId === null
            ? vault.hosts
            : vault.hosts.filter((h) => h.category_id === currentId),
        sort,
      ),
    [vault.hosts, currentId, sort, language, searching, query],
  );
  const empty = vault.hosts.length === 0 && vault.categories.length === 0;

  /** Menú desplegado bajo el botón que se pulsó. */
  const openBelow = (e: MouseEvent, items: MenuItem[]) => {
    const r = e.currentTarget.getBoundingClientRect();
    setMenu({ x: r.left, y: r.bottom + 4, items });
  };

  const openMenu = (e: MouseEvent, host: Host, anchor: boolean) => {
    e.preventDefault();
    const items = hostMenuItems(host, props);
    if (anchor) openBelow(e, items);
    else setMenu({ x: e.clientX, y: e.clientY, items });
  };

  // Host cuya dirección se acaba de copiar: su botón enseña la marca un momento.
  const [copiedId, setCopiedId] = useState<Id | null>(null);
  useEffect(() => {
    if (copiedId === null) return;
    const timer = window.setTimeout(() => setCopiedId(null), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedId]);

  const copyAddress = (host: Host, address: string) => {
    void copyText(address).then((ok) => {
      if (ok) setCopiedId(host.id);
    });
  };

  return (
    <section className="home" hidden={hidden}>
      <header className="home__header">
        <div>
          <h1>
            {t("common.hosts")}
            {props.teamName && <span className="home__team"> · {props.teamName}</span>}
          </h1>
          <p className="muted">
            {empty
              ? onNewHost
                ? t("home.introFirst")
                : t("home.introReadonly")
              : t("home.intro")}
          </p>
        </div>
        {onNewHost && (
          <button className="btn btn--primary" onClick={() => onNewHost(currentId)}>
            <IconPlus /> {t("home.newHost")}
          </button>
        )}
      </header>

      {empty ? (
        <div className="home__empty">
          <IconHost size={40} />
          <p>{t("home.empty")}</p>
        </div>
      ) : (
        <>
          <div className="home__bar">
            <nav className="crumbs" aria-label={t("common.category")}>
              <button
                className="crumbs__item"
                aria-current={current === null ? "page" : undefined}
                onClick={() => setOpenId(null)}
              >
                {t("home.all")}
              </button>
              {trail.map((c) => (
                <span key={c.id} className="crumbs__step">
                  <IconChevron size={12} />
                  <button
                    className="crumbs__item"
                    aria-current={c.id === currentId ? "page" : undefined}
                    onClick={() => setOpenId(c.id)}
                  >
                    {c.name}
                  </button>
                </span>
              ))}
            </nav>
            <div className="home__sort">
              <span className="muted" id="home-sort-label">
                {t("home.sortBy")}
              </span>
              <div className="segmented segmented--3" role="group" aria-labelledby="home-sort-label">
                {SORT_OPTIONS.map((o) => (
                  <button
                    key={o.value}
                    type="button"
                    title={t(o.title)}
                    aria-pressed={sort === o.value}
                    className={sort === o.value ? "is-active" : ""}
                    onClick={() => props.onSortChange(o.value)}
                  >
                    {t(o.label)}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {categories.length > 0 && (
            <>
              <h2 className="home__section">{t("home.categories")}</h2>
              <div className="folders">
                {categories.map((c) => {
                  const n = hostCount.get(c.id) ?? 0;
                  return (
                    <button key={c.id} className="folder" onClick={() => setOpenId(c.id)}>
                      <span className="folder__icon">
                        <IconFolder size={18} />
                      </span>
                      <span className="folder__text">
                        <span className="folder__name">{c.name}</span>
                        <span className="muted">
                          {n === 0 ? t("sidebar.emptyCategory") : t("home.hostCount", { count: n })}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </>
          )}

          {categories.length > 0 && hosts.length > 0 && <h2 className="home__section">{t("common.hosts")}</h2>}
          {categories.length === 0 && hosts.length === 0 && (
            <p className="home__level-empty">{searching ? t("sidebar.noMatch") : t("home.levelEmpty")}</p>
          )}
          <div className="cards">
          {hosts.map((host) => {
            // Con varios endpoints, copiar despliega de cuál; con uno, copia ya.
            const several = host.endpoints.length > 1;
            const copied = copiedId === host.id;
            return (
            <article
              key={host.id}
              className="card"
              onDoubleClick={() => onOpenHost(host, null)}
              onContextMenu={(e) => openMenu(e, host, false)}
            >
              <header className="card__head">
                <span className="card__icon">
                  <IconHost size={18} />
                </span>
                <div className="card__title">
                  <h2>{host.name}</h2>
                </div>
                {host.endpoints.length > 0 && (
                  <button
                    className={`icon-btn${copied ? " is-on" : ""}`}
                    aria-label={t("home.copyAddressOf", { name: host.name })}
                    title={copied ? t("copy.copied") : t("home.copyAddress")}
                    aria-haspopup={several ? "menu" : undefined}
                    onClick={(e) =>
                      several
                        ? openBelow(e, copyAddressMenuItems(host, (address) => copyAddress(host, address)))
                        : copyAddress(host, host.endpoints[0].address)
                    }
                    onDoubleClick={(e) => e.stopPropagation()}
                  >
                    {copied ? <IconCheck /> : <IconCopy />}
                  </button>
                )}
                <button
                  className="icon-btn"
                  aria-label={t("sidebar.actionsOf", { name: host.name })}
                  title={t("common.actions")}
                  onClick={(e) => openMenu(e, host, true)}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  <IconMore />
                </button>
              </header>
              <footer className="card__foot">
                {/* Un solo botón: despliega primero el terminal (SSH) y debajo el SFTP. */}
                <button
                  className="btn btn--sm"
                  aria-haspopup="menu"
                  onClick={(e) =>
                    openBelow(e, [
                      ...connectMenuItems(host, props),
                      { kind: "separator" },
                      ...sftpMenuItems(host, props),
                    ])
                  }
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  <IconPlug /> {t("menu.connect")}
                  <span className="card__caret">
                    <IconChevron size={12} />
                  </span>
                </button>
              </footer>
            </article>
            );
          })}
          </div>
        </>
      )}
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
    </section>
  );
}
