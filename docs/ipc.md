# Contrato IPC interfaz ↔ núcleo

Comandos Tauri (`invoke`) que la interfaz React usa para hablar con el núcleo Rust. Todos los nombres de campo **y de argumento** van en `snake_case` (los comandos Rust llevan `rename_all = "snake_case"`; el valor por defecto de Tauri sería camelCase). Los errores llegan como rechazo de la promesa con un `string` legible.

Regla fija: **ningún comando devuelve secretos guardados** (contraseñas, passphrases, claves privadas). La interfaz solo los envía cuando el usuario los teclea.

Los datos viven en una bóveda local cifrada (SQLite) y, con sesión iniciada, se sincronizan con el backend (ver la sección «Cuenta, teams y sincronización»). Las contraseñas y passphrases recordadas se quedan en el llavero del sistema de cada equipo: no se sincronizan.

## Tipos

```ts
type Id = string; // UUID

type Endpoint = {
  id: Id;
  label: string;     // "VPN1", "Pública"...
  address: string;   // IP o nombre DNS
  port: number;      // 1-65535, por defecto 22
};

type AuthMethod =
  | { type: "password" }
  | { type: "key"; key_id: Id }          // clave guardada en la app (la opción normal)
  | { type: "key_file"; path: string }; // ruta a un archivo de este equipo (no se comparte)

// Clave privada importada. El contenido nunca sale del núcleo.
type SshKey = {
  id: Id;
  name: string;
  key_type: string | null;    // "ssh-ed25519"...; null si no se puede saber sin la passphrase
  fingerprint: string | null; // "SHA256:..."; null en el mismo caso
  encrypted: boolean;         // protegida con passphrase
  passphrase_saved: boolean;  // la passphrase está en el llavero
};

type Host = {
  id: Id;
  name: string;
  category_id: Id | null;
  endpoints: Endpoint[];   // el orden del array es la prioridad
  username: string;
  auth: AuthMethod;
  tags: string[];
  notes: string;
  password_saved: boolean; // solo lectura: hay un secreto en el llavero
};

// Para crear se omite `id` (y los `id` de endpoints nuevos). `password_saved` no se envía.
type HostInput = Omit<Host, "id" | "password_saved" | "endpoints"> & {
  id?: Id;
  endpoints: (Omit<Endpoint, "id"> & { id?: Id })[];
};

type Category = { id: Id; name: string; parent_id: Id | null };
type CategoryInput = { id?: Id; name: string; parent_id: Id | null };

type Vault = { categories: Category[]; hosts: Host[]; keys: SshKey[] };
```

## Comandos de datos

| Comando | Argumentos | Devuelve |
|---|---|---|
| `app_info` | — | `{ version: string; core_version: string }` |
| `vault_get` | — | `Vault` |
| `host_save` | `{ host: HostInput }` | `Host` |
| `host_delete` | `{ id: Id }` | `void` |
| `host_forget_password` | `{ id: Id }` | `Host` |
| `category_save` | `{ category: CategoryInput }` | `Category` |
| `key_import` | — | `SshKey \| null` — abre el selector de archivos nativo; `null` si el usuario cancela |
| `key_rename` | `{ id: Id; name: string }` | `SshKey` |
| `key_forget_passphrase` | `{ id: Id }` | `SshKey` |
| `key_delete` | `{ id: Id }` | `void` — error si algún host la usa |
| `category_delete` | `{ id: Id }` | `void` — sus hosts y subcategorías suben un nivel |

Validación en el núcleo: nombre y usuario no vacíos; al menos un endpoint, con dirección no vacía y sin espacios y puerto válido (la etiqueta puede ir vacía); ruta no vacía si la autenticación es `key_file`; nombre de categoría no vacío; una categoría no puede colgar de sí misma ni de una descendiente.

`category_delete` sube los hijos **un nivel**: pasan a la categoría superior de la eliminada (o a la raíz si no tenía).

`password_saved` y `host_forget_password` cubren la contraseña del host (o la passphrase si usa `key_file`): un único secreto por host. Con `key`, la passphrase recordada pertenece a la clave (`passphrase_saved`, `key_forget_passphrase`) y sirve para todos los hosts que la usan.

