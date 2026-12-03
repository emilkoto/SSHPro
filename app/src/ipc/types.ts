// Tipos del contrato IPC (docs/ipc.md). Los nombres de campo van en snake_case.

export type Id = string;

export type Endpoint = {
  id: Id;
  label: string;
  address: string;
  port: number;
};

export type AuthMethod =
  | { type: "password" }
  | { type: "key"; key_id: Id } // clave guardada en la app
  | { type: "key_file"; path: string }; // archivo de este equipo

export type Role = "admin" | "member" | "readonly";

/** El team personal existe siempre (también sin cuenta) y va el primero. */
export type Team = { id: Id; name: string; personal: boolean; role: Role };

/** Clave privada importada. El contenido nunca sale del núcleo. */
export type SshKey = {
  id: Id;
  team_id: Id;
  name: string;
  key_type: string | null;
  fingerprint: string | null;
  encrypted: boolean;
  passphrase_saved: boolean;
};

export type Host = {
  id: Id;
  team_id: Id;
  name: string;
  category_id: Id | null;
  endpoints: Endpoint[];
  username: string;
  auth: AuthMethod;
  tags: string[];
  notes: string;
  password_saved: boolean;
};

export type EndpointInput = Omit<Endpoint, "id"> & { id?: Id };

export type HostInput = Omit<Host, "id" | "team_id" | "password_saved" | "endpoints"> & {
  id?: Id;
  /** Solo al crear; por defecto el team personal. */
  team_id?: Id;
  endpoints: EndpointInput[];
};

export type Category = { id: Id; team_id: Id; name: string; parent_id: Id | null };
/** `team_id` solo al crear; por defecto el team personal. */
export type CategoryInput = { id?: Id; team_id?: Id; name: string; parent_id: Id | null };

export type Vault = { teams: Team[]; categories: Category[]; hosts: Host[]; keys: SshKey[] };

export type AccountState = {
  signed_in: boolean;
  /** Cuenta creada o restablecida por un administrador: la app se bloquea hasta `account_set_password`. */
  must_change_password: boolean;
  /** Con sesión, pero el servidor la rechazó: hay que volver a escribir la contraseña. */
  needs_login: boolean;
  email: string | null;
  /** Administrador del servidor: da de alta y gestiona usuarios. */
  is_server_admin: boolean;
  device_name: string;
  /** Huella de la clave pública del usuario (para verificar con compañeros). */
  key_fingerprint: string | null;
  /** URLs del backend, por orden de preferencia. */
  servers: string[];
};

export type SyncState = "local" | "syncing" | "synced" | "offline" | "error";

export type SyncStatus = {
  state: SyncState;
  /** Cambios locales sin subir. */
  pending: number;
  /** Versiones locales que perdieron un conflicto. */
  conflicts: number;
  /** Segundos Unix. */
  last_sync: number | null;
  message: string | null;
  /** URL en uso. */
  server: string | null;
};

export type Member = {
  user_id: Id;
  email: string;
  role: Role;
  key_fingerprint: string;
  added_at: string;
};

/** Usuario del servidor, tal como lo ve un administrador. */
export type AdminUser = {
  user_id: Id;
  email: string;
  is_server_admin: boolean;
  disabled: boolean;
  /** Aún no ha entrado con su contraseña temporal. */
  must_change_password: boolean;
  /** ISO 8601. */
  created_at: string;
  key_fingerprint: string;
  /** Teams compartidos a los que pertenece; puede incluir teams que quien consulta no ve. */
  team_ids: Id[];
};

export type TeamGrant = { team_id: Id; role: Role };

export type ServerInfo = { version: string };
export type RegisterResult = { recovery_key: string };
export type Invite = { token: string; expires_at: string };

export type AppInfo = { version: string; core_version: string };

export type SessionRequest = {
  host_id: Id;
  endpoint_id: Id | null;
  cols: number;
  rows: number;
};

export type SessionStage = "probing" | "connecting" | "authenticating" | "connected";

export type HostKeyPromptEvent = {
  type: "host_key_prompt";
  host: string;
  port: number;
  key_type: string;
  fingerprint: string;
  previous_fingerprint: string | null;
};

export type SecretPromptEvent = {
  type: "secret_prompt";
  kind: "password" | "passphrase";
  retry: boolean;
};

export type SessionEvent =
  | { type: "status"; stage: SessionStage; endpoint_label: string | null }
  | HostKeyPromptEvent
  | SecretPromptEvent
  | { type: "data"; data: string }
  | { type: "closed"; reason: string | null; exit_status: number | null };
