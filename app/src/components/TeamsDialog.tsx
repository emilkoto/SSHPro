import { useState, type FormEvent, type ReactNode } from "react";
import { backend, errorMessage, type Team } from "../ipc";
import { teamSubtitle } from "../account";
import { IconUsers } from "../icons";
import { Modal } from "./Modal";
import { TeamMembers } from "./TeamMembers";

type CommonProps = {
  signedIn: boolean;
  onOpenAccount: () => void;
  onClose: () => void;
};

/** Sin sesión no hay teams compartidos: se explica y se enlaza al diálogo de cuenta. */
function NeedsAccount({ children, onOpenAccount }: { children: ReactNode; onOpenAccount: () => void }) {
  return (
    <div className="alert teams__needs-account">
      <p>{children}</p>
      <button type="button" className="btn btn--sm btn--primary" onClick={onOpenAccount} data-autofocus>
        Abrir cuenta…
      </button>
    </div>
  );
}

type CreateProps = CommonProps & { onCreated: (team: Team) => void };

export function TeamCreateDialog({ signedIn, onOpenAccount, onCreated, onClose }: CreateProps) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    if (!name.trim()) {
      setError("El nombre es obligatorio.");
      return;
    }
    setSaving(true);
    try {
      onCreated(await backend.teamCreate(name.trim()));
    } catch (err) {
      setError(errorMessage(err));
      setSaving(false);
    }
  };

  return (
    <Modal
      title="Nuevo team"
      icon={<IconUsers size={20} />}
      onClose={onClose}
      width={420}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {signedIn ? "Cancelar" : "Cerrar"}
          </button>
          {signedIn && (
            <button type="submit" form="team-form" className="btn btn--primary" disabled={saving}>
              {saving ? "Creando…" : "Crear team"}
            </button>
          )}
        </>
      }
    >
      {signedIn ? (
        <form id="team-form" className="form" onSubmit={submit} noValidate>
          <p className="modal__text">
            Un team comparte sus hosts, categorías y claves con los miembros que añadas.
          </p>
          <label className="field">
            <span className="field__label">Nombre</span>
            <input
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setError(null);
              }}
              aria-invalid={Boolean(error)}
              placeholder="Infraestructura"
              autoComplete="off"
              disabled={saving}
            />
            {error && (
              <span className="form-error" role="alert">
                {error}
              </span>
            )}
          </label>
        </form>
      ) : (
        <NeedsAccount onOpenAccount={onOpenAccount}>
          Para crear un team hace falta una cuenta: los teams viven en el servidor y se comparten
          con otras personas. Ahora mismo todo se guarda solo en este equipo.
        </NeedsAccount>
      )}
    </Modal>
  );
}

type ManageProps = CommonProps & {
  team: Team;
  ownEmail: string | null;
  onRenamed: (team: Team) => void;
};

export function TeamManageDialog({ team, signedIn, ownEmail, onOpenAccount, onRenamed, onClose }: ManageProps) {
  const [name, setName] = useState(team.name);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const canRename = signedIn && !team.personal && team.role === "admin";

  const rename = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const next = name.trim();
    if (!next) {
      setError("El nombre es obligatorio.");
      return;
    }
    if (next === team.name) return;
    setSaving(true);
    setError(null);
    try {
      onRenamed(await backend.teamRename(team.id, next));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title={`Team ${team.name}`}
      icon={<IconUsers size={20} />}
      onClose={onClose}
      width={600}
      footer={
        <button type="button" className="btn" onClick={onClose}>
          Cerrar
        </button>
      }
    >
      <div className="account">
        <p className="modal__text">
          {team.personal
            ? "Tu team personal: solo tú ves lo que guardas en él. No se puede renombrar ni compartir."
            : `Tu rol en este team: ${teamSubtitle(team)}.`}
          {team.role === "readonly" && " Puedes conectarte a sus hosts, pero no modificarlos."}
        </p>

        {canRename && (
          <form className="form" onSubmit={rename} noValidate>
            <label className="field">
              <span className="field__label">Nombre</span>
              <span className="account__inline">
                <input
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setError(null);
                  }}
                  aria-invalid={Boolean(error)}
                  autoComplete="off"
                  disabled={saving}
                />
                <button
                  type="submit"
                  className="btn"
                  disabled={saving || !name.trim() || name.trim() === team.name}
                >
                  {saving ? "Guardando…" : "Renombrar"}
                </button>
              </span>
              {error && (
                <span className="form-error" role="alert">
                  {error}
                </span>
              )}
            </label>
          </form>
        )}

        {signedIn ? (
          <TeamMembers team={team} ownEmail={ownEmail} />
        ) : (
          <NeedsAccount onOpenAccount={onOpenAccount}>
            Sin cuenta, este team vive solo en este equipo. Inicia sesión para sincronizarlo y
            para crear teams compartidos.
          </NeedsAccount>
        )}
      </div>
    </Modal>
  );
}
