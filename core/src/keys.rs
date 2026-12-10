//! Inspection of private keys at import time, and key generation.

use russh::keys::ssh_key::private::{KeypairData, RsaKeypair};
use russh::keys::ssh_key::{self, LineEnding};
use russh::keys::{Algorithm, EcdsaCurve, HashAlg, PrivateKey, PublicKey};
use serde::Deserialize;
use zeroize::Zeroizing;

use crate::error::{CoreError, Result};
use crate::i18n::tr;

/// Private keys are a few kilobytes at most; anything bigger is a wrong file.
pub const MAX_KEY_BYTES: usize = 64 * 1024;

/// What can be learned about a private key without its passphrase.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyInfo {
    pub key_type: Option<String>,
    pub fingerprint: Option<String>,
    /// OpenSSH `authorized_keys` line.
    pub public_key: Option<String>,
    pub encrypted: bool,
}

/// The kinds of key the app can generate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub enum KeyAlgorithm {
    #[serde(rename = "ed25519")]
    Ed25519,
    #[serde(rename = "ecdsa-p256")]
    EcdsaP256,
    #[serde(rename = "ecdsa-p384")]
    EcdsaP384,
    #[serde(rename = "ecdsa-p521")]
    EcdsaP521,
    #[serde(rename = "rsa-3072")]
    Rsa3072,
    #[serde(rename = "rsa-4096")]
    Rsa4096,
}

/// Whether `passphrase` opens the encrypted private key `content`. Slow for
/// keys with a strong KDF.
pub fn unlocks(content: &str, passphrase: &str) -> bool {
    russh::keys::decode_secret_key(content, Some(passphrase)).is_ok()
}

