import type {
  AccountState,
  AdminUser,
  AppInfo,
  Category,
  CategoryInput,
  Host,
  HostInput,
  Id,
  ImportSummary,
  Invite,
  KeyAlgorithm,
  Language,
  LocalListing,
  Member,
  RegisterResult,
  Role,
  ScreenPoint,
  ServerInfo,
  SessionEvent,
  SessionRequest,
  SftpListing,
  SftpText,
  SshKey,
  SyncStatus,
  Team,
  TeamGrant,
  UpdateEvent,
  UpdateInfo,
  Vault,
  WindowHit,
  WindowInfo,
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
  /** Clave pegada como texto. `publicKey` solo hace falta para claves PEM antiguas cifradas. */
  keyAdd(
    teamId: Id | null,
    name: string,
    privateKey: string,
    publicKey: string | null,
  ): Promise<SshKey>;
  /** Par nuevo; `public_key` viene relleno. RSA tarda unos segundos. */
  keyGenerate(
    teamId: Id | null,
    name: string,
    algorithm: KeyAlgorithm,
    passphrase: string | null,
    /** Guardar la passphrase con la clave (ver `keySetPassphrase`). */
    keepPassphrase: boolean,
  ): Promise<SshKey>;
  /**
   * Guarda la passphrase con la clave, para que se sincronice con ella y nadie que la tenga
   * deba escribirla; con null, la quita. Rechaza si la passphrase no abre la clave.
   */
  keySetPassphrase(id: Id, passphrase: string | null): Promise<SshKey>;
  /** Añade o cambia la pública de una clave guardada. */
  keySetPublic(id: Id, publicKey: string): Promise<SshKey>;
  /** No falla si está en uso: los hosts que la usaban pasan a contraseña. */
  keyDelete(id: Id): Promise<void>;

  /** Mover un host de categoría (arrastrar y soltar); null = raíz. */
  hostSetCategory(id: Id, categoryId: Id | null): Promise<Host>;
  /** Copia en el mismo team y categoría, con su contraseña recordada. */
  hostDuplicate(id: Id, name: string): Promise<Host>;
  /** Copia el host a otro team (a la raíz), con su clave guardada si la usa. */
  hostPublish(id: Id, teamId: Id): Promise<Host>;

  /** Abre «Guardar como»; devuelve la ruta o null si se cancela. `teamId` null = todos los teams. */
  exportVault(teamId: Id | null, password: string): Promise<string | null>;
  /** Selector de archivo de exportación; null = cancelado. */
  importPick(): Promise<string | null>;
  /** Todo entra en un solo team (`teamId` null = personal). */
  importVault(path: string, teamId: Id | null, password: string): Promise<ImportSummary>;
  /** Idioma de los mensajes de error y diálogos nativos del núcleo. */
  appSetLanguage(language: Language): Promise<void>;

  /** Devuelve el id de sesión de inmediato; el progreso llega por `onEvent` (puede empezar antes de resolver). */
  sessionOpen(request: SessionRequest, onEvent: (event: SessionEvent) => void): Promise<Id>;
  sessionWrite(sessionId: Id, data: string): Promise<void>;
  sessionResize(sessionId: Id, cols: number, rows: number): Promise<void>;
  sessionClose(sessionId: Id): Promise<void>;
  sessionAnswerHostKey(sessionId: Id, accept: boolean): Promise<void>;
  sessionAnswerSecret(sessionId: Id, secret: string | null, remember: boolean): Promise<void>;
  /**
   * Suelta la sesión sin cerrarla: el último evento para esta ventana es `detached` y lo
   * siguiente espera a quien haga `sessionAttach`. false si no hay tal sesión viva (no habrá `detached`).
   */
  sessionDetach(sessionId: Id): Promise<boolean>;
  /** Continúa en esta ventana una sesión soltada; primero llega lo que quedó en espera. */
  sessionAttach(sessionId: Id, onEvent: (event: SessionEvent) => void): Promise<void>;

  // Ventanas: una pestaña puede pasar de una a otra con sus sesiones abiertas.
  /** Etiqueta de esta ventana; la primera es "main". */
  readonly windowLabel: string;
  /** Todas las ventanas, de delante hacia atrás. */
  windowList(): Promise<WindowInfo[]>;
  windowSetTitle(title: string): Promise<void>;
  /** Abre otra ventana; con `tab`, la ventana nueva la recoge con `windowTakeTab`. `at`: dónde se soltó. */
  windowOpen(tab: unknown | null, at: ScreenPoint | null): Promise<void>;
  /** La pestaña con la que se abrió esta ventana (una sola vez), o null. */
  windowTakeTab(): Promise<unknown | null>;
  /** Entrega una pestaña a otra ventana, que la recibe por `onTabIncoming`. */
  windowSendTab(label: string, tab: unknown): Promise<void>;
  windowClose(): Promise<void>;
  /** La interfaz ya ha pintado: la ventana, creada oculta para no enseñar un fogonazo blanco, se muestra. */
  windowReady(): Promise<void>;
  /**
   * Cuántas sesiones hay conectadas, para el sistema que necesita saberlo: Android
   * mantiene la app viva en segundo plano mientras muestre esa notificación.
   */
  mobileSessions(count: number, title: string, text: string): Promise<void>;
  /** Android: manda la app a segundo plano, como el botón de inicio. */
  mobileBackground(): Promise<void>;
  /**
   * Sigue a una pestaña arrastrada fuera de su barra: devuelve la ventana bajo el punto y
   * avisa (`onTabDragTarget`) a la que la recibiría. `done` termina el arrastre.
   */
  tabDrag(point: ScreenPoint, done: boolean): Promise<WindowHit | null>;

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
  /** Como `sftpDownload` pero sin selector: descarga a `localDir`. */
  sftpDownloadTo(sessionId: Id, remotePaths: string[], localDir: string): Promise<Id[]>;

  // Panel local de la vista dividida: solo lista este equipo (no borra ni renombra).
  /** Carpeta personal del usuario. */
  localHome(): Promise<string>;
  /** `["/"]` en macOS/Linux; las unidades (`"C:\\"`…) en Windows. */
  localRoots(): Promise<string[]>;
  /** Carpetas primero, por nombre; incluye archivos ocultos. */
  localList(path: string): Promise<LocalListing>;

  /** null = al día o sin servidor configurado. Rechaza si el servidor no responde. */
  updateCheck(): Promise<UpdateInfo | null>;
  /** Descarga, verifica, instala y reinicia la app: la promesa normalmente no llega a resolverse. */
  updateInstall(onEvent: (event: UpdateEvent) => void): Promise<void>;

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
  /** Evento `tab_incoming`: otra ventana entrega una pestaña a esta. */
  onTabIncoming(cb: (tab: unknown) => void): Promise<Unlisten>;
  /** Evento `menu_command`: se eligió en el menú nativo (o con su atajo) "new_tab", "new_window" o "close_tab". */
  onMenuCommand(cb: (id: string) => void): Promise<Unlisten>;
  /** Evento global `tab_drag_target`: etiqueta de la ventana que recibiría la pestaña arrastrada, o null. */
  onTabDragTarget(cb: (label: string | null) => void): Promise<Unlisten>;
}
