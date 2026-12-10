import { useEffect, useRef, useState, type FormEvent } from "react";
import { backend, errorMessage, type AdminUser, type Id, type Role, type Team, type TeamGrant } from "../ipc";
import { MIN_PASSWORD, generateTempPassword, roleLabel, validEmail } from "../account";
import { t, tRich } from "../i18n";
import { IconCheck, IconCopy, IconRefresh, IconUser } from "../icons";
import { CopyField } from "./CopyField";
import { Modal } from "./Modal";

const ROLES: Role[] = ["member", "readonly", "admin"];

/** Teams marcados y con qué rol. */
export type Grants = Record<Id, Role>;

const toGrants = (grants: Grants): TeamGrant[] =>
  Object.entries(grants).map(([team_id, role]) => ({ team_id, role }));

type PasswordProps = {
  value: string;
  onChange: (value: string) => void;
  error?: string;
  disabled?: boolean;
};

/** Contraseña temporal a la vista (hay que entregarla), con «Generar» y «Copiar». */
export function TempPasswordField({ value, onChange, error, disabled }: PasswordProps) {
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (copied === "idle") return;
    const timer = window.setTimeout(() => setCopied("idle"), 2500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied("copied");
    } catch {
      // Sin permiso de portapapeles: se copia la selección del campo.
      inputRef.current?.select();
      setCopied(document.execCommand("copy") ? "copied" : "failed");
    }
  };

  return (
    <div className="field">
      <label className="field__label" htmlFor="temp-password">
        {t("account.tempPassword")}{" "}
        <span className="muted">{t("account.minChars", { min: MIN_PASSWORD })}</span>
      </label>
      <div className="temp-password">
        <input
          id="temp-password"
          ref={inputRef}
          className="mono"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={Boolean(error)}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          disabled={disabled}
        />
        <button
          type="button"
          className="btn"
          disabled={disabled}
          onClick={() => onChange(generateTempPassword())}
        >
          <IconRefresh /> {t("admin.generate")}
        </button>
        <button type="button" className="btn" disabled={disabled || !value} onClick={() => void copy()}>
          {copied === "copied" ? <IconCheck /> : <IconCopy />}
          {copied === "copied" ? t("admin.copied") : t("common.copy")}
        </button>
      </div>
      {error && <span className="form-error">{error}</span>}
      {copied === "failed" && (
        <span className="form-error" role="alert">
          {t("admin.copyFailed")}
        </span>
      )}
    </div>
  );
}

type PickerProps = {
  /** Teams compartidos donde quien asigna es administrador. */
  teams: Team[];
  value: Grants;
  onChange: (value: Grants) => void;
  disabled?: boolean;
};

export function TeamGrantPicker({ teams, value, onChange, disabled }: PickerProps) {
  if (teams.length === 0) {
    return (
      <p className="muted field__hint">
        {t("admin.noAdminTeams")}
      </p>
    );
  }
  return (
    <ul className="grants">
      {teams.map((team) => {
        const role = value[team.id];
        return (
          <li key={team.id} className="grants__item">
            <label className="check">
              <input
                type="checkbox"
                checked={role !== undefined}
                disabled={disabled}
                onChange={(e) => {
                  const next = { ...value };
                  if (e.target.checked) next[team.id] = "member";
                  else delete next[team.id];
                  onChange(next);
                }}
              />
              <span className="grants__name">{team.name}</span>
            </label>
            <select
              value={role ?? "member"}
              disabled={disabled || role === undefined}
              aria-label={t("admin.roleIn", { team: team.name })}
              onChange={(e) => onChange({ ...value, [team.id]: e.target.value as Role })}
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {roleLabel(r)}
                </option>
              ))}
            </select>
          </li>
        );
      })}
    </ul>
  );
}

/** Lo que hay que entregar al usuario; la contraseña no se vuelve a mostrar. */
export type Handover = { email: string; password: string; reset: boolean };

type CreateProps = {
  adminTeams: Team[];
  onCreated: (user: AdminUser, handover: Handover) => void;
  onCancel: () => void;
};

