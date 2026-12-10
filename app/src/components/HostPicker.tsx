import { useEffect, useMemo, useRef, useState } from "react";
import type { Host, Vault } from "../ipc";
import { hostMatches, hostPlace, sortHosts, type HostSort } from "../hostSort";
import { t, useLanguage } from "../i18n";
import { IconHost, IconSearch } from "../icons";
import { Modal } from "./Modal";

type Props = {
  /** La bóveda entera: se ofrecen los hosts de todos los teams. */
  vault: Vault;
  /** El mismo orden que la vista «Hosts». */
  sort: HostSort;
  onPick: (host: Host) => void;
  onClose: () => void;
};

/** Selector de host para una pestaña nueva: buscador + lista navegable con el teclado. */
export function HostPicker({ vault, sort, onPick, onClose }: Props) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  const language = useLanguage(); // el orden alfabético depende del idioma
  const ordered = useMemo(() => sortHosts(vault.hosts, sort), [vault.hosts, sort, language]);
  const hosts = useMemo(() => ordered.filter((h) => hostMatches(h, query)), [ordered, query]);
  const active = Math.min(index, hosts.length - 1);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [active, query]);

  const move = (delta: number) => {
    if (hosts.length === 0) return;
    setIndex((active + delta + hosts.length) % hosts.length);
  };

  return (
    <Modal title={t("app.newTab")} onClose={onClose} width={560} className="picker">
      <label className="search picker__search">
        <IconSearch />
        <input
          type="search"
          placeholder={t("picker.placeholder")}
          aria-label={t("picker.search")}
          role="combobox"
          aria-expanded="true"
          aria-controls="host-picker-list"
          aria-activedescendant={hosts[active] ? `host-picker-${hosts[active].id}` : undefined}
          value={query}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          data-autofocus
          onChange={(e) => {
            setQuery(e.target.value);
            setIndex(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              move(1);
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              move(-1);
            } else if (e.key === "Home" && hosts.length > 0 && !query) {
              e.preventDefault();
              setIndex(0);
            } else if (e.key === "Enter") {
              e.preventDefault();
              const host = hosts[active];
              if (host) onPick(host);
            }
          }}
        />
      </label>
      {hosts.length === 0 ? (
        <p className="picker__empty">
          {vault.hosts.length === 0 ? t("sidebar.noHosts") : t("sidebar.noMatch")}
        </p>
      ) : (
        <ul ref={listRef} id="host-picker-list" className="picker__list" role="listbox" aria-label={t("common.hosts")}>
          {hosts.map((host, i) => {
            const first = host.endpoints[0];
            return (
              <li
                key={host.id}
                id={`host-picker-${host.id}`}
                role="option"
                aria-selected={i === active}
                className={`picker__item${i === active ? " is-active" : ""}`}
                onMouseMove={() => {
                  if (i !== active) setIndex(i);
                }}
                onClick={() => onPick(host)}
              >
                <span className="row__icon row__icon--host">
                  <IconHost />
                </span>
                <span className="picker__text">
                  <span className="picker__name">{host.name}</span>
                  <span className="row__sub">
                    {host.username}@{first ? first.address : "—"}
                  </span>
                </span>
                <span className="picker__place muted">{hostPlace(vault, host)}</span>
              </li>
            );
          })}
        </ul>
      )}
      <p className="picker__help muted">{t("picker.help")}</p>
    </Modal>
  );
}
