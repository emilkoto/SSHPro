import { useState, type FormEvent } from "react";
import { backend, errorMessage, type Host, type Id, type SshKey } from "../ipc";
import { getLanguage, t, tRich } from "../i18n";
import { IconEdit, IconKey, IconPlus, IconTrash, IconUpload } from "../icons";
import { CopyField } from "./CopyField";
import { KeyGenerateForm, KeyPasteForm } from "./KeyForms";
import { Modal } from "./Modal";

type Props = {
  keys: SshKey[];
  hosts: Host[];
  /** Team donde se guardan las claves nuevas (null = personal). */
  teamId: Id | null;
  /** Nombre del team; null si solo hay uno. */
  teamName: string | null;
  /** Team de solo lectura: sin añadir, renombrar ni eliminar. */
  readonly: boolean;
  /** Algo cambió en el núcleo: volver a pedir la bóveda. */
  onChanged: () => Promise<void> | void;
  onClose: () => void;
};

type RowMode = { id: Id; kind: "rename" | "delete" | "public" | "passphrase" } | null;
/** Lista, formulario de pegar o de generar, o la clave recién generada. */
type View = { kind: "list" } | { kind: "paste" } | { kind: "generate" } | { kind: "created"; key: SshKey };

const LIST: View = { kind: "list" };

