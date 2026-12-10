# IPC contract: UI ↔ core

Tauri commands (`invoke`) that the React UI uses to talk to the Rust core. All field **and argument** names are in `snake_case` (the Rust commands carry `rename_all = "snake_case"`; Tauri's default would be camelCase). Errors arrive as a promise rejection with a readable `string`.

Fixed rule: **no command returns stored secrets** (passwords, passphrases, private keys). The UI only sends them when the user types them.

Data lives in an encrypted local vault (SQLite) and, when signed in, is synced with the backend (see the "Account, teams and sync" section). Remembered passwords and passphrases stay in each device's system keychain: they are not synced, unless the user chooses to store a key's passphrase with the key (see "Stored keys").

## Types

```ts
type Id = string; // UUID

type Endpoint = {
  id: Id;
  label: string;     // "VPN1", "Pública"...
  address: string;   // IP or DNS name
  port: number;      // 1-65535, default 22
};

type AuthMethod =
  | { type: "password" }
  | { type: "key"; key_id: Id }          // key stored in the app (the normal option)
  | { type: "key_file"; path: string }; // path to a file on this device (not shared)

// Imported private key. Its contents never leave the core.
type SshKey = {
  id: Id;
  name: string;
  key_type: string | null;    // "ssh-ed25519"...; null if it can't be known without the passphrase
  fingerprint: string | null; // "SHA256:..."; null in the same case
  encrypted: boolean;         // passphrase-protected
  passphrase_saved: boolean;  // the passphrase is in this device's keychain
  passphrase_shared: boolean; // the passphrase is stored with the key and synced with it
};

type Host = {
  id: Id;
  name: string;
  category_id: Id | null;
  endpoints: Endpoint[];   // array order is the priority
  username: string;
  auth: AuthMethod;
  tags: string[];
  notes: string;
  password_saved: boolean; // read-only: there is a secret in the keychain
};

// To create, omit `id` (and the `id` of new endpoints). `password_saved` is not sent.
type HostInput = Omit<Host, "id" | "password_saved" | "endpoints"> & {
  id?: Id;
  endpoints: (Omit<Endpoint, "id"> & { id?: Id })[];
};

type Category = { id: Id; name: string; parent_id: Id | null };
type CategoryInput = { id?: Id; name: string; parent_id: Id | null };

type Vault = { categories: Category[]; hosts: Host[]; keys: SshKey[] };
```

## Data commands

| Command | Arguments | Returns |
|---|---|---|
| `app_info` | — | `{ version: string; core_version: string }` |
| `vault_get` | — | `Vault` |
| `host_save` | `{ host: HostInput }` | `Host` |
| `host_delete` | `{ id: Id }` | `void` |
| `host_forget_password` | `{ id: Id }` | `Host` |
| `category_save` | `{ category: CategoryInput }` | `Category` |
| `key_import` | — | `SshKey \| null` — opens the native file picker; `null` if the user cancels |
| `key_rename` | `{ id: Id; name: string }` | `SshKey` |
| `key_forget_passphrase` | `{ id: Id }` | `SshKey` |
| `key_set_passphrase` | `{ id: Id; passphrase: string \| null }` | `SshKey` — stores the passphrase with the key, or removes it with `null`; error if it does not open the key |
| `key_delete` | `{ id: Id }` | `void` — error if any host uses it |
| `category_delete` | `{ id: Id }` | `void` — its hosts and subcategories move up one level |

Validation in the core: non-empty name and username; at least one endpoint, with a non-empty address without spaces and a valid port (the label may be empty); non-empty path if authentication is `key_file`; non-empty category name; a category cannot hang from itself or from one of its descendants.

`category_delete` moves the children up **one level**: they go to the parent category of the deleted one (or to the root if it had none).

`password_saved` and `host_forget_password` cover the host's password (or the passphrase if it uses `key_file`): a single secret per host. With `key`, the remembered passphrase belongs to the key (`passphrase_saved`, `key_forget_passphrase`) and serves all the hosts that use it.

### Stored keys

`key_import` reads the chosen file **inside the core**: the UI never sees the key's contents. The initial name is the file name. Importing the same key twice (same fingerprint) returns the existing one.

The key is stored encrypted in the vault of the chosen team and is synced with your other devices and with the members of that team.

A key's passphrase can be kept in two places:

- **In this device's keychain** (`passphrase_saved`), when the user ticks "remember" on the prompt while connecting. It never leaves the device; `key_forget_passphrase` removes it.
- **With the key** (`passphrase_shared`), set with `key_set_passphrase` or `keep_passphrase`. It is part of the key's encrypted item, so it syncs with it: the user's other devices and the team's members connect without being asked. Like the private key, it never reaches the UI. When connecting, this one is tried first.

## Terminal sessions

| Command | Arguments | Returns |
|---|---|---|
| `session_open` | `{ request: { host_id: Id; endpoint_id: Id \| null; cols: number; rows: number }, on_event: Channel<SessionEvent> }` | session `Id` |
| `session_write` | `{ session_id: Id; data: string }` | `void` |
| `session_resize` | `{ session_id: Id; cols: number; rows: number }` | `void` |
| `session_close` | `{ session_id: Id }` | `void` |
| `session_answer_host_key` | `{ session_id: Id; accept: boolean }` | `void` |
| `session_answer_secret` | `{ session_id: Id; secret: string \| null; remember: boolean }` | `void` |

`endpoint_id: null` = automatic: all endpoints are probed and the first reachable one in priority order is used.

`session_open` returns immediately; progress arrives over the channel:

```ts
type SessionEvent =
  | { type: "status"; stage: "probing" | "connecting" | "authenticating" | "connected";
      endpoint_label: string | null }
  // Unknown or changed fingerprint. Answer with session_answer_host_key.
  | { type: "host_key_prompt"; host: string; port: number; key_type: string;
      fingerprint: string;              // "SHA256:..."
      previous_fingerprint: string | null } // non-null = THE FINGERPRINT HAS CHANGED
  // A secret is needed. Answer with session_answer_secret (null = cancel).
  | { type: "secret_prompt"; kind: "password" | "passphrase"; retry: boolean }
  | { type: "data"; data: string }       // terminal output, base64
  | { type: "closed"; reason: string | null; exit_status: number | null };
```

Rules:

- Events may start arriving **before** `session_open` returns the id.
- `session_close` always produces a final `closed` with null `reason` and `exit_status`.
- `session_write` and `session_resize` are processed in arrival order and never fail; if the session has already ended they are ignored.
- After `remember: true` there is no dedicated event: the UI requests `vault_get` again on reaching `connected`.

- After `closed` no more events arrive and the session ceases to exist. A connection or authentication failure also ends in `closed` with a `reason`.
- `host_key_prompt` with a non-null `previous_fingerprint` must be shown as a serious warning (possible impersonation), without accepting by default.
- `remember: true` stores the secret in the system keychain: for the host, or for the key if authentication is `key`.
- `data` in `session_write` is the text delivered by xterm.js's `onData`, as is.

## Windows

The app can have several windows (the first is `main`; the rest, `w1`, `w2`…), all with the full UI. A tab moves from one to another **without closing its sessions**: the session lives in the core and only the window that receives its events changes.

| Command | Arguments | Returns |
|---|---|---|
| `session_detach` | `{ session_id: Id }` | `boolean` — `false` if there is no such live session in a window |
| `session_attach` | `{ session_id: Id, on_event: Channel<SessionEvent> }` | `void` — error if the session no longer exists or is in another window |
| `window_list` | — | `WindowInfo[]`, front to back |
| `window_set_title` | `{ title: string }` | `void` |
| `window_open` | `{ tab: unknown \| null; at: ScreenPoint \| null }` | `void` — opens another window; with `tab`, the new one picks it up with `window_take_tab` |
| `window_take_tab` | — | `unknown \| null` — the tab this window was opened with, once only |
| `window_send_tab` | `{ label: string; tab: unknown }` | `void` — the `label` window receives it through the `tab_incoming` event |
| `window_close` | — | `void` — closes the calling window |
| `window_ready` | — | `void` — the UI has painted: the window is shown |
| `tab_drag` | `{ x: number; y: number; done: boolean }` | `WindowHit \| null` |

```ts
type WindowInfo = { label: string; title: string; current: boolean };
type ScreenPoint = { x: number; y: number }; // logical screen pixels (screenX/screenY)
type WindowHit = { label: string; current: boolean; strip: boolean }; // strip: over the title bar or tab bar

// SessionEvent gains:
//   | { type: "detached" }
```

Rules:

- After a `session_detach` that returns `true`, the window's channel receives one last `detached` event: everything before it has already been delivered and everything after it is held (up to 8 MiB of terminal output; past that limit the oldest is discarded) until `session_attach`, which delivers it in order before continuing.
- A detached session that nobody takes within 30 s is closed. When a window closes, the sessions it held are closed.
- If the session ends while detached, whoever calls `session_attach` receives what was held and the `closed`.
- The contents of `tab` are the UI's business (the pane, its session id, the serialised terminal screen): the core only transports it.
- `tab_drag` follows a tab dragged out of its bar: it returns the window under the point and emits the `tab_drag_target` event to all windows (`string | null`: label of the window that would receive it). With `done: true` the drag ends (`tab_drag_target` goes back to `null`).

- Windows are created hidden and with the UI's background colour, so as not to show a white flash; each one is shown on receiving `window_ready` from its page (or, if it doesn't arrive, after 1.5 s).

