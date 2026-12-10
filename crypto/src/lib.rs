//! SSHPro end-to-end encryption.
//!
//! The authoritative description of every construction here is
//! `docs/crypto.md`. This crate is shared by the desktop and mobile apps, so
//! it must stay free of platform-specific code and of any I/O.
//!
//! Typical flows:
//!
//! - **Sign-up:** [`KdfParams::generate`] → [`MasterKey::derive`] →
//!   [`UserKeypair::generate`], sealed twice (password KEK and
//!   [`RecoveryKey`] KEK) → [`TeamKey::generate`] for the personal team,
//!   wrapped for the user's own public key.
//! - **Sign-in:** [`MasterKey::derive`] with the server's parameters →
//!   send [`MasterKey::auth_key`] → [`UserKeypair::open`] →
//!   [`TeamKey::unwrap`] for each team.
//! - **Data:** [`TeamKey::encrypt_item`] / [`TeamKey::decrypt_item`].

mod base32;
mod envelope;
mod error;
mod export;
mod kdf;
mod keys;

pub use error::{CryptoError, Result};
pub use export::{open_with_password, seal_with_password};
pub use kdf::{KdfParams, MasterKey, SALT_LEN};
pub use keys::{item_key_version, public_key_fingerprint, Id, RecoveryKey, TeamKey, UserKeypair};

/// Fills an array from the operating system's CSPRNG.
pub(crate) fn random_array<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).map_err(|_| CryptoError::Rng)?;
    Ok(bytes)
}

/// A fresh random 256-bit key, for callers that need one outside the
/// constructions of this crate (the device key of the local vault).
pub fn random_key() -> Result<[u8; KEY_LEN]> {
    random_array()
}

/// Domain-separation labels. Changing any of these breaks compatibility with
/// existing data; introduce a `v2` label instead.
pub mod context {
    /// HKDF info for the authentication key sent to the server.
    pub const AUTH: &[u8] = b"sshpro/v1/auth";
    /// HKDF info for the key that encrypts the user's private key.
    pub const KEK: &[u8] = b"sshpro/v1/kek";
    /// HKDF info for the recovery key-encryption key.
    pub const RECOVERY_KEK: &[u8] = b"sshpro/v1/recovery-kek";
    /// HKDF info for the recovery authentication key.
    pub const RECOVERY_AUTH: &[u8] = b"sshpro/v1/recovery-auth";
    /// AAD prefix for team items.
    pub const ITEM_AAD: &[u8] = b"sshpro/v1/item";
    /// AAD prefix for the user's encrypted private key.
    pub const USER_KEY_AAD: &[u8] = b"sshpro/v1/user-key";
    /// HKDF info for the key of a password-protected export file.
    pub const EXPORT_KEY: &[u8] = b"sshpro/v1/export-key";
    /// AAD of a password-protected export file.
    pub const EXPORT_AAD: &[u8] = b"sshpro/v1/export";
}

/// Envelope format version (first byte of every encrypted blob).
pub const ENVELOPE_VERSION: u8 = 0x01;

/// Plaintext is padded to a multiple of this many bytes.
pub const PADDING_BLOCK: usize = 256;

/// Length in bytes of all symmetric keys.
pub const KEY_LEN: usize = 32;

/// Length in bytes of the XChaCha20-Poly1305 nonce.
pub const NONCE_LEN: usize = 24;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn context_labels_are_distinct() {
        let labels = [
            context::AUTH,
            context::KEK,
            context::RECOVERY_KEK,
            context::RECOVERY_AUTH,
            context::ITEM_AAD,
            context::USER_KEY_AAD,
            context::EXPORT_KEY,
            context::EXPORT_AAD,
        ];
        for (i, a) in labels.iter().enumerate() {
            for b in &labels[i + 1..] {
                assert_ne!(a, b);
            }
        }
    }
}
