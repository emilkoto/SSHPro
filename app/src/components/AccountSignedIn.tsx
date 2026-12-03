import { useEffect, useState } from "react";
import { backend, errorMessage, type AccountState, type SyncStatus } from "../ipc";
import { relativeTime } from "../account";
import { IconRefresh, IconSettings, IconUser } from "../icons";
import { Modal } from "./Modal";
import { SyncIndicator } from "./SyncIndicator";

type Props = {
  account: AccountState;
  sync: SyncStatus;
  /** La sesión se cerró: hay que volver a pedir cuenta y bóveda. */
  onSignedOut: () => Promise<void> | void;
  onOpenAdmin: () => void;
  onClose: () => void;
};

export function AccountSignedIn({ account, sync, onSignedOut, onOpenAdmin, onClose }: Props) {
  const [error, setError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  /** El cierre falló por cambios sin subir: mensaje del núcleo y cuántos son. */
  const [blocked, setBlocked] = useState<{ message: string; pending: number } | null>(null);
  const [, setTick] = useState(0);
  const [password, setPassword] = useState("");
  const [entering, setEntering] = useState(false);

  /** La sesión caducó: se vuelve a entrar con el mismo correo; los datos locales se conservan. */
  const reenter = async () => {
    if (entering || !account.email || !password) return;
    setEntering(true);
    setError(null);
    try {
      await backend.accountLogin(account.email, password);
      await onSignedOut();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPassword("");
      setEntering(false);
    }
  };

  // "hace 3 minutos" debe avanzar con el diálogo abierto.
  useEffect(() => {
    const t = window.setInterval(() => setTick((n) => n + 1), 20_000);
    return () => window.clearInterval(t);
  }, []);

  const syncNow = () => {
    setError(null);
    backend.syncNow().catch((e) => setError(errorMessage(e)));
  };

  const logout = async (force: boolean) => {
    if (leaving) return;
    setLeaving(true);
    setError(null);
    try {
      await backend.accountLogout(force);
      await onSignedOut();
    } catch (e) {
      const message = errorMessage(e);
      // El contrato no distingue el motivo: se ofrece forzar solo si hay cambios sin subir.
      const pending = force ? 0 : await backend.syncStatus().then((s) => s.pending, () => sync.pending);
      if (pending > 0) setBlocked({ message, pending });
      else setError(message);
      setLeaving(false);
    }
  };

  return (
    <Modal
      title="Cuenta"
      icon={<IconUser size={20} />}
      onClose={onClose}
      width={580}
      footer={
        <>
          {error && (
            <span className="form-error form-error--footer" role="alert">
              {error}
            </span>
          )}
          <button
            type="button"
            className="btn btn--danger-outline account__logout"
            disabled={leaving || blocked !== null}
            onClick={() => void logout(false)}
          >
            {leaving && !blocked ? "Cerrando sesión…" : "Cerrar sesión"}
          </button>
          <button type="button" className="btn" onClick={onClose} data-autofocus>
            Cerrar
          </button>
        </>
      }
    >
      <div className="account">
        {account.needs_login && (
          <form
            className="account__relogin"
            onSubmit={(e) => {
              e.preventDefault();
              void reenter();
            }}
          >
            <p className="form-error" role="alert">
              La sesión ha caducado. Escribe tu contraseña para volver a sincronizar; tus datos siguen en este equipo.
            </p>
            <label className="field">
              <span className="field__label">Contraseña</span>
              <input
                type="password"
                value={password}
                autoComplete="current-password"
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            <button type="submit" className="btn btn--primary" disabled={entering || !password}>
              {entering ? "Entrando…" : "Entrar de nuevo"}
            </button>
          </form>
        )}
        <dl className="facts account__facts">
          <dt>Correo</dt>
          <dd>
            {account.email}
            {account.is_server_admin && <span className="tag tag--accent">administrador del servidor</span>}
          </dd>
          <dt>Este equipo</dt>
          <dd>{account.device_name}</dd>
          <dt>Huella de tu clave</dt>
          <dd>
            <span className="mono fingerprint">{account.key_fingerprint ?? "—"}</span>
            <span className="muted field__hint account__hint">
              Tus compañeros de team ven esta misma huella junto a tu correo: comparadla por otro
              canal para comprobar que nadie se hace pasar por ti.
            </span>
          </dd>
          <dt>Servidor</dt>
          <dd className="mono fingerprint">{sync.server ?? "—"}</dd>
        </dl>

        <section className="account__section">
          <h3>Sincronización</h3>
          <div className="account__sync">
            <SyncIndicator status={sync} />
            <button
              type="button"
              className="btn btn--sm"
              disabled={sync.state === "syncing"}
              onClick={syncNow}
            >
              <IconRefresh /> Sincronizar ahora
            </button>
          </div>
          {sync.message && (
            <p className={sync.state === "error" ? "form-error" : "muted"} role="status">
              {sync.message}
            </p>
          )}
          <dl className="facts account__facts">
            <dt>Cambios pendientes</dt>
            <dd>{sync.pending === 0 ? "Ninguno" : `${sync.pending} sin subir`}</dd>
            <dt>Conflictos</dt>
            <dd>
              {sync.conflicts === 0
                ? "Ninguno"
                : `${sync.conflicts} ${sync.conflicts === 1 ? "versión local descartada" : "versiones locales descartadas"}`}
            </dd>
            <dt>Última sincronización</dt>
            <dd>{sync.last_sync === null ? "Todavía no" : relativeTime(sync.last_sync)}</dd>
          </dl>
        </section>

        {account.is_server_admin && (
          <section className="account__section">
            <h3>Administración del servidor</h3>
            <div className="account__sync">
              <span className="muted">
                Da de alta usuarios con una contraseña temporal y asígnalos a tus teams.
              </span>
              <button type="button" className="btn btn--sm" onClick={onOpenAdmin}>
                <IconSettings /> Usuarios y teams…
              </button>
            </div>
          </section>
        )}

        {blocked ? (
          <div className="alert alert--danger account__blocked" role="alert">
            <p>
              <strong>No se ha cerrado la sesión.</strong> {blocked.message}
            </p>
            <p>
              Si la cierras ahora,{" "}
              {blocked.pending === 1
                ? "el cambio sin sincronizar se perderá"
                : `los ${blocked.pending} cambios sin sincronizar se perderán`}{" "}
              para siempre: no hay copia en el servidor ni en ningún otro equipo.
            </p>
            <div className="account__blocked-actions">
              <button type="button" className="btn btn--sm" onClick={() => setBlocked(null)}>
                Cancelar
              </button>
              <button
                type="button"
                className="btn btn--sm btn--danger"
                disabled={leaving}
                onClick={() => void logout(true)}
              >
                {leaving ? "Cerrando sesión…" : "Cerrar sesión y perder los cambios"}
              </button>
            </div>
          </div>
        ) : (
          <p className="muted field__hint">
            Al cerrar sesión se borran de este equipo los datos de la cuenta; siguen en el servidor
            y vuelven al iniciar sesión.
          </p>
        )}
      </div>
    </Modal>
  );
}