### Native menu (macOS)

The menu bar has "Settings…" (⌘,), "New Tab" (⌘T), "New Window" (⌘N), "Close Tab" (⌘W) and "Close Window" (⇧⌘W), in the language set with `app_set_language`. The first four reach the focused window as a `menu_command` event, with the id `"settings"`, `"new_tab"`, `"new_window"` or `"close_tab"`; closing the window is done by the core itself. On Windows and Linux there is no menu: the shortcuts (`app/src/shortcuts.ts`) are handled by the UI.

## Account, teams and sync

The app works **without an account** (local mode): everything is stored in this device's personal team. On registering, that personal team is uploaded as is. On signing in to an existing account, whatever was stored locally moves to the account's personal team.

### Changes to existing types

```ts
type Role = "admin" | "member" | "readonly";
type Team = { id: Id; name: string; personal: boolean; role: Role };

// Host, Category and SshKey gain:   team_id: Id
// HostInput and CategoryInput gain: team_id?: Id   (only on create; defaults to the personal team)
// Vault gains:                      teams: Team[]  (the personal one always first)
```

- An item does not change team when edited: if `team_id` arrives with a different value in an edit, error.
- A host's category and key must belong to the **same team** as the host (error otherwise).
- In a team with the `readonly` role every write fails with a readable message.
- `key_import` now takes `{ team_id: Id | null }` (`null` = personal).

