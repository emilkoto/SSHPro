import { Fragment, useCallback, useEffect, useState, type MouseEvent } from "react";
import { backend, errorMessage, type AccountState, type AdminUser, type Id, type Team } from "../ipc";
import { formatDate, roleLabel, sameEmail } from "../account";
import { t, tRich } from "../i18n";
import { IconChevron, IconMore, IconPlus, IconSettings, IconUsers } from "../icons";
import {
  HandoverDialog,
  UserCreateDialog,
  UserResetDialog,
  type Handover,
} from "./AdminUserForms";
import { ContextMenu, type MenuState } from "./ContextMenu";
import { Modal } from "./Modal";

export type AdminTab = "users" | "teams";

type Props = {
  account: AccountState;
  /** Todos los teams de la bóveda (para nombres y para saber cuáles administra). */
  teams: Team[];
  initialTab?: AdminTab;
  onNewTeam: () => void;
  onManageTeam: (teamId: Id) => void;
  onClose: () => void;
};

type Change = "disable" | "enable" | "grant-admin" | "revoke-admin";

type View =
  | { kind: "list" }
  | { kind: "create" }
  | { kind: "reset"; user: AdminUser }
  | { kind: "handover"; handover: Handover }
  | { kind: "change"; user: AdminUser; change: Change };

// Claves de los textos de cada cambio; `body` lleva el correo del usuario como `{email}`.
const CHANGE_TEXT = {
  disable: {
    title: "admin.disable.title",
    confirm: "admin.disable.confirm",
    busy: "admin.disable.busy",
    danger: true,
    body: "admin.disable.body",
  },
  enable: {
    title: "admin.enable.title",
    confirm: "admin.enable.confirm",
    busy: "admin.enable.busy",
    danger: false,
    body: "admin.enable.body",
  },
  "grant-admin": {
    title: "admin.grantAdmin.title",
    confirm: "admin.grantAdmin.confirm",
    busy: "common.saving",
    danger: true,
    body: "admin.grantAdmin.body",
  },
  "revoke-admin": {
    title: "admin.revokeAdmin.title",
    confirm: "admin.revokeAdmin.confirm",
    busy: "common.saving",
    danger: false,
    body: "admin.revokeAdmin.body",
  },
} as const satisfies Record<Change, object>;

