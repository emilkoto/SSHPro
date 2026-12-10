import { useState, type FormEvent } from "react";
import { backend, errorMessage, type AccountState } from "../ipc";
import { MIN_PASSWORD, validEmail } from "../account";
import { t } from "../i18n";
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
    if (!validEmail(email)) found.email = t("account.invalidEmail");
    if (password.length < MIN_PASSWORD) {
      found.password = t("account.passwordTooShort", { min: MIN_PASSWORD });
    }
    if (register && !found.password && repeat !== password) {
      found.repeat = t("account.passwordsMismatch");
    }
    if (register && !code.trim()) found.code = t("account.bootstrapCodeRequired");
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
      title={t("common.account")}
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
            {t("common.close")}
          </button>
          <button
            type="submit"
            form="account-form"
            className="btn btn--primary"
            disabled={busy || noServers}
            title={noServers ? t("account.addServerFirst") : undefined}
          >
            {busy
              ? register
                ? t("account.creatingAdmin")
                : t("account.signingIn")
              : register
                ? t("account.createFirstAdmin")
                : t("common.signIn")}
          </button>
        </>
      }
    >
      <div className="account">
        <p className="modal__text">
          {t("account.intro")}
        </p>

        <ServerList servers={account.servers} disabled={busy} onChanged={onAccount} />

        <div className="segmented" role="tablist" aria-label={t("common.account")}>
          {(
            [
              ["login", t("common.signIn")],
              ["register", t("account.tabRegister")],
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
              <strong>{t("account.registerWarningLead")}</strong> {t("account.registerWarningBody")}
            </p>
          ) : (
            <p className="muted field__hint">
              {t("account.loginHint")}
            </p>
          )}
          <label className="field">
            <span className="field__label">{t("common.email")}</span>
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
                {t("common.password")}{" "}
                {register && <span className="muted">{t("account.minChars", { min: MIN_PASSWORD })}</span>}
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
                <span className="field__label">{t("account.repeatPassword")}</span>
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
                {t("account.bootstrapCode")}{" "}
                <span className="muted">{t("account.bootstrapCodeHint")}</span>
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
              ? t("account.localDataRegister")
              : t("account.localDataLogin")}
          </p>
        </form>
      </div>
    </Modal>
  );
}
