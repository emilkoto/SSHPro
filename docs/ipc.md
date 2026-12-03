# Contrato IPC interfaz ↔ núcleo — fase 1

Comandos Tauri (`invoke`) que la interfaz React usa para hablar con el núcleo Rust. Todos los nombres de campo **y de argumento** van en `snake_case` (los comandos Rust llevan `rename_all = "snake_case"`; el valor por defecto de Tauri sería camelCase). Los errores llegan como rechazo de la promesa con un `string` legible.

Regla fija: **ningún comando devuelve secretos guardados** (contraseñas, passphrases, claves privadas). La interfaz solo los envía cuando el usuario los teclea.

En la fase 1 los datos son locales (sin backend ni bóveda cifrada): hosts y categorías en un archivo JSON en la carpeta de datos de la app; contraseñas en el llavero del sistema.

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

En la fase 1 la clave se copia a la carpeta de datos de la app en este equipo, con permisos solo para el usuario (igual que en `~/.ssh`). A partir de la fase 4 irá cifrada en la bóveda del team y se sincronizará con el resto de equipos y miembros.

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