### New types

```ts
type AccountState = {
  signed_in: boolean;
  must_change_password: boolean;   // account created or reset by an administrator: lock the app until account_set_password is called
  needs_login: boolean;            // signed in, but the server rejected the session: ask for the password again (account_login with the same email)
  email: string | null;
  is_server_admin: boolean;        // can create invitations
  device_name: string;
  key_fingerprint: string | null;  // fingerprint of the user's public key (to verify with teammates)
  servers: string[];               // backend URLs, in order of preference
};

type SyncStatus = {
  state: "local" | "syncing" | "synced" | "offline" | "error";
  // local = no account; offline = no server responds; error = see message
  pending: number;          // local changes not yet uploaded
  conflicts: number;        // local versions that lost a conflict
  last_sync: number | null; // Unix seconds
  message: string | null;
  server: string | null;    // URL in use
};

type Member = { user_id: Id; email: string; role: Role; key_fingerprint: string; added_at: string };
```

### Commands

| Command | Arguments | Returns |
|---|---|---|
| `account_get` | — | `AccountState` |
| `servers_set` | `{ servers: string[] }` | `AccountState` — `http(s)://` URLs; error if any is invalid |
| `server_check` | `{ url: string }` | `{ version: string }` — tries `GET /healthz` |
| `account_register` | `{ email, password, invite_token }` | `{ recovery_key: string }` — it must be shown **once only**, asking the user to save it |
| `account_login` | `{ email, password }` | `AccountState` |
| `account_logout` | `{ force: boolean }` | `void` — with changes not yet uploaded it fails unless `force`; deletes the account's local data |
| `sync_status` | — | `SyncStatus` |
| `sync_now` | — | `void` — starts a cycle; the result arrives by event |
| `team_create` | `{ name: string }` | `Team` — requires being signed in |
| `team_rename` | `{ id: Id; name: string }` | `Team` — does not apply to the personal one |
| `team_members` | `{ team_id: Id }` | `Member[]` — requires a connection |
| `team_add_member` | `{ team_id: Id; email: string; role: Role }` | `Member` — the user must exist on the server |
| `invite_create` | `{ email: string }` | `{ token: string; expires_at: string }` — server administrator only |

