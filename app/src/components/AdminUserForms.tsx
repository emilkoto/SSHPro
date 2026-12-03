import { useEffect, useRef, useState, type FormEvent } from "react";
import { backend, errorMessage, type AdminUser, type Id, type Role, type Team, type TeamGrant } from "../ipc";
import { MIN_PASSWORD, ROLE_LABEL, generateTempPassword, validEmail } from "../account";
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
    const t = window.setTimeout(() => setCopied("idle"), 2500);
    return () => window.clearTimeout(t);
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
        Contraseña temporal <span className="muted">— mínimo {MIN_PASSWORD} caracteres</span>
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
          <IconRefresh /> Generar
        </button>
        <button type="button" className="btn" disabled={disabled || !value} onClick={() => void copy()}>
          {copied === "copied" ? <IconCheck /> : <IconCopy />}
          {copied === "copied" ? "Copiada" : "Copiar"}
        </button>
      </div>
      {error && <span className="form-error">{error}</span>}
      {copied === "failed" && (
        <span className="form-error" role="alert">
          No se pudo copiar: el texto queda seleccionado, cópialo a mano.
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
        No administras ningún team compartido. Puedes crear uno en la pestaña «Teams» y añadir
        después a esta persona desde la gestión del team.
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
              aria-label={`Rol en ${team.name}`}
              onChange={(e) => onChange({ ...value, [team.id]: e.target.value as Role })}
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABEL[r]}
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
    if (!validEmail(email)) found.email = "Escribe un correo válido.";
    if (password.length < MIN_PASSWORD) {
      found.password = `La contraseña temporal debe tener al menos ${MIN_PASSWORD} caracteres.`;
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
      title="Nuevo usuario"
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
            Cancelar
          </button>
          <button type="submit" form="user-create-form" className="btn btn--primary" disabled={busy}>
            {busy ? "Creando usuario…" : "Crear usuario"}
          </button>
        </>
      }
    >
      <form id="user-create-form" className="form" onSubmit={submit} noValidate>
        <p className="modal__text">
          La persona entra con este correo y la contraseña temporal, y la app le obliga a elegir
          la suya en el primer acceso.
        </p>
        <label className="field">
          <span className="field__label">Correo</span>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            aria-invalid={Boolean(errors.email)}
            placeholder="persona@ejemplo.net"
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
          Administrador del servidor
          <span className="muted">— podrá crear y gestionar usuarios</span>
        </label>
        <div className="field">
          <span className="field__label">Teams</span>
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
      adminTeams.filter((t) => user.team_ids.includes(t.id)).map((t) => [t.id, "member" as Role]),
    ),
  );
  /** Su rol actual en cada team premarcado se lee del servidor antes de dejar confirmar. */
  const [rolesState, setRolesState] = useState<"loading" | "ready" | "partial">("loading");
  const [passwordError, setPasswordError] = useState<string | undefined>();
  const [serverError, setServerError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const adminIds = adminTeams.map((t) => t.id);
  const otherTeams = user.team_ids.filter((id) => !adminIds.includes(id)).length;

  useEffect(() => {
    let alive = true;
    const current = adminTeams.filter((t) => user.team_ids.includes(t.id));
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
      setPasswordError(`La contraseña temporal debe tener al menos ${MIN_PASSWORD} caracteres.`);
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

  return (
    <Modal
      title="Restablecer contraseña"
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
            Cancelar
          </button>
          <button
            type="submit"
            form="user-reset-form"
            className="btn btn--danger"
            disabled={busy || rolesState === "loading"}
          >
            {busy ? "Restableciendo…" : "Restablecer y borrar sus datos personales"}
          </button>
        </>
      }
    >
      <form id="user-reset-form" className="form" onSubmit={submit} noValidate>
        <div className="alert alert--danger reset-warning" role="alert">
          <p>
            <strong>
              {user.email} PIERDE todos sus hosts y claves personales, para siempre.
            </strong>
          </p>
          <p>
            Su team personal va cifrado con su contraseña: al restablecerla no se puede recuperar.
            Además <strong>sale de todos los teams que no marques abajo</strong>
            {otherTeams > 0 && (
              <>
                , incluidos {otherTeams === 1 ? "otro team" : `otros ${otherTeams} teams`} que tú
                no administras y que no podrás devolverle
              </>
            )}
            . No se puede deshacer.
          </p>
        </div>
        <TempPasswordField value={password} onChange={setPassword} error={passwordError} disabled={busy} />
        <div className="field">
          <span className="field__label">
            Teams que conserva{" "}
            {rolesState === "loading" && <span className="muted">— leyendo sus roles actuales…</span>}
          </span>
          <TeamGrantPicker
            teams={adminTeams}
            value={grants}
            onChange={setGrants}
            disabled={busy || rolesState === "loading"}
          />
          {rolesState === "partial" && (
            <span className="form-error" role="alert">
              No se pudo leer su rol actual en algún team: revisa los roles antes de continuar.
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
      title={handover.reset ? "Contraseña restablecida" : "Usuario creado"}
      icon={<IconCheck size={20} />}
      onClose={() => {}}
      width={520}
      footer={
        <button type="button" className="btn btn--primary" onClick={onDone}>
          Hecho, ya la he entregado
        </button>
      }
    >
      <div className="account">
        <p className="modal__text">
          Entrega estos datos a la persona por un canal seguro. Al entrar, la app le pedirá que
          elija su propia contraseña.
        </p>
        <dl className="facts account__facts">
          <dt>Correo</dt>
          <dd>{handover.email}</dd>
        </dl>
        <div className="field">
          <span className="field__label">Contraseña temporal</span>
          <CopyField value={handover.password} label="Contraseña temporal" />
        </div>
        <p className="alert alert--warn">
          <strong>La contraseña temporal no se volverá a mostrar.</strong> Si se pierde antes del
          primer acceso, tendrás que restablecerla.
        </p>
      </div>
    </Modal>
  );
}
