//! What the app needs from Android itself, done by the Kotlin half (`android/`):
//!
//! - **Secrets.** The passwords, passphrases, device key and refresh token that
//!   go to the Keychain on Apple systems and to the Credential Manager on
//!   Windows. Android has no such store: each value is encrypted with an
//!   AES-GCM key that lives in the Android Keystore — it never leaves the
//!   secure hardware — and the ciphertext is kept in private preferences.
//! - **Sessions in the background.** A foreground service, with its
//!   notification, for as long as an SSH session is connected; without it
//!   Android stops the app soon after it leaves the screen.
//! - **Permissions**: the local network (Android 16+) and notifications.

#![cfg(target_os = "android")]

use serde::{Deserialize, Serialize};
use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
use tauri::{Manager, Runtime};

const PLUGIN_IDENTIFIER: &str = "com.sshpro.android";

/// Handle to the native half, managed by the app once the plugin is set up.
pub struct Android<R: Runtime>(PluginHandle<R>);

#[derive(Serialize)]
struct KeyArgs<'a> {
    key: &'a str,
}

#[derive(Serialize)]
struct SetArgs<'a> {
    key: &'a str,
    value: &'a str,
}

#[derive(Serialize)]
struct SessionsArgs<'a> {
    count: u32,
    title: &'a str,
    text: &'a str,
}

#[derive(Deserialize)]
struct Value {
    value: Option<String>,
}

#[derive(Deserialize)]
struct Done {}

impl<R: Runtime> Android<R> {
    pub fn secret(&self, key: &str) -> Result<Option<String>, String> {
        self.0
            .run_mobile_plugin::<Value>("getSecret", KeyArgs { key })
            .map(|v| v.value)
            .map_err(|e| e.to_string())
    }

    pub fn set_secret(&self, key: &str, value: &str) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<Done>("setSecret", SetArgs { key, value })
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    pub fn delete_secret(&self, key: &str) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<Done>("deleteSecret", KeyArgs { key })
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    /// Tells Android how many sessions are connected: above zero the
    /// foreground service runs, showing `title` and `text`.
    pub fn set_sessions(&self, count: u32, title: &str, text: &str) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<Done>("setSessions", SessionsArgs { count, title, text })
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    /// Sends the app to the background without closing it.
    pub fn move_to_back(&self) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<Done>("moveToBack", ())
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("sshpro-android")
        .setup(|app, api| {
            let handle = api.register_android_plugin(PLUGIN_IDENTIFIER, "SshproPlugin")?;
            app.manage(Android(handle));
            Ok(())
        })
        .build()
}
