//! Inspection of private key files at import time.

use russh::keys::ssh_key;
use russh::keys::{HashAlg, PublicKey};

use crate::error::{CoreError, Result};

/// Private keys are a few kilobytes at most; anything bigger is a wrong file.
pub const MAX_KEY_BYTES: usize = 64 * 1024;

/// What can be learned about a private key without its passphrase.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyInfo {
    pub key_type: Option<String>,
    pub fingerprint: Option<String>,
    pub encrypted: bool,
}

/// Checks that `content` is a private key and extracts its public details.
pub fn inspect(content: &str) -> Result<KeyInfo> {
    let trimmed = content.trim_start();
    if trimmed.starts_with("ssh-") || trimmed.starts_with("ecdsa-") {
        return Err(CoreError::Invalid(
            "Ese archivo es la clave pública. Elige la clave privada (el archivo sin «.pub»)."
                .into(),
        ));
    }
    if !trimmed.starts_with("-----BEGIN ") {
        return Err(not_a_key());
    }

    match russh::keys::decode_secret_key(content, None) {
        Ok(key) => Ok(describe(key.public_key(), false)),
        Err(russh::keys::Error::KeyIsEncrypted) => Ok(encrypted_info(content)),
        // Older PEM formats report a wrong or missing passphrase in other ways.
        Err(_) if content.contains("ENCRYPTED") => Ok(encrypted_info(content)),
        Err(_) => Err(not_a_key()),
    }
}

/// OpenSSH-format keys keep the public half readable even when encrypted;
/// older PEM formats do not.
fn encrypted_info(content: &str) -> KeyInfo {
    match ssh_key::PrivateKey::from_openssh(content) {
        Ok(key) => describe(key.public_key(), true),
        Err(_) => KeyInfo {
            key_type: None,
            fingerprint: None,
            encrypted: true,
        },
    }
}

fn describe(public: &PublicKey, encrypted: bool) -> KeyInfo {
    KeyInfo {
        key_type: Some(public.algorithm().to_string()),
        fingerprint: Some(public.fingerprint(HashAlg::Sha256).to_string()),
        encrypted,
    }
}

fn not_a_key() -> CoreError {
    CoreError::Invalid("El archivo no es una clave privada SSH válida".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_public_keys_and_other_files() {
        let public = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJ user@host";
        match inspect(public) {
            Err(CoreError::Invalid(msg)) => assert!(msg.contains("pública")),
            other => panic!("unexpected: {other:?}"),
        }
        assert!(matches!(inspect("hello world"), Err(CoreError::Invalid(_))));
        assert!(matches!(
            inspect("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n"),
            Err(CoreError::Invalid(_))
        ));
    }
}