/** Panel del administrador del servidor: usuarios y teams. */
export function AdminDialog({ account, teams, initialTab = "users", onNewTeam, onManageTeam, onClose }: Props) {
  const [tab, setTab] = useState<AdminTab>(initialTab);
  const [view, setView] = useState<View>({ kind: "list" });
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const shared = teams.filter((t) => !t.personal);
  const adminTeams = shared.filter((t) => t.role === "admin");

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setUsers(await backend.adminUsers());
    } catch (e) {
      setLoadError(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const upsert = (user: AdminUser) =>
    setUsers((list) =>
      list === null
        ? list
        : list.some((u) => u.user_id === user.user_id)
          ? list.map((u) => (u.user_id === user.user_id ? user : u))
          : [...list, user],
    );

  if (view.kind === "create") {
    return (
      <UserCreateDialog
        adminTeams={adminTeams}
        onCreated={(user, handover) => {
          upsert(user);
          setView({ kind: "handover", handover });
        }}
        onCancel={() => setView({ kind: "list" })}
      />
    );
  }
  if (view.kind === "reset") {
    return (
      <UserResetDialog
        user={view.user}
        adminTeams={adminTeams}
        onReset={(user, handover) => {
          upsert(user);
          setView({ kind: "handover", handover });
        }}
        onCancel={() => setView({ kind: "list" })}
      />
    );
  }
  if (view.kind === "handover") {
    // La contraseña temporal desaparece del estado al pulsar «Hecho».
    return <HandoverDialog handover={view.handover} onDone={() => setView({ kind: "list" })} />;
  }
  if (view.kind === "change") {
    return (
      <ChangeDialog
        user={view.user}
        change={view.change}
        onChanged={(user) => {
          upsert(user);
          setView({ kind: "list" });
        }}
        onCancel={() => setView({ kind: "list" })}
      />
    );
  }

  return (
    <Modal
      title={t("admin.title")}
      icon={<IconSettings size={20} />}
      onClose={onClose}
      width={900}
      footer={
        <button type="button" className="btn" onClick={onClose}>
          {t("common.close")}
        </button>
      }
    >
      <div className="account admin">
        <div className="admin__bar">
          <div className="segmented admin__tabs" role="tablist" aria-label={t("admin.tabsLabel")}>
            {(
              [
                ["users", t("admin.users")],
                ["teams", t("common.teams")],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={tab === value}
                className={tab === value ? "is-active" : ""}
                onClick={() => setTab(value)}
              >
                {label}
              </button>
            ))}
          </div>
          {tab === "users" ? (
            <button type="button" className="btn btn--primary" onClick={() => setView({ kind: "create" })}>
              <IconPlus /> {t("admin.newUser")}
            </button>
          ) : (
            <button type="button" className="btn btn--primary" onClick={onNewTeam}>
              <IconPlus /> {t("teams.new")}
            </button>
          )}
        </div>

        {tab === "users" ? (
          loadError ? (
            <div className="alert alert--danger members__error" role="alert">
              <span>{t("admin.usersLoadError", { error: loadError })}</span>
              <button type="button" className="btn btn--sm" onClick={() => void load()}>
                {t("common.retry")}
              </button>
            </div>
          ) : users === null ? (
            <p className="muted">{t("admin.usersLoading")}</p>
          ) : (
            <UsersTable
              users={users}
              ownEmail={account.email}
              teams={shared}
              onChange={(user, change) => setView({ kind: "change", user, change })}
              onReset={(user) => setView({ kind: "reset", user })}
            />
          )
        ) : (
          <TeamsList teams={shared} onManageTeam={onManageTeam} />
        )}
      </div>
    </Modal>
  );
}

type TableProps = {
  users: AdminUser[];
  ownEmail: string | null;
  teams: Team[];
  onChange: (user: AdminUser, change: Change) => void;
  onReset: (user: AdminUser) => void;
};

function UsersTable({ users, ownEmail, teams, onChange, onReset }: TableProps) {
  const [open, setOpen] = useState<Set<Id>>(new Set());
  const [menu, setMenu] = useState<MenuState | null>(null);

  const toggle = (id: Id) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const openMenu = (e: MouseEvent, user: AdminUser) => {
    const r = e.currentTarget.getBoundingClientRect();
    setMenu({
      x: r.right - 220,
      y: r.bottom + 4,
      items: [
        { kind: "heading", label: user.email },
        user.disabled
          ? { label: t("admin.enable.confirm"), onSelect: () => onChange(user, "enable") }
          : { label: t("admin.menu.disable"), onSelect: () => onChange(user, "disable") },
        user.is_server_admin
          ? { label: t("admin.menu.revokeAdmin"), onSelect: () => onChange(user, "revoke-admin") }
          : { label: t("admin.menu.grantAdmin"), onSelect: () => onChange(user, "grant-admin") },
        { kind: "separator" },
        { label: t("admin.menu.reset"), danger: true, onSelect: () => onReset(user) },
      ],
    });
  };

  return (
    <div className="admin__scroll">
      <table className="admin-table">
        <thead>
          <tr>
            <th aria-label={t("admin.col.details")} />
            <th>{t("admin.col.user")}</th>
            <th>{t("admin.col.status")}</th>
            <th>{t("common.teams")}</th>
            <th>{t("admin.col.created")}</th>
            <th aria-label={t("common.actions")} />
          </tr>
        </thead>
        <tbody>
          {users.map((user) => {
            const self = sameEmail(user.email, ownEmail);
            const expanded = open.has(user.user_id);
            const known = teams.filter((team) => user.team_ids.includes(team.id));
            const others = user.team_ids.length - known.length;
            return (
              <Fragment key={user.user_id}>
                <tr className={user.disabled ? "is-disabled" : undefined}>
                  <td>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-expanded={expanded}
                      aria-label={t("admin.detailsOf", { email: user.email })}
                      title={t("admin.fingerprintTitle")}
                      onClick={() => toggle(user.user_id)}
                    >
                      <span className={`chevron${expanded ? " is-open" : ""}`}>
                        <IconChevron size={14} />
                      </span>
                    </button>
                  </td>
                  <td>
                    <span className="admin-table__email" title={user.key_fingerprint}>
                      {user.email}
                    </span>
                    {self && <span className="muted"> {t("members.you")}</span>}{" "}
                    {user.is_server_admin && <span className="tag tag--accent">{t("admin.tag.admin")}</span>}
                  </td>
                  <td>
                    <span className="admin-table__chips">
                      {user.disabled ? (
                        <span className="tag tag--danger">{t("admin.tag.disabled")}</span>
                      ) : (
                        !user.must_change_password && <span className="tag tag--ok">{t("admin.tag.active")}</span>
                      )}
                      {user.must_change_password && (
                        <span className="tag tag--warn" title={t("admin.tag.pendingTitle")}>
                          {t("admin.tag.pending")}
                        </span>
                      )}
                    </span>
                  </td>
                  <td>
                    <span className="admin-table__chips">
                      {known.map((team) => (
                        <span key={team.id} className="tag">
                          {team.name}
                        </span>
                      ))}
                      {others > 0 && (
                        <span
                          className="tag tag--other"
                          title={t("admin.otherTeamsTitle")}
                        >
                          {t("admin.otherTeams", { count: others })}
                        </span>
                      )}
                      {user.team_ids.length === 0 && <span className="muted">—</span>}
                    </span>
                  </td>
                  <td className="admin-table__date">{formatDate(user.created_at)}</td>
                  <td>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-haspopup="menu"
                      aria-label={t("admin.actionsFor", { email: user.email })}
                      title={self ? t("admin.selfActions") : t("common.actions")}
                      disabled={self}
                      onClick={(e) => openMenu(e, user)}
                    >
                      <IconMore />
                    </button>
                  </td>
                </tr>
                {expanded && (
                  <tr className="admin-table__details">
                    <td />
                    <td colSpan={5}>
                      <span className="muted">{t("admin.fingerprintLabel")} </span>
                      <span className="mono fingerprint">{user.key_fingerprint || "—"}</span>
                      <span className="muted field__hint admin-table__hint">
                        {t("admin.fingerprintHint")}
                      </span>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      {users.length === 0 && <p className="muted">{t("admin.noUsers")}</p>}
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
    </div>
  );
}

type ChangeProps = {
  user: AdminUser;
  change: Change;
  onChanged: (user: AdminUser) => void;
  onCancel: () => void;
};

function ChangeDialog({ user, change, onChanged, onCancel }: ChangeProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const text = CHANGE_TEXT[change];

  const run = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const disabled = change === "disable" ? true : change === "enable" ? false : null;
      const admin = change === "grant-admin" ? true : change === "revoke-admin" ? false : null;
      onChanged(await backend.adminUserUpdate(user.user_id, disabled, admin));
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t(text.title)}
      onClose={() => {
        if (!busy) onCancel();
      }}
      width={440}
      footer={
        <>
          <button type="button" className="btn" onClick={onCancel} disabled={busy} data-autofocus>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className={`btn ${text.danger ? "btn--danger" : "btn--primary"}`}
            disabled={busy}
            onClick={() => void run()}
          >
            {busy ? t(text.busy) : t(text.confirm)}
          </button>
        </>
      }
    >
      <div className="account">
        <p className="modal__text">
          {tRich(text.body, { email: <strong>{user.email}</strong> })}
        </p>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

/** Teams compartidos del administrador; el número de miembros se pide al mostrar la pestaña. */
function TeamsList({ teams, onManageTeam }: { teams: Team[]; onManageTeam: (teamId: Id) => void }) {
  const [counts, setCounts] = useState<Record<Id, number | { error: string }>>({});
  const ids = teams.map((t) => t.id).join(",");

  useEffect(() => {
    let alive = true;
    for (const id of ids ? ids.split(",") : []) {
      backend.teamMembers(id).then(
        (list) => alive && setCounts((prev) => ({ ...prev, [id]: list.length })),
        (e) => alive && setCounts((prev) => ({ ...prev, [id]: { error: errorMessage(e) } })),
      );
    }
    return () => {
      alive = false;
    };
  }, [ids]);

  if (teams.length === 0) {
    return <p className="muted">{t("admin.noSharedTeams")}</p>;
  }
  return (
    <>
      <ul className="keys">
        {teams.map((team) => {
          const count = counts[team.id];
          return (
            <li key={team.id} className="keys__item admin__team">
              <span className="team-switcher__icon">
                <IconUsers />
              </span>
              <div className="keys__main">
                <div className="keys__name">{team.name}</div>
                <div className="keys__meta">
                  {t("admin.yourRole", { role: roleLabel(team.role) })} ·{" "}
                  {count === undefined ? (
                    t("admin.countingMembers")
                  ) : typeof count === "number" ? (
                    t("admin.memberCount", { count })
                  ) : (
                    <span className="form-error" title={count.error}>
                      {t("admin.countError")}
                    </span>
                  )}
                </div>
              </div>
              <button type="button" className="btn btn--sm" onClick={() => onManageTeam(team.id)}>
                {team.role === "admin" ? t("admin.manage") : t("admin.viewMembers")}
              </button>
            </li>
          );
        })}
      </ul>
      <p className="muted field__hint">{t("admin.sharedOnly")}</p>
    </>
  );
}