### Claves guardadas

`key_import` lee el archivo elegido **dentro del núcleo**: la interfaz nunca ve el contenido de la clave. El nombre inicial es el nombre del archivo. Importar dos veces la misma clave (misma huella) devuelve la ya existente.

La clave se guarda cifrada en la bóveda del team elegido y se sincroniza con tus otros equipos y con los miembros de ese team.

## Sesiones de terminal

| Comando | Argumentos | Devuelve |
|---|---|---|
| `session_open` | `{ request: { host_id: Id; endpoint_id: Id \| null; cols: number; rows: number }, on_event: Channel<SessionEvent> }` | `Id` de sesión |
| `session_write` | `{ session_id: Id; data: string }` | `void` |
| `session_resize` | `{ session_id: Id; cols: number; rows: number }` | `void` |
| `session_close` | `{ session_id: Id }` | `void` |
| `session_answer_host_key` | `{ session_id: Id; accept: boolean }` | `void` |
| `session_answer_secret` | `{ session_id: Id; secret: string \| null; remember: boolean }` | `void` |

`endpoint_id: null` = automático: se sondean todos los endpoints y se usa el primero alcanzable por orden de prioridad.

`session_open` devuelve de inmediato; el progreso llega por el canal:

```ts
type SessionEvent =
  | { type: "status"; stage: "probing" | "connecting" | "authenticating" | "connected";
      endpoint_label: string | null }
  // Huella desconocida o cambiada. Responder con session_answer_host_key.
  | { type: "host_key_prompt"; host: string; port: number; key_type: string;
      fingerprint: string;              // "SHA256:..."
      previous_fingerprint: string | null } // no nulo = LA HUELLA HA CAMBIADO
  // Hace falta un secreto. Responder con session_answer_secret (null = cancelar).
  | { type: "secret_prompt"; kind: "password" | "passphrase"; retry: boolean }
  | { type: "data"; data: string }       // salida del terminal, base64
  | { type: "closed"; reason: string | null; exit_status: number | null };
```

Reglas:

- Los eventos pueden empezar a llegar **antes** de que `session_open` devuelva el id.
- `session_close` siempre produce un `closed` final con `reason` y `exit_status` nulos.
- `session_write` y `session_resize` se procesan en orden de llegada y nunca fallan; si la sesión ya terminó se ignoran.
- Tras `remember: true` no hay evento propio: la interfaz vuelve a pedir `vault_get` al llegar a `connected`.

- Tras `closed` no llegan más eventos y la sesión deja de existir. Un fallo de conexión o de autenticación también termina en `closed` con `reason`.
- `host_key_prompt` con `previous_fingerprint` no nulo debe mostrarse como aviso grave (posible suplantación), sin aceptar por defecto.
- `remember: true` guarda el secreto en el llavero del sistema: para el host, o para la clave si la autenticación es `key`.
- `data` de `session_write` es el texto que entrega `onData` de xterm.js, tal cual.

## Ventanas

La app puede tener varias ventanas (la primera es `main`; las demás, `w1`, `w2`…), todas con la interfaz completa. Una pestaña pasa de una a otra **sin cerrar sus sesiones**: la sesión vive en el núcleo y solo cambia la ventana que recibe sus eventos.

| Comando | Argumentos | Devuelve |
|---|---|---|
| `session_detach` | `{ session_id: Id }` | `boolean` — `false` si no hay tal sesión viva en una ventana |
| `session_attach` | `{ session_id: Id, on_event: Channel<SessionEvent> }` | `void` — error si la sesión ya no existe o está en otra ventana |
| `window_list` | — | `WindowInfo[]`, de delante hacia atrás |
| `window_set_title` | `{ title: string }` | `void` |
| `window_open` | `{ tab: unknown \| null; at: ScreenPoint \| null }` | `void` — abre otra ventana; con `tab`, la nueva la recoge con `window_take_tab` |
| `window_take_tab` | — | `unknown \| null` — la pestaña con la que se abrió esta ventana, una sola vez |
| `window_send_tab` | `{ label: string; tab: unknown }` | `void` — la ventana `label` la recibe por el evento `tab_incoming` |
| `window_close` | — | `void` — cierra la ventana que llama |
| `window_ready` | — | `void` — la interfaz ya ha pintado: se muestra la ventana |
| `tab_drag` | `{ x: number; y: number; done: boolean }` | `WindowHit \| null` |

