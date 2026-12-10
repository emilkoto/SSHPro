//! Tauri shell: exposes `sshpro-core` to the web UI through IPC commands.
//!
//! Keep this layer thin; the contract is `docs/ipc.md`. Commands must never
//! return stored secrets to the webview.

mod windows;

use std::sync::Arc;

use serde::Serialize;
use sshpro_core::model::{
    AccountState, AdminUser, Category, CategoryInput, Host, HostInput, Member, Role, SshKey,
    SyncStatus, Team, TeamGrant, Vault,
};
use sshpro_core::remote::Invite;
use sshpro_core::secrets::{KeychainStore, Secret, SecretStore};
use sshpro_core::session::{OpenRequest, SessionManager};
use sshpro_core::sftp::{Listing, TextFile};
use sshpro_core::store::Store;
use sshpro_core::sync::{SyncEngine, SyncEvent};
use sshpro_core::CoreError;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use uuid::Uuid;

struct AppState {
    store: Arc<Store>,
    secrets: Arc<dyn SecretStore>,
    sessions: SessionManager,
    sync: Arc<SyncEngine>,
    /// Sends each session's events to the window that shows it.
    router: Arc<windows::Router>,
    windows: windows::Windows,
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
async fn key_import(
    app: AppHandle,
    state: State<'_, AppState>,
    team_id: Option<Uuid>,
) -> CommandResult<Option<SshKey>> {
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
        .import_key(team_id, &name, &content)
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
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    request: OpenRequest,
    on_event: Channel<windows::Wire>,
) -> CommandResult<Uuid> {
    state
        .router
        .open(window.label(), on_event, |emit| {
            state.sessions.open(request, emit)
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
        .set_title("Elige los archivos que quieres subir")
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
    let mut dialog = app
        .dialog()
        .file()
        .set_title("Elige dónde guardar la descarga");
    if let Ok(downloads) = app.path().download_dir() {
        dialog = dialog.set_directory(downloads);
    }
    let Some(folder) = dialog.blocking_pick_folder() else {
        return Ok(Vec::new());
    };
    let folder = folder
        .into_path()
        .map_err(|e| format!("No se pudo usar esa carpeta: {e}"))?;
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
    let secrets: Arc<dyn SecretStore> = Arc::new(KeychainStore);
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
        router: Arc::default(),
        windows: windows::Windows::default(),
    });
    Ok(())
}

/// The macOS menu bar. Its shortcuts for tabs go to the focused window as
/// `menu_command`; the system would otherwise take ⌘W to close the window.
#[cfg(target_os = "macos")]
fn install_menu(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};

    let handle = app.handle();
    let item = |id: &str, text: &str, shortcut: &str| {
        MenuItemBuilder::with_id(id, text)
            .accelerator(shortcut)
            .build(handle)
    };
    let app_menu = SubmenuBuilder::new(handle, "SSHPro")
        .about(None)
        .separator()
        .item(&item("settings", "Ajustes…", "Cmd+,")?)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;
    let file = SubmenuBuilder::new(handle, "Archivo")
        .item(&item("new_tab", "Nueva pestaña", "Cmd+T")?)
        .item(&item("new_window", "Nueva ventana", "Cmd+N")?)
        .separator()
        .item(&item("close_tab", "Cerrar pestaña", "Cmd+W")?)
        .item(&item("close_window", "Cerrar ventana", "Cmd+Shift+W")?)
        .build()?;
    // Without these the webview gets no copy, paste or undo shortcuts.
    let edit = SubmenuBuilder::new(handle, "Edición")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let window = SubmenuBuilder::new(handle, "Ventana")
        .minimize()
        .maximize()
        .separator()
        .fullscreen()
        .build()?;
    let menu = MenuBuilder::new(handle)
        .items(&[&app_menu, &file, &edit, &window])
        .build()?;
    app.set_menu(menu)?;

    app.on_menu_event(|app, event| {
        let Some(window) = app
            .webview_windows()
            .into_values()
            .find(|w| w.is_focused().unwrap_or(false))
        else {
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
    });
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .on_window_event(windows::on_window_event)
        .setup(|app| {
            if let Err(e) = setup(app) {
                // Without the vault nothing works: say why instead of
                // closing silently.
                app.dialog()
                    .message(format!("SSHPro no puede arrancar.\n\n{e}"))
                    .kind(MessageDialogKind::Error)
                    .title("SSHPro")
                    .blocking_show();
                return Err(e.into());
            }
            #[cfg(target_os = "macos")]
            install_menu(app)?;
            windows::show_when_ready(app.handle(), "main");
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
        .run(tauri::generate_context!())
        .expect("error while running SSHPro");
}
