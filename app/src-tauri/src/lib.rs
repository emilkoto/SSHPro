//! Tauri shell: exposes `sshpro-core` to the web UI through IPC commands.
//!
//! Keep this layer thin. Commands must never return decrypted secrets to the
//! webview.

use serde::Serialize;

#[derive(Serialize)]
struct AppInfo {
    version: &'static str,
    core_version: &'static str,
}

#[tauri::command]
fn app_info() -> AppInfo {
    AppInfo {
        version: env!("CARGO_PKG_VERSION"),
        core_version: sshpro_core::VERSION,
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![app_info])
        .run(tauri::generate_context!())
        .expect("error while running SSHPro");
}
