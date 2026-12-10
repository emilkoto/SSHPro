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
  /** La passphrase va guardada con la clave y se sincroniza con ella: nadie que tenga la clave tiene que escribirla. */
  passphrase_shared: boolean;
  /** Línea OpenSSH ("ssh-ed25519 AAAA… comentario"); null si no se conoce. */
  public_key: string | null;
};

export type KeyAlgorithm =
  | "ed25519" // recomendada
  | "ecdsa-p256"
  | "ecdsa-p384"
  | "ecdsa-p521"
  | "rsa-3072"
  | "rsa-4096";

export type ImportSummary = { categories: number; hosts: number; keys: number };
export type Language = "es" | "en";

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
  /** Segundos Unix de la última conexión desde este equipo (no se sincroniza). */
  last_connected: number | null;
};

export type EndpointInput = Omit<Endpoint, "id"> & { id?: Id };

export type HostInput = Omit<
  Host,
  "id" | "team_id" | "password_saved" | "last_connected" | "endpoints"
> & {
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

export type SessionKind = "terminal" | "sftp";

export type SessionRequest = {
  host_id: Id;
  endpoint_id: Id | null;
  /** Se ignoran en una sesión SFTP. */
  cols: number;
  rows: number;
  /** Por defecto "terminal". */
  kind?: SessionKind;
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
  | { type: "closed"; reason: string | null; exit_status: number | null }
  // Último evento para una ventana que soltó la sesión (`session_detach`):
  | { type: "detached" }
  // Solo en sesiones SFTP:
  | { type: "sftp_ready"; home: string }
  | { type: "transfer"; transfer: Transfer };

export type FileKind = "file" | "dir" | "symlink" | "other";

export type FileEntry = {
  name: string;
  /** Ruta absoluta en el servidor. */
  path: string;
  kind: FileKind;
  /** Bytes. */
  size: number;
  /** Segundos Unix. */
  modified: number | null;
  /** Bits de modo Unix (0o644 = 420). */
  permissions: number | null;
};

export type TransferState = "queued" | "running" | "done" | "error" | "cancelled";

export type Transfer = {
  id: Id;
  direction: "upload" | "download";
  /** Nombre del archivo o carpeta de primer nivel. */
  name: string;
  local_path: string;
  remote_path: string;
  state: TransferState;
  /** Bytes. */
  transferred: number;
  /** Bytes (de una carpeta: suma de sus archivos). */
  total: number;
  error: string | null;
};

/** `path` es la ruta canónica; las carpetas van primero, por nombre. */
export type SftpListing = { path: string; entries: FileEntry[] };
export type SftpText = { content: string; size: number; modified: number | null };

/** Una ventana de la app. `title` es el título nativo. */
export type WindowInfo = { label: string; title: string; current: boolean };
/** Punto de la pantalla en píxeles lógicos (`screenX`/`screenY` de un evento). */
export type ScreenPoint = { x: number; y: number };
/** Ventana bajo un punto; `strip`: el punto cae en su barra de título o de pestañas. */
export type WindowHit = { label: string; current: boolean; strip: boolean };
/** Panel local: `path` canónico de este equipo; `parent` es null en una raíz. */
export type LocalListing = { path: string; parent: string | null; entries: FileEntry[] };

export type UpdateInfo = {
  /** Versión disponible, p. ej. "0.2.0". */
  version: string;
  current_version: string;
  notes: string | null;
  /** ISO 8601. */
  date: string | null;
};

export type UpdateEvent =
  | { type: "progress"; downloaded: number; total: number | null } // bytes
  | { type: "installing" };
