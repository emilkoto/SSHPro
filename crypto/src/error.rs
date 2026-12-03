use thiserror::Error;

/// Errors are deliberately coarse: a decryption failure never says *why*,
/// so it cannot be used as an oracle.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum CryptoError {
    #[error("invalid key-derivation parameters: {0}")]
    InvalidKdfParams(&'static str),
    #[error("key derivation failed")]
    Kdf,
    #[error("malformed data: {0}")]
    Format(&'static str),
    #[error("decryption failed")]
    Decrypt,
    #[error("the data was encrypted with key version {found}, not {expected}")]
    KeyVersion { expected: u32, found: u32 },
    #[error("system random number generator unavailable")]
    Rng,
}

pub type Result<T> = std::result::Result<T, CryptoError>;