export function UserCreateDialog({ adminTeams, onCreated, onCancel }: CreateProps) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState(generateTempPassword);
  const [serverAdmin, setServerAdmin] = useState(false);
  const [grants, setGrants] = useState<Grants>({});
  const [errors, setErrors] = useState<{ email?: string; password?: string }>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const found: typeof errors = {};
    if (!validEmail(email)) found.email = t("account.invalidEmail");
    if (password.length < MIN_PASSWORD) {
      found.password = t("admin.tempPasswordTooShort", { min: MIN_PASSWORD });
    }
    setErrors(found);
    if (Object.keys(found).length > 0) return;

    setBusy(true);
    setServerError(null);
    try {
      const address = email.trim();
      const user = await backend.adminUserCreate(address, password, serverAdmin, toGrants(grants));
      const handover = { email: user.email || address, password, reset: false };
      setPassword("");
      onCreated(user, handover);
    } catch (err) {
      setServerError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t("admin.newUser")}
      icon={<IconUser size={20} />}
      onClose={() => {
        if (!busy) onCancel();
      }}
      width={560}
      footer={
        <>
          {serverError && (
            <span className="form-error form-error--footer" role="alert">
              {serverError}
            </span>
          )}
          <button type="button" className="btn" onClick={onCancel} disabled={busy}>
            {t("common.cancel")}
          </button>
          <button type="submit" form="user-create-form" className="btn btn--primary" disabled={busy}>
            {busy ? t("admin.creatingUser") : t("admin.createUser")}
          </button>
        </>
      }
    >
      <form id="user-create-form" className="form" onSubmit={submit} noValidate>
        <p className="modal__text">
          {t("admin.createIntro")}
        </p>
        <label className="field">
          <span className="field__label">{t("common.email")}</span>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            aria-invalid={Boolean(errors.email)}
            placeholder={t("members.emailPlaceholder")}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            disabled={busy}
            data-autofocus
          />
          {errors.email && <span className="form-error">{errors.email}</span>}
        </label>
        <TempPasswordField value={password} onChange={setPassword} error={errors.password} disabled={busy} />
        <label className="check">
          <input
            type="checkbox"
            checked={serverAdmin}
            disabled={busy}
            onChange={(e) => setServerAdmin(e.target.checked)}
          />
          {t("admin.serverAdminCheck")}
          <span className="muted">{t("admin.serverAdminCheckHint")}</span>
        </label>
        <div className="field">
          <span className="field__label">{t("common.teams")}</span>
          <TeamGrantPicker teams={adminTeams} value={grants} onChange={setGrants} disabled={busy} />
        </div>
      </form>
    </Modal>
  );
}

type ResetProps = {
  user: AdminUser;
  adminTeams: Team[];
  onReset: (user: AdminUser, handover: Handover) => void;
  onCancel: () => void;
};