`account_register`, `account_login`, the team ones and `invite_create` need the network and can take 1-2 s (key derivation): show progress.

### Global events (Tauri `listen`)

| Event | Payload | When |
|---|---|---|
| `sync_status` | `SyncStatus` | Every change in the sync state |
| `vault_changed` | — | Sync changed data: request `vault_get` again |

The minimum password length is 10 characters (validated by the core). Remembered host passwords and passphrases are **not** synced.

## User administration

Users are created by a **server administrator** (`is_server_admin`) with a temporary password; there is no open registration. `account_register` remains only for creating the first administrator with the server's bootstrap code, and `invite_create` is no longer used in the UI.

```ts
type AdminUser = {
  user_id: Id;
  email: string;
  is_server_admin: boolean;
  disabled: boolean;
  must_change_password: boolean; // has not yet signed in with their temporary password
  created_at: string;            // ISO 8601
  key_fingerprint: string;
  team_ids: Id[];                // shared teams they belong to (may include teams the caller cannot see)
};
type TeamGrant = { team_id: Id; role: Role };
```

| Command | Arguments | Returns |
|---|---|---|
| `admin_users` | — | `AdminUser[]` |
| `admin_user_create` | `{ email, password, is_server_admin: boolean, teams: TeamGrant[] }` | `AdminUser` — `password` is temporary (min. 10); `teams` only accepts teams where the caller is `admin` |
| `admin_user_update` | `{ user_id: Id; disabled: boolean \| null; is_server_admin: boolean \| null }` | `AdminUser` — `null` = do not change; cannot be applied to oneself |
| `admin_user_reset` | `{ user_id: Id; password: string; teams: TeamGrant[] }` | `AdminUser` — new temporary password. **The user loses their personal team** and leaves all teams except those in `teams` |
| `account_set_password` | `{ current_password: string; new_password: string }` | `{ recovery_key: string }` — first sign-in: changes the password and regenerates the personal key; show the recovery key once only |
| `team_remove_member` | `{ team_id: Id; user_id: Id }` | `void` — team `admin` only; rotates the team key and re-encrypts its items (may take a while) |
| `team_set_role` | `{ team_id: Id; user_id: Id; role: Role }` | `Member` |
| `team_delete` | `{ id: Id }` | `void` — `admin` only; does not apply to the personal one |

While `must_change_password` is true there is no sync: the UI must show, with no way to close it, the "Choose your password" screen (temporary + new + repeat) and then the recovery key. A disabled user sees the error on signing in or as an error `sync_status`.

## SFTP and file editor

An SFTP session is just another session: it is opened with `session_open` by adding `kind: "sftp"` to `request` (`cols` and `rows` are ignored; `kind` defaults to `"terminal"`). It shares with the terminal the `status`, `host_key_prompt`, `secret_prompt` and `closed` events, and the `session_answer_host_key`, `session_answer_secret` and `session_close` commands. It does not emit `data`.

Its own events (over the same channel):

```ts
type SessionEvent = ...
  | { type: "sftp_ready"; home: string }          // after status "connected": listing is now possible; home = initial folder
  | { type: "transfer"; transfer: Transfer };     // creation and every progress update of a transfer

type FileEntry = {
  name: string;
  path: string;                 // absolute path on the server
  kind: "file" | "dir" | "symlink" | "other";
  size: number;                 // bytes
  modified: number | null;      // Unix seconds
  permissions: number | null;   // Unix mode bits (e.g. 0o644 = 420)
};

type Transfer = {
  id: Id;
  direction: "upload" | "download";
  name: string;                 // name of the top-level file or folder
  local_path: string;
  remote_path: string;
  state: "queued" | "running" | "done" | "error" | "cancelled";
  transferred: number;          // bytes
  total: number;                // bytes (for a folder: sum of its files)
  error: string | null;
};
```

