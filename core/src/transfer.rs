//! Export files: hosts, categories and keys taken out of the app, encrypted
//! with a password chosen for that file (`docs/ipc.md`).
//!
//! The file is JSON so that it can be recognised and versioned; everything
//! that matters is inside `data`, sealed by `sshpro_crypto`.

use serde::{Deserialize, Serialize};
use sshpro_crypto::CryptoError;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::error::{CoreError, Result};
use crate::i18n::tr;
use crate::model::{AuthMethod, Endpoint};
use crate::remote::{b64, Kdf};
use crate::trf;

pub const FILE_EXTENSION: &str = "sshpro";
/// Far more than any real vault; stops a wrong file from being read whole.
pub const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
pub const MIN_PASSWORD_CHARS: usize = 10;

const FORMAT: &str = "sshpro-export";
const VERSION: u32 = 1;

#[derive(Serialize, Deserialize)]
struct File {
    format: String,
    version: u32,
    /// Unix seconds.
    created_at: u64,
    kdf: Kdf,
    #[serde(with = "b64")]
    data: Vec<u8>,
}

/// The decrypted content of an export file.
#[derive(Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Bundle {
    pub teams: Vec<BundleTeam>,
}

#[derive(Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BundleTeam {
    pub name: String,
    pub personal: bool,
    pub categories: Vec<BundleCategory>,
    pub hosts: Vec<BundleHost>,
    pub keys: Vec<BundleKey>,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BundleCategory {
    pub id: Uuid,
    pub name: String,
    pub parent_id: Option<Uuid>,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BundleHost {
    pub name: String,
    pub category_id: Option<Uuid>,
    pub endpoints: Vec<Endpoint>,
    pub username: String,
    pub auth: AuthMethod,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub notes: String,
}

#[derive(PartialEq, Eq, Serialize, Deserialize)]
pub struct BundleKey {
    pub id: Uuid,
    pub name: String,
    pub key_type: Option<String>,
    pub fingerprint: Option<String>,
    #[serde(default)]
    pub public_key: Option<String>,
    pub encrypted: bool,
    /// The private key.
    pub material: String,
    /// Its passphrase, when it was stored with the key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passphrase: Option<String>,
}

impl std::fmt::Debug for BundleKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BundleKey")
            .field("id", &self.id)
            .field("name", &self.name)
            .finish_non_exhaustive()
    }
}

/// Encrypts a bundle into the text of an export file. Slow (Argon2id).
pub fn encode(bundle: &Bundle, password: &str, created_at: u64) -> Result<String> {
    if password.chars().count() < MIN_PASSWORD_CHARS {
        return Err(CoreError::Invalid(trf!(
            "La contraseña de la exportación debe tener al menos {MIN_PASSWORD_CHARS} caracteres",
            "The export password must be at least {MIN_PASSWORD_CHARS} characters long"
        )));
    }
    let plain = Zeroizing::new(serde_json::to_vec(bundle)?);
    let (params, data) = sshpro_crypto::seal_with_password(password, &plain)?;
    Ok(serde_json::to_string(&File {
        format: FORMAT.into(),
        version: VERSION,
        created_at,
        kdf: Kdf::from_params(&params),
        data,
    })?)
}

/// Reverses [`encode`]. Slow (Argon2id).
pub fn decode(text: &str, password: &str) -> Result<Bundle> {
    let not_ours = || {
        CoreError::Invalid(
            tr(
                "El archivo no es una exportación de SSHPro",
                "The file is not an SSHPro export",
            )
            .into(),
        )
    };
    let file: File = serde_json::from_str(text).map_err(|_| not_ours())?;
    if file.format != FORMAT {
        return Err(not_ours());
    }
    if file.version != VERSION {
        return Err(CoreError::Invalid(
            tr(
                "El archivo es de una versión más nueva de SSHPro; actualiza la app",
                "The file comes from a newer version of SSHPro; update the app",
            )
            .into(),
        ));
    }
    // The parameters come from the file: `to_params` + `derive` refuse weak
    // or absurd ones.
    let params = file.kdf.to_params()?;
    let plain =
        sshpro_crypto::open_with_password(password, &params, &file.data).map_err(|e| match e {
            CryptoError::Decrypt => CoreError::Invalid(
                tr(
                    "La contraseña no es correcta o el archivo está dañado",
                    "The password is wrong or the file is damaged",
                )
                .into(),
            ),
            other => other.into(),
        })?;
    serde_json::from_slice(&plain).map_err(|_| not_ours())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Bundle {
        Bundle {
            teams: vec![BundleTeam {
                name: "Personal".into(),
                personal: true,
                categories: vec![],
                hosts: vec![BundleHost {
                    name: "servidor-secreto".into(),
                    category_id: None,
                    endpoints: vec![],
                    username: "root".into(),
                    auth: AuthMethod::Password,
                    tags: vec![],
                    notes: String::new(),
                }],
                keys: vec![],
            }],
        }
    }

    #[test]
    fn round_trip_hides_the_content_and_checks_the_password() {
        let text = encode(&sample(), "una contraseña", 1).unwrap();
        assert!(!text.contains("servidor-secreto"));
        assert_eq!(decode(&text, "una contraseña").unwrap(), sample());

        match decode(&text, "otra contraseña") {
            Err(CoreError::Invalid(msg)) => assert!(msg.contains("contraseña")),
            other => panic!("unexpected: {other:?}"),
        }
        assert!(matches!(
            decode("{\"hola\":1}", "una contraseña"),
            Err(CoreError::Invalid(_))
        ));
        assert!(matches!(
            encode(&sample(), "corta", 1),
            Err(CoreError::Invalid(_))
        ));
    }

    #[test]
    fn weak_parameters_in_a_file_are_refused() {
        let text = encode(&sample(), "una contraseña", 1).unwrap();
        let mut file: serde_json::Value = serde_json::from_str(&text).unwrap();
        file["kdf"]["memory_kib"] = 8.into();
        assert!(decode(&file.to_string(), "una contraseña").is_err());
    }
}
