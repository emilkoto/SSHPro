//! Android-only pieces.

use sshpro_core::error::{CoreError, Result};
use sshpro_core::secrets::{Secret, SecretStore};
use tauri::{AppHandle, Manager};
use tauri_plugin_sshpro_android::Android;

/// The secret store on Android: values encrypted with a Keystore key, kept by
/// the `sshpro-android` plugin. Stands in for the keychain of other systems.
pub struct KeystoreStore(AppHandle);

impl KeystoreStore {
    pub fn new(app: &AppHandle) -> Self {
        Self(app.clone())
    }

    fn secrets(&self) -> Result<tauri::State<'_, Android<tauri::Wry>>> {
        self.0
            .try_state::<Android<tauri::Wry>>()
            .ok_or_else(|| CoreError::Keychain("the secret store is not ready".to_string()))
    }
}

impl SecretStore for KeystoreStore {
    fn get(&self, secret: Secret) -> Result<Option<String>> {
        self.secrets()?
            .secret(&secret.account())
            .map_err(CoreError::Keychain)
    }

    fn set(&self, secret: Secret, value: &str) -> Result<()> {
        self.secrets()?
            .set_secret(&secret.account(), value)
            .map_err(CoreError::Keychain)
    }

    fn delete(&self, secret: Secret) -> Result<()> {
        self.secrets()?
            .delete_secret(&secret.account())
            .map_err(CoreError::Keychain)
    }
}

/// Starts or stops the notification that keeps connected sessions alive.
pub fn set_sessions(app: &AppHandle, count: u32, title: &str, text: &str) {
    if let Some(android) = app.try_state::<Android<tauri::Wry>>() {
        // Best effort: without the service the sessions simply do not outlive
        // the app's stay in the background.
        let _ = android.set_sessions(count, title, text);
    }
}

/// Sends the app to the background, as the home button does.
pub fn move_to_back(app: &AppHandle) {
    if let Some(android) = app.try_state::<Android<tauri::Wry>>() {
        let _ = android.move_to_back();
    }
}
