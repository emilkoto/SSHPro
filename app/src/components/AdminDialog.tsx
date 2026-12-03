import { Fragment, useCallback, useEffect, useState, type MouseEvent } from "react";
import { backend, errorMessage, type AccountState, type AdminUser, type Id, type Team } from "../ipc";
import { ROLE_LABEL, formatDate, sameEmail } from "../account";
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

const CHANGE_TEXT: Record<Change, { title: string; confirm: string; busy: string; danger: boolean; body: string }> = {
  disable: {
    title: "Desactivar usuario",
    confirm: "Desactivar",
    busy: "Desactivando…",
    danger: true,
    body: "no podrá iniciar sesión ni sincronizar hasta que lo reactives. Sus datos y sus teams se conservan.",
  },
  enable: {
    title: "Reactivar usuario",
    confirm: "Reactivar",
    busy: "Reactivando…",
    danger: false,
    body: "podrá volver a iniciar sesión y sincronizar con su contraseña de siempre.",
  },
  "grant-admin": {
    title: "Hacer administrador",
    confirm: "Hacer administrador",
    busy: "Guardando…",
    danger: true,
    body: "podrá crear, desactivar y restablecer usuarios de este servidor, y nombrar a otros administradores.",
  },
  "revoke-admin": {
    title: "Quitar administrador",
    confirm: "Quitar administrador",
    busy: "Guardando…",
    danger: false,
    body: "dejará de poder gestionar los usuarios de este servidor. Sus teams y sus datos no cambian.",
  },
};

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
      title="Administración del servidor"
      icon={<IconSettings size={20} />}
      onClose={onClose}
      width={900}
      footer={
        <button type="button" className="btn" onClick={onClose}>
          Cerrar
        </button>
      }
    >
      <div className="account admin">
        <div className="admin__bar">
          <div className="segmented admin__tabs" role="tablist" aria-label="Administración">
            {(
              [
                ["users", "Usuarios"],
                ["teams", "Teams"],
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
              <IconPlus /> Nuevo usuario
            </button>
          ) : (
            <button type="button" className="btn btn--primary" onClick={onNewTeam}>
              <IconPlus /> Nuevo team
            </button>
          )}
        </div>

        {tab === "users" ? (
          loadError ? (
            <div className="alert alert--danger members__error" role="alert">
              <span>No se pudieron cargar los usuarios: {loadError}</span>
              <button type="button" className="btn btn--sm" onClick={() => void load()}>
                Reintentar
              </button>
            </div>
          ) : users === null ? (
            <p className="muted">Cargando usuarios…</p>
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
          ? { label: "Reactivar", onSelect: () => onChange(user, "enable") }
          : { label: "Desactivar…", onSelect: () => onChange(user, "disable") },
        user.is_server_admin
          ? { label: "Quitar administrador…", onSelect: () => onChange(user, "revoke-admin") }
          : { label: "Hacer administrador…", onSelect: () => onChange(user, "grant-admin") },
        { kind: "separator" },
        { label: "Restablecer contraseña…", danger: true, onSelect: () => onReset(user) },
      ],
    });
  };

  return (
    <div className="admin__scroll">
      <table className="admin-table">
        <thead>
          <tr>
            <th aria-label="Detalles" />
            <th>Usuario</th>
            <th>Estado</th>
            <th>Teams</th>
            <th>Alta</th>
            <th aria-label="Acciones" />
          </tr>
        </thead>
        <tbody>
          {users.map((user) => {
            const self = sameEmail(user.email, ownEmail);
            const expanded = open.has(user.user_id);
            const known = teams.filter((t) => user.team_ids.includes(t.id));
            const others = user.team_ids.length - known.length;
            return (
              <Fragment key={user.user_id}>
                <tr className={user.disabled ? "is-disabled" : undefined}>
                  <td>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-expanded={expanded}
                      aria-label={`Detalles de ${user.email}`}
                      title="Huella de su clave"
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
                    {self && <span className="muted"> (tú)</span>}{" "}
                    {user.is_server_admin && <span className="tag tag--accent">administrador</span>}
                  </td>
                  <td>
                    <span className="admin-table__chips">
                      {user.disabled ? (
                        <span className="tag tag--danger">desactivado</span>
                      ) : (
                        !user.must_change_password && <span className="tag tag--ok">activo</span>
                      )}
                      {user.must_change_password && (
                        <span className="tag tag--warn" title="Aún no ha entrado con su contraseña temporal">
                          pendiente de primer acceso
                        </span>
                      )}
                    </span>
                  </td>
                  <td>
                    <span className="admin-table__chips">
                      {known.map((t) => (
                        <span key={t.id} className="tag">
                          {t.name}
                        </span>
                      ))}
                      {others > 0 && (
                        <span
                          className="tag tag--other"
                          title="Teams a los que pertenece y que tú no ves"
                        >
                          {others === 1 ? "otro team" : `otros teams · ${others}`}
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
                      aria-label={`Acciones para ${user.email}`}
                      title={self ? "No puedes aplicar estas acciones a tu propia cuenta" : "Acciones"}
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
                      <span className="muted">Huella de su clave: </span>
                      <span className="mono fingerprint">{user.key_fingerprint || "—"}</span>
                      <span className="muted field__hint admin-table__hint">
                        Debe coincidir con la que esa persona ve en su diálogo de cuenta. Cambia
                        cuando elige contraseña o se le restablece.
                      </span>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      {users.length === 0 && <p className="muted">Todavía no hay usuarios.</p>}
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
      title={text.title}
      onClose={() => {
        if (!busy) onCancel();
      }}
      width={440}
      footer={
        <>
          <button type="button" className="btn" onClick={onCancel} disabled={busy} data-autofocus>
            Cancelar
          </button>
          <button
            type="button"
            className={`btn ${text.danger ? "btn--danger" : "btn--primary"}`}
            disabled={busy}
            onClick={() => void run()}
          >
            {busy ? text.busy : text.confirm}
          </button>
        </>
      }
    >
      <div className="account">
        <p className="modal__text">
          <strong>{user.email}</strong> {text.body}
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
    return (
      <p className="muted">
        Todavía no perteneces a ningún team compartido. Crea uno para repartir hosts y claves
        entre varias personas.
      </p>
    );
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
                  Tu rol: {ROLE_LABEL[team.role]} ·{" "}
                  {count === undefined ? (
                    "contando miembros…"
                  ) : typeof count === "number" ? (
                    `${count} ${count === 1 ? "miembro" : "miembros"}`
                  ) : (
                    <span className="form-error" title={count.error}>
                      no se pudieron contar los miembros
                    </span>
                  )}
                </div>
              </div>
              <button type="button" className="btn btn--sm" onClick={() => onManageTeam(team.id)}>
                {team.role === "admin" ? "Gestionar…" : "Ver miembros…"}
              </button>
            </li>
          );
        })}
      </ul>
      <p className="muted field__hint">
        Solo aparecen los teams compartidos a los que perteneces.
      </p>
    </>
  );
}
