//! Password-protected export files: data the user takes out of the app and
//! back in, encrypted with a password chosen for that one file.

use zeroize::Zeroizing;

use crate::error::Result;
use crate::{context, envelope, KdfParams, MasterKey};

/// Encrypts `plaintext` under a key derived from `password` with fresh
/// Argon2id parameters, which must be stored next to the result.
pub fn seal_with_password(password: &str, plaintext: &[u8]) -> Result<(KdfParams, Vec<u8>)> {
    let params = KdfParams::generate()?;
    let key = MasterKey::derive(password, &params)?.export_key();
    let blob = envelope::seal(&key, 0, context::EXPORT_AAD, plaintext)?;
    Ok((params, blob))
}

/// Reverses [`seal_with_password`]. A wrong password and a damaged file are
/// indistinguishable: both are [`crate::CryptoError::Decrypt`].
pub fn open_with_password(
    password: &str,
    params: &KdfParams,
    blob: &[u8],
) -> Result<Zeroizing<Vec<u8>>> {
    let key = MasterKey::derive(password, params)?.export_key();
    envelope::open(&key, context::EXPORT_AAD, blob)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::CryptoError;

    #[test]
    fn round_trip_and_wrong_password() {
        let (params, blob) = seal_with_password("correct horse", b"secret hosts").unwrap();
        assert!(!blob.windows(6).any(|w| w == b"secret"));
        assert_eq!(
            open_with_password("correct horse", &params, &blob)
                .unwrap()
                .as_slice(),
            b"secret hosts"
        );
        assert_eq!(
            open_with_password("wrong", &params, &blob).unwrap_err(),
            CryptoError::Decrypt
        );
        let mut damaged = blob.clone();
        *damaged.last_mut().unwrap() ^= 1;
        assert_eq!(
            open_with_password("correct horse", &params, &damaged).unwrap_err(),
            CryptoError::Decrypt
        );
    }
}