export function KeysDialog({ keys, hosts, teamId, teamName, readonly, onChanged, onClose }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<RowMode>(null);
  const [name, setName] = useState("");
  const [publicKey, setPublicKey] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [view, setView] = useState<View>(LIST);

  const usedBy = (id: Id) => hosts.filter((h) => h.auth.type === "key" && h.auth.key_id === id);

  const run = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      setMode(null);
      await onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const submitRename = (e: FormEvent, key: SshKey) => {
    e.preventDefault();
    const next = name.trim();
    if (!next) {
      setError(t("validation.nameRequired"));
      return;
    }
    if (next === key.name) {
      setMode(null);
      return;
    }
    void run(() => backend.keyRename(key.id, next));
  };

  const submitPublic = (e: FormEvent, key: SshKey) => {
    e.preventDefault();
    const line = publicKey.trim();
    if (!line) {
      setError(t("keys.publicRequired"));
      return;
    }
    void run(() => backend.keySetPublic(key.id, line));
  };

  const askPassphrase = (key: SshKey) => {
    setPassphrase("");
    setError(null);
    setMode({ id: key.id, kind: "passphrase" });
  };

  const submitPassphrase = (e: FormEvent, key: SshKey) => {
    e.preventDefault();
    if (!passphrase) {
      setError(t("keys.passphraseRequired"));
      return;
    }
    void run(async () => {
      await backend.keySetPassphrase(key.id, passphrase);
      setPassphrase(""); // no se conserva en la interfaz
    });
  };

  /** Archivo importado: si la clave está protegida, se ofrece guardar su passphrase en el momento. */
  const importFile = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const key = await backend.keyImport(teamId);
      await onChanged();
      if (key?.encrypted && !key.passphrase_shared && !readonly) askPassphrase(key);
      else setMode(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const open = (next: View) => {
    setError(null);
    setMode(null);
    setView(next);
  };

  const title = teamName ? `${t("common.sshKeys")} · ${teamName}` : t("common.sshKeys");
  const formProps = { teamId, busy, onBusy: setBusy };

  if (view.kind === "paste" || view.kind === "generate") {
    const generating = view.kind === "generate";
    return (
      <Modal
        key={view.kind}
        title={generating ? t("keys.generateTitle") : t("keys.pasteTitle")}
        icon={<IconKey size={20} />}
        onClose={() => {
          if (!busy) open(LIST);
        }}
        width={generating ? 560 : 620}
        footer={
          <>
            <button type="button" className="btn" disabled={busy} onClick={() => open(LIST)}>
              {t("common.cancel")}
            </button>
            <button type="submit" form="key-form" className="btn btn--primary" disabled={busy}>
              {generating
                ? busy
                  ? t("keys.generating")
                  : t("keys.generateTitle")
                : busy
                  ? t("common.saving")
                  : t("keys.saveKey")}
            </button>
          </>
        }
      >
        {generating ? (
          <KeyGenerateForm
            {...formProps}
            formId="key-form"
            onDone={(key) => {
              void onChanged();
              setView({ kind: "created", key });
            }}
          />
        ) : (
          <KeyPasteForm
            {...formProps}
            formId="key-form"
            onDone={(_key, warning) => {
              void onChanged();
              setView(LIST);
              if (warning) setError(warning);
            }}
          />
        )}
      </Modal>
    );
  }

  if (view.kind === "created") {
    const key = view.key;
    return (
      <Modal
        key="created"
        title={t("keys.createdTitle")}
        icon={<IconKey size={20} />}
        onClose={() => open(LIST)}
        width={620}
        footer={
          <button className="btn btn--primary" onClick={() => open(LIST)} data-autofocus>
            {t("keys.done")}
          </button>
        }
      >
        <div className="form">
          <p className="modal__text">
            {tRich("keys.createdText", {
              name: <strong>{key.name}</strong>,
              file: <code className="mono">~/.ssh/authorized_keys</code>,
            })}
          </p>
          {key.public_key && (
            <CopyField value={key.public_key} label={t("keys.publicKeyOf", { name: key.name })} compact />
          )}
          <p className="muted field__hint mono">
            {key.key_type ?? t("keys.unknownType")}
            {key.fingerprint ? ` · ${key.fingerprint}` : ""}
          </p>
          <p className="muted field__hint">{t("keys.copyLater")}</p>
        </div>
      </Modal>
    );
  }

  const sorted = [...keys].sort((a, b) => a.name.localeCompare(b.name, getLanguage()));

  return (
    <Modal
      key="list"
      title={title}
      icon={<IconKey size={20} />}
      // Escape cancela primero la edición en curso.
      onClose={() => (mode ? setMode(null) : onClose())}
      width={700}
      footer={
        <>
          {error && (
            <span className="form-error form-error--footer" role="alert">
              {error}
            </span>
          )}
          {!readonly && (
            <>
              <button
                className="btn"
                disabled={busy}
                title={t("keys.importFileTitle")}
                onClick={() => void importFile()}
              >
                <IconUpload /> {t("keys.importFile")}
              </button>
              <button className="btn" disabled={busy} onClick={() => open({ kind: "paste" })}>
                <IconPlus /> {t("keys.paste")}
              </button>
              <button
                className="btn btn--primary"
                disabled={busy}
                onClick={() => open({ kind: "generate" })}
                data-autofocus
              >
                <IconKey /> {t("keys.generate")}
              </button>
            </>
          )}
          <button className="btn" onClick={onClose}>
            {t("common.close")}
          </button>
        </>
      }
    >
      <p className="modal__text keys__intro">
        {t("keys.intro")}{" "}
        {teamName && t("keys.introTeam", { team: teamName })}
        {readonly && " " + t("keys.introReadonly")}
      </p>
      {sorted.length === 0 ? (
        <p className="keys__empty">
          {readonly
            ? t("keys.emptyReadonly")
            : t("keys.empty")}
        </p>
      ) : (
        <ul className="keys">
          {sorted.map((key) => {
            const users = usedBy(key.id);
            const inUse = users.length > 0;
            const usersText = users.map((h) => h.name).join(", ");
            const rowMode = mode?.id === key.id ? mode.kind : null;
            return (
              <li key={key.id} className="keys__item">
                <div className="keys__main">
                  {rowMode === "rename" ? (
                    <form className="form keys__rename" onSubmit={(e) => submitRename(e, key)}>
                      <input
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        aria-label={t("keys.newNameAria", { name: key.name })}
                        autoComplete="off"
                        spellCheck={false}
                        autoFocus
                        onFocus={(e) => e.target.select()}
                      />
                      <button type="submit" className="btn btn--sm btn--primary" disabled={busy}>
                        {t("common.save")}
                      </button>
                      <button type="button" className="btn btn--sm" onClick={() => setMode(null)}>
                        {t("common.cancel")}
                      </button>
                    </form>
                  ) : (
                    <div className="keys__name">{key.name}</div>
                  )}
                  <div className="keys__meta mono">
                    {key.key_type ?? t("keys.unknownType")}
                    {" · "}
                    {key.fingerprint ?? t("keys.noFingerprint")}
                  </div>
                  <div className="keys__badges">
                    {key.encrypted && <span className="tag">{t("keys.tagEncrypted")}</span>}
                    {key.passphrase_shared && (
                      <span className="tag tag--accent">{t("keys.tagPassphraseShared")}</span>
                    )}
                    {key.passphrase_saved && !key.passphrase_shared && (
                      <span className="tag tag--accent">{t("keys.tagPassphraseSaved")}</span>
                    )}
                    <span className="tag" title={usersText || undefined}>
                      {inUse ? t("keys.usedBy", { count: users.length }) : t("keys.unused")}
                    </span>
                  </div>
                  {key.public_key !== null ? (
                    <CopyField
                      value={key.public_key}
                      label={t("keys.publicKeyOf", { name: key.name })}
                      compact
                    />
                  ) : rowMode === "public" ? (
                    <form className="form keys__public" onSubmit={(e) => submitPublic(e, key)}>
                      <textarea
                        className="mono key-text"
                        rows={3}
                        value={publicKey}
                        onChange={(e) => setPublicKey(e.target.value)}
                        placeholder={t("keys.publicPlaceholder")}
                        aria-label={t("keys.publicKeyOf", { name: key.name })}
                        autoComplete="off"
                        autoCapitalize="off"
                        autoCorrect="off"
                        spellCheck={false}
                        autoFocus
                      />
                      <div className="keys__public-actions">
                        <button type="button" className="btn btn--sm" onClick={() => setMode(null)}>
                          {t("common.cancel")}
                        </button>
                        <button type="submit" className="btn btn--sm btn--primary" disabled={busy}>
                          {t("keys.savePublic")}
                        </button>
                      </div>
                    </form>
                  ) : (
                    <div className="keys__nopublic">
                      <span className="muted">{t("keys.noPublic")}</span>
                      {!readonly && (
                        <button
                          className="btn btn--sm"
                          onClick={() => {
                            setPublicKey("");
                            setError(null);
                            setMode({ id: key.id, kind: "public" });
                          }}
                        >
                          <IconPlus /> {t("keys.addPublic")}
                        </button>
                      )}
                    </div>
                  )}
                  {rowMode === "passphrase" && (
                    <form className="keys__passphrase" onSubmit={(e) => submitPassphrase(e, key)}>
                      <input
                        type="password"
                        value={passphrase}
                        onChange={(e) => setPassphrase(e.target.value)}
                        aria-label={t("keys.passphraseOf", { name: key.name })}
                        placeholder={t("keyForms.passphrase")}
                        autoComplete="off"
                        disabled={busy}
                        autoFocus
                      />
                      <button type="submit" className="btn btn--sm btn--primary" disabled={busy}>
                        {t("keys.savePassphrase")}
                      </button>
                      <button type="button" className="btn btn--sm" onClick={() => setMode(null)}>
                        {t("common.cancel")}
                      </button>
                      <span className="muted field__hint">{t("keys.passphraseNote")}</span>
                    </form>
                  )}
                  {rowMode === "delete" && (
                    <div className="keys__confirm" role="alert">
                      <div className="keys__confirm-text">
                        <span>{t("keys.deleteConfirm", { name: key.name })}</span>
                        {inUse && (
                          <>
                            <span>{t("keys.deleteInUse", { count: users.length })}</span>
                            <ul className="keys__users">
                              {users.map((h) => (
                                <li key={h.id}>{h.name}</li>
                              ))}
                            </ul>
                          </>
                        )}
                      </div>
                      <button className="btn btn--sm" onClick={() => setMode(null)} autoFocus>
                        {t("common.cancel")}
                      </button>
                      <button
                        className="btn btn--sm btn--danger"
                        disabled={busy}
                        onClick={() => void run(() => backend.keyDelete(key.id))}
                      >
                        {t("common.delete")}
                      </button>
                    </div>
                  )}
                </div>
                <div className="keys__actions">
                  {!readonly && key.encrypted && !key.passphrase_shared && (
                    <button
                      className="btn btn--sm"
                      disabled={busy}
                      title={t("keys.storePassphraseTitle")}
                      onClick={() => askPassphrase(key)}
                    >
                      {t("keys.storePassphrase")}
                    </button>
                  )}
                  {!readonly && key.passphrase_shared && (
                    <button
                      className="btn btn--sm"
                      disabled={busy}
                      title={t("keys.removePassphraseTitle")}
                      onClick={() => void run(() => backend.keySetPassphrase(key.id, null))}
                    >
                      {t("keys.removePassphrase")}
                    </button>
                  )}
                  {key.passphrase_saved && (
                    <button
                      className="btn btn--sm"
                      disabled={busy}
                      onClick={() => void run(() => backend.keyForgetPassphrase(key.id))}
                    >
                      {t("keys.forgetPassphrase")}
                    </button>
                  )}
                  {!readonly && (
                    <>
                      <button
                        className="icon-btn"
                        title={t("common.rename")}
                        aria-label={t("keys.renameAria", { name: key.name })}
                        onClick={() => {
                          setName(key.name);
                          setError(null);
                          setMode({ id: key.id, kind: "rename" });
                        }}
                      >
                        <IconEdit />
                      </button>
                      <button
                        className="icon-btn icon-btn--danger"
                        title={inUse ? t("keys.deleteInUseTitle", { hosts: usersText }) : t("common.delete")}
                        aria-label={t("keys.deleteAria", { name: key.name })}
                        onClick={() => {
                          setError(null);
                          setMode({ id: key.id, kind: "delete" });
                        }}
                      >
                        <IconTrash />
                      </button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Modal>
  );
}
