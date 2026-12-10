//! HTTP client and wire types for the backend API (`api/openapi.yaml`).

use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sshpro_crypto::KdfParams;
use uuid::Uuid;

use crate::error::{CoreError, Result};
use crate::i18n::tr;
use crate::trf;

pub use reqwest::Method;

/// Binary fields travel as base64url without padding.
pub mod b64 {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn encode(bytes: &[u8]) -> String {
        URL_SAFE_NO_PAD.encode(bytes)
    }

    pub fn serialize<S: Serializer>(bytes: &[u8], s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&encode(bytes))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<u8>, D::Error> {
        let text = String::deserialize(d)?;
        URL_SAFE_NO_PAD
            .decode(text.as_bytes())
            .map_err(serde::de::Error::custom)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Kdf {
    pub algorithm: String,
    pub memory_kib: u32,
    pub iterations: u32,
    pub parallelism: u32,
    #[serde(with = "b64")]
    pub salt: Vec<u8>,
}

impl Kdf {
    pub fn from_params(p: &KdfParams) -> Self {
        Self {
            algorithm: "argon2id".into(),
            memory_kib: p.memory_kib,
            iterations: p.iterations,
            parallelism: p.parallelism,
            salt: p.salt.clone(),
        }
    }

    /// The parameters come from an untrusted server; `MasterKey::derive`
    /// rejects weak ones.
    pub fn to_params(&self) -> Result<KdfParams> {
        if self.algorithm != "argon2id" {
            return Err(CoreError::Crypto(
                tr(
                    "el servidor pide un algoritmo desconocido",
                    "the server asks for an unknown algorithm",
                )
                .into(),
            ));
        }
        Ok(KdfParams {
            memory_kib: self.memory_kib,
            iterations: self.iterations,
            parallelism: self.parallelism,
            salt: self.salt.clone(),
        })
    }
}

#[derive(Debug, Deserialize)]
pub struct Health {
    pub version: String,
}

#[derive(Debug, Deserialize)]
pub struct Tokens {
    pub access_token: String,
    pub refresh_token: String,
    pub expires_in: u64,
}

#[derive(Debug, Deserialize)]
pub struct Session {
    pub tokens: Tokens,
    pub device_id: Uuid,
    pub account: Account,
}

#[derive(Debug, Deserialize)]
pub struct Account {
    pub user_id: Uuid,
    pub email: String,
    pub is_server_admin: bool,
    #[serde(default)]
    pub must_change_password: bool,
    #[serde(with = "b64")]
    pub public_key: Vec<u8>,
    #[serde(with = "b64")]
    pub enc_private_key: Vec<u8>,
    pub teams: Vec<Membership>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Membership {
    pub team_id: Uuid,
    pub personal: bool,
    pub role: String,
    pub key_version: u32,
    #[serde(with = "b64")]
    pub wrapped_key: Vec<u8>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Item {
    pub id: Uuid,
    pub rev: i64,
    pub deleted: bool,
    #[serde(with = "b64")]
    pub blob: Vec<u8>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Change {
    pub change_id: Uuid,
    pub id: Uuid,
    pub base_rev: i64,
    pub key_version: u32,
    pub deleted: bool,
    #[serde(with = "b64")]
    pub blob: Vec<u8>,
}

#[derive(Debug, Deserialize)]
pub struct ChangeResult {
    pub change_id: Uuid,
    pub status: String,
    #[serde(default)]
    pub item: Option<Item>,
}

#[derive(Debug, Deserialize)]
pub struct PushResponse {
    pub results: Vec<ChangeResult>,
}

#[derive(Debug, Deserialize)]
pub struct PullResponse {
    pub items: Vec<Item>,
    pub next_cursor: i64,
    pub has_more: bool,
}

#[derive(Debug, Deserialize)]
pub struct PublicUser {
    pub user_id: Uuid,
    #[serde(with = "b64")]
    pub public_key: Vec<u8>,
}

#[derive(Debug, Deserialize)]
pub struct WireMember {
    pub user_id: Uuid,
    pub email: String,
    #[serde(with = "b64")]
    pub public_key: Vec<u8>,
    pub role: String,
    pub added_at: String,
}

#[derive(Debug, Deserialize)]
pub struct WireAdminUser {
    pub user_id: Uuid,
    pub email: String,
    pub is_server_admin: bool,
    pub disabled: bool,
    pub must_change_password: bool,
    pub created_at: String,
    #[serde(with = "b64")]
    pub public_key: Vec<u8>,
    #[serde(default)]
    pub teams: Vec<WireAdminTeam>,
}

#[derive(Debug, Deserialize)]
pub struct WireAdminTeam {
    pub team_id: Uuid,
    pub personal: bool,
    pub key_version: u32,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Invite {
    pub token: String,
    pub expires_at: String,
}

#[derive(Debug, Deserialize)]
struct ErrorBody {
    #[serde(default)]
    code: String,
    #[serde(default)]
    message: String,
}

/// Checks a backend URL typed by the user and returns it without a trailing
/// slash.
pub fn normalize_server(url: &str) -> Result<String> {
    let trimmed = url.trim().trim_end_matches('/');
    let invalid = || {
        CoreError::Invalid(trf!(
            "La URL del servidor no es válida: {url}",
            "The server URL is not valid: {url}"
        ))
    };
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| invalid())?;
    let scheme_ok = matches!(parsed.scheme(), "http" | "https");
    let plain = parsed.path() == "/" && parsed.query().is_none() && parsed.fragment().is_none();
    let no_credentials = parsed.username().is_empty() && parsed.password().is_none();
    if !scheme_ok || parsed.host_str().is_none() || !plain || !no_credentials {
        return Err(invalid());
    }
    Ok(trimmed.to_string())
}

/// TLS for Android: Mozilla's roots, since native code cannot use the system's
/// verifier there without a Java helper. A backend behind a private CA is
/// therefore not trusted on Android.
#[cfg(target_os = "android")]
fn android_tls() -> Result<rustls::ClientConfig> {
    let roots = rustls::RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    // `ring` is marked deprecated only for lacking post-quantum key exchange.
    // It is what the SSH side already uses and it cross-compiles to Android
    // without a C toolchain of its own, which the alternative (aws-lc) needs.
    #[allow(deprecated)]
    let provider = std::sync::Arc::new(rustls::crypto::ring::default_provider());
    Ok(rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| CoreError::Network(e.to_string()))?
        .with_root_certificates(roots)
        .with_no_client_auth())
}

pub struct Client {
    http: reqwest::Client,
}

impl Client {
    pub fn new() -> Result<Self> {
        let builder = reqwest::Client::builder();
        #[cfg(target_os = "android")]
        let builder = builder.use_preconfigured_tls(android_tls()?);
        let http = builder
            .user_agent(concat!("SSHPro/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(60))
            // The backend never redirects; following one could leak a token.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| CoreError::Network(e.to_string()))?;
        Ok(Self { http })
    }

    /// `GET /healthz`; returns the server version.
    pub async fn health(&self, base: &str) -> Result<String> {
        let response = self
            .http
            .get(format!("{base}/healthz"))
            .timeout(Duration::from_secs(4))
            .send()
            .await
            .map_err(network)?;
        if !response.status().is_success() {
            return Err(CoreError::Network(trf!(
                "el servidor respondió {}",
                "the server answered {}",
                response.status().as_u16()
            )));
        }
        let health: Health = response.json().await.map_err(|_| {
            CoreError::Network(
                tr(
                    "la respuesta no es de un servidor SSHPro",
                    "the response is not from an SSHPro server",
                )
                .into(),
            )
        })?;
        Ok(health.version)
    }

    /// Sends a JSON request. An empty response body deserialises as `()`.
    pub async fn call<B: Serialize + ?Sized, R: DeserializeOwned>(
        &self,
        method: Method,
        base: &str,
        path: &str,
        token: Option<&str>,
        body: Option<&B>,
    ) -> Result<R> {
        let mut request = self.http.request(method, format!("{base}{path}"));
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        if let Some(body) = body {
            request = request.json(body);
        }
        let response = request.send().await.map_err(network)?;
        let status = response.status();
        let bytes = response.bytes().await.map_err(network)?;

        if !status.is_success() {
            let body: ErrorBody = serde_json::from_slice(&bytes).unwrap_or(ErrorBody {
                code: String::new(),
                message: String::new(),
            });
            return Err(CoreError::Server {
                status: status.as_u16(),
                message: user_message(status.as_u16(), &body.code, &body.message),
                code: body.code,
            });
        }
        let payload: &[u8] = if bytes.is_empty() { b"null" } else { &bytes };
        serde_json::from_slice(payload).map_err(|e| {
            CoreError::Network(trf!(
                "respuesta inesperada del servidor ({e})",
                "unexpected response from the server ({e})"
            ))
        })
    }
}

fn network(e: reqwest::Error) -> CoreError {
    let reason = if e.is_timeout() {
        tr("tiempo de espera agotado", "timed out").to_string()
    } else if e.is_connect() {
        tr(
            "no hay conexión con el servidor",
            "no connection to the server",
        )
        .to_string()
    } else {
        e.without_url().to_string()
    };
    CoreError::Network(reason)
}

/// Text for the errors a user can actually run into, in the current language.
fn user_message(status: u16, code: &str, message: &str) -> String {
    let known = match code {
        "invalid_credentials" => tr("Correo o contraseña incorrectos", "Wrong email or password"),
        "invalid_invite" => tr(
            "La invitación no es válida, ya se usó o ha caducado",
            "The invitation is not valid, was already used or has expired",
        ),
        "email_taken" => tr(
            "Ya existe una cuenta con ese correo",
            "An account with that email already exists",
        ),
        "user_not_found" => tr(
            "No existe ningún usuario con ese correo en el servidor",
            "There is no user with that email on the server",
        ),
        "already_member" => tr(
            "Ese usuario ya es miembro del team",
            "That user is already a member of the team",
        ),
        "admin_required" => tr(
            "Solo los administradores del team pueden hacer esto",
            "Only team admins can do this",
        ),
        "personal_team" => tr(
            "Eso no se puede hacer en el team personal",
            "That cannot be done in the personal team",
        ),
        "last_admin" => tr(
            "Debe quedar al menos un administrador",
            "At least one admin must remain",
        ),
        "server_admin_required" => tr(
            "Solo un administrador del servidor puede hacer esto",
            "Only a server admin can do this",
        ),
        "account_disabled" => tr(
            "Esta cuenta está desactivada; habla con tu administrador",
            "This account is disabled; contact your administrator",
        ),
        "cannot_modify_self" => tr(
            "No puedes hacer esto sobre tu propia cuenta",
            "You cannot do this to your own account",
        ),
        "password_change_required" => tr(
            "Antes tienes que elegir tu contraseña",
            "You have to choose your password first",
        ),
        "stale_base_seq" => tr(
            "El team cambió mientras tanto; vuelve a intentarlo",
            "The team changed in the meantime; try again",
        ),
        _ => "",
    };
    if !known.is_empty() {
        return known.to_string();
    }
    match status {
        429 => tr(
            "Demasiados intentos; espera un momento y vuelve a probar",
            "Too many attempts; wait a moment and try again",
        )
        .to_string(),
        403 => tr(
            "No tienes permiso para hacer esto",
            "You do not have permission to do this",
        )
        .to_string(),
        400 => trf!(
            "El servidor rechazó la petición: {message}",
            "The server rejected the request: {message}"
        ),
        _ => trf!(
            "Error del servidor ({status}): {message}",
            "Server error ({status}): {message}"
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_urls_are_normalised_and_checked() {
        assert_eq!(
            normalize_server(" https://sshpro.example.com/ ").unwrap(),
            "https://sshpro.example.com"
        );
        assert_eq!(
            normalize_server("http://10.8.0.1:8080").unwrap(),
            "http://10.8.0.1:8080"
        );
        for bad in [
            "",
            "sshpro.example.com",
            "ftp://x",
            "https://x/api",
            "https://user:pw@x",
            "https://x?a=1",
        ] {
            assert!(normalize_server(bad).is_err(), "{bad}");
        }
    }
}
