import { useMemo, useState, type FormEvent } from "react";
import { backend, errorMessage, type Category, type Host, type Id, type SshKey } from "../ipc";
import { t, useLanguage } from "../i18n";
import { IconDown, IconKey, IconPlus, IconTrash, IconUp } from "../icons";
import { flattenCategories } from "../tree";
import {
  draftFromHost,
  draftToInput,
  hasErrors,
  keySummary,
  newEndpointDraft,
  validateHostDraft,
  type EndpointDraft,
  type HostDraft,
} from "../validation";
import { isMobile } from "../platform";
import { Modal } from "./Modal";

type Props = {
  host: Host | null; // null = nuevo
  defaultCategoryId: Id | null;
  /** Team de un host nuevo (null = personal). Al editar manda el del host. */
  teamId: Id | null;
  /** Nombre del team; null si solo hay uno. */
  teamName: string | null;
  /** Solo las categorías y claves del team del host. */
  categories: Category[];
  keys: SshKey[];
  /** Se importó una clave: hay que volver a pedir la bóveda. */
  onKeysChanged: () => Promise<void> | void;
  onSaved: (host: Host) => void;
  /** El host cambió sin cerrar el editor (p. ej. contraseña olvidada). */
  onHostUpdated: (host: Host) => void;
  onClose: () => void;
};

