import { useState, type FormEvent } from "react";
import { backend, errorMessage, type Invite } from "../ipc";
import { formatDate, validEmail } from "../account";
import { CopyField } from "./CopyField";

/** Solo para el administrador del servidor: crea una invitación y la muestra una vez. */
export function InviteForm() {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [invite, setInvite] = useState<(Invite & { email: string }) | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const address = email.trim();
    if (!validEmail(address)) {
      setError("Escribe un correo válido.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      setInvite({ ...(await backend.inviteCreate(address)), email: address });
      setEmail("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="account__section">
      <h3>Invitar usuario</h3>
      {invite ? (
        <div className="invite">
          <p className="modal__text">
            Código de invitación para <strong>{invite.email}</strong>. Solo se muestra esta vez:
            envíaselo por un canal seguro. Caduca el {formatDate(invite.expires_at, true)}.
          </p>
          <CopyField value={invite.token} label="Código de invitación" />
          <button type="button" className="btn btn--sm" onClick={() => setInvite(null)}>
            Hecho
          </button>
        </div>
      ) : (
        <form className="form account__inline" onSubmit={submit} noValidate>
          <input
            type="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              setError(null);
            }}
            placeholder="persona@ejemplo.net"
            aria-label="Correo de la persona invitada"
            aria-invalid={Boolean(error)}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
          />
          <button type="submit" className="btn" disabled={busy || !email.trim()}>
            {busy ? "Creando…" : "Crear invitación"}
          </button>
        </form>
      )}
      {error && (
        <span className="form-error" role="alert">
          {error}
        </span>
      )}
    </section>
  );
}
