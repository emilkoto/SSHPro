import { useMemo, useState, type MouseEvent } from "react";
import type { Category, Host, Id, Vault } from "../ipc";
import { relativeTime } from "../account";
import { categoryPath, sortHosts, type HostSort } from "../hostSort";
import { t, useLanguage, type PlainKey } from "../i18n";
import { IconChevron, IconFolder, IconHost, IconMore, IconPlug, IconPlus, IconSftp } from "../icons";
import { childCategories } from "../tree";
import { ContextMenu, type MenuState } from "./ContextMenu";
import { endpointText, hostMenuItems, type HostActions } from "./hostMenu";

type Props = HostActions & {
  vault: Vault;
  hidden: boolean;
  /** Nombre del team mostrado; null si solo hay uno. */
  teamName: string | null;
  /** undefined en un team de solo lectura. */
  onNewHost?: (categoryId: Id | null) => void;
  sort: HostSort;
  onSortChange: (sort: HostSort) => void;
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
  // Nivel que se está viendo: null = raíz. En cada nivel van primero las categorías y debajo los
  // hosts: en la raíz, TODOS los del team (de cualquier categoría); dentro de una categoría, los suyos.
  const [openId, setOpenId] = useState<Id | null>(null);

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
    () => childCategories(vault.categories, currentId),
    [vault.categories, currentId],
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
        currentId === null
          ? vault.hosts
          : vault.hosts.filter((h) => h.category_id === currentId),
        sort,
      ),
    [vault.hosts, currentId, sort, language],
  );
  /** En la raíz se mezclan hosts de todas las categorías: cada uno dice de cuál es. */
  const placeOf = useMemo(() => {
    const out = new Map<Id, string>();
    if (currentId !== null) return out;
    for (const host of vault.hosts) {
      const path = categoryPath(vault.categories, host.category_id);
      if (path !== null) out.set(host.id, path);
    }
    return out;
  }, [vault.hosts, vault.categories, currentId]);
  const empty = vault.hosts.length === 0 && vault.categories.length === 0;

  const openMenu = (e: MouseEvent, host: Host, anchor: boolean) => {
    e.preventDefault();
    const items = hostMenuItems(host, props);
    if (anchor) {
      const r = e.currentTarget.getBoundingClientRect();
      setMenu({ x: r.left, y: r.bottom + 4, items });
    } else {
      setMenu({ x: e.clientX, y: e.clientY, items });
    }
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
            <p className="home__level-empty">{t("home.levelEmpty")}</p>
          )}
          <div className="cards">
          {hosts.map((host) => {
            const place = placeOf.get(host.id);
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
                  <span className="muted">
                    {host.last_connected !== null
                      ? `${host.username} · ${relativeTime(host.last_connected)}`
                      : host.username}
                  </span>
                  {place !== undefined && (
                    <button
                      className="card__place"
                      title={t("home.openCategory", { path: place })}
                      onClick={() => setOpenId(host.category_id)}
                      onDoubleClick={(e) => e.stopPropagation()}
                    >
                      <IconFolder size={12} />
                      <span>{place}</span>
                    </button>
                  )}
                </div>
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
              <ul className="card__endpoints">
                {host.endpoints.map((e, i) => (
                  <li key={e.id}>
                    <button
                      className="endpoint-chip"
                      title={t("home.connectVia", { endpoint: endpointText(e) })}
                      onClick={() => onOpenHost(host, e.id)}
                      onDoubleClick={(ev) => ev.stopPropagation()}
                    >
                      <span className="endpoint-chip__prio">{i + 1}</span>
                      <span className="endpoint-chip__text">{endpointText(e)}</span>
                    </button>
                  </li>
                ))}
              </ul>
              {host.tags.length > 0 && (
                <div className="card__tags">
                  {host.tags.map((tag) => (
                    <span key={tag} className="tag">
                      {tag}
                    </span>
                  ))}
                </div>
              )}
              <footer className="card__foot">
                <button
                  className="btn btn--sm"
                  onClick={() => onOpenHost(host, null)}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  <IconPlug /> {t("menu.connect")}
                </button>
                <button
                  className="btn btn--sm"
                  title={t("home.openSftpTitle")}
                  onClick={() => props.onOpenSftp(host, null)}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  <IconSftp /> {t("menu.openSftp")}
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