```ts
type WindowInfo = { label: string; title: string; current: boolean };
type ScreenPoint = { x: number; y: number }; // píxeles lógicos de pantalla (screenX/screenY)
type WindowHit = { label: string; current: boolean; strip: boolean }; // strip: sobre la barra de título o de pestañas

// SessionEvent gana:
//   | { type: "detached" }
```

Reglas:

- Tras `session_detach` que devuelve `true`, el canal de la ventana recibe un último evento `detached`: todo lo anterior ya se entregó y lo posterior queda retenido (hasta 8 MiB de salida de terminal; pasado ese límite se descarta la más antigua) hasta `session_attach`, que lo entrega en orden antes de seguir.
- Una sesión soltada que nadie toma en 30 s se cierra. Al cerrarse una ventana se cierran las sesiones que tenía.
- Si la sesión termina mientras está soltada, quien haga `session_attach` recibe lo retenido y el `closed`.
- El contenido de `tab` es cosa de la interfaz (el panel, el id de su sesión, la pantalla serializada del terminal): el núcleo solo lo transporta.
- `tab_drag` sigue a una pestaña arrastrada fuera de su barra: devuelve la ventana que hay bajo el punto y emite a todas las ventanas el evento `tab_drag_target` (`string | null`: etiqueta de la ventana que la recibiría). Con `done: true` termina el arrastre (`tab_drag_target` vuelve a `null`).

- Las ventanas se crean ocultas y con el color de fondo de la interfaz, para no enseñar un fogonazo blanco; cada una se muestra al recibir `window_ready` de su página (o, si no llega, pasados 1,5 s).

### Menú nativo (macOS)

La barra de menús tiene «Ajustes…» (⌘,), «Nueva pestaña» (⌘T), «Nueva ventana» (⌘N), «Cerrar pestaña» (⌘W) y «Cerrar ventana» (⇧⌘W), en el idioma fijado con `app_set_language`. Los cuatro primeros llegan a la ventana con el foco como evento `menu_command`, con el id `"settings"`, `"new_tab"`, `"new_window"` o `"close_tab"`; cerrar la ventana lo hace el propio núcleo. En Windows y Linux no hay menú: los atajos (`app/src/shortcuts.ts`) los atiende la interfaz.

## Cuenta, teams y sincronización

La app funciona **sin cuenta** (modo local): todo se guarda en el team personal de este equipo. Al registrarse, ese team personal se sube tal cual. Al iniciar sesión en una cuenta existente, lo que hubiera en local se mueve al team personal de la cuenta.

### Cambios en los tipos existentes

```ts
type Role = "admin" | "member" | "readonly";
type Team = { id: Id; name: string; personal: boolean; role: Role };

// Host, Category y SshKey ganan:   team_id: Id
// HostInput y CategoryInput ganan: team_id?: Id   (solo al crear; por defecto el team personal)
// Vault gana:                      teams: Team[]  (el personal siempre primero)
```

- Un elemento no cambia de team al editarlo: si `team_id` llega con otro valor en una edición, error.
- La categoría y la clave de un host deben ser del **mismo team** que el host (error si no).
- En un team con rol `readonly` toda escritura falla con un mensaje legible.
- `key_import` pasa a recibir `{ team_id: Id | null }` (`null` = personal).

### Tipos nuevos

