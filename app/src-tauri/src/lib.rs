//! Tauri shell: exposes `sshpro-core` to the web UI through IPC commands.
//!
//! Keep this layer thin; the contract is `docs/ipc.md`. Commands must never
//! return stored secrets to the webview.

#[cfg(target_os = "android")]
mod android;
#[cfg(target_os = "ios")]
mod ios;
mod windows;

use std::sync::{Arc, Mutex};

use serde::Serialize;
use sshpro_core::i18n::{self, tr, Language};
use sshpro_core::keys::KeyAlgorithm;
use sshpro_core::local::LocalListing;
use sshpro_core::model::{
    AccountState, AdminUser, Category, CategoryInput, Host, HostInput, ImportSummary, Member, Role,
    SshKey, SyncStatus, Team, TeamGrant, Vault,
};
use sshpro_core::remote::Invite;
#[cfg(not(target_os = "android"))]
use sshpro_core::secrets::KeychainStore;
use sshpro_core::secrets::{Secret, SecretStore};
use sshpro_core::session::{OpenRequest, SessionEvent, SessionManager, Stage};
use sshpro_core::sftp::{Listing, TextFile};
use sshpro_core::store::Store;
use sshpro_core::sync::{SyncEngine, SyncEvent};
use sshpro_core::{transfer, trf, CoreError};
use tauri::ipc::Channel;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_updater::{Update, UpdaterExt};
use uuid::Uuid;

struct AppState {
    store: Arc<Store>,
    secrets: Arc<dyn SecretStore>,
    sessions: SessionManager,
    sync: Arc<SyncEngine>,
    /// Sends each session's events to the window that shows it.
    router: Arc<windows::Router>,
    windows: windows::Windows,
    /// The update found by the last check, ready to install.
    update: Mutex<Option<Update>>,
}

/// Errors cross the IPC boundary as their user-facing message.
type CommandResult<T> = Result<T, String>;

fn message(e: CoreError) -> String {
    e.to_string()
}

#[derive(Serialize)]
struct AppInfo {
    version: &'static str,
    core_version: &'static str,
}

#[tauri::command(rename_all = "snake_case")]
fn app_info() -> AppInfo {
    AppInfo {
        version: env!("CARGO_PKG_VERSION"),
        core_version: sshpro_core::VERSION,
    }
}

/// How many sessions are connected, for the systems that must be told to
/// keep the app alive in the background (Android's foreground service).
#[tauri::command(rename_all = "snake_case")]
fn mobile_sessions(app: AppHandle, count: u32, title: String, text: String) {
    #[cfg(target_os = "android")]
    android::set_sessions(&app, count, &title, &text);
    #[cfg(not(target_os = "android"))]
    let _ = (app, count, title, text);
}

/// Android's back button with nothing left to go back to: the app steps aside
/// instead of closing, so its sessions stay connected.
#[tauri::command(rename_all = "snake_case")]
fn mobile_background(app: AppHandle) {
    #[cfg(target_os = "android")]
    android::move_to_back(&app);
    #[cfg(not(target_os = "android"))]
    let _ = app;
}

#[tauri::command(rename_all = "snake_case")]
fn vault_get(state: State<'_, AppState>) -> Vault {
    state.store.vault()
}

