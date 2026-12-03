//! Tauri shell: exposes `sshpro-core` to the web UI through IPC commands.
//!
//! Keep this layer thin; the contract is `docs/ipc.md`. Commands must never
//! return stored secrets to the webview.

use std::sync::Arc;

use serde::Serialize;
use sshpro_core::model::{Category, CategoryInput, Host, HostInput, SshKey, Vault};
use sshpro_core::secrets::{KeychainStore, Secret, SecretStore};
use sshpro_core::session::{OpenRequest, SessionEvent, SessionManager};
use sshpro_core::store::Store;
use sshpro_core::CoreError;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use uuid::Uuid;

struct AppState {
    store: Arc<Store>,
    secrets: Arc<dyn SecretStore>,
    sessions: SessionManager,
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
async fn key_import(app: AppHandle, state: State<'_, AppState>) -> CommandResult<Option<SshKey>> {
    let mut dialog = app.dialog().file().set_title("Elige la clave privada SSH");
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
    let path = picked
        .into_path()
        .map_err(|e| format!("No se pudo abrir el archivo: {e}"))?;

    let size = std::fs::metadata(&path)
        .map_err(|e| format!("No se pudo leer el archivo: {e}"))?
        .len();
    if size > sshpro_core::keys::MAX_KEY_BYTES as u64 {
        return Err("El archivo es demasiado grande para ser una clave privada".into());
    }
    let content = std::fs::read_to_string(&path)
        .map_err(|_| "El archivo no es una clave privada SSH válida".to_string())?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();

    state
        .store
        .import_key(&name, &content)
        .map(Some)
        .map_err(message)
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
    // The store refuses while a host uses the key, so check that first.
    state.store.delete_key(id).map_err(message)?;
    state
        .secrets
        .delete(Secret::KeyPassphrase(id))
        .map_err(message)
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
    state: State<'_, AppState>,
    request: OpenRequest,
    on_event: Channel<SessionEvent>,
) -> CommandResult<Uuid> {
    let emit = Arc::new(move |event: SessionEvent| {
        // Fails only if the webview is gone, in which case nobody is listening.
        let _ = on_event.send(event);
    });
    state.sessions.open(request, emit).map_err(message)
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            let store = Arc::new(Store::open(&data_dir)?);
            let secrets: Arc<dyn SecretStore> = Arc::new(KeychainStore);
            app.manage(AppState {
                sessions: SessionManager::new(store.clone(), secrets.clone()),
                store,
                secrets,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            vault_get,
            host_save,
            host_delete,
            host_forget_password,
            category_save,
            category_delete,
            key_import,
            key_rename,
            key_forget_passphrase,
            key_delete,
            session_open,
            session_write,
            session_resize,
            session_close,
            session_answer_host_key,
            session_answer_secret,
        ])
        .run(tauri::generate_context!())
        .expect("error while running SSHPro");
}
