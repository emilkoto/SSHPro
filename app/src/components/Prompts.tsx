import { useRef, useState, type FormEvent } from "react";
import type { HostKeyPromptEvent, SecretPromptEvent } from "../ipc";
import { t, tRich } from "../i18n";
import { IconKey, IconShield } from "../icons";
import { Modal } from "./Modal";

export function HostKeyDialog({
  prompt,
  active,
  onAnswer,
}: {
  prompt: HostKeyPromptEvent;
  /** El panel tiene el foco: el diálogo puede tomar el teclado. */
  active: boolean;
  onAnswer: (accept: boolean) => void;
}) {
  const changed = prompt.previous_fingerprint !== null;
  const target = `${prompt.host}:${prompt.port}`;

  return (
    <Modal
      scope="pane"
      active={active}
      tone={changed ? "danger" : "default"}
      icon={<IconShield size={20} />}
      title={changed ? t("prompt.hostKey.changedTitle") : t("prompt.hostKey.unknownTitle")}
      onClose={() => onAnswer(false)}
      width={540}
      footer={
        changed ? (
          <>
            <button className="btn btn--danger-outline" onClick={() => onAnswer(true)}>
              {t("prompt.hostKey.acceptAnyway")}
            </button>
            <button className="btn btn--primary" onClick={() => onAnswer(false)} data-autofocus>
              {t("prompt.hostKey.rejectDisconnect")}
            </button>
          </>
        ) : (
          <>
            <button className="btn" onClick={() => onAnswer(false)}>
              {t("prompt.hostKey.reject")}
            </button>
            <button className="btn btn--primary" onClick={() => onAnswer(true)} data-autofocus>
              {t("prompt.hostKey.trust")}
            </button>
          </>
        )
      }
    >
      {changed ? (
        <div className="alert alert--danger" role="alert">
          <strong>{t("prompt.hostKey.spoofTitle")}</strong>{" "}
          {tRich("prompt.hostKey.spoofBody", { target: <span className="mono">{target}</span> })}
        </div>
      ) : (
        <p className="modal__text">
          {t("prompt.hostKey.firstTime")}
        </p>
      )}
      <dl className="facts">
        <dt>{t("common.server")}</dt>
        <dd className="mono">{target}</dd>
        <dt>{t("prompt.hostKey.keyType")}</dt>
        <dd className="mono">{prompt.key_type}</dd>
        {changed && (
          <>
            <dt>{t("prompt.hostKey.savedFingerprint")}</dt>
            <dd className="mono fingerprint">{prompt.previous_fingerprint}</dd>
          </>
        )}
        <dt>{changed ? t("prompt.hostKey.newFingerprint") : t("prompt.hostKey.fingerprint")}</dt>
        <dd className={`mono fingerprint${changed ? " fingerprint--changed" : ""}`}>
          {prompt.fingerprint}
        </dd>
      </dl>
    </Modal>
  );
}

export function SecretDialog({
  prompt,
  hostName,
  active,
  onAnswer,
}: {
  prompt: SecretPromptEvent;
  active: boolean;
  hostName: string;
  onAnswer: (secret: string | null, remember: boolean) => void;
}) {
  // Campo no controlado: el secreto nunca pasa por el estado de React.
  const inputRef = useRef<HTMLInputElement>(null);
  const [remember, setRemember] = useState(false);
  const isPassword = prompt.kind === "password";

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const input = inputRef.current;
    if (!input) return;
    const secret = input.value;
    input.value = "";
    onAnswer(secret, remember);
  };

  const cancel = () => {
    if (inputRef.current) inputRef.current.value = "";
    onAnswer(null, false);
  };

  return (
    <Modal
      scope="pane"
      active={active}
      icon={<IconKey size={20} />}
      title={isPassword ? t("common.password") : t("prompt.secret.passphraseTitle")}
      onClose={cancel}
      width={420}
      footer={
        <>
          <button type="button" className="btn" onClick={cancel}>
            {t("common.cancel")}
          </button>
          <button type="submit" form="secret-form" className="btn btn--primary">
            {t("common.continue")}
          </button>
        </>
      }
    >
      <form id="secret-form" className="form" onSubmit={submit}>
        {prompt.retry && (
          <div className="alert alert--warn" role="alert">
            {isPassword
              ? t("prompt.secret.wrongPassword")
              : t("prompt.secret.wrongPassphrase")}
          </div>
        )}
        <label className="field">
          <span className="field__label">
            {isPassword
              ? t("prompt.secret.passwordFor", { host: hostName })
              : t("prompt.secret.passphraseFor", { host: hostName })}
          </span>
          <input
            ref={inputRef}
            type="password"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            data-autofocus
          />
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
          />
          {t("prompt.secret.remember")}
        </label>
      </form>
    </Modal>
  );
}
