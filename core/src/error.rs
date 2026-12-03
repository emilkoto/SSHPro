//! Error type shared by the whole core.
//!
//! `Display` messages are shown to the user as-is, so they are written in
//! Spanish and must never contain secrets.

use thiserror::Error;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("{0}")]
    Invalid(String),

    #[error("No encontrado: {0}")]
    NotFound(&'static str),

    #[error("No se pudo leer o guardar los datos locales: {0}")]
    Storage(String),

    #[error("No se pudo acceder al llavero del sistema: {0}")]
    Keychain(String),

    #[error("Ningún endpoint responde ({0})")]
    Unreachable(String),

    #[error("No se pudo conectar con {address}: {reason}")]
    Connect { address: String, reason: String },

    #[error("Huella del servidor rechazada")]
    HostKeyRejected,

    #[error("Autenticación rechazada por el servidor")]
    AuthFailed,

    #[error("No se pudo leer la clave privada: {0}")]
    KeyUnreadable(String),

    #[error("Cancelado")]
    Cancelled,

    #[error("Error SSH: {0}")]
    Ssh(#[from] russh::Error),

    /// A failed file operation; the message is already user-facing.
    #[error("{0}")]
    Sftp(String),

    #[error("No se pudo contactar con el servidor: {0}")]
    Network(String),

    /// An error answered by the backend. `message` is already user-facing.
    #[error("{message}")]
    Server {
        status: u16,
        code: String,
        message: String,
    },

    #[error("Inicia sesión para hacer esto")]
    NotSignedIn,

    #[error("La sesión ha caducado: vuelve a iniciar sesión")]
    SessionExpired,

    #[error("Solo tienes permiso de lectura en este team")]
    ReadOnly,

    #[error("No se pudieron descifrar los datos ({0})")]
    Crypto(String),

    /// The local vault exists but the device key that opens it is gone.
    #[error("No se puede abrir la bóveda local: falta su llave en el llavero del sistema")]
    VaultLocked,
}

impl CoreError {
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