| Command | Arguments | Returns |
|---|---|---|
| `sftp_list` | `{ session_id: Id; path: string }` | `{ path: string; entries: FileEntry[] }` — canonical `path`; folders first, by name |
| `sftp_mkdir` | `{ session_id; path }` | `void` |
| `sftp_rename` | `{ session_id; from: string; to: string }` | `void` — also moves |
| `sftp_delete` | `{ session_id; path }` | `void` — folders are deleted with their contents |
| `sftp_upload` | `{ session_id; local_paths: string[]; remote_dir: string }` | `Id[]` — one transfer per path; folders are uploaded whole. For paths dropped from Finder/Explorer |
| `sftp_pick_upload` | `{ session_id; remote_dir: string }` | `Id[]` — opens the native file picker (empty if cancelled) |
| `sftp_download` | `{ session_id; remote_paths: string[] }` | `Id[]` — opens the native destination folder picker (empty if cancelled) |
| `sftp_cancel` | `{ session_id; transfer_id: Id }` | `void` |
| `sftp_read_text` | `{ session_id; path }` | `{ content: string; size: number; modified: number \| null }` — error if it exceeds 2 MiB or is not UTF-8 text |
| `sftp_write_text` | `{ session_id; path; content: string }` | `void` — creates or overwrites, keeping permissions if it existed |

Rules:

- Uploads **overwrite** whatever exists with the same name; downloads never overwrite a local file: they append ` (1)`, ` (2)`…
- Up to 2 transfers run at a time; the rest stay in `queued`.
- Each transfer emits a `transfer` when created, progress updates at most every ~150 ms and a final one (`done`, `error` or `cancelled`). After a finished upload it is advisable to list the folder again.
- Command errors arrive as readable text ("… does not exist", "Permission denied…").
- Dragging from Finder/Explorer: the UI gets the local paths with `getCurrentWebview().onDragDropEvent` (`@tauri-apps/api/webview`) and calls `sftp_upload`.
- When the session is closed, its transfers in progress are cancelled.

## Key and host settings, and export

Type changes:

```ts
type SshKey = {
  // ...the above, plus:
  public_key: string | null; // OpenSSH line ("ssh-ed25519 AAAA… comment"); null if unknown
};

type Host = {
  // ...the above, plus:
  last_connected: number | null; // Unix seconds of the last connection FROM THIS DEVICE (not synced)
};

type KeyAlgorithm =
  | "ed25519"                                  // recommended
  | "ecdsa-p256" | "ecdsa-p384" | "ecdsa-p521"
  | "rsa-3072" | "rsa-4096";

type ImportSummary = { categories: number; hosts: number; keys: number };
type Language = "es" | "en";
```

| Command | Arguments | Returns |
|---|---|---|
| `key_import` | `{ team_id: Id \| null }` | `SshKey \| null` — file picker; if `<file>.pub` exists next to the private key, it is stored too |
| `key_add` | `{ team_id: Id \| null; name: string; private_key: string; public_key: string \| null }` | `SshKey` — key pasted as text |
| `key_generate` | `{ team_id: Id \| null; name: string; algorithm: KeyAlgorithm; passphrase: string \| null; keep_passphrase: boolean }` | `SshKey` — new pair; `public_key` comes filled in. `keep_passphrase` stores the passphrase with the key (see `key_set_passphrase`) |
| `key_set_public` | `{ id: Id; public_key: string }` | `SshKey` — adds or changes the public key of a stored key |
| `key_delete` | `{ id: Id }` | `void` — **no longer fails if in use**: the hosts that used it switch to `{ type: "password" }` |
| `host_set_category` | `{ id: Id; category_id: Id \| null }` | `Host` — move (drag and drop) |
| `host_duplicate` | `{ id: Id; name: string }` | `Host` — copy in the same team and category, with its remembered password |
| `host_publish` | `{ id: Id; team_id: Id }` | `Host` — copies the host to another team (to the root), with its stored key if it uses one |
| `export_vault` | `{ team_id: Id \| null; password: string }` | `string \| null` — opens "Save As"; returns the path, or `null` if cancelled. `team_id: null` = all teams |
| `import_pick` | — | `string \| null` — export file picker |
| `import_vault` | `{ path: string; team_id: Id \| null; password: string }` | `ImportSummary` |
| `app_set_language` | `{ language: Language }` | `void` — language of the core's error messages and native dialogs |

