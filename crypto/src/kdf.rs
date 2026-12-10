//! Password → keys (docs/crypto.md §2).

use argon2::{Algorithm, Argon2, Params, Version};
use hkdf::Hkdf;
use sha2::Sha256;
use unicode_normalization::UnicodeNormalization;
use zeroize::Zeroizing;

use crate::error::{CryptoError, Result};
use crate::{context, random_array, KEY_LEN};

pub const SALT_LEN: usize = 16;

/// Argon2id parameters, stored per user on the server.
///
/// The server is untrusted, so a client must refuse parameters weaker than
/// the minimums below: otherwise a compromised server could ask for a cheap
/// derivation and brute-force the resulting authentication key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KdfParams {
    pub memory_kib: u32,
    pub iterations: u32,
    pub parallelism: u32,
    pub salt: Vec<u8>,
}

impl KdfParams {
    pub const MIN_MEMORY_KIB: u32 = 19 * 1024;
    pub const MIN_ITERATIONS: u32 = 2;
    /// Upper bounds stop a hostile server from freezing the client.
    pub const MAX_MEMORY_KIB: u32 = 1024 * 1024;
    pub const MAX_ITERATIONS: u32 = 16;
    pub const MAX_PARALLELISM: u32 = 16;

    /// Parameters for a new account, with a fresh random salt.
    pub fn generate() -> Result<Self> {
        Ok(Self {
            memory_kib: 64 * 1024,
            iterations: 3,
            parallelism: 4,
            salt: random_array::<SALT_LEN>()?.to_vec(),
        })
    }

    pub fn validate(&self) -> Result<()> {
        if !(Self::MIN_MEMORY_KIB..=Self::MAX_MEMORY_KIB).contains(&self.memory_kib) {
            return Err(CryptoError::InvalidKdfParams("memory out of range"));
        }
        if !(Self::MIN_ITERATIONS..=Self::MAX_ITERATIONS).contains(&self.iterations) {
            return Err(CryptoError::InvalidKdfParams("iterations out of range"));
        }
        if !(1..=Self::MAX_PARALLELISM).contains(&self.parallelism) {
            return Err(CryptoError::InvalidKdfParams("parallelism out of range"));
        }
        if !(SALT_LEN..=64).contains(&self.salt.len()) {
            return Err(CryptoError::InvalidKdfParams("salt length out of range"));
        }
        Ok(())
    }
}

/// The key derived from the password. It never leaves the device; only the
/// two keys derived from it are used.
pub struct MasterKey(Zeroizing<[u8; KEY_LEN]>);

impl MasterKey {
    /// Slow by design (Argon2id). Run it off the UI thread.
    ///
    /// The password is NFKC-normalised first so that the same password typed
    /// on macOS and Windows yields the same key.
    pub fn derive(password: &str, params: &KdfParams) -> Result<Self> {
        params.validate()?;
        let normalized = Zeroizing::new(password.nfkc().collect::<String>());
        let argon = Argon2::new(
            Algorithm::Argon2id,
            Version::V0x13,
            Params::new(
                params.memory_kib,
                params.iterations,
                params.parallelism,
                Some(KEY_LEN),
            )
            .map_err(|_| CryptoError::InvalidKdfParams("rejected by Argon2"))?,
        );
        let mut key = Zeroizing::new([0u8; KEY_LEN]);
        argon
            .hash_password_into(normalized.as_bytes(), &params.salt, key.as_mut())
            .map_err(|_| CryptoError::Kdf)?;
        Ok(Self(key))
    }

    /// Sent to the server to log in. Knowing it does not reveal [`Self::kek`].
    pub fn auth_key(&self) -> Zeroizing<[u8; KEY_LEN]> {
        expand(&self.0, context::AUTH)
    }

    /// Encrypts the user's private key. Never sent anywhere.
    pub fn kek(&self) -> Zeroizing<[u8; KEY_LEN]> {
        expand(&self.0, context::KEK)
    }

    /// Encrypts an export file protected by this password.
    pub(crate) fn export_key(&self) -> Zeroizing<[u8; KEY_LEN]> {
        expand(&self.0, context::EXPORT_KEY)
    }

    #[cfg(test)]
    pub(crate) fn from_bytes(bytes: [u8; KEY_LEN]) -> Self {
        Self(Zeroizing::new(bytes))
    }
}

