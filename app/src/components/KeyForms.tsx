import { useState, type FormEvent } from "react";
import { t } from "../i18n";
import { backend, errorMessage, type Id, type KeyAlgorithm, type SshKey } from "../ipc";

type FormProps = {
  /** Team donde se guarda la clave (null = personal). */
  teamId: Id | null;
  formId: string;
  busy: boolean;
  onBusy: (busy: boolean) => void;
  /** `warning`: la clave se guardó, pero algo secundario falló (p. ej. su passphrase). */
  onDone: (key: SshKey, warning?: string) => void;
};

const looksPrivate = (text: string) => /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text);

/** Clave pegada como texto (`key_add`). */
export function KeyPasteForm({ teamId, formId, busy, onBusy, onDone }: FormProps) {
  const [name, setName] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [publicKey, setPublicKey] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [showErrors, setShowErrors] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const errors = {
    name: name.trim() ? null : t("validation.nameRequired"),
    privateKey: !privateKey.trim()
      ? t("keyForms.privateRequired")
      : looksPrivate(privateKey)
        ? null
        : t("keyForms.notPrivate"),
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setShowErrors(true);
    if (busy || errors.name || errors.privateKey) return;
    onBusy(true);
    setServerError(null);
    try {
      const key = await backend.keyAdd(
        teamId,
        name.trim(),
        privateKey.trim() + "\n",
        publicKey.trim() || null,
      );
      setPrivateKey(""); // no se conserva en la interfaz
      const secret = passphrase;
      setPassphrase("");
      if (!secret || !key.encrypted) return onDone(key);
      // La clave ya está guardada: si su passphrase no vale, se avisa y se puede poner después.
      try {
        onDone(await backend.keySetPassphrase(key.id, secret));
      } catch (err) {
        onDone(key, t("keys.passphraseNotStored", { error: errorMessage(err) }));
      }
    } catch (err) {
      setServerError(errorMessage(err));
    } finally {
      onBusy(false);
    }
  };

  return (
    <form id={formId} className="form" onSubmit={submit} noValidate>
      <label className="field">
        <span className="field__label">{t("common.name")}</span>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          aria-invalid={showErrors && Boolean(errors.name)}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          data-autofocus
        />
        {showErrors && errors.name && <span className="form-error">{errors.name}</span>}
      </label>
      <label className="field">
        <span className="field__label">{t("keyForms.privateKey")}</span>
        <textarea
          className="mono key-text"
          rows={8}
          value={privateKey}
          onChange={(e) => setPrivateKey(e.target.value)}
          placeholder={"-----BEGIN OPENSSH PRIVATE KEY-----\n…\n-----END OPENSSH PRIVATE KEY-----"}
          aria-invalid={showErrors && Boolean(errors.privateKey)}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          disabled={busy}
        />
        {showErrors && errors.privateKey && (
          <span className="form-error">{errors.privateKey}</span>
        )}
        <span className="muted field__hint">
          {t("keyForms.privateHint")}
        </span>
      </label>
      <label className="field">
        <span className="field__label">
          {t("keyForms.publicKey")} <span className="muted">{t("keyForms.optional")}</span>
        </span>
        <textarea
          className="mono key-text"
          rows={3}
          value={publicKey}
          onChange={(e) => setPublicKey(e.target.value)}
          placeholder={t("keys.publicPlaceholder")}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          disabled={busy}
        />
        <span className="muted field__hint">
          {t("keyForms.publicHint")}
        </span>
      </label>
      <label className="field">
        <span className="field__label">
          {t("keyForms.pastePassphrase")} <span className="muted">{t("keyForms.optional")}</span>
        </span>
        <input
          type="password"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          autoComplete="off"
          disabled={busy}
        />
        <span className="muted field__hint">{t("keyForms.pastePassphraseHint")}</span>
      </label>
      {serverError && (
        <p className="form-error" role="alert">
          {serverError}
        </p>
      )}
    </form>
  );
}

