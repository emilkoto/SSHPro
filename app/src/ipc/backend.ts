import type {
  AppInfo,
  Category,
  CategoryInput,
  Host,
  HostInput,
  Id,
  SessionEvent,
  SessionRequest,
  SshKey,
  Vault,
} from "./types";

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

  /** El núcleo abre el selector de archivos nativo y lee la clave; null = cancelado. */
  keyImport(): Promise<SshKey | null>;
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
}