/// Checks that `content` is a private key and extracts its public details.
pub fn inspect(content: &str) -> Result<KeyInfo> {
    let trimmed = content.trim_start();
    if trimmed.starts_with("ssh-") || trimmed.starts_with("ecdsa-") {
        return Err(CoreError::Invalid(
            tr(
                "Eso es la clave pública. Hace falta la clave privada (el archivo sin «.pub»).",
                "That is the public key. The private key is needed (the file without \".pub\").",
            )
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

/// Reads a public key line (`ssh-ed25519 AAAA… comment`).
pub fn inspect_public(text: &str) -> Result<KeyInfo> {
    let line = text.trim();
    if line.starts_with("-----BEGIN ") && line.contains("PRIVATE") {
        return Err(CoreError::Invalid(
            tr(
                "Eso es una clave privada; aquí va la clave pública",
                "That is a private key; the public key goes here",
            )
            .into(),
        ));
    }
    let public = PublicKey::from_openssh(line).map_err(|_| {
        CoreError::Invalid(
            tr(
                "La clave pública no es válida",
                "The public key is not valid",
            )
            .into(),
        )
    })?;
    Ok(describe(&public, false))
}

/// The details to store for a private key, given an optional public key
/// supplied with it. A supplied public key that belongs to another private
/// key is an error; one that cannot be checked (the private key hides its
/// public half behind the passphrase) is taken as given.
pub fn combine(private: KeyInfo, public: Option<&str>) -> Result<KeyInfo> {
    let Some(text) = public.map(str::trim).filter(|t| !t.is_empty()) else {
        return Ok(private);
    };
    let given = inspect_public(text)?;
    match &private.fingerprint {
        Some(own) if Some(own) != given.fingerprint.as_ref() => Err(CoreError::Invalid(
            tr(
                "La clave pública no corresponde a esa clave privada",
                "The public key does not match that private key",
            )
            .into(),
        )),
        // Keep the user's line: it carries their comment.
        _ => Ok(KeyInfo {
            encrypted: private.encrypted,
            ..given
        }),
    }
}

/// Creates a new key pair. Returns the private key in OpenSSH format,
/// encrypted with `passphrase` when one is given, and the public key line,
/// which carries `comment` (an encrypted private key hides its comment).
pub fn generate(
    algorithm: KeyAlgorithm,
    comment: &str,
    passphrase: Option<&str>,
) -> Result<(Zeroizing<String>, String)> {
    let failed = |_| {
        CoreError::Invalid(tr("No se pudo generar la clave", "Could not generate the key").into())
    };
    let mut rng = rand::rng();
    let ecdsa = |curve| Algorithm::Ecdsa { curve };
    let mut key = match algorithm {
        KeyAlgorithm::Ed25519 => PrivateKey::random(&mut rng, Algorithm::Ed25519),
        KeyAlgorithm::EcdsaP256 => PrivateKey::random(&mut rng, ecdsa(EcdsaCurve::NistP256)),
        KeyAlgorithm::EcdsaP384 => PrivateKey::random(&mut rng, ecdsa(EcdsaCurve::NistP384)),
        KeyAlgorithm::EcdsaP521 => PrivateKey::random(&mut rng, ecdsa(EcdsaCurve::NistP521)),
        KeyAlgorithm::Rsa3072 => rsa(&mut rng, 3072),
        KeyAlgorithm::Rsa4096 => rsa(&mut rng, 4096),
    }
    .map_err(failed)?;
    key.set_comment(comment.trim());
    let public = key.public_key().to_openssh().map_err(failed)?;
    if let Some(passphrase) = passphrase.filter(|p| !p.is_empty()) {
        key = key.encrypt(&mut rng, passphrase).map_err(failed)?;
    }
    Ok((key.to_openssh(LineEnding::LF).map_err(failed)?, public))
}

fn rsa(rng: &mut rand::rngs::ThreadRng, bits: usize) -> ssh_key::Result<PrivateKey> {
    PrivateKey::new(KeypairData::from(RsaKeypair::random(rng, bits)?), "")
}

/// OpenSSH-format keys keep the public half readable even when encrypted;
/// older PEM formats do not.
fn encrypted_info(content: &str) -> KeyInfo {
    match PrivateKey::from_openssh(content) {
        Ok(key) => describe(key.public_key(), true),
        Err(_) => KeyInfo {
            key_type: None,
            fingerprint: None,
            public_key: None,
            encrypted: true,
        },
    }
}

fn describe(public: &PublicKey, encrypted: bool) -> KeyInfo {
    KeyInfo {
        key_type: Some(public.algorithm().to_string()),
        fingerprint: Some(public.fingerprint(HashAlg::Sha256).to_string()),
        public_key: public.to_openssh().ok(),
        encrypted,
    }
}

fn not_a_key() -> CoreError {
    CoreError::Invalid(
        tr(
            "No es una clave privada SSH válida",
            "Not a valid SSH private key",
        )
        .into(),
    )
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

    #[test]
    fn generates_every_algorithm_with_and_without_passphrase() {
        for (algorithm, key_type) in [
            (KeyAlgorithm::Ed25519, "ssh-ed25519"),
            (KeyAlgorithm::EcdsaP256, "ecdsa-sha2-nistp256"),
            (KeyAlgorithm::EcdsaP384, "ecdsa-sha2-nistp384"),
            (KeyAlgorithm::EcdsaP521, "ecdsa-sha2-nistp521"),
        ] {
            let (plain, public) = generate(algorithm, "portátil", None).unwrap();
            let info = inspect(&plain).unwrap();
            assert_eq!(info.key_type.as_deref(), Some(key_type));
            assert!(!info.encrypted);
            let line = info.public_key.unwrap();
            assert_eq!(line, public);
            assert!(
                line.starts_with(key_type) && line.ends_with("portátil"),
                "{line}"
            );

            let (locked, public) = generate(algorithm, "x", Some("secreta")).unwrap();
            assert!(public.ends_with(" x"));
            let info = inspect(&locked).unwrap();
            assert!(info.encrypted);
            assert!(info.fingerprint.is_some());
            assert!(russh::keys::decode_secret_key(&locked, Some("secreta")).is_ok());
            assert!(russh::keys::decode_secret_key(&locked, Some("otra")).is_err());
        }
    }

    #[test]
    fn a_public_key_must_match_its_private_key() {
        let one = inspect(&generate(KeyAlgorithm::Ed25519, "uno", None).unwrap().0).unwrap();
        let two = inspect(&generate(KeyAlgorithm::Ed25519, "dos", None).unwrap().0).unwrap();
        let line = one.public_key.clone().unwrap();

        assert_eq!(combine(one.clone(), None).unwrap(), one);
        assert_eq!(
            combine(one.clone(), Some(&line)).unwrap().public_key,
            Some(line.clone())
        );
        assert!(combine(two, Some(&line)).is_err());
        assert!(combine(one, Some("no es una clave")).is_err());

        // A private key that reveals nothing takes the public key on trust.
        let opaque = KeyInfo {
            key_type: None,
            fingerprint: None,
            public_key: None,
            encrypted: true,
        };
        let merged = combine(opaque, Some(&line)).unwrap();
        assert!(merged.encrypted && merged.fingerprint.is_some());
    }
}
