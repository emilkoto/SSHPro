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

/** Clave privada importada. El contenido nunca sale del núcleo. */
export type SshKey = {
  id: Id;
  name: string;
  key_type: string | null;
  fingerprint: string | null;
  encrypted: boolean;
  passphrase_saved: boolean;
};

export type Host = {
  id: Id;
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

export type HostInput = Omit<Host, "id" | "password_saved" | "endpoints"> & {
  id?: Id;
  endpoints: EndpointInput[];
};

export type Category = { id: Id; name: string; parent_id: Id | null };
export type CategoryInput = { id?: Id; name: string; parent_id: Id | null };

export type Vault = { categories: Category[]; hosts: Host[]; keys: SshKey[] };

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
