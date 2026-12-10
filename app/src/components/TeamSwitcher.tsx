import { useState, type MouseEvent } from "react";
import type { Id, Team } from "../ipc";
import { teamSubtitle } from "../account";
import { t } from "../i18n";
import { IconCheck, IconPlus, IconSelector, IconUser, IconUsers } from "../icons";
import { ContextMenu, type MenuItem, type MenuState } from "./ContextMenu";

type Props = {
  teams: Team[];
  team: Team;
  onSelect: (id: Id) => void;
  onNewTeam: () => void;
  onManageTeam: () => void;
};

/** Selector de team de la barra lateral. Con un solo team se muestra compacto. */
export function TeamSwitcher({ teams, team, onSelect, onNewTeam, onManageTeam }: Props) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const compact = teams.length < 2;

  const open = (e: MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    const items: MenuItem[] = [
      { kind: "heading", label: t("common.teams") },
      ...teams.map(
        (other): MenuItem => ({
          label: `${other.name} · ${teamSubtitle(other)}`,
          icon: other.id === team.id ? <IconCheck /> : undefined,
          onSelect: () => onSelect(other.id),
        }),
      ),
      { kind: "separator" },
      { label: t("teamSwitcher.new"), icon: <IconPlus />, onSelect: onNewTeam },
      { label: t("teamSwitcher.manage"), icon: <IconUsers />, onSelect: onManageTeam },
    ];
    setMenu({ x: r.left, y: r.bottom + 4, items });
  };

  return (
    <>
      <button
        className={`team-switcher${compact ? " team-switcher--compact" : ""}`}
        aria-haspopup="menu"
        aria-label={t("teamSwitcher.aria", { name: team.name, role: teamSubtitle(team) })}
        title={t("teamSwitcher.title")}
        onClick={open}
      >
        <span className="team-switcher__icon">{team.personal ? <IconUser /> : <IconUsers />}</span>
        <span className="team-switcher__text">
          <span className="team-switcher__name">{team.name}</span>
          <span className="team-switcher__role">{teamSubtitle(team)}</span>
        </span>
        <IconSelector size={14} />
      </button>
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
    </>
  );
}