```ts
type AccountState = {
  signed_in: boolean;
  must_change_password: boolean;   // cuenta creada o restablecida por un administrador: bloquear la app hasta llamar a account_set_password
  needs_login: boolean;            // con sesión, pero el servidor la rechazó: pedir la contraseña otra vez (account_login con el mismo correo)
  email: string | null;
  is_server_admin: boolean;        // puede crear invitaciones
  device_name: string;
  key_fingerprint: string | null;  // huella de la clave pública del usuario (para verificar con compañeros)
  servers: string[];               // URLs del backend, por orden de preferencia
};

type SyncStatus = {
  state: "local" | "syncing" | "synced" | "offline" | "error";
  // local = sin cuenta; offline = ningún servidor responde; error = ver message
  pending: number;          // cambios locales sin subir
  conflicts: number;        // versiones locales que perdieron un conflicto
  last_sync: number | null; // segundos Unix
  message: string | null;
  server: string | null;    // URL en uso
};

type Member = { user_id: Id; email: string; role: Role; key_fingerprint: string; added_at: string };
```

### Comandos

| Comando | Argumentos | Devuelve |
|---|---|---|
| `account_get` | — | `AccountState` |
| `servers_set` | `{ servers: string[] }` | `AccountState` — URLs `http(s)://`; error si alguna no es válida |
| `server_check` | `{ url: string }` | `{ version: string }` — prueba `GET /healthz` |
| `account_register` | `{ email, password, invite_token }` | `{ recovery_key: string }` — hay que mostrarla **una sola vez** y pedir que se guarde |
| `account_login` | `{ email, password }` | `AccountState` |
| `account_logout` | `{ force: boolean }` | `void` — con cambios sin subir falla salvo `force`; borra los datos locales de la cuenta |
| `sync_status` | — | `SyncStatus` |
| `sync_now` | — | `void` — lanza un ciclo; el resultado llega por evento |
| `team_create` | `{ name: string }` | `Team` — requiere sesión |
| `team_rename` | `{ id: Id; name: string }` | `Team` — no aplica al personal |
| `team_members` | `{ team_id: Id }` | `Member[]` — requiere conexión |
| `team_add_member` | `{ team_id: Id; email: string; role: Role }` | `Member` — el usuario debe existir en el servidor |
| `invite_create` | `{ email: string }` | `{ token: string; expires_at: string }` — solo administrador del servidor |

`account_register`, `account_login`, los de team y `invite_create` necesitan red y pueden tardar 1-2 s (derivación de clave): mostrar progreso.

### Eventos globales (Tauri `listen`)

| Evento | Carga | Cuándo |
|---|---|---|
| `sync_status` | `SyncStatus` | Cada cambio de estado de la sincronización |
| `vault_changed` | — | La sincronización cambió datos: volver a pedir `vault_get` |

La contraseña mínima es de 10 caracteres (lo valida el núcleo). Las contraseñas de hosts y passphrases recordadas **no** se sincronizan.

## Administración de usuarios

Los usuarios los da de alta un **administrador del servidor** (`is_server_admin`) con una contraseña temporal; no hay registro libre. `account_register` queda solo para crear el primer administrador con el código de arranque del servidor, e `invite_create` ya no se usa en la interfaz.

```ts
type AdminUser = {
  user_id: Id;
  email: string;
  is_server_admin: boolean;
  disabled: boolean;
  must_change_password: boolean; // aún no ha entrado con su contraseña temporal
  created_at: string;            // ISO 8601
  key_fingerprint: string;
  team_ids: Id[];                // teams compartidos a los que pertenece (puede incluir teams que quien consulta no ve)
};
type TeamGrant = { team_id: Id; role: Role };
```

