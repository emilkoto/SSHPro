import { useState, type FormEvent, type ReactNode } from "react";
import { backend, errorMessage, type Team } from "../ipc";
import { teamSubtitle } from "../account";
import { t, tRich } from "../i18n";
import { IconUsers } from "../icons";
import { Modal } from "./Modal";
import { TeamMembers } from "./TeamMembers";

type CommonProps = {
  signedIn: boolean;
  onOpenAccount: () => void;
  onClose: () => void;
};

/** Sin sesión no hay teams compartidos: se explica y se enlaza al diálogo de cuenta. */
function NeedsAccount({ children, onOpenAccount }: { children: ReactNode; onOpenAccount: () => void }) {
  return (
    <div className="alert teams__needs-account">
      <p>{children}</p>
      <button type="button" className="btn btn--sm btn--primary" onClick={onOpenAccount} data-autofocus>
        {t("teams.openAccount")}
      </button>
    </div>
  );
}

type CreateProps = CommonProps & { onCreated: (team: Team) => void };

export function TeamCreateDialog({ signedIn, onOpenAccount, onCreated, onClose }: CreateProps) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    if (!name.trim()) {
      setError(t("teams.nameRequired"));
      return;
    }
    setSaving(true);
    try {
      onCreated(await backend.teamCreate(name.trim()));
    } catch (err) {
      setError(errorMessage(err));
      setSaving(false);
    }
  };

  return (
    <Modal
      title={t("teams.new")}
      icon={<IconUsers size={20} />}
      onClose={onClose}
      width={420}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {signedIn ? t("common.cancel") : t("common.close")}
          </button>
          {signedIn && (
            <button type="submit" form="team-form" className="btn btn--primary" disabled={saving}>
              {saving ? t("teams.creating") : t("teams.create")}
            </button>
          )}
        </>
      }
    >
      {signedIn ? (
        <form id="team-form" className="form" onSubmit={submit} noValidate>
          <p className="modal__text">
            {t("teams.createIntro")}
          </p>
          <label className="field">
            <span className="field__label">{t("common.name")}</span>
            <input
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setError(null);
              }}
              aria-invalid={Boolean(error)}
              placeholder={t("teams.namePlaceholder")}
              autoComplete="off"
              disabled={saving}
            />
            {error && (
              <span className="form-error" role="alert">
                {error}
              </span>
            )}
          </label>
        </form>
      ) : (
        <NeedsAccount onOpenAccount={onOpenAccount}>
          {t("teams.createNeedsAccount")}
        </NeedsAccount>
      )}
    </Modal>
  );
}

type ManageProps = CommonProps & {
  team: Team;
  ownEmail: string | null;
  onRenamed: (team: Team) => void;
  onDeleted: (team: Team) => void;
};

export function TeamManageDialog({
  team,
  signedIn,
  ownEmail,
  onOpenAccount,
  onRenamed,
  onDeleted,
  onClose,
}: ManageProps) {
  const [name, setName] = useState(team.name);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const canRename = signedIn && !team.personal && team.role === "admin";
  const [deleting, setDeleting] = useState<"closed" | "confirm" | "busy">("closed");
  const [typed, setTyped] = useState("");
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const remove = async (e: FormEvent) => {
    e.preventDefault();
    if (deleting !== "confirm" || typed.trim() !== team.name) return;
    setDeleting("busy");
    setDeleteError(null);
    try {
      await backend.teamDelete(team.id);
      onDeleted(team);
    } catch (err) {
      setDeleteError(errorMessage(err));
      setDeleting("confirm");
    }
  };

  const rename = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const next = name.trim();
    if (!next) {
      setError(t("teams.nameRequired"));
      return;
    }
    if (next === team.name) return;
    setSaving(true);
    setError(null);
    try {
      onRenamed(await backend.teamRename(team.id, next));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title={t("teams.manageTitle", { name: team.name })}
      icon={<IconUsers size={20} />}
      onClose={() => {
        if (deleting !== "busy") onClose();
      }}
      width={640}
      footer={
        <button type="button" className="btn" onClick={onClose} disabled={deleting === "busy"}>
          {t("common.close")}
        </button>
      }
    >
      <div className="account">
        <p className="modal__text">
          {team.personal
            ? t("teams.personalInfo")
            : t("teams.yourRole", { role: teamSubtitle(team) })}
          {team.role === "readonly" && ` ${t("teams.readonlyInfo")}`}
        </p>

        {canRename && (
          <form className="form" onSubmit={rename} noValidate>
            <label className="field">
              <span className="field__label">{t("common.name")}</span>
              <span className="account__inline">
                <input
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setError(null);
                  }}
                  aria-invalid={Boolean(error)}
                  autoComplete="off"
                  disabled={saving}
                />
                <button
                  type="submit"
                  className="btn"
                  disabled={saving || !name.trim() || name.trim() === team.name}
                >
                  {saving ? t("common.saving") : t("common.rename")}
                </button>
              </span>
              {error && (
                <span className="form-error" role="alert">
                  {error}
                </span>
              )}
            </label>
          </form>
        )}

        {signedIn ? (
          <TeamMembers team={team} ownEmail={ownEmail} />
        ) : (
          <NeedsAccount onOpenAccount={onOpenAccount}>
            {t("teams.manageNeedsAccount")}
          </NeedsAccount>
        )}

        {canRename && (
          <section className="account__section">
            <h3>{t("teams.deleteHeading")}</h3>
            {deleting === "closed" ? (
              <div className="account__sync">
                <span className="muted">
                  {t("teams.deleteHint")}
                </span>
                <button
                  type="button"
                  className="btn btn--sm btn--danger-outline"
                  onClick={() => setDeleting("confirm")}
                >
                  {t("teams.deleteButton")}
                </button>
              </div>
            ) : (
              <form className="form alert alert--danger" onSubmit={remove} noValidate>
                <p>
                  <strong>{t("teams.cannotUndo")}</strong>{" "}
                  {t("teams.deleteWarning", { name: team.name })}
                </p>
                <label className="field">
                  <span className="field__label">
                    {tRich("teams.confirmName", { name: <strong>{team.name}</strong> })}
                  </span>
                  <input
                    value={typed}
                    onChange={(e) => {
                      setTyped(e.target.value);
                      setDeleteError(null);
                    }}
                    autoComplete="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    disabled={deleting === "busy"}
                    autoFocus
                  />
                </label>
                {deleteError && (
                  <span className="form-error" role="alert">
                    {deleteError}
                  </span>
                )}
                <div className="account__blocked-actions">
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={deleting === "busy"}
                    onClick={() => {
                      setDeleting("closed");
                      setTyped("");
                      setDeleteError(null);
                    }}
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    type="submit"
                    className="btn btn--sm btn--danger"
                    disabled={deleting === "busy" || typed.trim() !== team.name}
                  >
                    {deleting === "busy" ? t("teams.deleting") : t("teams.deleteForever")}
                  </button>
                </div>
              </form>
            )}
          </section>
        )}
      </div>
    </Modal>
  );
}
