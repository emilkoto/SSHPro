//! Data model exposed to the UI. See `docs/ipc.md`.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::{CoreError, Result};
use crate::i18n::tr;

pub const DEFAULT_SSH_PORT: u16 = 22;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Endpoint {
    pub id: Uuid,
    pub label: String,
    pub address: String,
    pub port: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct EndpointInput {
    #[serde(default)]
    pub id: Option<Uuid>,
    pub label: String,
    pub address: String,
    pub port: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AuthMethod {
    Password,
    /// A key imported into the app (see [`SshKey`]).
    Key {
        key_id: Uuid,
    },
    /// A key file on this computer, referenced by path; never shared.
    KeyFile {
        path: String,
    },
}

/// A private key imported into the app. Only public details live here; the
/// key material is stored separately and never reaches the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SshKey {
    pub id: Uuid,
    #[serde(default)]
    pub team_id: Uuid,
    pub name: String,
    /// `None` when it cannot be known without the passphrase.
    pub key_type: Option<String>,
    pub fingerprint: Option<String>,
    /// OpenSSH `authorized_keys` line, when known.
    #[serde(default)]
    pub public_key: Option<String>,
    pub encrypted: bool,
    /// Its passphrase is remembered in this computer's keychain.
    #[serde(default)]
    pub passphrase_saved: bool,
    /// Its passphrase is stored with the key and synced like it: everyone who
    /// has the key can use it without being asked.
    #[serde(default)]
    pub passphrase_shared: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Host {
    pub id: Uuid,
    #[serde(default)]
    pub team_id: Uuid,
    pub name: String,
    pub category_id: Option<Uuid>,
    /// Array order is the connection priority.
    pub endpoints: Vec<Endpoint>,
    pub username: String,
    pub auth: AuthMethod,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub notes: String,
    /// A password or passphrase for this host is stored in the system keychain.
    #[serde(default)]
    pub password_saved: bool,
    /// Unix seconds of the last connection made from this device.
    #[serde(default)]
    pub last_connected: Option<u64>,
}

/// What an import added.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct ImportSummary {
    pub categories: usize,
    pub hosts: usize,
    pub keys: usize,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HostInput {
    #[serde(default)]
    pub id: Option<Uuid>,
    /// Only when creating; defaults to the personal team.
    #[serde(default)]
    pub team_id: Option<Uuid>,
    pub name: String,
    #[serde(default)]
    pub category_id: Option<Uuid>,
    pub endpoints: Vec<EndpointInput>,
    pub username: String,
    pub auth: AuthMethod,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub notes: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Category {
    pub id: Uuid,
    #[serde(default)]
    pub team_id: Uuid,
    pub name: String,
    pub parent_id: Option<Uuid>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CategoryInput {
    #[serde(default)]
    pub id: Option<Uuid>,
    #[serde(default)]
    pub team_id: Option<Uuid>,
    pub name: String,
    #[serde(default)]
    pub parent_id: Option<Uuid>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Vault {
    /// The personal team is always first.
    pub teams: Vec<Team>,
    pub categories: Vec<Category>,
    pub hosts: Vec<Host>,
    pub keys: Vec<SshKey>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Admin,
    Member,
    Readonly,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Admin => "admin",
            Role::Member => "member",
            Role::Readonly => "readonly",
        }
    }

    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "admin" => Some(Role::Admin),
            "member" => Some(Role::Member),
            "readonly" => Some(Role::Readonly),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Team {
    pub id: Uuid,
    pub name: String,
    pub personal: bool,
    pub role: Role,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AccountState {
    pub signed_in: bool,
    /// The password is a temporary one set by an administrator.
    pub must_change_password: bool,
    /// Signed in, but the server rejected the session: the user must enter
    /// the password again (the data stays on the device meanwhile).
    pub needs_login: bool,
    pub email: Option<String>,
    pub is_server_admin: bool,
    pub device_name: String,
    /// Fingerprint of the user's public key, to compare with teammates.
    pub key_fingerprint: Option<String>,
    pub servers: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncState {
    Local,
    Syncing,
    Synced,
    Offline,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SyncStatus {
    pub state: SyncState,
    pub pending: u64,
    pub conflicts: u64,
    /// Unix seconds.
    pub last_sync: Option<u64>,
    pub message: Option<String>,
    pub server: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Member {
    pub user_id: Uuid,
    pub email: String,
    pub role: Role,
    pub key_fingerprint: String,
    pub added_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AdminUser {
    pub user_id: Uuid,
    pub email: String,
    pub is_server_admin: bool,
    pub disabled: bool,
    pub must_change_password: bool,
    pub created_at: String,
    pub key_fingerprint: String,
    /// Shared teams only.
    pub team_ids: Vec<Uuid>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub struct TeamGrant {
    pub team_id: Uuid,
    pub role: Role,
}

/// A server host key the user has accepted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnownHost {
    pub address: String,
    pub port: u16,
    pub key_type: String,
    /// `SHA256:...`
    pub fingerprint: String,
}

impl HostInput {
    /// Trims text fields and checks the rules listed in `docs/ipc.md`.
    pub fn normalize(mut self) -> Result<Self> {
        self.name = self.name.trim().to_string();
        self.username = self.username.trim().to_string();
        if self.name.is_empty() {
            return Err(invalid(tr(
                "El nombre del host no puede estar vacío",
                "The host name cannot be empty",
            )));
        }
        if self.username.is_empty() {
            return Err(invalid(tr(
                "El usuario no puede estar vacío",
                "The username cannot be empty",
            )));
        }
        if self.endpoints.is_empty() {
            return Err(invalid(tr(
                "El host necesita al menos un endpoint",
                "The host needs at least one endpoint",
            )));
        }
        for ep in &mut self.endpoints {
            ep.label = ep.label.trim().to_string();
            ep.address = ep.address.trim().to_string();
            if ep.address.is_empty() {
                return Err(invalid(tr(
                    "La dirección del endpoint no puede estar vacía",
                    "The endpoint address cannot be empty",
                )));
            }
            if ep.address.chars().any(char::is_whitespace) {
                return Err(invalid(tr(
                    "La dirección del endpoint no puede contener espacios",
                    "The endpoint address cannot contain spaces",
                )));
            }
            if ep.port == 0 {
                return Err(invalid(tr(
                    "El puerto debe estar entre 1 y 65535",
                    "The port must be between 1 and 65535",
                )));
            }
        }
        if let AuthMethod::KeyFile { path } = &mut self.auth {
            *path = path.trim().to_string();
            if path.is_empty() {
                return Err(invalid(tr(
                    "Indica la ruta de la clave privada",
                    "Enter the path to the private key",
                )));
            }
        }
        self.tags = self
            .tags
            .iter()
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .collect();
        Ok(self)
    }
}

fn invalid(msg: &str) -> CoreError {
    CoreError::Invalid(msg.to_string())
}