Rules:

- **Pasted and generated keys.** `private_key` is the full text (`-----BEGIN …`). `public_key` is optional: the core derives it from the private key whenever it can (all keys without a passphrase and those in OpenSSH format); it only needs to be given for old encrypted PEM keys. If given and it does not match the private key, error. The private key never goes back to the UI; the public key does (`SshKey.public_key`) so it can be shown and copied.
- **Generating.** The name is also used as the key's comment. With `passphrase`, the private key is stored encrypted with it (`encrypted: true`); the passphrase is not stored. RSA takes a few seconds.
- **Deleting a key** never leaves hosts pointing to a non-existent key on this device. If another team member deletes it, the host keeps the reference and on connecting the user is warned that the key no longer exists.
- **`last_connected`** is updated by the core when a terminal or SFTP session reaches `connected`; `vault_changed` arrives afterwards.
- **`host_duplicate`**: the UI proposes the name ("Name (copy)"). **`host_publish`**: the original is not touched; if the destination team already has that key (same fingerprint), it is reused.
- **Export.** A single `.sshpro` file (JSON) encrypted with a password the user chooses at that moment (minimum 10 characters): Argon2id + XChaCha20-Poly1305. It contains categories, hosts and private keys of the chosen teams. It does **not** contain the host passwords remembered in the keychain or the known server fingerprints.
- **Import.** Everything goes into a single team (`team_id`, `null` = personal) with new identifiers, keeping the category tree. Keys that already exist in that team (same fingerprint) are reused. Nothing is overwritten or merged: importing twice duplicates hosts and categories. Wrong password → error "The password is wrong or the file is damaged".
- **Language.** The UI decides the language (by default the system's: Spanish if the system is in Spanish, English in any other case; the user can set it in the settings) and calls `app_set_language` on startup and when it changes.

## Local SFTP pane

For the split view (this device ↔ server). It reuses `FileEntry`; in the local pane `path` is an absolute path on this device and `permissions` may be `null` (Windows).

| Command | Arguments | Returns |
|---|---|---|
| `local_home` | — | `string` — the user's home folder |
| `local_roots` | — | `string[]` — `["/"]` on macOS/Linux; the drives (`"C:\\"`, `"D:\\"`…) on Windows |
| `local_list` | `{ path: string }` | `{ path: string; parent: string \| null; entries: FileEntry[] }` — canonical `path`; `parent` is `null` at a root; folders first, by name; includes hidden files |
| `sftp_download_to` | `{ session_id: Id; remote_paths: string[]; local_dir: string }` | `Id[]` — like `sftp_download` but without a picker: downloads to `local_dir` |

- Copying from the device to the server is `sftp_upload` (already existing) with the local pane's paths.
- The same transfer rules: uploading overwrites, downloading never overwrites (appends ` (1)`), `transfer` events over the session's channel. When a transfer finishes it is advisable to list the destination pane again.
- The local pane only lists and serves as source/destination: it does not delete or rename files on this device.

## App updates

The app asks the configured backend whether there is a new version and updates itself (macOS and Windows). The package is signed: the app only installs what it verifies with the public key it carries inside, wherever it comes from.

```ts
type UpdateInfo = {
  version: string;          // available version, e.g. "0.2.0"
  current_version: string;
  notes: string | null;
  date: string | null;      // ISO 8601
};

type UpdateEvent =
  | { type: "progress"; downloaded: number; total: number | null } // bytes
  | { type: "installing" };
```

| Command | Arguments | Returns |
|---|---|---|
| `update_check` | — | `UpdateInfo \| null` — `null` = up to date, or no server is configured. Error (text) if the server does not respond |
| `update_install` | `{ on_event: Channel<UpdateEvent> }` | `void` — downloads, verifies the signature, installs and **restarts the app** (the promise normally never resolves). Error if the download or the signature fails |

- The UI calls `update_check` on startup (after a few seconds) and every 6 hours, ignoring errors in those automatic checks; it also offers a manual "Check for updates", which does show the error.
- If there is a new version, a notice is shown with the version and the notes and an "Update and restart" button. Nothing is installed without the user clicking: restarting cuts the open SSH sessions (warn about it if there are any).
- In development mode (`tauri dev`) and in the mock, `update_check` returns `null`.
