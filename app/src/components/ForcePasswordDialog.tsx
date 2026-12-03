import { useState, type FormEvent } from "react";
import { backend, errorMessage } from "../ipc";
import { MIN_PASSWORD } from "../account";
import { IconKey } from "../icons";
import { Modal } from "./Modal";
import { RecoveryKeyStep } from "./RecoveryKeyStep";

type Props = {
  email: string | null;
  /** Vuelve a pedir cuenta, estado de sincronización y bóveda. */
  onRefresh: () => Promise<void> | void;
  /** Contraseña elegida y clave de recuperación guardada, o sesión cerrada. */
  onDone: () => void;
};

type Errors = { current?: string; next?: string; repeat?: string };

/**
 * Primer acceso con contraseña temporal: bloquea la app hasta elegir una propia
 * (o cerrar sesión). No se cierra con Escape ni con clic fuera.
 */
export function ForcePasswordDialog({ email, onRefresh, onDone }: Props) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"save" | "logout" | null>(null);
  // Solo vive aquí mientras se muestra; se borra al continuar.
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);

  const clear = () => {
    setCurrent("");
    setNext("");
    setRepeat("");
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const found: Errors = {};
    if (!current) found.current = "Escribe la contraseña temporal que te dio el administrador.";
    if (next.length < MIN_PASSWORD) {
      found.next = `La contraseña debe tener al menos ${MIN_PASSWORD} caracteres.`;
    } else if (next === current) {
      found.next = "Debe ser distinta de la contraseña temporal.";
    }
    if (!found.next && repeat !== next) found.repeat = "Las contraseñas no coinciden.";
    setErrors(found);
    if (Object.keys(found).length > 0) return;

    // Las contraseñas salen del estado en cuanto se envían, salga bien o mal.
    const [oldSecret, newSecret] = [current, next];
    clear();
    setBusy("save");
    setServerError(null);
    try {
      const { recovery_key } = await backend.accountSetPassword(oldSecret, newSecret);
      setRecoveryKey(recovery_key);
      void onRefresh();
    } catch (err) {
      setServerError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const logout = async () => {
    if (busy) return;
    clear();
    setBusy("logout");
    setServerError(null);
    try {
      await backend.accountLogout(true);
      await onRefresh();
      onDone();
    } catch (err) {
      setServerError(errorMessage(err));
      setBusy(null);
    }
  };

  if (recoveryKey !== null) {
    return (
      <RecoveryKeyStep
        recoveryKey={recoveryKey}
        intro="Tu contraseña está cambiada."
        onDone={() => {
          setRecoveryKey(null);
          onDone();
        }}
      />
    );
  }

  return (
    <Modal
      title="Elige tu contraseña"
      icon={<IconKey size={20} />}
      onClose={() => {}}
      width={480}
      footer={
        <>
          <button
            type="button"
            className="btn btn--danger-outline account__logout"
            disabled={busy !== null}
            onClick={() => void logout()}
          >
            {busy === "logout" ? "Cerrando sesión…" : "Cerrar sesión"}
          </button>
          <button
            type="submit"
            form="force-password-form"
            className="btn btn--primary"
            disabled={busy !== null}
          >
            {busy === "save" ? "Cambiando contraseña…" : "Cambiar contraseña"}
          </button>
        </>
      }
    >
      <form id="force-password-form" className="form" onSubmit={submit} noValidate>
        <p className="modal__text">
          El administrador creó tu cuenta{email ? <> (<strong>{email}</strong>)</> : null} con
          una contraseña temporal. Antes de seguir tienes que elegir una que solo conozcas tú:
          tus datos se cifran con ella.
        </p>
        <label className="field">
          <span className="field__label">Contraseña temporal</span>
          <input
            type="password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
            aria-invalid={Boolean(errors.current)}
            autoComplete="current-password"
            disabled={busy !== null}
            data-autofocus
          />
          {errors.current && <span className="form-error">{errors.current}</span>}
        </label>
        <label className="field">
          <span className="field__label">
            Contraseña nueva <span className="muted">— mínimo {MIN_PASSWORD} caracteres</span>
          </span>
          <input
            type="password"
            value={next}
            onChange={(e) => setNext(e.target.value)}
            aria-invalid={Boolean(errors.next)}
            autoComplete="new-password"
            disabled={busy !== null}
          />
          {errors.next && <span className="form-error">{errors.next}</span>}
        </label>
        <label className="field">
          <span className="field__label">Repetir contraseña nueva</span>
          <input
            type="password"
            value={repeat}
            onChange={(e) => setRepeat(e.target.value)}
            aria-invalid={Boolean(errors.repeat)}
            autoComplete="new-password"
            disabled={busy !== null}
          />
          {errors.repeat && <span className="form-error">{errors.repeat}</span>}
        </label>
        {serverError && (
          <p className="form-error" role="alert">
            {serverError}
          </p>
        )}
        <p className="muted field__hint">
          Hasta que la cambies no se sincroniza nada. Si no eres tú quien debe usar esta cuenta,
          cierra la sesión.
        </p>
      </form>
    </Modal>
  );
}
