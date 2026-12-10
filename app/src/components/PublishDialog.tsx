import { useState, type FormEvent } from "react";
import { backend, errorMessage, type Host, type Id, type Team } from "../ipc";
import { teamSubtitle } from "../account";
import { t, tRich } from "../i18n";
import { IconUsers } from "../icons";
import { Modal } from "./Modal";

type Props = {
  host: Host;
  /** Teams de destino: con permiso de escritura y distintos del del host. */
  teams: Team[];
  onPublished: (copy: Host, team: Team) => void;
  onClose: () => void;
};

/** Copia un host a otro team (`host_publish`). */
export function PublishDialog({ host, teams, onPublished, onClose }: Props) {
  const [teamId, setTeamId] = useState<Id>(teams[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const team = teams.find((t) => t.id === teamId) ?? null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !team) return;
    setBusy(true);
    setError(null);
    try {
      onPublished(await backend.hostPublish(host.id, team.id), team);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t("publish.title")}
      icon={<IconUsers size={20} />}
      onClose={() => {
        if (!busy) onClose();
      }}
      width={440}
      footer={
        <>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button type="submit" form="publish-form" className="btn btn--primary" disabled={busy || !team}>
            {busy ? t("publish.publishing") : t("publish.publish")}
          </button>
        </>
      }
    >
      <form id="publish-form" className="form" onSubmit={submit} noValidate>
        <p className="modal__text">
          {tRich(host.auth.type === "key" ? "publish.introWithKey" : "publish.intro", {
            name: <strong>{host.name}</strong>,
          })}
        </p>
        <label className="field">
          <span className="field__label">{t("publish.target")}</span>
          <select value={teamId} onChange={(e) => setTeamId(e.target.value)} disabled={busy} data-autofocus>
            {teams.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} · {teamSubtitle(t)}
              </option>
            ))}
          </select>
        </label>
        {host.auth.type === "key" && (
          <p className="muted field__hint">{t("publish.keyHint")}</p>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
