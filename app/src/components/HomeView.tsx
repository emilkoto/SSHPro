import { useState, type MouseEvent } from "react";
import type { Host, Id, Vault } from "../ipc";
import { IconHost, IconMore, IconPlug, IconPlus, IconSftp } from "../icons";
import { ContextMenu, type MenuState } from "./ContextMenu";
import { endpointText, hostMenuItems, type HostActions } from "./hostMenu";

type Props = HostActions & {
  vault: Vault;
  hidden: boolean;
  /** Nombre del team mostrado; null si solo hay uno. */
  teamName: string | null;
  /** undefined en un team de solo lectura. */
  onNewHost?: (categoryId: Id | null) => void;
};

export function HomeView(props: Props) {
  const { vault, hidden, onOpenHost, onNewHost } = props;
  const [menu, setMenu] = useState<MenuState | null>(null);
  const categoryName = new Map(vault.categories.map((c) => [c.id, c.name]));
  const hosts = [...vault.hosts].sort((a, b) => a.name.localeCompare(b.name, "es"));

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
            Hosts
            {props.teamName && <span className="home__team"> · {props.teamName}</span>}
          </h1>
          <p className="muted">
            {hosts.length === 0
              ? onNewHost
                ? "Añade tu primer servidor para empezar."
                : "Este team es de solo lectura y todavía no tiene hosts."
              : "Doble clic en un host para abrir un terminal. Cada host puede tener varios endpoints; se prueba por orden de prioridad."}
          </p>
        </div>
        {onNewHost && (
          <button className="btn btn--primary" onClick={() => onNewHost(null)}>
            <IconPlus /> Nuevo host
          </button>
        )}
      </header>

      {hosts.length === 0 ? (
        <div className="home__empty">
          <IconHost size={40} />
          <p>No hay ningún host guardado.</p>
        </div>
      ) : (
        <div className="cards">
          {hosts.map((host) => (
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
                    {host.username} ·{" "}
                    {host.category_id !== null
                      ? (categoryName.get(host.category_id) ?? "Sin categoría")
                      : "Sin categoría"}
                  </span>
                </div>
                <button
                  className="icon-btn"
                  aria-label={`Acciones de ${host.name}`}
                  title="Acciones"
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
                      title={`Conectar por ${endpointText(e)}`}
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
                  {host.tags.map((t) => (
                    <span key={t} className="tag">
                      {t}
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
                  <IconPlug /> Conectar
                </button>
                <button
                  className="btn btn--sm"
                  title="Abrir el explorador de archivos (SFTP)"
                  onClick={() => props.onOpenSftp(host, null)}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  <IconSftp /> Abrir SFTP
                </button>
              </footer>
            </article>
          ))}
        </div>
      )}
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
    </section>
  );
}