#[tauri::command(rename_all = "snake_case")]
fn host_save(state: State<'_, AppState>, host: HostInput) -> CommandResult<Host> {
    state.store.save_host(host).map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
fn host_delete(state: State<'_, AppState>, id: Uuid) -> CommandResult<()> {
    // Remove the secret first: if this fails the host stays, and the user can
    // retry instead of leaving an orphaned keychain entry.
    state.secrets.delete(Secret::Host(id)).map_err(message)?;
    state.store.delete_host(id).map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
fn host_forget_password(state: State<'_, AppState>, id: Uuid) -> CommandResult<Host> {
    state.secrets.delete(Secret::Host(id)).map_err(message)?;
    state.store.set_password_saved(id, false).map_err(message)
}

/// Lets the user pick a private key file and stores a copy inside the app.
/// The file is read here, in the core side: its contents never reach the UI.
#[tauri::command(rename_all = "snake_case")]
async fn key_import(
    app: AppHandle,
    state: State<'_, AppState>,
    team_id: Option<Uuid>,
) -> CommandResult<Option<SshKey>> {
    let mut dialog = app.dialog().file().set_title(tr(
        "Elige la clave privada SSH",
        "Choose the SSH private key",
    ));
    if let Ok(home) = app.path().home_dir() {
        let ssh_dir = home.join(".ssh");
        if ssh_dir.is_dir() {
            dialog = dialog.set_directory(ssh_dir);
        }
    }
    // Blocking is fine here: async commands run off the main thread.
    let Some(picked) = dialog.blocking_pick_file() else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|e| {
        trf!(
            "No se pudo abrir el archivo: {e}",
            "Could not open the file: {e}"
        )
    })?;

    let size = std::fs::metadata(&path)
        .map_err(|e| {
            trf!(
                "No se pudo leer el archivo: {e}",
                "Could not read the file: {e}"
            )
        })?
        .len();
    if size > sshpro_core::keys::MAX_KEY_BYTES as u64 {
        return Err(tr(
            "El archivo es demasiado grande para ser una clave privada",
            "The file is too large to be a private key",
        )
        .into());
    }
    let content = std::fs::read_to_string(&path).map_err(|_| {
        tr(
            "El archivo no es una clave privada SSH válida",
            "The file is not a valid SSH private key",
        )
        .to_string()
    })?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();

    // `id_ed25519.pub` next to `id_ed25519`: keep it too. A stray file that
    // is not this key's public half is ignored rather than blocking the import.
    let mut sibling = path.clone().into_os_string();
    sibling.push(".pub");
    let public = std::fs::metadata(&sibling)
        .ok()
        .filter(|meta| meta.len() <= sshpro_core::keys::MAX_KEY_BYTES as u64)
        .and_then(|_| std::fs::read_to_string(&sibling).ok());

    let store = &state.store;
    match store.add_key(team_id, &name, &content, public.as_deref()) {
        Err(_) if public.is_some() => store.add_key(team_id, &name, &content, None),
        other => other,
    }
    .map(Some)
    .map_err(message)
}

/// A key pasted as text.
#[tauri::command(rename_all = "snake_case")]
fn key_add(
    state: State<'_, AppState>,
    team_id: Option<Uuid>,
    name: String,
    private_key: String,
    public_key: Option<String>,
) -> CommandResult<SshKey> {
    state
        .store
        .add_key(team_id, &name, &private_key, public_key.as_deref())
        .map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
async fn key_generate(
    state: State<'_, AppState>,
    team_id: Option<Uuid>,
    name: String,
    algorithm: KeyAlgorithm,
    passphrase: Option<String>,
    keep_passphrase: bool,
) -> CommandResult<SshKey> {
    let store = state.store.clone();
    // RSA takes seconds: keep it off the async workers.
    tauri::async_runtime::spawn_blocking(move || {
        store.generate_key(
            team_id,
            &name,
            algorithm,
            passphrase.as_deref(),
            keep_passphrase,
        )
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(message)
}

/// Stores the key's passphrase with the key, so that it syncs with it
/// (`Some`), or removes it (`None`). The passphrase is checked first.
#[tauri::command(rename_all = "snake_case")]
async fn key_set_passphrase(
    state: State<'_, AppState>,
    id: Uuid,
    passphrase: Option<String>,
) -> CommandResult<SshKey> {
    let store = state.store.clone();
    // Checking it derives the key, which can be slow.
    tauri::async_runtime::spawn_blocking(move || {
        store.set_key_passphrase(id, passphrase.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
fn key_set_public(
    state: State<'_, AppState>,
    id: Uuid,
    public_key: String,
) -> CommandResult<SshKey> {
    state.store.set_key_public(id, &public_key).map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
fn key_rename(state: State<'_, AppState>, id: Uuid, name: String) -> CommandResult<SshKey> {
    state.store.rename_key(id, &name).map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
fn key_forget_passphrase(state: State<'_, AppState>, id: Uuid) -> CommandResult<SshKey> {
    state
        .secrets
        .delete(Secret::KeyPassphrase(id))
        .map_err(message)?;
    state
        .store
        .set_key_passphrase_saved(id, false)
        .map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
fn key_delete(state: State<'_, AppState>, id: Uuid) -> CommandResult<()> {
    state.store.delete_key(id).map_err(message)?;
    state
        .secrets
        .delete(Secret::KeyPassphrase(id))
        .map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
fn host_set_category(
    state: State<'_, AppState>,
    id: Uuid,
    category_id: Option<Uuid>,
) -> CommandResult<Host> {
    state
        .store
        .set_host_category(id, category_id)
        .map_err(message)
}

/// Gives a copy of a host the password remembered for the original, which
/// lives in this computer's keychain and not in the vault.
fn copy_saved_password(state: &AppState, from: &Host, to: Host) -> CommandResult<Host> {
    if !from.password_saved {
        return Ok(to);
    }
    match state.secrets.get(Secret::Host(from.id)) {
        Ok(Some(secret)) => {
            state
                .secrets
                .set(Secret::Host(to.id), &secret)
                .map_err(message)?;
            state.store.set_password_saved(to.id, true).map_err(message)
        }
        // The copy still works; it will just ask for the password.
        _ => Ok(to),
    }
}

#[tauri::command(rename_all = "snake_case")]
fn host_duplicate(state: State<'_, AppState>, id: Uuid, name: String) -> CommandResult<Host> {
    let original = state.store.host(id).map_err(message)?;
    let copy = state.store.duplicate_host(id, &name).map_err(message)?;
    copy_saved_password(&state, &original, copy)
}

#[tauri::command(rename_all = "snake_case")]
fn host_publish(state: State<'_, AppState>, id: Uuid, team_id: Uuid) -> CommandResult<Host> {
    let original = state.store.host(id).map_err(message)?;
    let copy = state.store.publish_host(id, team_id).map_err(message)?;
    copy_saved_password(&state, &original, copy)
}

/// Writes the chosen teams to a password-protected file the user picks.
#[tauri::command(rename_all = "snake_case")]
async fn export_vault(
    app: AppHandle,
    state: State<'_, AppState>,
    team_id: Option<Uuid>,
    password: String,
) -> CommandResult<Option<String>> {
    let bundle = state.store.export_bundle(team_id).map_err(message)?;
    // Check the password before bothering the user with a dialog.
    if password.chars().count() < transfer::MIN_PASSWORD_CHARS {
        return Err(message(CoreError::Invalid(trf!(
            "La contraseña de la exportación debe tener al menos {} caracteres",
            "The export password must be at least {} characters long",
            transfer::MIN_PASSWORD_CHARS
        ))));
    }

    let mut dialog = app
        .dialog()
        .file()
        .set_title(tr("Guardar la exportación", "Save the export"))
        .set_file_name(format!("SSHPro.{}", transfer::FILE_EXTENSION))
        .add_filter("SSHPro", &[transfer::FILE_EXTENSION]);
    if let Ok(documents) = app.path().document_dir() {
        dialog = dialog.set_directory(documents);
    }
    let Some(picked) = dialog.blocking_save_file() else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|e| {
        format!(
            "{}: {e}",
            tr("No se pudo usar ese archivo", "Cannot use that file")
        )
    })?;

    let created_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default();
    // Argon2id is slow by design.
    let text = tauri::async_runtime::spawn_blocking(move || {
        transfer::encode(&bundle, &password, created_at)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(message)?;

    write_private(&path, text.as_bytes()).map_err(|e| {
        format!(
            "{}: {e}",
            tr("No se pudo guardar el archivo", "Could not save the file")
        )
    })?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Creates the file readable by its owner only, where the system allows it.
fn write_private(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

#[tauri::command(rename_all = "snake_case")]
async fn import_pick(app: AppHandle) -> CommandResult<Option<String>> {
    let picked = app
        .dialog()
        .file()
        .set_title(tr(
            "Elige el archivo de exportación",
            "Choose the export file",
        ))
        .add_filter("SSHPro", &[transfer::FILE_EXTENSION, "json"])
        .blocking_pick_file();
    Ok(picked
        .and_then(|file| file.into_path().ok())
        .map(|path| path.to_string_lossy().into_owned()))
}

#[tauri::command(rename_all = "snake_case")]
async fn import_vault(
    state: State<'_, AppState>,
    path: String,
    team_id: Option<Uuid>,
    password: String,
) -> CommandResult<ImportSummary> {
    let unreadable = |e: std::io::Error| {
        format!(
            "{}: {e}",
            tr("No se pudo leer el archivo", "Could not read the file")
        )
    };
    let size = std::fs::metadata(&path).map_err(unreadable)?.len();
    if size > transfer::MAX_FILE_BYTES {
        return Err(message(CoreError::Invalid(
            tr(
                "El archivo no es una exportación de SSHPro",
                "The file is not an SSHPro export",
            )
            .into(),
        )));
    }
    let text = std::fs::read_to_string(&path).map_err(unreadable)?;
    let bundle = tauri::async_runtime::spawn_blocking(move || transfer::decode(&text, &password))
        .await
        .map_err(|e| e.to_string())?
        .map_err(message)?;
    state.store.import_bundle(team_id, bundle).map_err(message)
}

// ----- local files and updates -------------------------------------------

#[tauri::command(rename_all = "snake_case")]
fn local_home(app: AppHandle) -> CommandResult<String> {
    app.path()
        .home_dir()
        .map(|home| home.to_string_lossy().into_owned())
        .map_err(|e| e.to_string())
}

#[tauri::command(rename_all = "snake_case")]
fn local_roots() -> Vec<String> {
    sshpro_core::local::roots()
}

// Async: a slow disk or network share must not freeze the window.
#[tauri::command(rename_all = "snake_case")]
async fn local_list(path: String) -> CommandResult<LocalListing> {
    tauri::async_runtime::spawn_blocking(move || sshpro_core::local::list(&path))
        .await
        .map_err(|e| e.to_string())?
        .map_err(message)
}

// Must be async: a sync command runs on the main thread, outside the Tokio
// runtime, where the `tokio::spawn` that starts each transfer panics, and a
// panic aborts the release build.
#[tauri::command(rename_all = "snake_case")]
async fn sftp_download_to(
    state: State<'_, AppState>,
    session_id: Uuid,
    remote_paths: Vec<String>,
    local_dir: String,
) -> CommandResult<Vec<Uuid>> {
    let sftp = state.sessions.sftp(session_id).map_err(message)?;
    let folder = std::path::PathBuf::from(local_dir);
    if !folder.is_dir() {
        return Err(tr(
            "La carpeta de destino no existe",
            "The destination folder does not exist",
        )
        .into());
    }
    Ok(sftp.download(remote_paths, &folder))
}

#[derive(Serialize)]
struct UpdateInfo {
    version: String,
    current_version: String,
    notes: Option<String>,
    date: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum UpdateEvent {
    Progress { downloaded: u64, total: Option<u64> },
    Installing,
}

/// Asks the configured backend whether a newer version exists. The answer
/// is not trusted: what gets installed must carry a valid signature for the
/// public key built into the app (`plugins.updater` in `tauri.conf.json`).
#[tauri::command(rename_all = "snake_case")]
async fn update_check(
    app: AppHandle,
    state: State<'_, AppState>,
) -> CommandResult<Option<UpdateInfo>> {
    // A development build is not an installed app: there is nothing to replace.
    if tauri::is_dev() {
        return Ok(None);
    }
    // The server in use first, then the alternatives.
    let mut servers: Vec<String> = state.store.last_server().into_iter().collect();
    for server in state.store.servers() {
        if !servers.contains(&server) {
            servers.push(server);
        }
    }
    let endpoints: Vec<_> = servers
        .iter()
        .filter_map(|server| {
            format!(
                "{server}/v1/updates/{{{{target}}}}/{{{{arch}}}}?current_version={{{{current_version}}}}"
            )
            .parse()
            .ok()
        })
        .collect();
    if endpoints.is_empty() {
        return Ok(None);
    }

    let failed = |e: tauri_plugin_updater::Error| {
        trf!(
            "No se pudo comprobar si hay actualizaciones: {e}",
            "Could not check for updates: {e}"
        )
    };
    let found = app
        .updater_builder()
        .endpoints(endpoints)
        .map_err(failed)?
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(failed)?
        .check()
        .await
        .map_err(failed)?;

    let info = found.as_ref().map(|update| UpdateInfo {
        version: update.version.clone(),
        current_version: update.current_version.clone(),
        notes: update.body.clone().filter(|notes| !notes.trim().is_empty()),
        date: update
            .raw_json
            .get("pub_date")
            .and_then(|date| date.as_str())
            .map(str::to_string),
    });
    *state.update.lock().unwrap_or_else(|e| e.into_inner()) = found;
    Ok(info)
}

/// Downloads the update found by `update_check`, verifies its signature,
/// installs it and restarts the app.
#[tauri::command(rename_all = "snake_case")]
async fn update_install(
    app: AppHandle,
    state: State<'_, AppState>,
    on_event: Channel<UpdateEvent>,
) -> CommandResult<()> {
    let update = state
        .update
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .ok_or_else(|| {
            tr(
                "No hay ninguna actualización pendiente",
                "There is no pending update",
            )
            .to_string()
        })?;

    let progress = on_event.clone();
    let mut downloaded = 0u64;
    update
        .download_and_install(
            move |chunk, total| {
                downloaded += chunk as u64;
                let _ = progress.send(UpdateEvent::Progress { downloaded, total });
            },
            move || {
                let _ = on_event.send(UpdateEvent::Installing);
            },
        )
        .await
        .map_err(|e| {
            trf!(
                "No se pudo instalar la actualización: {e}",
                "Could not install the update: {e}"
            )
        })?;
    // On Windows the installer has already taken over and closed the app.
    app.restart()
}

#[tauri::command(rename_all = "snake_case")]
fn app_set_language(app: AppHandle, language: Language) {
    let changed = i18n::language() != language;
    i18n::set_language(language);
    // The menu bar speaks the same language as the rest of the app.
    #[cfg(target_os = "macos")]
    if changed {
        let _ = install_menu(&app);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, changed);
}

#[tauri::command(rename_all = "snake_case")]
fn category_save(state: State<'_, AppState>, category: CategoryInput) -> CommandResult<Category> {
    state.store.save_category(category).map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
fn category_delete(state: State<'_, AppState>, id: Uuid) -> CommandResult<()> {
    state.store.delete_category(id).map_err(message)
}

// Async so that it runs on the tokio runtime, which the session task needs.
#[tauri::command(rename_all = "snake_case")]
async fn session_open(
    app: AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    request: OpenRequest,
    on_event: Channel<windows::Wire>,
) -> CommandResult<Uuid> {
    state
        .router
        .open(window.label(), on_event, |emit| {
            let notify: sshpro_core::session::Emit = Arc::new(move |event: SessionEvent| {
                // Connecting updated the host's "last used" time.
                let connected = matches!(
                    event,
                    SessionEvent::Status {
                        stage: Stage::Connected,
                        ..
                    }
                );
                emit(event);
                if connected {
                    let _ = app.emit("vault_changed", ());
                }
            });
            state.sessions.open(request, notify)
        })
        .map_err(message)
}

// Deliberately not async: synchronous commands are handled in arrival order,
// which keeps keystrokes in sequence.
#[tauri::command(rename_all = "snake_case")]
fn session_write(state: State<'_, AppState>, session_id: Uuid, data: String) {
    state.sessions.write(session_id, data.into_bytes());
}

#[tauri::command(rename_all = "snake_case")]
fn session_resize(state: State<'_, AppState>, session_id: Uuid, cols: u32, rows: u32) {
    state.sessions.resize(session_id, cols, rows);
}

#[tauri::command(rename_all = "snake_case")]
fn session_close(state: State<'_, AppState>, session_id: Uuid) {
    state.sessions.close(session_id);
}

#[tauri::command(rename_all = "snake_case")]
fn session_answer_host_key(
    state: State<'_, AppState>,
    session_id: Uuid,
    accept: bool,
) -> CommandResult<()> {
    state
        .sessions
        .answer_host_key(session_id, accept)
        .map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
fn session_answer_secret(
    state: State<'_, AppState>,
    session_id: Uuid,
    secret: Option<String>,
    remember: bool,
) -> CommandResult<()> {
    state
        .sessions
        .answer_secret(session_id, secret, remember)
        .map_err(message)
}

// ----- SFTP (docs/ipc.md) -----

#[tauri::command(rename_all = "snake_case")]
async fn sftp_list(
    state: State<'_, AppState>,
    session_id: Uuid,
    path: String,
) -> CommandResult<Listing> {
    let sftp = state.sessions.sftp(session_id).map_err(message)?;
    sftp.list(&path).await.map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
async fn sftp_mkdir(
    state: State<'_, AppState>,
    session_id: Uuid,
    path: String,
) -> CommandResult<()> {
    let sftp = state.sessions.sftp(session_id).map_err(message)?;
    sftp.mkdir(&path).await.map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
async fn sftp_rename(
    state: State<'_, AppState>,
    session_id: Uuid,
    from: String,
    to: String,
) -> CommandResult<()> {
    let sftp = state.sessions.sftp(session_id).map_err(message)?;
    sftp.rename(&from, &to).await.map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
async fn sftp_delete(
    state: State<'_, AppState>,
    session_id: Uuid,
    path: String,
) -> CommandResult<()> {
    let sftp = state.sessions.sftp(session_id).map_err(message)?;
    sftp.delete(&path).await.map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
async fn sftp_upload(
    state: State<'_, AppState>,
    session_id: Uuid,
    local_paths: Vec<String>,
    remote_dir: String,
) -> CommandResult<Vec<Uuid>> {
    let sftp = state.sessions.sftp(session_id).map_err(message)?;
    let paths = local_paths.into_iter().map(Into::into).collect();
    Ok(sftp.upload(paths, &remote_dir))
}

#[tauri::command(rename_all = "snake_case")]
async fn sftp_pick_upload(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: Uuid,
    remote_dir: String,
) -> CommandResult<Vec<Uuid>> {
    let sftp = state.sessions.sftp(session_id).map_err(message)?;
    let picked = app
        .dialog()
        .file()
        .set_title(tr(
            "Elige los archivos que quieres subir",
            "Choose the files to upload",
        ))
        .blocking_pick_files()
        .unwrap_or_default();
    let paths = picked
        .into_iter()
        .filter_map(|file| file.into_path().ok())
        .collect();
    Ok(sftp.upload(paths, &remote_dir))
}

#[tauri::command(rename_all = "snake_case")]
async fn sftp_download(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: Uuid,
    remote_paths: Vec<String>,
) -> CommandResult<Vec<Uuid>> {
    let sftp = state.sessions.sftp(session_id).map_err(message)?;
    let mut dialog = app.dialog().file().set_title(tr(
        "Elige dónde guardar la descarga",
        "Choose where to save the download",
    ));
    if let Ok(downloads) = app.path().download_dir() {
        dialog = dialog.set_directory(downloads);
    }
    // Phones have no folder picker; the mobile UI has no SFTP either.
    #[cfg(mobile)]
    let picked: Option<tauri_plugin_dialog::FilePath> = {
        let _ = dialog;
        None
    };
    #[cfg(desktop)]
    let picked = dialog.blocking_pick_folder();
    let Some(folder) = picked else {
        return Ok(Vec::new());
    };
    let folder = folder.into_path().map_err(|e| {
        trf!(
            "No se pudo usar esa carpeta: {e}",
            "Cannot use that folder: {e}"
        )
    })?;
    Ok(sftp.download(remote_paths, &folder))
}

#[tauri::command(rename_all = "snake_case")]
fn sftp_cancel(
    state: State<'_, AppState>,
    session_id: Uuid,
    transfer_id: Uuid,
) -> CommandResult<()> {
    let sftp = state.sessions.sftp(session_id).map_err(message)?;
    sftp.cancel(transfer_id);
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
async fn sftp_read_text(
    state: State<'_, AppState>,
    session_id: Uuid,
    path: String,
) -> CommandResult<TextFile> {
    let sftp = state.sessions.sftp(session_id).map_err(message)?;
    sftp.read_text(&path).await.map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
async fn sftp_write_text(
    state: State<'_, AppState>,
    session_id: Uuid,
    path: String,
    content: String,
) -> CommandResult<()> {
    let sftp = state.sessions.sftp(session_id).map_err(message)?;
    sftp.write_text(&path, &content).await.map_err(message)
}

// ----- account, teams and sync (docs/ipc.md) -----

#[derive(Serialize)]
struct ServerInfo {
    version: String,
}

#[derive(Serialize)]
struct Registered {
    recovery_key: String,
}

#[tauri::command(rename_all = "snake_case")]
fn account_get(state: State<'_, AppState>) -> AccountState {
    state.sync.account_state()
}

#[tauri::command(rename_all = "snake_case")]
async fn servers_set(
    state: State<'_, AppState>,
    servers: Vec<String>,
) -> CommandResult<AccountState> {
    state.sync.set_servers(&servers).await.map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
async fn server_check(state: State<'_, AppState>, url: String) -> CommandResult<ServerInfo> {
    let version = state.sync.check_server(&url).await.map_err(message)?;
    Ok(ServerInfo { version })
}

#[tauri::command(rename_all = "snake_case")]
async fn account_register(
    state: State<'_, AppState>,
    email: String,
    password: String,
    invite_token: String,
) -> CommandResult<Registered> {
    let recovery = state
        .sync
        .register(&email, &password, &invite_token)
        .await
        .map_err(message)?;
    // The one time the recovery key leaves the core: the user must write it down.
    Ok(Registered {
        recovery_key: recovery.to_string(),
    })
}

#[tauri::command(rename_all = "snake_case")]
async fn account_login(
    state: State<'_, AppState>,
    email: String,
    password: String,
) -> CommandResult<AccountState> {
    state.sync.login(&email, &password).await.map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
async fn account_logout(state: State<'_, AppState>, force: bool) -> CommandResult<()> {
    state.sync.logout(force).await.map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
fn sync_status(state: State<'_, AppState>) -> SyncStatus {
    state.sync.status()
}

#[tauri::command(rename_all = "snake_case")]
fn sync_now(state: State<'_, AppState>) {
    state.sync.sync_now();
}

#[tauri::command(rename_all = "snake_case")]
async fn team_create(state: State<'_, AppState>, name: String) -> CommandResult<Team> {
    state.sync.create_team(&name).await.map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
fn team_rename(state: State<'_, AppState>, id: Uuid, name: String) -> CommandResult<Team> {
    state.store.rename_team(id, &name).map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
async fn team_members(state: State<'_, AppState>, team_id: Uuid) -> CommandResult<Vec<Member>> {
    state.sync.members(team_id).await.map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
async fn team_add_member(
    state: State<'_, AppState>,
    team_id: Uuid,
    email: String,
    role: Role,
) -> CommandResult<Member> {
    state
        .sync
        .add_member(team_id, &email, role)
        .await
        .map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
async fn invite_create(state: State<'_, AppState>, email: String) -> CommandResult<Invite> {
    state.sync.create_invite(&email).await.map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
async fn account_set_password(
    state: State<'_, AppState>,
    current_password: String,
    new_password: String,
) -> CommandResult<Registered> {
    let recovery = state
        .sync
        .set_password(&current_password, &new_password)
        .await
        .map_err(message)?;
    Ok(Registered {
        recovery_key: recovery.to_string(),
    })
}

#[tauri::command(rename_all = "snake_case")]
async fn admin_users(state: State<'_, AppState>) -> CommandResult<Vec<AdminUser>> {
    state.sync.admin_users().await.map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
async fn admin_user_create(
    state: State<'_, AppState>,
    email: String,
    password: String,
    is_server_admin: bool,
    teams: Vec<TeamGrant>,
) -> CommandResult<AdminUser> {
    state
        .sync
        .admin_create_user(&email, &password, is_server_admin, &teams)
        .await
        .map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
async fn admin_user_update(
    state: State<'_, AppState>,
    user_id: Uuid,
    disabled: Option<bool>,
    is_server_admin: Option<bool>,
) -> CommandResult<AdminUser> {
    state
        .sync
        .admin_update_user(user_id, disabled, is_server_admin)
        .await
        .map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
async fn admin_user_reset(
    state: State<'_, AppState>,
    user_id: Uuid,
    password: String,
    teams: Vec<TeamGrant>,
) -> CommandResult<AdminUser> {
    state
        .sync
        .admin_reset_user(user_id, &password, &teams)
        .await
        .map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
async fn team_remove_member(
    state: State<'_, AppState>,
    team_id: Uuid,
    user_id: Uuid,
) -> CommandResult<()> {
    state
        .sync
        .remove_member(team_id, user_id)
        .await
        .map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
async fn team_set_role(
    state: State<'_, AppState>,
    team_id: Uuid,
    user_id: Uuid,
    role: Role,
) -> CommandResult<Member> {
    state
        .sync
        .set_role(team_id, user_id, role)
        .await
        .map_err(message)
}

#[tauri::command(rename_all = "snake_case")]
async fn team_delete(state: State<'_, AppState>, id: Uuid) -> CommandResult<()> {
    state.sync.delete_team(id).await.map_err(message)
}

/// Name shown in the account's device list.
fn device_name() -> String {
    let from_env = std::env::var("COMPUTERNAME")
        .ok()
        .filter(|n| !n.trim().is_empty());
    let from_command = || {
        let (program, args): (&str, &[&str]) = if cfg!(target_os = "macos") {
            ("scutil", &["--get", "ComputerName"])
        } else {
            ("hostname", &[])
        };
        std::process::Command::new(program)
            .args(args)
            .output()
            .ok()
            .and_then(|out| String::from_utf8(out.stdout).ok())
            .map(|name| name.trim().to_string())
            .filter(|name| !name.is_empty())
    };
    let name = from_env
        .or_else(from_command)
        .unwrap_or_else(|| "Equipo".to_string());
    name.chars().take(100).collect()
}

fn setup(app: &tauri::App) -> Result<(), CoreError> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    #[cfg(not(target_os = "android"))]
    let secrets: Arc<dyn SecretStore> = Arc::new(KeychainStore);
    #[cfg(target_os = "android")]
    let secrets: Arc<dyn SecretStore> = Arc::new(android::KeystoreStore::new(app.handle()));
    let store = Arc::new(Store::open(&data_dir, secrets.clone())?);
    let sync = SyncEngine::new(store.clone(), secrets.clone(), device_name())?;

    let handle = app.handle().clone();
    sync.set_listener(Arc::new(move |event| {
        // Fails only if no window is listening.
        let _ = match event {
            SyncEvent::Status(status) => handle.emit("sync_status", status),
            SyncEvent::VaultChanged => handle.emit("vault_changed", ()),
        };
    }));
    tauri::async_runtime::spawn(sync.clone().run());

    app.manage(AppState {
        sessions: SessionManager::new(store.clone(), secrets.clone()),
        store,
        secrets,
        sync,
        update: Mutex::new(None),
        router: Arc::default(),
        windows: windows::Windows::default(),
    });
    Ok(())
}

/// The macOS menu bar, in the current language. Its shortcuts for tabs go to
/// the focused window as `menu_command`; the system would otherwise take ⌘W
/// to close the window.
#[cfg(target_os = "macos")]
fn install_menu(handle: &AppHandle) -> tauri::Result<()> {
    use i18n::tr;
    use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};

    let item = |id: &str, text: &str, shortcut: &str| {
        MenuItemBuilder::with_id(id, text)
            .accelerator(shortcut)
            .build(handle)
    };
    let app_menu = SubmenuBuilder::new(handle, "SSHPro")
        .about(None)
        .separator()
        .item(&item("settings", tr("Ajustes…", "Settings…"), "Cmd+,")?)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;
    let file = SubmenuBuilder::new(handle, tr("Archivo", "File"))
        .item(&item("new_tab", tr("Nueva pestaña", "New Tab"), "Cmd+T")?)
        .item(&item(
            "new_window",
            tr("Nueva ventana", "New Window"),
            "Cmd+N",
        )?)
        .separator()
        .item(&item(
            "close_tab",
            tr("Cerrar pestaña", "Close Tab"),
            "Cmd+W",
        )?)
        .item(&item(
            "close_window",
            tr("Cerrar ventana", "Close Window"),
            "Cmd+Shift+W",
        )?)
        .build()?;
    // Without these the webview gets no copy, paste or undo shortcuts.
    let edit = SubmenuBuilder::new(handle, tr("Edición", "Edit"))
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let window = SubmenuBuilder::new(handle, tr("Ventana", "Window"))
        .minimize()
        .maximize()
        .separator()
        .fullscreen()
        .build()?;
    let menu = MenuBuilder::new(handle)
        .items(&[&app_menu, &file, &edit, &window])
        .build()?;
    handle.set_menu(menu)?;
    Ok(())
}

/// Sends the menu's tab commands to the window that has the focus.
#[cfg(target_os = "macos")]
fn on_menu_event(app: &AppHandle, event: tauri::menu::MenuEvent) {
    let Some(window) = app
        .webview_windows()
        .into_values()
        .find(|w| w.is_focused().unwrap_or(false))
    else {
        // The window was closed (hidden): these bring it back.
        if matches!(event.id().as_ref(), "new_tab" | "new_window" | "settings") {
            windows::show_hidden(app);
        }
        return;
    };
    match event.id().as_ref() {
        "close_window" => {
            let _ = window.close();
        }
        id @ ("new_tab" | "new_window" | "close_tab" | "settings") => {
            let _ = app.emit_to(window.label(), "menu_command", id);
        }
        _ => {}
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    // The phone app can lock itself behind Face ID or a fingerprint.
    #[cfg(mobile)]
    let builder = builder.plugin(tauri_plugin_biometric::init());
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri_plugin_sshpro_android::init());
    builder
        .plugin(tauri_plugin_dialog::init())
        .on_window_event(windows::on_window_event)
        .plugin(tauri_plugin_updater::Builder::new().build())
        // After an update the app relaunches itself. A window that comes up
        // behind the others is not painted until the user finds it, so bring
        // it forward once its page is ready.
        .on_page_load(|webview, payload| {
            if payload.event() == PageLoadEvent::Finished {
                let _ = webview.window().set_focus();
            }
        })
        .setup(|app| {
            #[cfg(target_os = "ios")]
            ios::full_screen_webview(app);
            if let Err(e) = setup(app) {
                // Without the vault nothing works: say why instead of
                // closing silently.
                app.dialog()
                    .message(trf!(
                        "SSHPro no puede arrancar.\n\n{e}",
                        "SSHPro cannot start.\n\n{e}"
                    ))
                    .kind(MessageDialogKind::Error)
                    .title("SSHPro")
                    .blocking_show();
                return Err(e.into());
            }
            #[cfg(target_os = "macos")]
            {
                install_menu(app.handle())?;
                app.on_menu_event(on_menu_event);
            }
            windows::show_when_ready(app.handle(), "main");
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            mobile_sessions,
            mobile_background,
            vault_get,
            host_save,
            host_delete,
            host_forget_password,
            category_save,
            category_delete,
            key_import,
            key_add,
            key_generate,
            key_set_public,
            host_set_category,
            host_duplicate,
            host_publish,
            export_vault,
            import_pick,
            import_vault,
            app_set_language,
            local_home,
            local_roots,
            local_list,
            sftp_download_to,
            update_check,
            update_install,
            key_rename,
            key_forget_passphrase,
            key_set_passphrase,
            key_delete,
            session_open,
            session_write,
            session_resize,
            session_close,
            session_answer_host_key,
            session_answer_secret,
            windows::session_detach,
            windows::session_attach,
            windows::window_list,
            windows::window_set_title,
            windows::window_open,
            windows::window_take_tab,
            windows::window_send_tab,
            windows::window_close,
            windows::window_ready,
            windows::tab_drag,
            sftp_list,
            sftp_mkdir,
            sftp_rename,
            sftp_delete,
            sftp_upload,
            sftp_pick_upload,
            sftp_download,
            sftp_cancel,
            sftp_read_text,
            sftp_write_text,
            account_get,
            servers_set,
            server_check,
            account_register,
            account_login,
            account_logout,
            sync_status,
            sync_now,
            team_create,
            team_rename,
            team_members,
            team_add_member,
            invite_create,
            account_set_password,
            admin_users,
            admin_user_create,
            admin_user_update,
            admin_user_reset,
            team_remove_member,
            team_set_role,
            team_delete,
        ])
        .build(tauri::generate_context!())
        .expect("error while running SSHPro")
        .run(|_app, _event| {
            // Clicking the Dock icon with no window on screen shows the one
            // that closing had hidden.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } = _event
            {
                windows::show_hidden(_app);
            }
        });
}