/// HKDF-SHA256 with no salt: the input is already a uniformly random key.
pub(crate) fn expand(key: &[u8; KEY_LEN], info: &[u8]) -> Zeroizing<[u8; KEY_LEN]> {
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    Hkdf::<Sha256>::new(None, key)
        .expand(info, out.as_mut())
        .expect("32 bytes is a valid HKDF-SHA256 output length");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fast_params() -> KdfParams {
        KdfParams {
            memory_kib: KdfParams::MIN_MEMORY_KIB,
            iterations: KdfParams::MIN_ITERATIONS,
            parallelism: 1,
            salt: vec![0x11; SALT_LEN],
        }
    }

    #[test]
    fn rejects_parameters_a_hostile_server_might_send() {
        let weak = [
            KdfParams {
                memory_kib: 1024,
                ..fast_params()
            },
            KdfParams {
                iterations: 1,
                ..fast_params()
            },
            KdfParams {
                parallelism: 0,
                ..fast_params()
            },
            KdfParams {
                salt: vec![0; 8],
                ..fast_params()
            },
            KdfParams {
                memory_kib: u32::MAX,
                ..fast_params()
            },
            KdfParams {
                iterations: 1000,
                ..fast_params()
            },
        ];
        for params in weak {
            assert!(
                matches!(
                    MasterKey::derive("pw", &params),
                    Err(CryptoError::InvalidKdfParams(_))
                ),
                "{params:?}"
            );
        }
    }

    #[test]
    fn derivation_depends_on_password_and_salt() {
        let base = MasterKey::derive("correct horse", &fast_params()).unwrap();
        let again = MasterKey::derive("correct horse", &fast_params()).unwrap();
        let other_password = MasterKey::derive("correct horsf", &fast_params()).unwrap();
        let other_salt = MasterKey::derive(
            "correct horse",
            &KdfParams {
                salt: vec![0x12; SALT_LEN],
                ..fast_params()
            },
        )
        .unwrap();

        assert_eq!(base.auth_key(), again.auth_key());
        assert_ne!(base.auth_key(), other_password.auth_key());
        assert_ne!(base.auth_key(), other_salt.auth_key());
    }

    #[test]
    fn auth_key_and_kek_are_independent() {
        let master = MasterKey::from_bytes([9; KEY_LEN]);
        assert_ne!(master.auth_key(), master.kek());
    }

    #[test]
    fn the_same_password_in_different_unicode_forms_gives_the_same_key() {
        let composed = "contrase\u{00f1}a"; // ñ as one code point (Windows)
        let decomposed = "contrasen\u{0303}a"; // n + combining tilde (macOS)
        assert_ne!(composed, decomposed);
        let a = MasterKey::derive(composed, &fast_params()).unwrap();
        let b = MasterKey::derive(decomposed, &fast_params()).unwrap();
        assert_eq!(a.auth_key(), b.auth_key());
    }

    /// The expected values were computed independently with Python's `hmac`
    /// and `hashlib` (HKDF-SHA256, zero salt), not with this crate.
    #[test]
    fn hkdf_matches_an_independent_implementation() {
        let master = MasterKey::from_bytes([0x42; KEY_LEN]);
        assert_eq!(
            hex::encode(master.auth_key()),
            "1a7ce2b4af4353fc5ddd4807dbd551dcab9387dc64ba8bce8eb7534a3441190c"
        );
        assert_eq!(
            hex::encode(master.kek()),
            "54330508065be4c4c73f691ad7f0d70530379b7b39dda122237edcc782fe47e2"
        );
        assert_eq!(
            hex::encode(expand(&[0x42; KEY_LEN], context::RECOVERY_KEK)),
            "b7486edca38946c2afd3d8e0b84b0336d0af9cf276741ad7c7023d80eccf4e37"
        );
        assert_eq!(
            hex::encode(expand(&[0x42; KEY_LEN], context::RECOVERY_AUTH)),
            "0cd399975d2a4a34b4babc44ea61c4928b6c495f8211cff99e76cd8b1a058338"
        );
    }

    /// Pins the Argon2id output so a dependency upgrade cannot silently lock
    /// every user out. Regression vector produced by this implementation.
    #[test]
    fn argon2id_output_is_stable() {
        let master = MasterKey::derive("correct horse battery staple", &fast_params()).unwrap();
        assert_eq!(
            hex::encode(&master.0[..]),
            "064401872f712d299da5dc8fb3058e4af259cf62e8c3d78419ee23295cc88a19"
        );
    }
}
