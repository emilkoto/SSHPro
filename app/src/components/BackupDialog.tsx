import { useState, type FormEvent } from "react";
import { backend, errorMessage, type Id, type ImportSummary, type Team } from "../ipc";
import { MIN_PASSWORD, teamSubtitle } from "../account";
import { t, tRich } from "../i18n";
import { IconDownload, IconUpload } from "../icons";
import { Modal } from "./Modal";

export type BackupTab = "export" | "import";

type Props = {
  /** Todos los teams; el personal va el primero. */
  teams: Team[];
  /** La importación añadió datos: volver a pedir la bóveda. */
  onImported: () => Promise<void> | void;
  onClose: () => void;
};

const ALL_TEAMS = "";

function ExportForm({ teams, busy, onBusy }: { teams: Team[]; busy: boolean; onBusy: (b: boolean) => void }) {
  const [scope, setScope] = useState<string>(ALL_TEAMS);
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [showErrors, setShowErrors] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [savedPath, setSavedPath] = useState<string | null>(null);

  const errors = {
    password:
      password.length >= MIN_PASSWORD ? null : t("backup.passwordTooShort", { min: MIN_PASSWORD }),
    repeat: password === repeat ? null : t("backup.passwordMismatch"),
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setShowErrors(true);
    if (busy || errors.password || errors.repeat) return;
    onBusy(true);
    setServerError(null);
    setSavedPath(null);
    try {
      const path = await backend.exportVault(scope === ALL_TEAMS ? null : scope, password);
      // null = el usuario canceló «Guardar como»: no hay nada que decir.
      if (path !== null) {
        setSavedPath(path);
        setPassword("");
        setRepeat("");
        setShowErrors(false);
      }
    } catch (err) {
      setServerError(errorMessage(err));
    } finally {
      onBusy(false);
    }
  };

  return (
    <form id="backup-form" className="form" onSubmit={submit} noValidate>
      <p className="modal__text">
        {tRich("backup.exportIntro", { ext: <span className="mono">.sshpro</span> })}
      </p>
      {teams.length > 1 && (
        <label className="field">
          <span className="field__label">{t("backup.scope")}</span>
          <select value={scope} onChange={(e) => setScope(e.target.value)} disabled={busy}>
            <option value={ALL_TEAMS}>{t("backup.allTeams")}</option>
            {teams.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} · {teamSubtitle(t)}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="form__grid">
        <label className="field">
          <span className="field__label">
            {t("backup.filePassword")}{" "}
            <span className="muted">{t("backup.minimum", { min: MIN_PASSWORD })}</span>
          </span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            aria-invalid={showErrors && Boolean(errors.password)}
            autoComplete="new-password"
            disabled={busy}
            data-autofocus
          />
          {showErrors && errors.password && <span className="form-error">{errors.password}</span>}
        </label>
        <label className="field">
          <span className="field__label">{t("backup.repeatPassword")}</span>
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
      <p className="alert alert--warn" role="note">
        <strong>{t("backup.warnStrong")}</strong> {t("backup.warnText")}
      </p>
      <p className="muted field__hint">
        {t("backup.notExported")}
      </p>
      {serverError && (
        <p className="form-error" role="alert">
          {serverError}
        </p>
      )}
      {savedPath !== null && (
        <div className="backup__done" role="status">
          <strong>{t("backup.savedAt")}</strong>
          <span className="mono backup__path">{savedPath}</span>
        </div>
      )}
    </form>
  );
}

type ImportProps = {
  teams: Team[];
  busy: boolean;
  onBusy: (b: boolean) => void;
  path: string | null;
  onPath: (path: string | null) => void;
  onImported: () => Promise<void> | void;
};

function ImportForm({ teams, busy, onBusy, path, onPath, onImported }: ImportProps) {
  // Solo teams donde se puede escribir. El personal siempre lo es.
  const writable = teams.filter((t) => t.role !== "readonly");
  const [target, setTarget] = useState<Id>(
    () => (writable.find((t) => t.personal) ?? writable[0])?.id ?? "",
  );
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ summary: ImportSummary; team: string } | null>(null);
  const targetTeam = writable.find((t) => t.id === target) ?? writable[0] ?? null;

  const pick = async () => {
    if (busy) return;
    onBusy(true);
    setError(null);
    try {
      const picked = await backend.importPick();
      if (picked !== null) {
        onPath(picked);
        setPassword("");
        setDone(null);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      onBusy(false);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || path === null || !targetTeam) return;
    if (!password) {
      setError(t("backup.passwordRequired"));
      return;
    }
    onBusy(true);
    setError(null);
    try {
      const summary = await backend.importVault(
        path,
        targetTeam.personal ? null : targetTeam.id,
        password,
      );
      setDone({ summary, team: targetTeam.name });
      setPassword("");
      onPath(null);
      await onImported();
    } catch (err) {
      // El archivo sigue elegido: se puede corregir la contraseña y reintentar.
      setError(errorMessage(err));
    } finally {
      onBusy(false);
    }
  };

  return (
    <form id="backup-form" className="form" onSubmit={submit} noValidate>
      <p className="modal__text">
        {tRich("backup.importIntro", { ext: <span className="mono">.sshpro</span> })}
      </p>
      {done && (
        <div className="backup__done" role="status">
          <strong>{t("backup.importDone", { team: done.team })}</strong>
          <span>
            {t("backup.importSummary", {
              hosts: t("backup.countHosts", { count: done.summary.hosts }),
              categories: t("backup.countCategories", { count: done.summary.categories }),
              keys: t("backup.countKeys", { count: done.summary.keys }),
            })}
          </span>
        </div>
      )}
      {path === null ? (
        <div className="backup__pick">
          <button type="button" className="btn" disabled={busy} onClick={() => void pick()} data-autofocus>
            <IconUpload /> {done ? t("backup.pickAnother") : t("backup.pickFile")}
          </button>
        </div>
      ) : (
        <>
          <div className="field">
            <span className="field__label">{t("backup.file")}</span>
            <div className="backup__file">
              <span className="mono backup__path">{path}</span>
              <button type="button" className="btn btn--sm" disabled={busy} onClick={() => void pick()}>
                {t("backup.change")}
              </button>
            </div>
          </div>
          <div className="form__grid">
            <label className="field">
              <span className="field__label">{t("backup.filePassword")}</span>
              <input
                type="password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  setError(null);
                }}
                aria-invalid={Boolean(error)}
                autoComplete="off"
                disabled={busy}
                autoFocus
              />
            </label>
            <label className="field">
              <span className="field__label">{t("backup.importInto")}</span>
              <select value={targetTeam?.id ?? ""} onChange={(e) => setTarget(e.target.value)} disabled={busy}>
                {writable.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} · {teamSubtitle(t)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p className="muted field__hint">
            {t("backup.importHint")}
          </p>
        </>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** Exportar la bóveda a un archivo cifrado e importarla desde uno. */
export function BackupDialog({ teams, onImported, onClose }: Props) {
  const [tab, setTab] = useState<BackupTab>("export");
  const [busy, setBusy] = useState(false);
  // Archivo elegido para importar: vive aquí para decidir el botón del pie.
  const [path, setPath] = useState<string | null>(null);

  return (
    <Modal
      title={t("backup.title")}
      icon={<IconDownload size={20} />}
      onClose={() => {
        if (!busy) onClose();
      }}
      width={560}
      footer={
        <>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            {t("common.close")}
          </button>
          {tab === "export" ? (
            <button type="submit" form="backup-form" className="btn btn--primary" disabled={busy}>
              {busy ? t("backup.exporting") : t("backup.exportEllipsis")}
            </button>
          ) : (
            path !== null && (
              <button type="submit" form="backup-form" className="btn btn--primary" disabled={busy}>
                {busy ? t("common.importing") : t("common.import")}
              </button>
            )
          )}
        </>
      }
    >
      <div className="backup">
        <div className="segmented backup__tabs" role="tablist" aria-label={t("backup.tabsAria")}>
          {(
            [
              ["export", t("backup.export")],
              ["import", t("common.import")],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={tab === value}
              className={tab === value ? "is-active" : ""}
              disabled={busy}
              onClick={() => setTab(value)}
            >
              {label}
            </button>
          ))}
        </div>
        {tab === "export" ? (
          <ExportForm teams={teams} busy={busy} onBusy={setBusy} />
        ) : (
          <ImportForm
            teams={teams}
            busy={busy}
            onBusy={setBusy}
            path={path}
            onPath={setPath}
            onImported={onImported}
          />
        )}
      </div>
    </Modal>
  );
}