export function UserResetDialog({ user, adminTeams, onReset, onCancel }: ResetProps) {
  const [password, setPassword] = useState(generateTempPassword);
  // Premarcados: los teams en los que está y que quien restablece administra.
  const [grants, setGrants] = useState<Grants>(() =>
    Object.fromEntries(
      adminTeams.filter((team) => user.team_ids.includes(team.id)).map((team) => [team.id, "member" as Role]),
    ),
  );
  /** Su rol actual en cada team premarcado se lee del servidor antes de dejar confirmar. */
  const [rolesState, setRolesState] = useState<"loading" | "ready" | "partial">("loading");
  const [passwordError, setPasswordError] = useState<string | undefined>();
  const [serverError, setServerError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const adminIds = adminTeams.map((team) => team.id);
  const otherTeams = user.team_ids.filter((id) => !adminIds.includes(id)).length;

  useEffect(() => {
    let alive = true;
    const current = adminTeams.filter((team) => user.team_ids.includes(team.id));
    void Promise.all(
      current.map((team) =>
        backend.teamMembers(team.id).then(
          (list) => [team.id, list.find((m) => m.user_id === user.user_id)?.role ?? null] as const,
          () => [team.id, null] as const,
        ),
      ),
    ).then((found) => {
      if (!alive) return;
      setGrants((prev) => {
        const next = { ...prev };
        for (const [id, role] of found) if (role && next[id] !== undefined) next[id] = role;
        return next;
      });
      setRolesState(found.some(([, role]) => role === null) ? "partial" : "ready");
    });
    return () => {
      alive = false;
    };
    // Solo al abrir: el usuario y los teams no cambian mientras el diálogo está abierto.
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || rolesState === "loading") return;
    if (password.length < MIN_PASSWORD) {
      setPasswordError(t("admin.tempPasswordTooShort", { min: MIN_PASSWORD }));
      return;
    }
    setPasswordError(undefined);
    setBusy(true);
    setServerError(null);
    try {
      const updated = await backend.adminUserReset(user.user_id, password, toGrants(grants));
      const handover = { email: user.email, password, reset: true };
      setPassword("");
      onReset(updated, handover);
    } catch (err) {
      setServerError(errorMessage(err));
      setBusy(false);
    }
  };

  const leaves = <strong>{t("admin.reset.leaves")}</strong>;

  return (
    <Modal
      title={t("admin.reset.title")}
      tone="danger"
      onClose={() => {
        if (!busy) onCancel();
      }}
      width={560}
      footer={
        <>
          {serverError && (
            <span className="form-error form-error--footer" role="alert">
              {serverError}
            </span>
          )}
          <button type="button" className="btn" onClick={onCancel} disabled={busy} data-autofocus>
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            form="user-reset-form"
            className="btn btn--danger"
            disabled={busy || rolesState === "loading"}
          >
            {busy ? t("admin.reset.busy") : t("admin.reset.confirm")}
          </button>
        </>
      }
    >
      <form id="user-reset-form" className="form" onSubmit={submit} noValidate>
        <div className="alert alert--danger reset-warning" role="alert">
          <p>
            <strong>{t("admin.reset.loses", { email: user.email })}</strong>
          </p>
          <p>
            {otherTeams > 0
              ? tRich("admin.reset.bodyOthers", { count: otherTeams, leaves })
              : tRich("admin.reset.body", { leaves })}
          </p>
        </div>
        <TempPasswordField value={password} onChange={setPassword} error={passwordError} disabled={busy} />
        <div className="field">
          <span className="field__label">
            {t("admin.reset.teamsKept")}{" "}
            {rolesState === "loading" && <span className="muted">{t("admin.reset.readingRoles")}</span>}
          </span>
          <TeamGrantPicker
            teams={adminTeams}
            value={grants}
            onChange={setGrants}
            disabled={busy || rolesState === "loading"}
          />
          {rolesState === "partial" && (
            <span className="form-error" role="alert">
              {t("admin.reset.partial")}
            </span>
          )}
        </div>
      </form>
    </Modal>
  );
}

/** Tras crear o restablecer: correo y contraseña temporal para entregar. Se muestra una sola vez. */
export function HandoverDialog({ handover, onDone }: { handover: Handover; onDone: () => void }) {
  return (
    <Modal
      title={handover.reset ? t("admin.handover.titleReset") : t("admin.handover.titleCreated")}
      icon={<IconCheck size={20} />}
      onClose={() => {}}
      width={520}
      footer={
        <button type="button" className="btn btn--primary" onClick={onDone}>
          {t("admin.handover.done")}
        </button>
      }
    >
      <div className="account">
        <p className="modal__text">
          {t("admin.handover.intro")}
        </p>
        <dl className="facts account__facts">
          <dt>{t("common.email")}</dt>
          <dd>{handover.email}</dd>
        </dl>
        <div className="field">
          <span className="field__label">{t("account.tempPassword")}</span>
          <CopyField value={handover.password} label={t("account.tempPassword")} />
        </div>
        <p className="alert alert--warn">
          <strong>{t("admin.handover.warningLead")}</strong> {t("admin.handover.warningBody")}
        </p>
      </div>
    </Modal>
  );
}
