import { useCallback, useEffect, useState, type FormEvent } from "react";
import { backend, errorMessage, type Member, type Role, type Team } from "../ipc";
import { ROLE_LABEL, formatDate, validEmail } from "../account";
import { IconPlus } from "../icons";

const ROLES: Role[] = ["member", "readonly", "admin"];

/** Miembros de un team (requiere conexión) y alta de miembros para sus administradores. */
export function TeamMembers({ team, ownEmail }: { team: Team; ownEmail: string | null }) {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const canAdd = team.role === "admin" && !team.personal;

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
      setAddError("Escribe un correo válido.");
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
      <h3>Miembros</h3>
      {loadError ? (
        <div className="alert alert--danger members__error" role="alert">
          <span>No se pudieron cargar los miembros: {loadError}</span>
          <button type="button" className="btn btn--sm" onClick={() => void load()}>
            Reintentar
          </button>
        </div>
      ) : members === null ? (
        <p className="muted">Cargando miembros…</p>
      ) : (
        <ul className="keys">
          {members.map((m) => (
            <li key={m.user_id} className="keys__item">
              <div className="keys__main">
                <div className="keys__name">
                  {m.email}
                  {m.email === ownEmail && <span className="muted"> (tú)</span>}
                </div>
                <div className="keys__meta mono" title="Huella de su clave pública">
                  {m.key_fingerprint}
                </div>
              </div>
              <div className="members__side">
                <span className={`tag${m.role === "admin" ? " tag--accent" : ""}`}>
                  {ROLE_LABEL[m.role]}
                </span>
                <span className="muted members__date">desde el {formatDate(m.added_at)}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
      {members !== null && (
        <p className="muted field__hint">
          Antes de fiarte de un miembro nuevo, compara su huella con la que él ve en su diálogo de
          cuenta.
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
            placeholder="persona@ejemplo.net"
            aria-label="Correo del nuevo miembro"
            aria-invalid={Boolean(addError)}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
          />
          <select value={role} onChange={(e) => setRole(e.target.value as Role)} aria-label="Rol">
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABEL[r]}
              </option>
            ))}
          </select>
          <button type="submit" className="btn" disabled={adding || !email.trim()}>
            <IconPlus /> {adding ? "Añadiendo…" : "Añadir"}
          </button>
        </form>
      )}
      {addError && (
        <span className="form-error" role="alert">
          {addError}
        </span>
      )}
      {!canAdd && !team.personal && (
        <p className="muted field__hint">Solo los administradores del team pueden añadir miembros.</p>
      )}
    </section>
  );
}