/** `label` es una función: el texto depende del idioma activo. */
const ALGORITHMS: { value: KeyAlgorithm; label: () => string }[] = [
  { value: "ed25519", label: () => t("keyForms.ed25519") },
  { value: "ecdsa-p256", label: () => "ECDSA P-256" },
  { value: "ecdsa-p384", label: () => "ECDSA P-384" },
  { value: "ecdsa-p521", label: () => "ECDSA P-521" },
  { value: "rsa-3072", label: () => "RSA 3072 bits" },
  { value: "rsa-4096", label: () => "RSA 4096 bits" },
];

/** Par de claves nuevo (`key_generate`). */
export function KeyGenerateForm({ teamId, formId, busy, onBusy, onDone }: FormProps) {
  const [name, setName] = useState("");
  const [algorithm, setAlgorithm] = useState<KeyAlgorithm>("ed25519");
  const [passphrase, setPassphrase] = useState("");
  const [repeat, setRepeat] = useState("");
  const [keep, setKeep] = useState(true);
  const [showErrors, setShowErrors] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const errors = {
    name: name.trim() ? null : t("validation.nameRequired"),
    repeat: passphrase === repeat ? null : t("keyForms.passphraseMismatch"),
  };
  const rsa = algorithm.startsWith("rsa");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setShowErrors(true);
    if (busy || errors.name || errors.repeat) return;
    onBusy(true);
    setServerError(null);
    try {
      const key = await backend.keyGenerate(
        teamId,
        name.trim(),
        algorithm,
        passphrase || null,
        keep && passphrase !== "",
      );
      setPassphrase("");
      setRepeat("");
      onDone(key);
    } catch (err) {
      setServerError(errorMessage(err));
    } finally {
      onBusy(false);
    }
  };

  return (
    <form id={formId} className="form" onSubmit={submit} noValidate>
      <div className="form__grid">
        <label className="field">
          <span className="field__label">{t("common.name")}</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-invalid={showErrors && Boolean(errors.name)}
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            data-autofocus
          />
          {showErrors && errors.name && <span className="form-error">{errors.name}</span>}
        </label>
        <label className="field">
          <span className="field__label">{t("keyForms.algorithm")}</span>
          <select
            value={algorithm}
            onChange={(e) => setAlgorithm(e.target.value as KeyAlgorithm)}
            disabled={busy}
          >
            {ALGORITHMS.map((a) => (
              <option key={a.value} value={a.value}>
                {a.label()}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="muted field__hint">
        {t("keyForms.nameHint")}
        {rsa && " " + t("keyForms.rsaHint")}
      </p>
      <div className="form__grid">
        <label className="field">
          <span className="field__label">
            {t("keyForms.passphrase")} <span className="muted">{t("keyForms.optional")}</span>
          </span>
          <input
            type="password"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            autoComplete="new-password"
            disabled={busy}
          />
        </label>
        <label className="field">
          <span className="field__label">{t("keyForms.repeatPassphrase")}</span>
          <input
            type="password"
            value={repeat}
            onChange={(e) => setRepeat(e.target.value)}
            aria-invalid={showErrors && Boolean(errors.repeat)}
            autoComplete="new-password"
            disabled={busy}
          />
          {showErrors && errors.repeat && <span className="form-error">{errors.repeat}</span>}
        </label>
      </div>
      <p className="muted field__hint">
        {t("keyForms.passphraseHint")}
      </p>
      {passphrase !== "" && (
        <div>
          <label className="check">
            <input
              type="checkbox"
              checked={keep}
              onChange={(e) => setKeep(e.target.checked)}
              disabled={busy}
            />
            <span>{t("keyForms.keepPassphrase")}</span>
          </label>
          <p className="muted field__hint">{t("keyForms.keepPassphraseHint")}</p>
        </div>
      )}
      {serverError && (
        <p className="form-error" role="alert">
          {serverError}
        </p>
      )}
    </form>
  );
}