| Comando | Argumentos | Devuelve |
|---|---|---|
| `admin_users` | — | `AdminUser[]` |
| `admin_user_create` | `{ email, password, is_server_admin: boolean, teams: TeamGrant[] }` | `AdminUser` — `password` es temporal (mín. 10); `teams` solo admite teams donde quien llama es `admin` |
| `admin_user_update` | `{ user_id: Id; disabled: boolean \| null; is_server_admin: boolean \| null }` | `AdminUser` — `null` = no cambiar; no se puede aplicar a uno mismo |
| `admin_user_reset` | `{ user_id: Id; password: string; teams: TeamGrant[] }` | `AdminUser` — nueva contraseña temporal. **El usuario pierde su team personal** y sale de todos los teams salvo los de `teams` |
| `account_set_password` | `{ current_password: string; new_password: string }` | `{ recovery_key: string }` — primer inicio de sesión: cambia la contraseña y regenera la clave personal; mostrar la clave de recuperación una sola vez |
| `team_remove_member` | `{ team_id: Id; user_id: Id }` | `void` — solo `admin` del team; rota la clave del team y recifra sus elementos (puede tardar) |
| `team_set_role` | `{ team_id: Id; user_id: Id; role: Role }` | `Member` |
| `team_delete` | `{ id: Id }` | `void` — solo `admin`; no aplica al personal |

Mientras `must_change_password` sea verdadero no hay sincronización: la interfaz debe mostrar, sin poder cerrarla, la pantalla de «elige tu contraseña» (temporal + nueva + repetir) y después la clave de recuperación. Un usuario desactivado ve el error al iniciar sesión o como `sync_status` de error.

## SFTP y editor de archivos

Una sesión SFTP es una sesión más: se abre con `session_open` añadiendo `kind: "sftp"` a `request` (`cols` y `rows` se ignoran; por defecto `kind` es `"terminal"`). Comparte con el terminal los eventos `status`, `host_key_prompt`, `secret_prompt` y `closed`, y los comandos `session_answer_host_key`, `session_answer_secret` y `session_close`. No emite `data`.

Eventos propios (por el mismo canal):

```ts
type SessionEvent = ...
  | { type: "sftp_ready"; home: string }          // tras status "connected": ya se puede listar; home = carpeta inicial
  | { type: "transfer"; transfer: Transfer };     // alta y cada avance de una transferencia

type FileEntry = {
  name: string;
  path: string;                 // ruta absoluta en el servidor
  kind: "file" | "dir" | "symlink" | "other";
  size: number;                 // bytes
  modified: number | null;      // segundos Unix
  permissions: number | null;   // bits de modo Unix (p. ej. 0o644 = 420)
};

type Transfer = {
  id: Id;
  direction: "upload" | "download";
  name: string;                 // nombre del archivo o carpeta de primer nivel
  local_path: string;
  remote_path: string;
  state: "queued" | "running" | "done" | "error" | "cancelled";
  transferred: number;          // bytes
  total: number;                // bytes (de una carpeta: suma de sus archivos)
  error: string | null;
};
```

| Comando | Argumentos | Devuelve |
|---|---|---|
| `sftp_list` | `{ session_id: Id; path: string }` | `{ path: string; entries: FileEntry[] }` — `path` canónico; carpetas primero, por nombre |
| `sftp_mkdir` | `{ session_id; path }` | `void` |
| `sftp_rename` | `{ session_id; from: string; to: string }` | `void` — también mueve |
| `sftp_delete` | `{ session_id; path }` | `void` — las carpetas se borran con su contenido |
| `sftp_upload` | `{ session_id; local_paths: string[]; remote_dir: string }` | `Id[]` — una transferencia por ruta; las carpetas suben completas. Para rutas soltadas desde Finder/Explorer |
| `sftp_pick_upload` | `{ session_id; remote_dir: string }` | `Id[]` — abre el selector de archivos nativo (vacío si se cancela) |
| `sftp_download` | `{ session_id; remote_paths: string[] }` | `Id[]` — abre el selector nativo de carpeta de destino (vacío si se cancela) |
| `sftp_cancel` | `{ session_id; transfer_id: Id }` | `void` |
| `sftp_read_text` | `{ session_id; path }` | `{ content: string; size: number; modified: number \| null }` — error si pasa de 2 MiB o no es texto UTF-8 |
| `sftp_write_text` | `{ session_id; path; content: string }` | `void` — crea o sobrescribe, conservando permisos si existía |

Reglas:

- Las subidas **sobrescriben** lo que haya con el mismo nombre; las descargas nunca pisan un archivo local: añaden ` (1)`, ` (2)`…
- Se ejecutan hasta 2 transferencias a la vez; el resto queda en `queued`.
- Cada transferencia emite un `transfer` al crearse, avances como mucho cada ~150 ms y uno final (`done`, `error` o `cancelled`). Tras una subida terminada conviene volver a listar la carpeta.
- Los errores de los comandos llegan como texto legible («No existe…», «Permiso denegado…»).
- Arrastrar desde Finder/Explorer: la interfaz obtiene las rutas locales con `getCurrentWebview().onDragDropEvent` (`@tauri-apps/api/webview`) y llama a `sftp_upload`.
- Al cerrar la sesión se cancelan sus transferencias en curso.

## Ajustes de claves, hosts y exportación

Cambios en tipos:

```ts
type SshKey = {
  // ...lo anterior, más:
  public_key: string | null; // línea OpenSSH ("ssh-ed25519 AAAA… comentario"); null si no se conoce
};

type Host = {
  // ...lo anterior, más:
  last_connected: number | null; // segundos Unix de la última conexión DESDE ESTE EQUIPO (no se sincroniza)
};

type KeyAlgorithm =
  | "ed25519"                                  // recomendada
  | "ecdsa-p256" | "ecdsa-p384" | "ecdsa-p521"
  | "rsa-3072" | "rsa-4096";

type ImportSummary = { categories: number; hosts: number; keys: number };
type Language = "es" | "en";
```

| Comando | Argumentos | Devuelve |
|---|---|---|
| `key_import` | `{ team_id: Id \| null }` | `SshKey \| null` — selector de archivos; si junto a la privada existe `<archivo>.pub`, se guarda también |
| `key_add` | `{ team_id: Id \| null; name: string; private_key: string; public_key: string \| null }` | `SshKey` — clave pegada como texto |
| `key_generate` | `{ team_id: Id \| null; name: string; algorithm: KeyAlgorithm; passphrase: string \| null }` | `SshKey` — par nuevo; `public_key` viene relleno |
| `key_set_public` | `{ id: Id; public_key: string }` | `SshKey` — añade o cambia la pública de una clave guardada |
| `key_delete` | `{ id: Id }` | `void` — **ya no falla si está en uso**: los hosts que la usaban pasan a `{ type: "password" }` |
| `host_set_category` | `{ id: Id; category_id: Id \| null }` | `Host` — mover (arrastrar y soltar) |
| `host_duplicate` | `{ id: Id; name: string }` | `Host` — copia en el mismo team y categoría, con su contraseña recordada |
| `host_publish` | `{ id: Id; team_id: Id }` | `Host` — copia el host a otro team (a la raíz), con su clave guardada si la usa |
| `export_vault` | `{ team_id: Id \| null; password: string }` | `string \| null` — abre «Guardar como»; devuelve la ruta, o `null` si se cancela. `team_id: null` = todos los teams |
| `import_pick` | — | `string \| null` — selector de archivo de exportación |
| `import_vault` | `{ path: string; team_id: Id \| null; password: string }` | `ImportSummary` |
| `app_set_language` | `{ language: Language }` | `void` — idioma de los mensajes de error y diálogos nativos del núcleo |

Reglas:

- **Claves pegadas y generadas.** `private_key` es el texto completo (`-----BEGIN …`). `public_key` es opcional: el núcleo la deduce de la privada siempre que puede (todas las claves sin passphrase y las de formato OpenSSH); solo hace falta darla para claves PEM antiguas cifradas. Si se da y no corresponde a la privada, error. La privada nunca vuelve a la interfaz; la pública sí (`SshKey.public_key`) para mostrarla y copiarla.
- **Generar.** El nombre se usa también como comentario de la clave. Con `passphrase`, la privada se guarda cifrada con ella (`encrypted: true`); la passphrase no se guarda. RSA tarda unos segundos.
- **Borrar una clave** nunca deja hosts apuntando a una clave inexistente en este equipo. Si la borra otro miembro del team, el host conserva la referencia y al conectar se avisa de que la clave ya no existe.
- **`last_connected`** lo actualiza el núcleo cuando una sesión de terminal o SFTP llega a `connected`; después llega `vault_changed`.
- **`host_duplicate`**: la interfaz propone el nombre («Nombre (copia)»). **`host_publish`**: el original no se toca; si el team de destino ya tiene esa clave (misma huella), se reutiliza.
- **Exportación.** Un único archivo `.sshpro` (JSON) cifrado con una contraseña que el usuario elige en ese momento (mínimo 10 caracteres): Argon2id + XChaCha20-Poly1305. Contiene categorías, hosts y claves privadas de los teams elegidos. **No** contiene las contraseñas de host recordadas en el llavero ni las huellas de servidores conocidas.
- **Importación.** Todo entra en un solo team (`team_id`, `null` = personal) con identificadores nuevos, conservando el árbol de categorías. Las claves que ya existen en ese team (misma huella) se reutilizan. No se sobrescribe ni se fusiona nada: importar dos veces duplica hosts y categorías. Contraseña incorrecta → error «La contraseña no es correcta o el archivo está dañado».
- **Idioma.** La interfaz decide el idioma (por defecto el del sistema: español si el sistema está en español, inglés en cualquier otro caso; el usuario puede fijarlo en los ajustes) y llama a `app_set_language` al arrancar y al cambiarlo.

## Panel local de SFTP

Para la vista dividida (este equipo ↔ servidor). Reutiliza `FileEntry`; en el panel local `path` es una ruta absoluta de este equipo y `permissions` puede ser `null` (Windows).

| Comando | Argumentos | Devuelve |
|---|---|---|
| `local_home` | — | `string` — carpeta personal del usuario |
| `local_roots` | — | `string[]` — `["/"]` en macOS/Linux; las unidades (`"C:\\"`, `"D:\\"`…) en Windows |
| `local_list` | `{ path: string }` | `{ path: string; parent: string \| null; entries: FileEntry[] }` — `path` canónico; `parent` es `null` en una raíz; carpetas primero, por nombre; incluye archivos ocultos |
| `sftp_download_to` | `{ session_id: Id; remote_paths: string[]; local_dir: string }` | `Id[]` — como `sftp_download` pero sin selector: descarga a `local_dir` |

- Copiar del equipo al servidor es `sftp_upload` (ya existente) con las rutas del panel local.
- Las mismas reglas de transferencia: subir sobrescribe, descargar nunca pisa (añade ` (1)`), eventos `transfer` por el canal de la sesión. Al terminar una transferencia conviene volver a listar el panel de destino.
- El panel local solo lista y sirve de origen/destino: no borra ni renombra archivos de este equipo.

## Actualizaciones de la app

La app pregunta al backend configurado si hay una versión nueva y se actualiza sola (macOS y Windows). El paquete va firmado: la app solo instala lo que verifica con la clave pública que lleva dentro, venga de donde venga.

```ts
type UpdateInfo = {
  version: string;          // versión disponible, p. ej. "0.2.0"
  current_version: string;
  notes: string | null;
  date: string | null;      // ISO 8601
};

type UpdateEvent =
  | { type: "progress"; downloaded: number; total: number | null } // bytes
  | { type: "installing" };
```

| Comando | Argumentos | Devuelve |
|---|---|---|
| `update_check` | — | `UpdateInfo \| null` — `null` = al día, o no hay ningún servidor configurado. Error (texto) si el servidor no responde |
| `update_install` | `{ on_event: Channel<UpdateEvent> }` | `void` — descarga, verifica la firma, instala y **reinicia la app** (la promesa normalmente no llega a resolverse). Error si falla la descarga o la firma |

- La interfaz llama a `update_check` al arrancar (pasados unos segundos) y cada 6 horas, ignorando los errores en esas comprobaciones automáticas; además ofrece «Buscar actualizaciones» manual, que sí muestra el error.
- Si hay versión nueva se muestra un aviso con la versión y las notas y un botón «Actualizar y reiniciar». No se instala sin que el usuario pulse: reiniciar corta las sesiones SSH abiertas (avisarlo si hay alguna).
- En modo desarrollo (`tauri dev`) y en el mock, `update_check` devuelve `null`.
