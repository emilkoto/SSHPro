import type {
  AccountState,
  AppInfo,
  Category,
  CategoryInput,
  Host,
  HostInput,
  Id,
  Invite,
  Member,
  RegisterResult,
  Role,
  ServerInfo,
  SessionEvent,
  SessionRequest,
  SshKey,
  SyncStatus,
  Team,
  Vault,
} from "./types";

/** Deja de escuchar un evento global. */
export type Unlisten = () => void;

/** Interfaz tipada sobre los comandos de docs/ipc.md. Los errores rechazan con un string legible. */
export interface Backend {
  /** true cuando se usa la implementación simulada (fuera de Tauri). */
  readonly isMock: boolean;

  appInfo(): Promise<AppInfo>;
  vaultGet(): Promise<Vault>;
  hostSave(host: HostInput): Promise<Host>;
  hostDelete(id: Id): Promise<void>;
  hostForgetPassword(id: Id): Promise<Host>;
  categorySave(category: CategoryInput): Promise<Category>;
  categoryDelete(id: Id): Promise<void>;

  /** El núcleo abre el selector de archivos nativo y lee la clave; null = cancelado. `teamId` null = personal. */
  keyImport(teamId: Id | null): Promise<SshKey | null>;
  keyRename(id: Id, name: string): Promise<SshKey>;
  keyForgetPassphrase(id: Id): Promise<SshKey>;
  /** Rechaza si algún host usa la clave. */
  keyDelete(id: Id): Promise<void>;

  /** Devuelve el id de sesión de inmediato; el progreso llega por `onEvent` (puede empezar antes de resolver). */
  sessionOpen(request: SessionRequest, onEvent: (event: SessionEvent) => void): Promise<Id>;
  sessionWrite(sessionId: Id, data: string): Promise<void>;
  sessionResize(sessionId: Id, cols: number, rows: number): Promise<void>;
  sessionClose(sessionId: Id): Promise<void>;
  sessionAnswerHostKey(sessionId: Id, accept: boolean): Promise<void>;
  sessionAnswerSecret(sessionId: Id, secret: string | null, remember: boolean): Promise<void>;

  accountGet(): Promise<AccountState>;
  serversSet(servers: string[]): Promise<AccountState>;
  serverCheck(url: string): Promise<ServerInfo>;
  /** La clave de recuperación se muestra una sola vez. */
  accountRegister(email: string, password: string, inviteToken: string): Promise<RegisterResult>;
  accountLogin(email: string, password: string): Promise<AccountState>;
  /** Con cambios sin subir falla salvo `force`. Borra los datos locales de la cuenta. */
  accountLogout(force: boolean): Promise<void>;

  syncStatus(): Promise<SyncStatus>;
  /** Lanza un ciclo; el resultado llega por `onSyncStatus`. */
  syncNow(): Promise<void>;

  teamCreate(name: string): Promise<Team>;
  teamRename(id: Id, name: string): Promise<Team>;
  teamMembers(teamId: Id): Promise<Member[]>;
  teamAddMember(teamId: Id, email: string, role: Role): Promise<Member>;
  inviteCreate(email: string): Promise<Invite>;

  /** Evento global `sync_status`: cada cambio de estado de la sincronización. */
  onSyncStatus(cb: (status: SyncStatus) => void): Promise<Unlisten>;
  /** Evento global `vault_changed`: hay que volver a pedir `vaultGet`. */
  onVaultChanged(cb: () => void): Promise<Unlisten>;
}
