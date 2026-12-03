//! The encrypted envelope shared by every stored secret (docs/crypto.md §5).
//!
//! ```text
//! byte 0       format version (0x01)
//! bytes 1-4    key version, u32 big-endian
//! bytes 5-28   nonce (24 bytes)
//! bytes 29-    XChaCha20-Poly1305 ciphertext + 16-byte tag
//! ```

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{Key, XChaCha20Poly1305, XNonce};
use zeroize::Zeroizing;

use crate::error::{CryptoError, Result};
use crate::{random_array, ENVELOPE_VERSION, KEY_LEN, NONCE_LEN, PADDING_BLOCK};

const HEADER_LEN: usize = 1 + 4 + NONCE_LEN;
const TAG_LEN: usize = 16;

pub(crate) fn seal(
    key: &[u8; KEY_LEN],
    key_version: u32,
    aad: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>> {
    seal_with_nonce(key, key_version, &random_array()?, aad, plaintext)
}

/// Separate from [`seal`] only so tests can pin known-answer vectors.
pub(crate) fn seal_with_nonce(
    key: &[u8; KEY_LEN],
    key_version: u32,
    nonce: &[u8; NONCE_LEN],
    aad: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>> {
    let padded = pad(plaintext);
    let ciphertext = XChaCha20Poly1305::new(&Key::from(*key))
        .encrypt(&XNonce::from(*nonce), Payload { msg: &padded, aad })
        .map_err(|_| CryptoError::Decrypt)?;

    let mut blob = Vec::with_capacity(HEADER_LEN + ciphertext.len());
    blob.push(ENVELOPE_VERSION);
    blob.extend_from_slice(&key_version.to_be_bytes());
    blob.extend_from_slice(nonce);
    blob.extend_from_slice(&ciphertext);
    Ok(blob)
}

/// The key version recorded in an envelope header. Not authenticated until
/// [`open`] succeeds with an AAD that includes it.
pub(crate) fn key_version(blob: &[u8]) -> Result<u32> {
    if blob.len() < HEADER_LEN + TAG_LEN {
        return Err(CryptoError::Format("envelope too short"));
    }
    if blob[0] != ENVELOPE_VERSION {
        return Err(CryptoError::Format("unsupported envelope version"));
    }
    Ok(u32::from_be_bytes([blob[1], blob[2], blob[3], blob[4]]))
}

pub(crate) fn open(key: &[u8; KEY_LEN], aad: &[u8], blob: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    key_version(blob)?;
    let nonce: [u8; NONCE_LEN] = blob[5..HEADER_LEN]
        .try_into()
        .map_err(|_| CryptoError::Format("envelope too short"))?;
    let padded = Zeroizing::new(
        XChaCha20Poly1305::new(&Key::from(*key))
            .decrypt(
                &XNonce::from(nonce),
                Payload {
                    msg: &blob[HEADER_LEN..],
                    aad,
                },
            )
            .map_err(|_| CryptoError::Decrypt)?,
    );
    unpad(&padded).map(|plain| Zeroizing::new(plain.to_vec()))
}

/// ISO/IEC 7816-4: a 0x80 byte, then zeros up to the block size.
fn pad(plaintext: &[u8]) -> Zeroizing<Vec<u8>> {
    let padded_len = (plaintext.len() / PADDING_BLOCK + 1) * PADDING_BLOCK;
    let mut out = Zeroizing::new(Vec::with_capacity(padded_len));
    out.extend_from_slice(plaintext);
    out.push(0x80);
    out.resize(padded_len, 0);
    out
}

fn unpad(padded: &[u8]) -> Result<&[u8]> {
    // Runs only after the AEAD tag has verified, so this is not a padding oracle.
    let end = padded
        .iter()
        .rposition(|&b| b != 0)
        .ok_or(CryptoError::Decrypt)?;
    if padded[end] != 0x80 || !padded.len().is_multiple_of(PADDING_BLOCK) {
        return Err(CryptoError::Decrypt);
    }
    Ok(&padded[..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: [u8; KEY_LEN] = [7; KEY_LEN];

    #[test]
    fn padding_round_trips_at_block_boundaries() {
        for len in [0, 1, 254, 255, 256, 257, 511, 512, 1000] {
            let plain = vec![0xAB; len];
            let padded = pad(&plain);
            assert_eq!(padded.len() % PADDING_BLOCK, 0, "len {len}");
            assert!(padded.len() > len, "len {len}");
            assert!(padded.len() - len <= PADDING_BLOCK, "len {len}");
            assert_eq!(unpad(&padded).unwrap(), &plain[..], "len {len}");
        }
    }

    #[test]
    fn padding_survives_plaintext_that_ends_in_padding_like_bytes() {
        for plain in [
            &[0x80][..],
            &[0x00, 0x00],
            &[0x80, 0x00, 0x00],
            &[0x00, 0x80],
        ] {
            assert_eq!(unpad(&pad(plain)).unwrap(), plain);
        }
    }

    #[test]
    fn ciphertext_length_hides_the_exact_plaintext_length() {
        let short = seal(&KEY, 1, b"aad", b"a").unwrap();
        let longer = seal(&KEY, 1, b"aad", &[0; 200]).unwrap();
        assert_eq!(short.len(), longer.len());
        assert_eq!(short.len(), HEADER_LEN + PADDING_BLOCK + TAG_LEN);
    }

    #[test]
    fn round_trip_and_fresh_nonces() {
        let a = seal(&KEY, 3, b"aad", b"hello").unwrap();
        let b = seal(&KEY, 3, b"aad", b"hello").unwrap();
        assert_ne!(a, b, "two encryptions of the same data must differ");
        assert_eq!(key_version(&a).unwrap(), 3);
        assert_eq!(&open(&KEY, b"aad", &a).unwrap()[..], b"hello");
    }

    #[test]
    fn any_modification_is_rejected() {
        let blob = seal(&KEY, 1, b"aad", b"hello").unwrap();

        assert_eq!(open(&KEY, b"other aad", &blob), Err(CryptoError::Decrypt));
        assert_eq!(
            open(&[8; KEY_LEN], b"aad", &blob),
            Err(CryptoError::Decrypt)
        );

        // Flip one bit in every byte position after the format-version byte.
        for i in 1..blob.len() {
            let mut tampered = blob.clone();
            tampered[i] ^= 0x01;
            // The header's key version is covered by the caller's AAD, not by
            // this layer, so bytes 1..5 are checked in the item tests.
            if (1..5).contains(&i) {
                continue;
            }
            assert_eq!(
                open(&KEY, b"aad", &tampered),
                Err(CryptoError::Decrypt),
                "byte {i}"
            );
        }

        let mut wrong_format = blob.clone();
        wrong_format[0] = 0x02;
        assert!(matches!(
            open(&KEY, b"aad", &wrong_format),
            Err(CryptoError::Format(_))
        ));
        assert!(matches!(
            open(&KEY, b"aad", &blob[..20]),
            Err(CryptoError::Format(_))
        ));
    }
}
