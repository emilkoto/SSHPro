import type {
  AccountState,
  AdminUser,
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
  SftpListing,
  SftpText,
  SshKey,
  SyncStatus,
  Team,
  TeamGrant,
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

  // SFTP: `sessionId` es el de una sesión abierta con `kind: "sftp"`, después de `sftp_ready`.
  sftpList(sessionId: Id, path: string): Promise<SftpListing>;
  sftpMkdir(sessionId: Id, path: string): Promise<void>;
  /** También mueve. */
  sftpRename(sessionId: Id, from: string, to: string): Promise<void>;
  /** Las carpetas se borran con su contenido. */
  sftpDelete(sessionId: Id, path: string): Promise<void>;
  /** Una transferencia por ruta local; devuelve sus ids. El avance llega por el evento `transfer`. */
  sftpUpload(sessionId: Id, localPaths: string[], remoteDir: string): Promise<Id[]>;
  /** Abre el selector de archivos nativo; vacío si se cancela. */
  sftpPickUpload(sessionId: Id, remoteDir: string): Promise<Id[]>;
  /** Abre el selector nativo de carpeta de destino; vacío si se cancela. */
  sftpDownload(sessionId: Id, remotePaths: string[]): Promise<Id[]>;
  sftpCancel(sessionId: Id, transferId: Id): Promise<void>;
  /** Rechaza si pasa de 2 MiB o no es texto UTF-8. */
  sftpReadText(sessionId: Id, path: string): Promise<SftpText>;
  /** Crea o sobrescribe, conservando permisos si existía. */
  sftpWriteText(sessionId: Id, path: string, content: string): Promise<void>;

  accountGet(): Promise<AccountState>;
  serversSet(servers: string[]): Promise<AccountState>;
  serverCheck(url: string): Promise<ServerInfo>;
  /** Solo para el primer administrador: `inviteToken` es el código de arranque del servidor. La clave de recuperación se muestra una sola vez. */
  accountRegister(email: string, password: string, inviteToken: string): Promise<RegisterResult>;
  accountLogin(email: string, password: string): Promise<AccountState>;
  /** Con cambios sin subir falla salvo `force`. Borra los datos locales de la cuenta. */
  accountLogout(force: boolean): Promise<void>;

  /** Primer inicio de sesión con contraseña temporal: la cambia y regenera la clave personal. */
  accountSetPassword(currentPassword: string, newPassword: string): Promise<RegisterResult>;

  syncStatus(): Promise<SyncStatus>;
  /** Lanza un ciclo; el resultado llega por `onSyncStatus`. */
  syncNow(): Promise<void>;

  teamCreate(name: string): Promise<Team>;
  teamRename(id: Id, name: string): Promise<Team>;
  teamMembers(teamId: Id): Promise<Member[]>;
  teamAddMember(teamId: Id, email: string, role: Role): Promise<Member>;
  /** Rota la clave del team y recifra sus elementos: puede tardar. */
  teamRemoveMember(teamId: Id, userId: Id): Promise<void>;
  teamSetRole(teamId: Id, userId: Id, role: Role): Promise<Member>;
  /** Solo `admin`; no aplica al personal. */
  teamDelete(id: Id): Promise<void>;
  /** Ya no se usa en la interfaz (los usuarios los da de alta un administrador). */
  inviteCreate(email: string): Promise<Invite>;

  adminUsers(): Promise<AdminUser[]>;
  /** `password` es temporal; `teams` solo admite teams donde quien llama es `admin`. */
  adminUserCreate(
    email: string,
    password: string,
    isServerAdmin: boolean,
    teams: TeamGrant[],
  ): Promise<AdminUser>;
  /** `null` = no cambiar. No se puede aplicar a uno mismo. */
  adminUserUpdate(
    userId: Id,
    disabled: boolean | null,
    isServerAdmin: boolean | null,
  ): Promise<AdminUser>;
  /** El usuario pierde su team personal y sale de todos los teams salvo los de `teams`. */
  adminUserReset(userId: Id, password: string, teams: TeamGrant[]): Promise<AdminUser>;

  /** Evento global `sync_status`: cada cambio de estado de la sincronización. */
  onSyncStatus(cb: (status: SyncStatus) => void): Promise<Unlisten>;
  /** Evento global `vault_changed`: hay que volver a pedir `vaultGet`. */
  onVaultChanged(cb: () => void): Promise<Unlisten>;
}
