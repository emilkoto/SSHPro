//! Secret storage in the operating system keychain: host passwords, key
//! passphrases, the device key that opens the local vault and the backend
//! refresh token. None of these are synchronised.

use std::collections::HashMap;
use std::sync::Mutex;

use uuid::Uuid;

use crate::error::{CoreError, Result};

const SERVICE: &str = "SSHPro";

/// What a stored secret belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Secret {
    /// Password of a host (or the passphrase of its local key file).
    Host(Uuid),
    /// Passphrase of a saved SSH key, shared by every host that uses it.
    KeyPassphrase(Uuid),
    /// Random key that encrypts this device's copy of the user's private key.
    DeviceKey,
    /// Refresh token of the backend session.
    RefreshToken,
}

impl Secret {
    /// Name the secret is stored under.
    pub fn account(self) -> String {
        match self {
            Secret::Host(id) => format!("host:{id}"),
            Secret::KeyPassphrase(id) => format!("key:{id}:passphrase"),
            Secret::DeviceKey => "device-key".to_string(),
            Secret::RefreshToken => "refresh-token".to_string(),
        }
    }
}

pub trait SecretStore: Send + Sync {
    fn get(&self, secret: Secret) -> Result<Option<String>>;
    fn set(&self, secret: Secret, value: &str) -> Result<()>;
    fn delete(&self, secret: Secret) -> Result<()>;
}

/// macOS and iOS Keychain / Windows Credential Manager. Android has none: the
/// app supplies its own store there.
#[derive(Default)]
pub struct KeychainStore;

impl KeychainStore {
    fn entry(secret: Secret) -> Result<keyring::Entry> {
        keyring::Entry::new(SERVICE, &secret.account()).map_err(keychain_error)
    }
}

impl SecretStore for KeychainStore {
    fn get(&self, secret: Secret) -> Result<Option<String>> {
        match Self::entry(secret)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(keychain_error(e)),
        }
    }

    fn set(&self, secret: Secret, value: &str) -> Result<()> {
        Self::entry(secret)?
            .set_password(value)
            .map_err(keychain_error)
    }

    fn delete(&self, secret: Secret) -> Result<()> {
        match Self::entry(secret)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(keychain_error(e)),
        }
    }
}

fn keychain_error(e: keyring::Error) -> CoreError {
    CoreError::Keychain(e.to_string())
}

/// In-memory store for tests.
#[derive(Default)]
pub struct MemoryStore(Mutex<HashMap<Secret, String>>);

impl MemoryStore {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<Secret, String>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl SecretStore for MemoryStore {
    fn get(&self, secret: Secret) -> Result<Option<String>> {
        Ok(self.lock().get(&secret).cloned())
    }

    fn set(&self, secret: Secret, value: &str) -> Result<()> {
        self.lock().insert(secret, value.to_string());
        Ok(())
    }

    fn delete(&self, secret: Secret) -> Result<()> {
        self.lock().remove(&secret);
        Ok(())
    }
}
