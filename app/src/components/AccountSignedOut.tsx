import { useState, type FormEvent } from "react";
import { backend, errorMessage, type AccountState } from "../ipc";
import { MIN_PASSWORD, validEmail } from "../account";
import { IconUser } from "../icons";
import { Modal } from "./Modal";
import { ServerList } from "./ServerList";

type Props = {
  account: AccountState;
  onAccount: (account: AccountState) => void;
  /** Sesión iniciada en una cuenta existente. */
  onSignedIn: (account: AccountState) => void;
  /** Primer administrador recién creado: hay que mostrar la clave de recuperación una sola vez. */
  onRegistered: (recoveryKey: string) => void;
  onClose: () => void;
};

type Mode = "login" | "register";
type Errors = { email?: string; password?: string; repeat?: string; code?: string };

export function AccountSignedOut({ account, onAccount, onSignedIn, onRegistered, onClose }: Props) {
  const [mode, setMode] = useState<Mode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [code, setCode] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const register = mode === "register";
  const noServers = account.servers.length === 0;

  const switchMode = (next: Mode) => {
    setMode(next);
    setPassword("");
    setRepeat("");
    setErrors({});
    setServerError(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || noServers) return;
    const found: Errors = {};
    if (!validEmail(email)) found.email = "Escribe un correo válido.";
    if (password.length < MIN_PASSWORD) {
      found.password = `La contraseña debe tener al menos ${MIN_PASSWORD} caracteres.`;
    }
    if (register && !found.password && repeat !== password) {
      found.repeat = "Las contraseñas no coinciden.";
    }
    if (register && !code.trim()) found.code = "Escribe el código de arranque del servidor.";
    setErrors(found);
    if (Object.keys(found).length > 0) return;

    // La contraseña sale del estado en cuanto se envía, salga bien o mal.
    const secret = password;
    setPassword("");
    setRepeat("");
    setBusy(true);
    setServerError(null);
    try {
      if (register) {
        const { recovery_key } = await backend.accountRegister(email.trim(), secret, code.trim());
        setCode("");
        onRegistered(recovery_key);
      } else {
        onSignedIn(await backend.accountLogin(email.trim(), secret));
      }
    } catch (err) {
      setServerError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Cuenta"
      icon={<IconUser size={20} />}
      // Mientras se crea la cuenta no se puede cerrar: se perdería la clave de recuperación.
      onClose={() => {
        if (!busy) onClose();
      }}
      width={580}
      footer={
        <>
          {serverError && (
            <span className="form-error form-error--footer" role="alert">
              {serverError}
            </span>
          )}
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cerrar
          </button>
          <button
            type="submit"
            form="account-form"
            className="btn btn--primary"
            disabled={busy || noServers}
            title={noServers ? "Añade antes un servidor" : undefined}
          >
            {busy
              ? register
                ? "Creando administrador…"
                : "Iniciando sesión…"
              : register
                ? "Crear primer administrador"
                : "Iniciar sesión"}
          </button>
        </>
      }
    >
      <div className="account">
        <p className="modal__text">
          Sin cuenta, todo se queda en este equipo. Con una cuenta, tus hosts y claves se cifran y
          se sincronizan con tus otros equipos y con tus teams.
        </p>

        <ServerList servers={account.servers} disabled={busy} onChanged={onAccount} />

        <div className="segmented" role="tablist" aria-label="Cuenta">
          {(
            [
              ["login", "Iniciar sesión"],
              ["register", "Configurar servidor nuevo"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={mode === value}
              className={mode === value ? "is-active" : ""}
              disabled={busy}
              onClick={() => switchMode(value)}
            >
              {label}
            </button>
          ))}
        </div>

        <form id="account-form" className="form" onSubmit={submit} noValidate>
          {register ? (
            <p className="alert alert--warn">
              <strong>Solo para estrenar un servidor.</strong> Aquí se crea su primer
              administrador, con el código de arranque. Si tu servidor ya funciona, la cuenta te
              la da tu administrador: usa «Iniciar sesión».
            </p>
          ) : (
            <p className="muted field__hint">
              La cuenta te la da el administrador de tu servidor, con una contraseña temporal que
              cambiarás la primera vez que entres.
            </p>
          )}
          <label className="field">
            <span className="field__label">Correo</span>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              aria-invalid={Boolean(errors.email)}
              autoComplete="username"
              autoCapitalize="off"
              spellCheck={false}
              disabled={busy}
              data-autofocus
            />
            {errors.email && <span className="form-error">{errors.email}</span>}
          </label>
          <div className={register ? "form__grid" : "form"}>
            <label className="field">
              <span className="field__label">
                Contraseña{" "}
                {register && <span className="muted">— mínimo {MIN_PASSWORD} caracteres</span>}
              </span>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                aria-invalid={Boolean(errors.password)}
                autoComplete={register ? "new-password" : "current-password"}
                disabled={busy}
              />
              {errors.password && <span className="form-error">{errors.password}</span>}
            </label>
            {register && (
              <label className="field">
                <span className="field__label">Repetir contraseña</span>
                <input
                  type="password"
                  value={repeat}
                  onChange={(e) => setRepeat(e.target.value)}
                  aria-invalid={Boolean(errors.repeat)}
                  autoComplete="new-password"
                  disabled={busy}
                />
                {errors.repeat && <span className="form-error">{errors.repeat}</span>}
              </label>
            )}
          </div>
          {register && (
            <label className="field">
              <span className="field__label">
                Código de arranque del servidor{" "}
                <span className="muted">— lo muestra el servidor al instalarlo</span>
              </span>
              <input
                value={code}
                onChange={(e) => setCode(e.target.value)}
                aria-invalid={Boolean(errors.code)}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                className="mono"
                disabled={busy}
              />
              {errors.code && <span className="form-error">{errors.code}</span>}
            </label>
          )}
          <p className="muted field__hint">
            {register
              ? "Lo que tienes ahora en este equipo se sube tal cual a tu team personal."
              : "Lo que tienes ahora en este equipo pasa al team personal de la cuenta."}
          </p>
        </form>
      </div>
    </Modal>
  );
}
