//! SSHPro core.
//!
//! Everything that is not user interface lives here: SSH sessions, SFTP,
//! the encrypted local vault and the sync engine (`docs/sync.md`). The UI
//! shell (`app/src-tauri`) is a thin layer over this crate, which keeps the
//! core reusable from the future mobile apps.
//!
//! Decrypted secrets never leave this crate: the UI receives names and
//! metadata, not private keys or passwords.

pub mod error;
pub mod i18n;
pub mod keys;
pub mod local;
pub mod model;
pub mod probe;
pub mod remote;
pub mod secrets;
pub mod session;
pub mod sftp;
pub mod store;
pub mod sync;
pub mod transfer;

pub use error::{CoreError, Result};

/// Version of the core crate, shown in the app's About screen.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Envelope format version this build reads and writes.
pub const ENVELOPE_VERSION: u8 = sshpro_crypto::ENVELOPE_VERSION;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_is_set() {
        assert!(!VERSION.is_empty());
    }
}