export function HostEditor({
  host,
  defaultCategoryId,
  teamId,
  teamName,
  categories,
  keys,
  onKeysChanged,
  onSaved,
  onHostUpdated,
  onClose,
}: Props) {
  const [draft, setDraft] = useState<HostDraft>(() => draftFromHost(host, defaultCategoryId, keys));
  const [showErrors, setShowErrors] = useState(false);
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [passwordSaved, setPasswordSaved] = useState(host?.password_saved ?? false);
  const [forgetting, setForgetting] = useState(false);
  const [importing, setImporting] = useState(false);
  // Clave recién importada: se muestra aunque la bóveda aún no se haya refrescado.
  const [imported, setImported] = useState<SshKey | null>(null);

  const keyOptions = useMemo(
    () => (imported && !keys.some((k) => k.id === imported.id) ? [...keys, imported] : keys),
    [keys, imported],
  );
  const selectedKey = keyOptions.find((k) => k.id === draft.keyId) ?? null;
  const keyMissing = draft.authType === "key" && draft.keyId !== null && !selectedKey;

  const importKey = async () => {
    setImporting(true);
    setServerError(null);
    try {
      const key = await backend.keyImport(host?.team_id ?? teamId);
      if (key) {
        setImported(key);
        setDraft((d) => ({ ...d, authType: "key", keyId: key.id }));
        await onKeysChanged();
      }
    } catch (err) {
      setServerError(errorMessage(err));
    } finally {
      setImporting(false);
    }
  };

  // Los mensajes de validación dependen del idioma.
  const language = useLanguage();
  const errors = useMemo(() => validateHostDraft(draft), [draft, language]);
  const shown = showErrors ? errors : { endpointRows: {} as typeof errors.endpointRows };
  const options = useMemo(() => flattenCategories(categories), [categories]);

  const set = <K extends keyof HostDraft>(key: K, value: HostDraft[K]) =>
    setDraft((d) => ({ ...d, [key]: value }));

  const setEndpoint = (key: string, patch: Partial<EndpointDraft>) =>
    setDraft((d) => ({
      ...d,
      endpoints: d.endpoints.map((e) => (e.key === key ? { ...e, ...patch } : e)),
    }));

  const moveEndpoint = (index: number, delta: number) =>
    setDraft((d) => {
      const to = index + delta;
      if (to < 0 || to >= d.endpoints.length) return d;
      const endpoints = [...d.endpoints];
      [endpoints[index], endpoints[to]] = [endpoints[to], endpoints[index]];
      return { ...d, endpoints };
    });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setShowErrors(true);
    if (hasErrors(errors) || saving) return;
    setSaving(true);
    setServerError(null);
    try {
      const input = draftToInput(draft);
      onSaved(await backend.hostSave(host || !teamId ? input : { ...input, team_id: teamId }));
    } catch (err) {
      setServerError(errorMessage(err));
      setSaving(false);
    }
  };

  const forget = async () => {
    if (!host) return;
    setForgetting(true);
    setServerError(null);
    try {
      const updated = await backend.hostForgetPassword(host.id);
      setPasswordSaved(updated.password_saved);
      onHostUpdated(updated);
    } catch (err) {
      setServerError(errorMessage(err));
    } finally {
      setForgetting(false);
    }
  };

  return (
    <Modal
      title={
        (host ? t("hostEditor.editTitle", { name: host.name }) : t("hostEditor.newTitle")) +
        (teamName ? ` · ${teamName}` : "")
      }
      onClose={onClose}
      width={640}
      footer={
        <>
          {serverError && (
            <span className="form-error form-error--footer" role="alert">
              {serverError}
            </span>
          )}
          <button type="button" className="btn" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button type="submit" form="host-form" className="btn btn--primary" disabled={saving}>
            {saving ? t("common.saving") : t("common.save")}
          </button>
        </>
      }
    >
      <form id="host-form" className="form" onSubmit={submit} noValidate>
        <div className="form__grid">
          <label className="field">
            <span className="field__label">{t("common.name")}</span>
            <input
              value={draft.name}
              onChange={(e) => set("name", e.target.value)}
              aria-invalid={Boolean(shown.name)}
              placeholder="web-01"
              autoComplete="off"
              spellCheck={false}
            />
            {shown.name && <span className="form-error">{shown.name}</span>}
          </label>
          <label className="field">
            <span className="field__label">{t("common.category")}</span>
            <select
              value={draft.category_id ?? ""}
              onChange={(e) => set("category_id", e.target.value || null)}
            >
              <option value="">{t("common.noCategory")}</option>
              {options.map(({ category, depth }) => (
                <option key={category.id} value={category.id}>
                  {"  ".repeat(depth) + category.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field__label">{t("common.username")}</span>
            <input
              value={draft.username}
              onChange={(e) => set("username", e.target.value)}
              aria-invalid={Boolean(shown.username)}
              placeholder="root"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
            />
            {shown.username && <span className="form-error">{shown.username}</span>}
          </label>
        </div>

        <div className="field">
          <span className="field__label" id="auth-label">
            {t("hostEditor.auth")}
          </span>
          <div className="segmented segmented--3" role="radiogroup" aria-labelledby="auth-label">
            {(
              [
                ["password", t("common.password")],
                ["key", t("hostEditor.authKey")],
                ["key_file", t("hostEditor.authKeyFile")],
              ] as const
            )
              // Un teléfono no tiene archivos de clave propios; la opción sigue para un host que ya la usa.
              .filter(([value]) => !isMobile || value !== "key_file" || draft.authType === "key_file")
              .map(([value, label]) => (
              <label key={value} className={draft.authType === value ? "is-active" : ""}>
                <input
                  type="radio"
                  name="auth"
                  checked={draft.authType === value}
                  onChange={() => set("authType", value)}
                />
                {label}
              </label>
            ))}
          </div>
        </div>

        {draft.authType === "key" && (
          <div className="field">
            <span className="field__label" id="key-label">
              {t("hostEditor.key")}
            </span>
            <div className="key-picker">
              <select
                aria-labelledby="key-label"
                aria-invalid={Boolean(shown.keyId) || keyMissing}
                value={draft.keyId ?? ""}
                onChange={(e) => set("keyId", e.target.value || null)}
              >
                <option value="">
                  {keyOptions.length === 0 ? t("hostEditor.noKeys") : t("hostEditor.selectKey")}
                </option>
                {keyMissing && <option value={draft.keyId ?? ""}>{t("hostEditor.keyDeleted")}</option>}
                {keyOptions.map((k) => (
                  <option key={k.id} value={k.id}>
                    {keySummary(k)}
                  </option>
                ))}
              </select>
              <button type="button" className="btn" onClick={importKey} disabled={importing}>
                {importing ? t("common.importing") : t("hostEditor.importKey")}
              </button>
            </div>
            {shown.keyId && <span className="form-error">{shown.keyId}</span>}
            {keyMissing && (
              <span className="form-error">{t("hostEditor.keyMissing")}</span>
            )}
            {selectedKey?.encrypted && (
              <span className="muted field__hint">
                {selectedKey.passphrase_shared
                  ? t("hostEditor.passphraseShared")
                  : selectedKey.passphrase_saved
                    ? t("hostEditor.passphraseSaved")
                    : t("hostEditor.passphraseAsked")}
              </span>
            )}
          </div>
        )}

        {draft.authType === "key_file" && (
          <label className="field">
            <span className="field__label">
              {t("hostEditor.keyPath")}{" "}
              <span className="muted">{t("hostEditor.keyPathHint")}</span>
            </span>
            <input
              value={draft.keyPath}
              onChange={(e) => set("keyPath", e.target.value)}
              aria-invalid={Boolean(shown.keyPath)}
              placeholder="~/.ssh/id_ed25519"
              autoComplete="off"
              spellCheck={false}
              className="mono"
            />
            {shown.keyPath && <span className="form-error">{shown.keyPath}</span>}
          </label>
        )}

        {host && (passwordSaved || draft.authType !== "key") && (
          <div className="keychain">
            <IconKey />
            {passwordSaved ? (
              <>
                <span>{t("hostEditor.secretSaved")}</span>
                <button type="button" className="btn btn--sm" onClick={forget} disabled={forgetting}>
                  {forgetting ? t("hostEditor.forgetting") : t("hostEditor.forget")}
                </button>
              </>
            ) : (
              <span className="muted">{t("hostEditor.noSecret")}</span>
            )}
          </div>
        )}

        <fieldset className="endpoints">
          <legend>
            {t("hostEditor.endpoints")} <span className="muted">{t("hostEditor.endpointsHint")}</span>
          </legend>
          {draft.endpoints.length > 0 && (
            <div className="endpoints__head" aria-hidden="true">
              <span />
              <span>{t("hostEditor.label")}</span>
              <span>{t("hostEditor.address")}</span>
              <span>{t("hostEditor.port")}</span>
              <span />
            </div>
          )}
          {draft.endpoints.map((ep, i) => {
            const rowErr = shown.endpointRows[ep.key];
            return (
              <div key={ep.key} className="endpoints__item">
                <div className="endpoints__row">
                  <span className="endpoints__prio">{i + 1}</span>
                  <input
                    value={ep.label}
                    onChange={(e) => setEndpoint(ep.key, { label: e.target.value })}
                    placeholder="VPN1"
                    aria-label={t("hostEditor.endpointLabelAria", { n: i + 1 })}
                    autoComplete="off"
                  />
                  <input
                    value={ep.address}
                    onChange={(e) => setEndpoint(ep.key, { address: e.target.value })}
                    placeholder={t("hostEditor.addressPlaceholder")}
                    aria-label={t("hostEditor.endpointAddressAria", { n: i + 1 })}
                    aria-invalid={Boolean(rowErr?.address)}
                    autoComplete="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    className="mono"
                  />
                  <input
                    value={ep.port}
                    onChange={(e) => setEndpoint(ep.key, { port: e.target.value })}
                    inputMode="numeric"
                    aria-label={t("hostEditor.endpointPortAria", { n: i + 1 })}
                    aria-invalid={Boolean(rowErr?.port)}
                    autoComplete="off"
                    className="mono"
                  />
                  <span className="endpoints__btns">
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={t("hostEditor.moveUpAria", { n: i + 1 })}
                      title={t("hostEditor.moveUp")}
                      disabled={i === 0}
                      onClick={() => moveEndpoint(i, -1)}
                    >
                      <IconUp />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={t("hostEditor.moveDownAria", { n: i + 1 })}
                      title={t("hostEditor.moveDown")}
                      disabled={i === draft.endpoints.length - 1}
                      onClick={() => moveEndpoint(i, 1)}
                    >
                      <IconDown />
                    </button>
                    <button
                      type="button"
                      className="icon-btn icon-btn--danger"
                      aria-label={t("hostEditor.removeAria", { n: i + 1 })}
                      title={t("common.remove")}
                      onClick={() =>
                        set(
                          "endpoints",
                          draft.endpoints.filter((e) => e.key !== ep.key),
                        )
                      }
                    >
                      <IconTrash />
                    </button>
                  </span>
                </div>
                {rowErr && (
                  <span className="form-error endpoints__error">
                    {[rowErr.address, rowErr.port].filter(Boolean).join(" ")}
                  </span>
                )}
              </div>
            );
          })}
          {shown.endpoints && <span className="form-error">{shown.endpoints}</span>}
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            onClick={() => set("endpoints", [...draft.endpoints, newEndpointDraft()])}
          >
            <IconPlus /> {t("hostEditor.addEndpoint")}
          </button>
        </fieldset>

        <label className="field">
          <span className="field__label">
            {t("hostEditor.tags")} <span className="muted">{t("hostEditor.tagsHint")}</span>
          </span>
          <input
            value={draft.tagsText}
            onChange={(e) => set("tagsText", e.target.value)}
            placeholder={t("hostEditor.tagsPlaceholder")}
            autoComplete="off"
          />
        </label>
        <label className="field">
          <span className="field__label">{t("hostEditor.notes")}</span>
          <textarea
            rows={3}
            value={draft.notes}
            onChange={(e) => set("notes", e.target.value)}
          />
        </label>
      </form>
    </Modal>
  );
}
