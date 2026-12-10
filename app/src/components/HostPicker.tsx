// Buscador de hosts para abrir una pestaña nueva: se escribe, se elige con las
// flechas y se abre con Intro (terminal) o con el modificador (SFTP).
import { useEffect, useMemo, useRef, useState } from "react";
import type { Host, Vault } from "../ipc";
import { IconHost, IconSearch, IconSftp } from "../icons";
import { hostMatches } from "../hostSearch";
import { isMac } from "../shortcuts";

type Props = {
  /** Solo el contenido del team seleccionado. */
  vault: Vault;
  /** Dónde se abrirá, para decirlo: "a la derecha", "abajo" o nada. */
  hint: string | null;
  onPick: (host: Host, kind: "terminal" | "sftp") => void;
  onClose: () => void;
};

export function HostPicker({ vault, hint, onPick, onClose }: Props) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  const categoryName = useMemo(
    () => new Map(vault.categories.map((c) => [c.id, c.name])),
    [vault.categories],
  );
  const hosts = useMemo(() => {
    const q = query.trim().toLowerCase();
    return vault.hosts
      .filter((h) => q === "" || hostMatches(h, q))
      .sort((a, b) => a.name.localeCompare(b.name, "es"));
  }, [vault.hosts, query]);
  const at = Math.min(cursor, Math.max(0, hosts.length - 1));

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${at}"]`)?.scrollIntoView({ block: "nearest" });
  }, [at]);

  return (
    <div
      className="modal-backdrop modal-backdrop--window picker-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="picker" role="dialog" aria-label="Nueva pestaña: elegir un host">
        <label className="search picker__search">
          <IconSearch />
          <input
            type="search"
            autoFocus
            placeholder={hint ? `Abrir un host ${hint}…` : "Abrir un host en una pestaña nueva…"}
            aria-label="Buscar un host"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setCursor(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                setCursor(Math.min(at + 1, hosts.length - 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setCursor(Math.max(at - 1, 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                const host = hosts[at];
                if (host) onPick(host, (isMac ? e.metaKey : e.ctrlKey) ? "sftp" : "terminal");
              }
            }}
          />
        </label>
        <ul className="picker__list" ref={listRef} role="listbox" aria-label="Hosts">
          {hosts.map((host, i) => {
            const endpoint = host.endpoints[0];
            const category = host.category_id ? categoryName.get(host.category_id) : undefined;
            return (
              <li
                key={host.id}
                data-index={i}
                role="option"
                aria-selected={i === at}
                className={`picker__row${i === at ? " is-selected" : ""}`}
                onMouseMove={() => setCursor(i)}
                onClick={() => onPick(host, "terminal")}
              >
                <span className="row__icon row__icon--host">
                  <IconHost />
                </span>
                <span className="picker__text">
                  <span className="picker__name">{host.name}</span>
                  <span className="picker__sub">
                    {host.username}@{endpoint ? endpoint.address : "—"}
                    {category ? ` · ${category}` : ""}
                  </span>
                </span>
                <button
                  className="icon-btn picker__sftp"
                  title="Abrir SFTP"
                  aria-label={`Abrir SFTP de ${host.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onPick(host, "sftp");
                  }}
                >
                  <IconSftp size={14} />
                </button>
              </li>
            );
          })}
          {hosts.length === 0 && (
            <li className="picker__empty">
              {vault.hosts.length === 0 ? "Todavía no hay hosts." : "Ningún host coincide."}
            </li>
          )}
        </ul>
        <div className="picker__foot">
          <span>↑↓ elegir</span>
          <span>Intro: terminal</span>
          <span>{isMac ? "⌘" : "Ctrl+"}Intro: SFTP</span>
          <span>Esc: cerrar</span>
        </div>
      </div>
    </div>
  );
}
