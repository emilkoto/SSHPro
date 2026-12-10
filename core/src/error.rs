//! Error type shared by the whole core.
//!
//! `Display` messages are shown to the user as-is, in the language set in
//! [`crate::i18n`], and must never contain secrets.

use std::fmt;

use thiserror::Error;

use crate::i18n::{self, Language};

#[derive(Debug, Error)]
pub enum CoreError {
    /// The message is already user-facing.
    Invalid(String),

    /// A noun, in Spanish; see [`i18n::noun`].
    NotFound(&'static str),

    Storage(String),

    Keychain(String),

    Unreachable(String),

    Connect {
        address: String,
        reason: String,
    },

    HostKeyRejected,

    AuthFailed,

    KeyUnreadable(String),

    Cancelled,

    Ssh(#[from] russh::Error),

    /// A failed file operation; the message is already user-facing.
    Sftp(String),

    Network(String),

    /// An error answered by the backend. `message` is already user-facing.
    Server {
        status: u16,
        code: String,
        message: String,
    },

    NotSignedIn,

    SessionExpired,

    ReadOnly,

    Crypto(String),

    /// The local vault exists but the device key that opens it is gone.
    VaultLocked,
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message(i18n::language()))
    }
}

impl CoreError {
    /// The text shown to the user, in `language`. Messages carried inside a
    /// variant keep the language they were written in.
    pub fn message(&self, language: Language) -> String {
        let es = language == Language::Es;
        let fixed = |es: &str, en: &str| i18n::pick(language, es, en).to_string();
        match self {
            CoreError::Invalid(message) | CoreError::Sftp(message) => message.clone(),
            CoreError::Server { message, .. } => message.clone(),
            CoreError::NotFound(what) => {
                let what = i18n::noun(language, what);
                if es {
                    format!("No encontrado: {what}")
                } else {
                    format!("Not found: {what}")
                }
            }
            CoreError::Storage(e) if es => {
                format!("No se pudo leer o guardar los datos locales: {e}")
            }
            CoreError::Storage(e) => format!("Could not read or save the local data: {e}"),
            CoreError::Keychain(e) if es => {
                format!("No se pudo acceder al llavero del sistema: {e}")
            }
            CoreError::Keychain(e) => format!("Could not access the system keychain: {e}"),
            CoreError::Unreachable(e) if es => format!("Ningún endpoint responde ({e})"),
            CoreError::Unreachable(e) => format!("No endpoint is reachable ({e})"),
            CoreError::Connect { address, reason } if es => {
                format!("No se pudo conectar con {address}: {reason}")
            }
            CoreError::Connect { address, reason } => {
                format!("Could not connect to {address}: {reason}")
            }
            CoreError::KeyUnreadable(e) if es => format!("No se pudo leer la clave privada: {e}"),
            CoreError::KeyUnreadable(e) => format!("Could not read the private key: {e}"),
            CoreError::Ssh(e) if es => format!("Error SSH: {e}"),
            CoreError::Ssh(e) => format!("SSH error: {e}"),
            CoreError::Network(e) if es => format!("No se pudo contactar con el servidor: {e}"),
            CoreError::Network(e) => format!("Could not reach the server: {e}"),
            CoreError::Crypto(e) if es => format!("No se pudieron descifrar los datos ({e})"),
            CoreError::Crypto(e) => format!("Could not decrypt the data ({e})"),
            CoreError::HostKeyRejected => fixed(
                "Huella del servidor rechazada",
                "Server fingerprint rejected",
            ),
            CoreError::AuthFailed => fixed(
                "Autenticación rechazada por el servidor",
                "The server rejected the authentication",
            ),
            CoreError::Cancelled => fixed("Cancelado", "Cancelled"),
            CoreError::NotSignedIn => fixed("Inicia sesión para hacer esto", "Sign in to do this"),
            CoreError::SessionExpired => fixed(
                "La sesión ha caducado: vuelve a iniciar sesión",
                "Your session has expired: sign in again",
            ),
            CoreError::ReadOnly => fixed(
                "Solo tienes permiso de lectura en este team",
                "You only have read access to this team",
            ),
            CoreError::VaultLocked => fixed(
                "No se puede abrir la bóveda local: falta su llave en el llavero del sistema",
                "Cannot open the local vault: its key is missing from the system keychain",
            ),
        }
    }

    /// True for failures that mean "no connection", as opposed to an answer
    /// from the server.
    pub fn is_network(&self) -> bool {
        matches!(self, CoreError::Network(_) | CoreError::Unreachable(_))
    }
}

impl From<rusqlite::Error> for CoreError {
    fn from(e: rusqlite::Error) -> Self {
        CoreError::Storage(e.to_string())
    }
}

impl From<sshpro_crypto::CryptoError> for CoreError {
    fn from(e: sshpro_crypto::CryptoError) -> Self {
        CoreError::Crypto(e.to_string())
    }
}

impl From<std::io::Error> for CoreError {
    fn from(e: std::io::Error) -> Self {
        CoreError::Storage(e.to_string())
    }
}

impl From<serde_json::Error> for CoreError {
    fn from(e: serde_json::Error) -> Self {
        CoreError::Storage(e.to_string())
    }
}

pub type Result<T> = std::result::Result<T, CoreError>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_follow_the_language_given() {
        let e = CoreError::NotFound("clave");
        assert_eq!(e.message(Language::Es), "No encontrado: clave");
        assert_eq!(e.message(Language::En), "Not found: key");

        let e = CoreError::Network("x".into());
        assert_eq!(
            e.message(Language::Es),
            "No se pudo contactar con el servidor: x"
        );
        assert_eq!(e.message(Language::En), "Could not reach the server: x");

        assert_eq!(CoreError::Cancelled.message(Language::Es), "Cancelado");
        assert_eq!(CoreError::Cancelled.message(Language::En), "Cancelled");
        // Text carried by the error is shown as it was written.
        let e = CoreError::Invalid("tal cual".into());
        assert_eq!(e.message(Language::En), "tal cual");
    }
}
