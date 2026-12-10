import { useCallback, useEffect, useState, type FormEvent } from "react";
import { backend, errorMessage, type Member, type Role, type Team } from "../ipc";
import { formatDate, roleLabel, sameEmail, validEmail } from "../account";
import { t, tRich } from "../i18n";
import { IconPlus } from "../icons";

const ROLES: Role[] = ["member", "readonly", "admin"];

/** Miembros de un team (requiere conexión); sus administradores añaden, cambian de rol y quitan. */
export function TeamMembers({ team, ownEmail }: { team: Team; ownEmail: string | null }) {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const canAdd = team.role === "admin" && !team.personal;
  /** Operación en curso sobre un miembro. */
  const [working, setWorking] = useState<{ id: string; kind: "role" | "remove" } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ id: string; message: string } | null>(null);

  const changeRole = async (m: Member, next: Role) => {
    if (working || next === m.role) return;
    setWorking({ id: m.user_id, kind: "role" });
    setRowError(null);
    try {
      const updated = await backend.teamSetRole(team.id, m.user_id, next);
      setMembers((list) => (list ?? []).map((x) => (x.user_id === updated.user_id ? updated : x)));
    } catch (e) {
      setRowError({ id: m.user_id, message: errorMessage(e) });
    } finally {
      setWorking(null);
    }
  };

  const remove = async (m: Member) => {
    if (working) return;
    setWorking({ id: m.user_id, kind: "remove" });
    setRowError(null);
    try {
      await backend.teamRemoveMember(team.id, m.user_id);
      setMembers((list) => (list ?? []).filter((x) => x.user_id !== m.user_id));
      setConfirming(null);
    } catch (e) {
      setRowError({ id: m.user_id, message: errorMessage(e) });
    } finally {
      setWorking(null);
    }
  };

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setMembers(await backend.teamMembers(team.id));
    } catch (e) {
      setLoadError(errorMessage(e));
    }
  }, [team.id]);

  useEffect(() => {
    setMembers(null);
    void load();
  }, [load]);

  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (adding) return;
    const address = email.trim();
    if (!validEmail(address)) {
      setAddError(t("account.invalidEmail"));
      return;
    }
    setAdding(true);
    setAddError(null);
    try {
      const added = await backend.teamAddMember(team.id, address, role);
      setMembers((list) => [...(list ?? []).filter((m) => m.user_id !== added.user_id), added]);
      setEmail("");
    } catch (err) {
      setAddError(errorMessage(err));
    } finally {
      setAdding(false);
    }
  };

  return (
    <section className="account__section">
      <h3>{t("members.heading")}</h3>
      {loadError ? (
        <div className="alert alert--danger members__error" role="alert">
          <span>{t("members.loadError", { error: loadError })}</span>
          <button type="button" className="btn btn--sm" onClick={() => void load()}>
            {t("common.retry")}
          </button>
        </div>
      ) : members === null ? (
        <p className="muted">{t("members.loading")}</p>
      ) : (
        <ul className="keys">
          {members.map((m) => {
            const self = sameEmail(m.email, ownEmail);
            const manage = canAdd && !self;
            const busy = working?.id === m.user_id ? working.kind : null;
            return (
              <li key={m.user_id} className="keys__item members__item">
                <div className="keys__main">
                  <div className="keys__name">
                    {m.email}
                    {self && <span className="muted"> {t("members.you")}</span>}
                  </div>
                  <div className="keys__meta mono" title={t("members.fingerprintTitle")}>
                    {m.key_fingerprint}
                  </div>
                </div>
                <div className="members__side">
                  {manage ? (
                    <span className="members__manage">
                      <select
                        className="select select--sm"
                        value={m.role}
                        disabled={working !== null}
                        aria-label={t("members.roleOf", { email: m.email })}
                        title={t("members.changeRole")}
                        onChange={(e) => void changeRole(m, e.target.value as Role)}
                      >
                        {ROLES.map((r) => (
                          <option key={r} value={r}>
                            {roleLabel(r)}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="btn btn--sm btn--danger-outline"
                        disabled={working !== null || confirming === m.user_id}
                        onClick={() => {
                          setRowError(null);
                          setConfirming(m.user_id);
                        }}
                      >
                        {t("members.removeFromTeam")}
                      </button>
                    </span>
                  ) : (
                    <span className={`tag${m.role === "admin" ? " tag--accent" : ""}`}>
                      {roleLabel(m.role)}
                    </span>
                  )}
                  <span className="muted members__date">
                    {busy === "role" ? t("members.changingRole") : t("members.since", { date: formatDate(m.added_at) })}
                  </span>
                </div>
                {confirming === m.user_id && (
                  <div className="keys__confirm members__confirm" role="alert">
                    {busy === "remove" ? (
                      <span role="status">{t("members.removingBusy", { email: m.email })}</span>
                    ) : (
                      <span>{tRich("members.removeConfirm", { email: <strong>{m.email}</strong> })}</span>
                    )}
                    <button
                      type="button"
                      className="btn btn--sm"
                      disabled={busy === "remove"}
                      onClick={() => setConfirming(null)}
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      type="button"
                      className="btn btn--sm btn--danger"
                      disabled={working !== null}
                      onClick={() => void remove(m)}
                    >
                      {busy === "remove" ? t("members.removing") : t("members.removeFromTeam")}
                    </button>
                  </div>
                )}
                {rowError?.id === m.user_id && (
                  <span className="form-error members__row-error" role="alert">
                    {rowError.message}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {members !== null && (
        <p className="muted field__hint">
          {t("members.fingerprintHint")}
        </p>
      )}

      {canAdd && (
        <form className="form members__add" onSubmit={add} noValidate>
          <input
            type="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              setAddError(null);
            }}
            placeholder={t("members.emailPlaceholder")}
            aria-label={t("members.newEmailLabel")}
            aria-invalid={Boolean(addError)}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
          />
          <select value={role} onChange={(e) => setRole(e.target.value as Role)} aria-label={t("members.role")}>
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {roleLabel(r)}
              </option>
            ))}
          </select>
          <button type="submit" className="btn" disabled={adding || !email.trim()}>
            <IconPlus /> {adding ? t("members.adding") : t("common.add")}
          </button>
        </form>
      )}
      {addError && (
        <span className="form-error" role="alert">
          {addError}
        </span>
      )}
      {!canAdd && !team.personal && (
        <p className="muted field__hint">
          {t("members.adminsOnly")}
        </p>
      )}
    </section>
  );
}
