import { useEffect, useState } from "react";
import { backend, errorMessage, type AccountState, type SyncStatus } from "../ipc";
import { relativeTime } from "../account";
import { t } from "../i18n";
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
    const timer = window.setInterval(() => setTick((n) => n + 1), 20_000);
    return () => window.clearInterval(timer);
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
      title={t("common.account")}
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
            {leaving && !blocked ? t("common.signingOut") : t("common.signOut")}
          </button>
          <button type="button" className="btn" onClick={onClose} data-autofocus>
            {t("common.close")}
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
              {t("account.sessionExpired")}
            </p>
            <label className="field">
              <span className="field__label">{t("common.password")}</span>
              <input
                type="password"
                value={password}
                autoComplete="current-password"
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            <button type="submit" className="btn btn--primary" disabled={entering || !password}>
              {entering ? t("account.reentering") : t("account.reenter")}
            </button>
          </form>
        )}
        <dl className="facts account__facts">
          <dt>{t("common.email")}</dt>
          <dd>
            {account.email}
            {account.is_server_admin && <span className="tag tag--accent">{t("account.serverAdminTag")}</span>}
          </dd>
          <dt>{t("account.thisDevice")}</dt>
          <dd>{account.device_name}</dd>
          <dt>{t("account.yourFingerprint")}</dt>
          <dd>
            <span className="mono fingerprint">{account.key_fingerprint ?? "—"}</span>
            <span className="muted field__hint account__hint">
              {t("account.fingerprintHint")}
            </span>
          </dd>
          <dt>{t("common.server")}</dt>
          <dd className="mono fingerprint">{sync.server ?? "—"}</dd>
        </dl>

        <section className="account__section">
          <h3>{t("account.syncHeading")}</h3>
          <div className="account__sync">
            <SyncIndicator status={sync} />
            <button
              type="button"
              className="btn btn--sm"
              disabled={sync.state === "syncing"}
              onClick={syncNow}
            >
              <IconRefresh /> {t("account.syncNow")}
            </button>
          </div>
          {sync.message && (
            <p className={sync.state === "error" ? "form-error" : "muted"} role="status">
              {sync.message}
            </p>
          )}
          <dl className="facts account__facts">
            <dt>{t("account.pendingChanges")}</dt>
            <dd>{sync.pending === 0 ? t("common.none") : t("account.pendingCount", { count: sync.pending })}</dd>
            <dt>{t("account.conflicts")}</dt>
            <dd>
              {sync.conflicts === 0
                ? t("common.none")
                : t("account.conflictsDiscarded", { count: sync.conflicts })}
            </dd>
            <dt>{t("account.lastSync")}</dt>
            <dd>{sync.last_sync === null ? t("account.notYet") : relativeTime(sync.last_sync)}</dd>
          </dl>
        </section>

        {account.is_server_admin && (
          <section className="account__section">
            <h3>{t("admin.title")}</h3>
            <div className="account__sync">
              <span className="muted">
                {t("account.adminHint")}
              </span>
              <button type="button" className="btn btn--sm" onClick={onOpenAdmin}>
                <IconSettings /> {t("account.usersAndTeams")}
              </button>
            </div>
          </section>
        )}

        {blocked ? (
          <div className="alert alert--danger account__blocked" role="alert">
            <p>
              <strong>{t("account.notSignedOut")}</strong> {blocked.message}
            </p>
            <p>{t("account.loseChanges", { count: blocked.pending })}</p>
            <div className="account__blocked-actions">
              <button type="button" className="btn btn--sm" onClick={() => setBlocked(null)}>
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="btn btn--sm btn--danger"
                disabled={leaving}
                onClick={() => void logout(true)}
              >
                {leaving ? t("common.signingOut") : t("account.signOutAndLose")}
              </button>
            </div>
          </div>
        ) : (
          <p className="muted field__hint">
            {t("account.signOutHint")}
          </p>
        )}
      </div>
    </Modal>
  );
}
