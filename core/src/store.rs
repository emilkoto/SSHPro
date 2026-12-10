//! Local vault: an SQLite database in the app data directory.
//!
//! Every host, category and SSH key is an *item* that belongs to a team and
//! is stored encrypted with that team's key, exactly as it travels to the
//! backend (`docs/crypto.md`, `docs/sync.md`). The team keys are wrapped for
//! the user's key pair, and this device's copy of the key pair is sealed
//! with a random device key kept in the system keychain.
//!
//! Without an account the app works in *local mode*: it has a key pair and a
//! personal team of its own, which are uploaded as they are on sign-up.
//!
//! Decrypted items are cached in memory; the cache is rebuilt from the
//! database after every change, so the database is the only source of truth.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD_NO_PAD;
use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sshpro_crypto::{item_key_version, TeamKey, UserKeypair};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::error::{CoreError, Result};
use crate::i18n::tr;
use crate::keys;
use crate::model::{
    AuthMethod, Category, CategoryInput, Endpoint, EndpointInput, Host, HostInput, ImportSummary,
    KnownHost, Role, SshKey, Team, Vault,
};
use crate::remote;
use crate::secrets::{Secret, SecretStore};
use crate::transfer::{Bundle, BundleCategory, BundleHost, BundleKey, BundleTeam};

const DB_FILE: &str = "vault.db";
const LEGACY_FILE: &str = "vault.json";
const LEGACY_KEYS_DIR: &str = "keys";
const PERSONAL_NAME: &str = "Personal";
const UNNAMED_TEAM: &str = "Team sin nombre";

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS teams (
    id TEXT PRIMARY KEY,
    personal INTEGER NOT NULL,
    role TEXT NOT NULL,
    key_version INTEGER NOT NULL,
    wrapped_key BLOB NOT NULL,
    cursor INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    rev INTEGER NOT NULL DEFAULT 0,
    blob BLOB NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    dirty INTEGER NOT NULL DEFAULT 0,
    change_id TEXT
);
CREATE INDEX IF NOT EXISTS items_team ON items (team_id);
CREATE TABLE IF NOT EXISTS conflicts (
    n INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id TEXT NOT NULL,
    team_id TEXT NOT NULL,
    blob BLOB NOT NULL,
    deleted INTEGER NOT NULL,
    at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS known_hosts (
    address TEXT NOT NULL,
    port INTEGER NOT NULL,
    key_type TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    PRIMARY KEY (address, port)
);
CREATE TABLE IF NOT EXISTS flags (id TEXT PRIMARY KEY, saved INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS last_used (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
";

/// Decrypted content of an item.
#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Body {
    Host {
        name: String,
        category_id: Option<Uuid>,
        endpoints: Vec<Endpoint>,
        username: String,
        auth: AuthMethod,
        #[serde(default)]
        tags: Vec<String>,
        #[serde(default)]
        notes: String,
    },
    Category {
        name: String,
        parent_id: Option<Uuid>,
    },
    Key {
        name: String,
        key_type: Option<String>,
        fingerprint: Option<String>,
        #[serde(default)]
        public_key: Option<String>,
        encrypted: bool,
        material: String,
        /// The key's passphrase, when the user chose to keep it with the key
        /// so that everyone who has the key can use it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        passphrase: Option<String>,
    },
    /// The team's display name; its item id is the team id.
    TeamMeta { name: String },
}

/// The signed-in account, as remembered on this device.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountInfo {
    pub email: String,
    pub is_server_admin: bool,
    pub device_id: Uuid,
    /// Set by an administrator: the password is temporary.
    #[serde(default)]
    pub must_change_password: bool,
}

/// Everything a team-key rotation uploads (`docs/sync.md` §9).
pub struct Rotation {
    pub base_seq: i64,
    pub new_key_version: u32,
    /// The new key wrapped for each remaining member.
    pub wrapped_keys: Vec<(Uuid, Vec<u8>)>,
    /// Every live item, encrypted under the new key.
    pub items: Vec<(Uuid, Vec<u8>)>,
}

/// What sign-up needs from the local identity.
pub struct Identity {
    pub user_id: Uuid,
    pub public_key: [u8; 32],
    pub personal_team: Uuid,
    pub personal_wrapped_key: Vec<u8>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct PushSummary {
    /// The server has a newer team key: refresh the account and retry.
    pub stale_key: bool,
    /// Local data changed (a conflict adopted the server's version).
    pub changed: bool,
}

struct TeamState {
    id: Uuid,
    personal: bool,
    role: Role,
    key_version: u32,
    wrapped: Vec<u8>,
    /// `None` if the wrapped key could not be opened.
    key: Option<TeamKey>,
    name: String,
}

#[derive(Default)]
struct Cache {
    categories: Vec<Category>,
    hosts: Vec<Host>,
    keys: Vec<SshKey>,
    materials: HashMap<Uuid, Zeroizing<String>>,
    /// Passphrases stored with their key, by key id.
    passphrases: HashMap<Uuid, Zeroizing<String>>,
}

struct Inner {
    db: Connection,
    device_key: Zeroizing<[u8; 32]>,
    user_id: Uuid,
    keypair: UserKeypair,
    account: Option<AccountInfo>,
    teams: Vec<TeamState>,
    cache: Cache,
}

type Listener = Arc<dyn Fn() + Send + Sync>;

pub struct Store {
    inner: Mutex<Inner>,
    listener: Mutex<Option<Listener>>,
}

/// Old `vault.json` (phase 1), read once to migrate it.
#[derive(Default, Deserialize)]
struct LegacyData {
    #[serde(default)]
    categories: Vec<Category>,
    #[serde(default)]
    hosts: Vec<Host>,
    #[serde(default)]
    known_hosts: Vec<KnownHost>,
    #[serde(default)]
    keys: Vec<SshKey>,
}

impl Store {
    /// Opens (or creates) the vault inside `dir`.
    ///
    /// If the vault exists but its device key is gone from the keychain, the
    /// unreadable database is set aside (not deleted) and a new one is made.
    pub fn open(dir: &Path, secrets: Arc<dyn SecretStore>) -> Result<Self> {
        fs::create_dir_all(dir)?;
        let inner = match Inner::open(dir, secrets.as_ref()) {
            Err(CoreError::VaultLocked) => {
                let stamp = now_secs();
                for suffix in ["", "-wal", "-shm"] {
                    let from = dir.join(format!("{DB_FILE}{suffix}"));
                    if from.exists() {
                        fs::rename(&from, dir.join(format!("{DB_FILE}.locked-{stamp}{suffix}")))?;
                    }
                }
                Inner::open(dir, secrets.as_ref())?
            }
            other => other?,
        };
        let store = Self {
            inner: Mutex::new(inner),
            listener: Mutex::new(None),
        };
        store.migrate_legacy(dir)?;
        Ok(store)
    }

    /// Called after every local change that needs to be synchronised.
    pub fn set_change_listener(&self, listener: Listener) {
        *self.listener.lock().unwrap_or_else(|e| e.into_inner()) = Some(listener);
    }

    fn notify(&self) {
        let listener = self
            .listener
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(listener) = listener {
            listener();
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        // A poisoned lock only means another thread panicked mid-update; the
        // database is still consistent (every change is one transaction).
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    // ----- reading -------------------------------------------------------

    pub fn vault(&self) -> Vault {
        let inner = self.lock();
        Vault {
            teams: inner.team_list(),
            categories: inner.cache.categories.clone(),
            hosts: inner.cache.hosts.clone(),
            keys: inner.cache.keys.clone(),
        }
    }

    pub fn host(&self, id: Uuid) -> Result<Host> {
        self.lock().host(id)
    }

    pub fn key(&self, id: Uuid) -> Result<SshKey> {
        self.lock().key(id)
    }

    /// The private key text. Must never be sent to the UI.
    pub fn key_material(&self, id: Uuid) -> Result<Zeroizing<String>> {
        self.lock()
            .cache
            .materials
            .get(&id)
            .cloned()
            .ok_or(CoreError::NotFound("clave"))
    }

    /// The passphrase stored with the key, if any. Must never be sent to the UI.
    pub fn key_passphrase(&self, id: Uuid) -> Option<Zeroizing<String>> {
        self.lock().cache.passphrases.get(&id).cloned()
    }

    // ----- hosts ---------------------------------------------------------

    pub fn save_host(&self, input: HostInput) -> Result<Host> {
        let input = input.normalize()?;
        let mut inner = self.lock();

        let existing = match input.id {
            Some(id) => Some(inner.host(id)?),
            None => None,
        };
        let team_id = inner.item_team(existing.as_ref().map(|h| h.team_id), input.team_id)?;

        if let Some(cat) = input.category_id {
            let found = inner.cache.categories.iter().find(|c| c.id == cat);
            match found {
                None => return Err(CoreError::NotFound("categoría")),
                Some(c) if c.team_id != team_id => {
                    return Err(CoreError::Invalid(
                        tr(
                            "La categoría es de otro team que el host",
                            "The category belongs to a different team than the host",
                        )
                        .into(),
                    ))
                }
                Some(_) => {}
            }
        }
        if let AuthMethod::Key { key_id } = &input.auth {
            match inner.cache.keys.iter().find(|k| k.id == *key_id) {
                None => return Err(CoreError::NotFound("clave")),
                Some(k) if k.team_id != team_id => {
                    return Err(CoreError::Invalid(
                        tr(
                            "La clave es de otro team que el host",
                            "The key belongs to a different team than the host",
                        )
                        .into(),
                    ))
                }
                Some(_) => {}
            }
        }

        let id = input.id.unwrap_or_else(Uuid::now_v7);
        let body = Body::Host {
            name: input.name,
            category_id: input.category_id,
            endpoints: input
                .endpoints
                .into_iter()
                .map(|e| Endpoint {
                    id: e.id.unwrap_or_else(Uuid::now_v7),
                    label: e.label,
                    address: e.address,
                    port: e.port,
                })
                .collect(),
            username: input.username,
            auth: input.auth,
            tags: input.tags,
            notes: input.notes,
        };
        inner.put(team_id, id, &body)?;
        inner.reload()?;
        let host = inner.host(id)?;
        drop(inner);
        self.notify();
        Ok(host)
    }

    pub fn delete_host(&self, id: Uuid) -> Result<()> {
        let mut inner = self.lock();
        let host = inner.host(id)?;
        inner.writable(host.team_id)?;
        inner.remove(id)?;
        for table in ["flags", "last_used"] {
            inner.db.execute(
                &format!("DELETE FROM {table} WHERE id = ?1"),
                params![id.to_string()],
            )?;
        }
        inner.reload()?;
        drop(inner);
        self.notify();
        Ok(())
    }

    pub fn set_password_saved(&self, id: Uuid, saved: bool) -> Result<Host> {
        let mut inner = self.lock();
        inner.host(id)?;
        inner.set_flag(id, saved)?;
        inner.reload()?;
        inner.host(id)
    }

    /// Moves a host to another category of its team (`None` = no category).
    pub fn set_host_category(&self, id: Uuid, category_id: Option<Uuid>) -> Result<Host> {
        let mut inner = self.lock();
        let mut host = inner.host(id)?;
        inner.writable(host.team_id)?;
        if let Some(category) = category_id {
            if inner.category(category)?.team_id != host.team_id {
                return Err(CoreError::Invalid(
                    tr(
                        "La categoría es de otro team que el host",
                        "The category belongs to a different team than the host",
                    )
                    .into(),
                ));
            }
        }
        host.category_id = category_id;
        inner.put(host.team_id, id, &host_body(&host))?;
        inner.reload()?;
        let host = inner.host(id)?;
        drop(inner);
        self.notify();
        Ok(host)
    }

    /// Copies a host within its team and category, under a new name.
    pub fn duplicate_host(&self, id: Uuid, name: &str) -> Result<Host> {
        let name = name.trim();
        if name.is_empty() {
            return Err(CoreError::Invalid(
                tr(
                    "El nombre del host no puede estar vacío",
                    "The host name cannot be empty",
                )
                .into(),
            ));
        }
        let mut inner = self.lock();
        let mut host = inner.host(id)?;
        inner.writable(host.team_id)?;
        host.name = name.to_string();
        let copy = Uuid::now_v7();
        inner.put(host.team_id, copy, &fresh_endpoints(host_body(&host)))?;
        inner.reload()?;
        let host = inner.host(copy)?;
        drop(inner);
        self.notify();
        Ok(host)
    }

    /// Copies a host into another team, at its root. A saved key the host
    /// uses is copied along, unless that team already has it.
    pub fn publish_host(&self, id: Uuid, team_id: Uuid) -> Result<Host> {
        let mut inner = self.lock();
        let mut host = inner.host(id)?;
        if host.team_id == team_id {
            return Err(CoreError::Invalid(
                tr(
                    "El host ya está en ese team",
                    "The host is already in that team",
                )
                .into(),
            ));
        }
        inner.team(team_id)?;
        inner.writable(team_id)?;
        let copy = Uuid::now_v7();
        inner.transact(|inner| {
            if let AuthMethod::Key { key_id } = host.auth {
                let key = inner.key(key_id)?;
                let target = match inner.key_by_fingerprint(team_id, key.fingerprint.as_deref()) {
                    Some(existing) => existing.id,
                    None => {
                        let new_id = Uuid::now_v7();
                        inner.put(team_id, new_id, &inner.key_body(&key)?)?;
                        new_id
                    }
                };
                host.auth = AuthMethod::Key { key_id: target };
            }
            host.category_id = None;
            inner.put(team_id, copy, &fresh_endpoints(host_body(&host)))
        })?;
        inner.reload()?;
        let host = inner.host(copy)?;
        drop(inner);
        self.notify();
        Ok(host)
    }

    /// Records that a connection to the host was just made from this device.
    pub fn touch_host(&self, id: Uuid) -> Result<()> {
        let mut inner = self.lock();
        inner.host(id)?;
        inner.db.execute(
            "INSERT OR REPLACE INTO last_used (id, at) VALUES (?1, ?2)",
            params![id.to_string(), now_secs() as i64],
        )?;
        inner.reload()
    }

    // ----- categories ----------------------------------------------------

    pub fn save_category(&self, input: CategoryInput) -> Result<Category> {
        let name = input.name.trim().to_string();
        if name.is_empty() {
            return Err(CoreError::Invalid(
                tr(
                    "El nombre de la categoría no puede estar vacío",
                    "The category name cannot be empty",
                )
                .into(),
            ));
        }
        let mut inner = self.lock();
        let existing = match input.id {
            Some(id) => Some(inner.category(id)?),
            None => None,
        };
        let team_id = inner.item_team(existing.as_ref().map(|c| c.team_id), input.team_id)?;

        if let Some(parent) = input.parent_id {
            match inner.cache.categories.iter().find(|c| c.id == parent) {
                None => return Err(CoreError::NotFound("categoría superior")),
                Some(p) if p.team_id != team_id => {
                    return Err(CoreError::Invalid(
                        tr(
                            "La categoría superior es de otro team",
                            "The parent category belongs to a different team",
                        )
                        .into(),
                    ))
                }
                Some(_) => {}
            }
            // A category cannot be moved inside itself or one of its descendants.
            if let Some(id) = input.id {
                let mut cursor = Some(parent);
                let mut steps = 0;
                while let Some(current) = cursor {
                    if current == id {
                        return Err(CoreError::Invalid(
                            tr(
                                "Una categoría no puede estar dentro de sí misma",
                                "A category cannot be inside itself",
                            )
                            .into(),
                        ));
                    }
                    // Synchronised data could contain a cycle made elsewhere.
                    steps += 1;
                    if steps > inner.cache.categories.len() {
                        break;
                    }
                    cursor = inner
                        .cache
                        .categories
                        .iter()
                        .find(|c| c.id == current)
                        .and_then(|c| c.parent_id);
                }
            }
        }

        let id = input.id.unwrap_or_else(Uuid::now_v7);
        inner.put(
            team_id,
            id,
            &Body::Category {
                name,
                parent_id: input.parent_id,
            },
        )?;
        inner.reload()?;
        let category = inner.category(id)?;
        drop(inner);
        self.notify();
        Ok(category)
    }

    /// Deletes a category; its hosts and subcategories move up one level.
    pub fn delete_category(&self, id: Uuid) -> Result<()> {
        let mut inner = self.lock();
        let category = inner.category(id)?;
        inner.writable(category.team_id)?;
        let parent = category.parent_id;

        let children: Vec<Category> = inner
            .cache
            .categories
            .iter()
            .filter(|c| c.parent_id == Some(id))
            .cloned()
            .collect();
        let hosts: Vec<Host> = inner
            .cache
            .hosts
            .iter()
            .filter(|h| h.category_id == Some(id))
            .cloned()
            .collect();

        let tx = inner.db.unchecked_transaction()?;
        for c in children {
            inner.put(
                c.team_id,
                c.id,
                &Body::Category {
                    name: c.name,
                    parent_id: parent,
                },
            )?;
        }
        for h in hosts {
            inner.put(
                h.team_id,
                h.id,
                &Body::Host {
                    name: h.name,
                    category_id: parent,
                    endpoints: h.endpoints,
                    username: h.username,
                    auth: h.auth,
                    tags: h.tags,
                    notes: h.notes,
                },
            )?;
        }
        inner.remove(id)?;
        tx.commit()?;
        inner.reload()?;
        drop(inner);
        self.notify();
        Ok(())
    }

    // ----- SSH keys ------------------------------------------------------

    /// Stores a private key in a team (`None` = personal). `content` is the
    /// text of the key; `public` is the matching public key line, needed only
    /// when the private key does not reveal it (see [`keys::combine`]).
    ///
    /// Adding a key the team already has (same fingerprint) returns the
    /// existing entry instead of creating a duplicate.
    pub fn add_key(
        &self,
        team_id: Option<Uuid>,
        name: &str,
        content: &str,
        public: Option<&str>,
    ) -> Result<SshKey> {
        if content.len() > keys::MAX_KEY_BYTES {
            return Err(CoreError::Invalid(
                tr(
                    "Es demasiado grande para ser una clave privada",
                    "It is too large to be a private key",
                )
                .into(),
            ));
        }
        let info = keys::combine(keys::inspect(content)?, public)?;
        let mut inner = self.lock();
        let team_id = inner.item_team(None, team_id)?;

        if let Some(existing) = inner.key_by_fingerprint(team_id, info.fingerprint.as_deref()) {
            return Ok(existing);
        }

        let name = name.trim();
        let id = Uuid::now_v7();
        inner.put(
            team_id,
            id,
            &Body::Key {
                name: if name.is_empty() { "Clave" } else { name }.to_string(),
                key_type: info.key_type,
                fingerprint: info.fingerprint,
                public_key: info.public_key,
                encrypted: info.encrypted,
                material: content.to_string(),
                passphrase: None,
            },
        )?;
        inner.reload()?;
        let key = inner.key(id)?;
        drop(inner);
        self.notify();
        Ok(key)
    }

    /// [`Self::add_key`] for a key file that came without its public half.
    pub fn import_key(&self, team_id: Option<Uuid>, name: &str, content: &str) -> Result<SshKey> {
        self.add_key(team_id, name, content, None)
    }

    /// Creates a new key pair inside a team. The name doubles as the key's
    /// comment. Slow for RSA: call it off the UI thread.
    pub fn generate_key(
        &self,
        team_id: Option<Uuid>,
        name: &str,
        algorithm: keys::KeyAlgorithm,
        passphrase: Option<&str>,
        keep_passphrase: bool,
    ) -> Result<SshKey> {
        let name = name.trim();
        if name.is_empty() {
            return Err(CoreError::Invalid(
                tr(
                    "El nombre de la clave no puede estar vacío",
                    "The key name cannot be empty",
                )
                .into(),
            ));
        }
        // Fail before the slow part if the team cannot take it.
        self.lock().item_team(None, team_id)?;
        let (material, public) = keys::generate(algorithm, name, passphrase)?;
        let key = self.add_key(team_id, name, &material, Some(&public))?;
        match passphrase.filter(|p| keep_passphrase && !p.is_empty()) {
            Some(passphrase) => self.set_key_passphrase(key.id, Some(passphrase)),
            None => Ok(key),
        }
    }

    /// Stores the key's passphrase with the key (`Some`), so that it syncs
    /// with it and nobody who has the key is asked for it, or removes it
    /// (`None`). The passphrase is checked against the key first; slow for
    /// keys with a strong KDF.
    pub fn set_key_passphrase(&self, id: Uuid, passphrase: Option<&str>) -> Result<SshKey> {
        if let Some(passphrase) = passphrase {
            let key = self.key(id)?;
            if !key.encrypted {
                return Err(CoreError::Invalid(
                    tr(
                        "Esa clave no tiene passphrase",
                        "That key has no passphrase",
                    )
                    .into(),
                ));
            }
            // Checked outside the lock: deriving the key can take a while.
            let material = self.key_material(id)?;
            if !keys::unlocks(&material, passphrase) {
                return Err(CoreError::Invalid(
                    tr(
                        "La passphrase no abre esa clave",
                        "The passphrase does not open that key",
                    )
                    .into(),
                ));
            }
        }
        let mut inner = self.lock();
        let key = inner.key(id)?;
        match passphrase {
            Some(passphrase) => {
                let passphrase = Zeroizing::new(passphrase.to_string());
                inner.cache.passphrases.insert(id, passphrase);
            }
            None => {
                inner.cache.passphrases.remove(&id);
            }
        }
        let body = inner.key_body(&key)?;
        let stored = inner.put(key.team_id, id, &body);
        // On failure this also puts the cache back as it was.
        inner.reload()?;
        stored?;
        let key = inner.key(id)?;
        drop(inner);
        self.notify();
        Ok(key)
    }

    pub fn rename_key(&self, id: Uuid, name: &str) -> Result<SshKey> {
        let name = name.trim();
        if name.is_empty() {
            return Err(CoreError::Invalid(
                tr(
                    "El nombre de la clave no puede estar vacío",
                    "The key name cannot be empty",
                )
                .into(),
            ));
        }
        self.update_key(id, |key| {
            key.name = name.to_string();
            Ok(())
        })
    }

    /// Attaches (or replaces) the public key of a stored private key.
    pub fn set_key_public(&self, id: Uuid, public: &str) -> Result<SshKey> {
        let given = keys::inspect_public(public)?;
        self.update_key(id, |key| {
            if key.fingerprint.is_some() && key.fingerprint != given.fingerprint {
                return Err(CoreError::Invalid(
                    tr(
                        "La clave pública no corresponde a esa clave privada",
                        "The public key does not match that private key",
                    )
                    .into(),
                ));
            }
            key.key_type = given.key_type;
            key.fingerprint = given.fingerprint;
            key.public_key = given.public_key;
            Ok(())
        })
    }

    fn update_key(
        &self,
        id: Uuid,
        change: impl FnOnce(&mut SshKey) -> Result<()>,
    ) -> Result<SshKey> {
        let mut inner = self.lock();
        let mut key = inner.key(id)?;
        change(&mut key)?;
        let body = inner.key_body(&key)?;
        inner.put(key.team_id, id, &body)?;
        inner.reload()?;
        let key = inner.key(id)?;
        drop(inner);
        self.notify();
        Ok(key)
    }

    pub fn set_key_passphrase_saved(&self, id: Uuid, saved: bool) -> Result<SshKey> {
        let mut inner = self.lock();
        inner.key(id)?;
        inner.set_flag(id, saved)?;
        inner.reload()?;
        inner.key(id)
    }

    /// Deletes a key. The hosts that used it fall back to password
    /// authentication, so none is left pointing at a key that is gone.
    pub fn delete_key(&self, id: Uuid) -> Result<()> {
        let mut inner = self.lock();
        let key = inner.key(id)?;
        inner.writable(key.team_id)?;
        let users: Vec<Host> = inner
            .cache
            .hosts
            .iter()
            .filter(|h| h.auth == AuthMethod::Key { key_id: id })
            .cloned()
            .collect();
        inner.transact(|inner| {
            for mut host in users {
                host.auth = AuthMethod::Password;
                inner.put(host.team_id, host.id, &host_body(&host))?;
            }
            inner.remove(id)?;
            inner
                .db
                .execute("DELETE FROM flags WHERE id = ?1", params![id.to_string()])?;
            Ok(())
        })?;
        inner.reload()?;
        drop(inner);
        self.notify();
        Ok(())
    }

    // ----- export and import --------------------------------------------

    /// Everything in one team (or in all of them) that an export carries.
    pub fn export_bundle(&self, team_id: Option<Uuid>) -> Result<Bundle> {
        let inner = self.lock();
        if let Some(id) = team_id {
            inner.team(id)?;
        }
        let mut bundle = Bundle::default();
        for team in inner
            .teams
            .iter()
            .filter(|t| team_id.is_none_or(|id| t.id == id))
        {
            let mut keys = Vec::new();
            for key in inner.cache.keys.iter().filter(|k| k.team_id == team.id) {
                let Body::Key {
                    name,
                    key_type,
                    fingerprint,
                    public_key,
                    encrypted,
                    material,
                    passphrase,
                } = inner.key_body(key)?
                else {
                    continue;
                };
                keys.push(BundleKey {
                    id: key.id,
                    name,
                    key_type,
                    fingerprint,
                    public_key,
                    encrypted,
                    material,
                    passphrase,
                });
            }
            bundle.teams.push(BundleTeam {
                name: team.name.clone(),
                personal: team.personal,
                categories: inner
                    .cache
                    .categories
                    .iter()
                    .filter(|c| c.team_id == team.id)
                    .map(|c| BundleCategory {
                        id: c.id,
                        name: c.name.clone(),
                        parent_id: c.parent_id,
                    })
                    .collect(),
                hosts: inner
                    .cache
                    .hosts
                    .iter()
                    .filter(|h| h.team_id == team.id)
                    .map(|h| BundleHost {
                        name: h.name.clone(),
                        category_id: h.category_id,
                        endpoints: h.endpoints.clone(),
                        username: h.username.clone(),
                        auth: h.auth.clone(),
                        tags: h.tags.clone(),
                        notes: h.notes.clone(),
                    })
                    .collect(),
                keys,
            });
        }
        Ok(bundle)
    }

    /// Adds the content of an export to one team (`None` = personal), all or
    /// nothing. Everything gets new ids; keys the team already has (same
    /// fingerprint) are reused. A file with several teams keeps them apart
    /// as one top-level category per team.
    pub fn import_bundle(&self, team_id: Option<Uuid>, bundle: Bundle) -> Result<ImportSummary> {
        let mut inner = self.lock();
        let team_id = inner.item_team(None, team_id)?;
        let grouped = bundle.teams.len() > 1;
        let mut summary = ImportSummary::default();
        // Keys added by this import, by fingerprint: the cache does not see
        // them until the transaction ends.
        let mut imported: HashMap<String, Uuid> = HashMap::new();

        inner.transact(|inner| {
            for team in bundle.teams {
                let empty =
                    team.categories.is_empty() && team.hosts.is_empty() && team.keys.is_empty();
                let root = if grouped && !empty {
                    let id = Uuid::now_v7();
                    inner.put(
                        team_id,
                        id,
                        &Body::Category {
                            name: team.name,
                            parent_id: None,
                        },
                    )?;
                    summary.categories += 1;
                    Some(id)
                } else {
                    None
                };

                let categories: HashMap<Uuid, Uuid> = team
                    .categories
                    .iter()
                    .map(|c| (c.id, Uuid::now_v7()))
                    .collect();
                for c in team.categories {
                    let name = c.name.trim();
                    inner.put(
                        team_id,
                        categories[&c.id],
                        &Body::Category {
                            name: if name.is_empty() { "Categoría" } else { name }.to_string(),
                            // A parent that is not in the file hangs from the root.
                            parent_id: c
                                .parent_id
                                .and_then(|p| categories.get(&p).copied())
                                .filter(|p| *p != categories[&c.id])
                                .or(root),
                        },
                    )?;
                    summary.categories += 1;
                }

                let mut keys: HashMap<Uuid, Uuid> = HashMap::new();
                for k in team.keys {
                    // Never trust the file's description of a key.
                    let Ok(info) = keys::inspect(&k.material)
                        .and_then(|info| keys::combine(info, k.public_key.as_deref()))
                    else {
                        continue;
                    };
                    if k.material.len() > keys::MAX_KEY_BYTES {
                        continue;
                    }
                    let existing = inner
                        .key_by_fingerprint(team_id, info.fingerprint.as_deref())
                        .map(|key| key.id)
                        .or_else(|| imported.get(info.fingerprint.as_ref()?).copied());
                    if let Some(id) = existing {
                        keys.insert(k.id, id);
                        continue;
                    }
                    let id = Uuid::now_v7();
                    let name = k.name.trim();
                    inner.put(
                        team_id,
                        id,
                        &Body::Key {
                            name: if name.is_empty() { "Clave" } else { name }.to_string(),
                            key_type: info.key_type,
                            fingerprint: info.fingerprint.clone(),
                            public_key: info.public_key,
                            encrypted: info.encrypted,
                            // Kept only if it still opens the key.
                            passphrase: k
                                .passphrase
                                .filter(|p| info.encrypted && keys::unlocks(&k.material, p)),
                            material: k.material,
                        },
                    )?;
                    if let Some(fingerprint) = info.fingerprint {
                        imported.insert(fingerprint, id);
                    }
                    keys.insert(k.id, id);
                    summary.keys += 1;
                }

                for h in team.hosts {
                    let auth = match h.auth {
                        AuthMethod::Key { key_id } => match keys.get(&key_id) {
                            Some(id) => AuthMethod::Key { key_id: *id },
                            None => AuthMethod::Password,
                        },
                        other => other,
                    };
                    let input = HostInput {
                        id: None,
                        team_id: None,
                        name: h.name,
                        category_id: None,
                        endpoints: h
                            .endpoints
                            .into_iter()
                            .map(|e| EndpointInput {
                                id: None,
                                label: e.label,
                                address: e.address,
                                port: e.port,
                            })
                            .collect(),
                        username: h.username,
                        auth,
                        tags: h.tags,
                        notes: h.notes,
                    };
                    // A host that breaks the rules is skipped, not imported broken.
                    let Ok(input) = input.normalize() else {
                        continue;
                    };
                    inner.put(
                        team_id,
                        Uuid::now_v7(),
                        &Body::Host {
                            name: input.name,
                            category_id: h
                                .category_id
                                .and_then(|c| categories.get(&c).copied())
                                .or(root),
                            endpoints: input
                                .endpoints
                                .into_iter()
                                .map(|e| Endpoint {
                                    id: Uuid::now_v7(),
                                    label: e.label,
                                    address: e.address,
                                    port: e.port,
                                })
                                .collect(),
                            username: input.username,
                            auth: input.auth,
                            tags: input.tags,
                            notes: input.notes,
                        },
                    )?;
                    summary.hosts += 1;
                }
            }
            Ok(())
        })?;
        inner.reload()?;
        drop(inner);
        self.notify();
        Ok(summary)
    }

    // ----- known hosts (local to this device) ---------------------------

    pub fn known_host(&self, address: &str, port: u16) -> Option<KnownHost> {
        self.lock()
            .db
            .query_row(
                "SELECT key_type, fingerprint FROM known_hosts WHERE address = ?1 AND port = ?2",
                params![address, port],
                |row| {
                    Ok(KnownHost {
                        address: address.to_string(),
                        port,
                        key_type: row.get(0)?,
                        fingerprint: row.get(1)?,
                    })
                },
            )
            .optional()
            .ok()
            .flatten()
    }

    /// Records an accepted host key, replacing any previous one for the same
    /// address and port.
    pub fn trust_host(&self, known: KnownHost) -> Result<()> {
        self.lock().db.execute(
            "INSERT OR REPLACE INTO known_hosts (address, port, key_type, fingerprint)
             VALUES (?1, ?2, ?3, ?4)",
            params![known.address, known.port, known.key_type, known.fingerprint],
        )?;
        Ok(())
    }

    // ----- teams ---------------------------------------------------------

    /// A new team id and its key wrapped for this user, to send to the
    /// backend. The key is recovered from the server's answer in
    /// [`Store::add_team`].
    pub fn new_team_material(&self) -> Result<(Uuid, Vec<u8>)> {
        let inner = self.lock();
        let id = Uuid::now_v7();
        let wrapped = TeamKey::generate(1)?.wrap_for(id.as_bytes(), &inner.keypair.public_key())?;
        Ok((id, wrapped))
    }

    pub fn add_team(&self, membership: &remote::Membership) -> Result<()> {
        let mut inner = self.lock();
        inner.upsert_team(membership)?;
        inner.reload()
    }

    pub fn rename_team(&self, id: Uuid, name: &str) -> Result<Team> {
        let name = name.trim();
        if name.is_empty() {
            return Err(CoreError::Invalid(
                tr(
                    "El nombre del team no puede estar vacío",
                    "The team name cannot be empty",
                )
                .into(),
            ));
        }
        let mut inner = self.lock();
        let team = inner.team(id)?;
        if team.personal {
            return Err(CoreError::Invalid(
                tr(
                    "El team personal no se puede renombrar",
                    "The personal team cannot be renamed",
                )
                .into(),
            ));
        }
        inner.put(
            id,
            id,
            &Body::TeamMeta {
                name: name.to_string(),
            },
        )?;
        inner.reload()?;
        let team = inner
            .team_list()
            .into_iter()
            .find(|t| t.id == id)
            .ok_or(CoreError::NotFound("team"))?;
        drop(inner);
        self.notify();
        Ok(team)
    }

    /// The team key wrapped for another user's public key, with its version.
    pub fn wrap_team_key(&self, team_id: Uuid, public_key: &[u8; 32]) -> Result<(u32, Vec<u8>)> {
        let inner = self.lock();
        let team = inner.team(team_id)?;
        let key = team.key.as_ref().ok_or_else(no_team_key)?;
        Ok((key.version(), key.wrap_for(team_id.as_bytes(), public_key)?))
    }

    /// Every team key wrapped for a new public key of this same user.
    pub fn rewrap_all(&self, public_key: &[u8; 32]) -> Result<Vec<(Uuid, u32, Vec<u8>)>> {
        let inner = self.lock();
        inner
            .teams
            .iter()
            .map(|team| {
                let key = team.key.as_ref().ok_or_else(no_team_key)?;
                Ok((
                    team.id,
                    key.version(),
                    key.wrap_for(team.id.as_bytes(), public_key)?,
                ))
            })
            .collect()
    }

    /// Prepares a key rotation: a new team key wrapped for `members` and
    /// every item re-encrypted with it. Nothing changes locally; the new
    /// state arrives from the server once it accepts the rotation.
    pub fn rotation(&self, team_id: Uuid, members: &[(Uuid, [u8; 32])]) -> Result<Rotation> {
        let inner = self.lock();
        let team = inner.team(team_id)?;
        if team.personal {
            return Err(CoreError::Invalid(
                tr(
                    "Eso no se puede hacer en el team personal",
                    "That cannot be done in the personal team",
                )
                .into(),
            ));
        }
        let old = team.key.as_ref().ok_or_else(no_team_key)?;
        let pending: i64 = inner.db.query_row(
            "SELECT COUNT(*) FROM items WHERE team_id = ?1 AND dirty = 1",
            params![team_id.to_string()],
            |row| row.get(0),
        )?;
        if pending > 0 {
            return Err(CoreError::Invalid(
                tr(
                    "Hay cambios de este team sin sincronizar; espera a que se suban",
                    "This team has unsynced changes; wait for them to upload",
                )
                .into(),
            ));
        }
        let base_seq: i64 = inner.db.query_row(
            "SELECT cursor FROM teams WHERE id = ?1",
            params![team_id.to_string()],
            |row| row.get(0),
        )?;

        let new = TeamKey::generate(old.version() + 1)?;
        let mut wrapped_keys = Vec::new();
        for (user_id, public_key) in members {
            wrapped_keys.push((*user_id, new.wrap_for(team_id.as_bytes(), public_key)?));
        }
        let mut items = Vec::new();
        let mut stmt = inner
            .db
            .prepare("SELECT id, blob FROM items WHERE team_id = ?1 AND deleted = 0")?;
        let mut rows = stmt.query(params![team_id.to_string()])?;
        while let Some(row) = rows.next()? {
            let id = parse_id(&row.get::<_, String>(0)?)?;
            let blob: Vec<u8> = row.get(1)?;
            // An item we cannot read would be lost by the rotation.
            let plain = old.decrypt_item(team_id.as_bytes(), id.as_bytes(), &blob)?;
            items.push((
                id,
                new.encrypt_item(team_id.as_bytes(), id.as_bytes(), &plain)?,
            ));
        }
        Ok(Rotation {
            base_seq,
            new_key_version: new.version(),
            wrapped_keys,
            items,
        })
    }

    // ----- account -------------------------------------------------------

    pub fn account(&self) -> Option<AccountInfo> {
        self.lock().account.clone()
    }

    pub fn public_key(&self) -> [u8; 32] {
        self.lock().keypair.public_key()
    }

    pub fn identity(&self) -> Result<Identity> {
        let inner = self.lock();
        let personal = inner
            .teams
            .iter()
            .find(|t| t.personal)
            .ok_or(CoreError::NotFound("team personal"))?;
        let wrapped: Vec<u8> = inner.db.query_row(
            "SELECT wrapped_key FROM teams WHERE id = ?1",
            params![personal.id.to_string()],
            |row| row.get(0),
        )?;
        Ok(Identity {
            user_id: inner.user_id,
            public_key: inner.keypair.public_key(),
            personal_team: personal.id,
            personal_wrapped_key: wrapped,
        })
    }

    /// The user's private key encrypted under `kek` (password or recovery).
    pub fn seal_keypair(&self, kek: &[u8; 32]) -> Result<Vec<u8>> {
        let inner = self.lock();
        Ok(inner.keypair.seal(kek, inner.user_id.as_bytes())?)
    }

    /// After sign-up: the local identity is now the account.
    pub fn set_account(&self, info: AccountInfo) -> Result<()> {
        let mut inner = self.lock();
        inner.set_meta("account", &serde_json::to_vec(&info)?)?;
        inner.account = Some(info);
        Ok(())
    }

    /// After sign-in. If this device was in local mode with another
    /// identity, its items are moved into the account's personal team.
    pub fn adopt_account(
        &self,
        account: &remote::Account,
        keypair: UserKeypair,
        device_id: Uuid,
    ) -> Result<()> {
        let mut inner = self.lock();
        let info = AccountInfo {
            email: account.email.clone(),
            is_server_admin: account.is_server_admin,
            device_id,
            must_change_password: account.must_change_password,
        };

        if inner.user_id != account.user_id {
            if inner.account.is_some() {
                return Err(CoreError::Invalid(
                    tr(
                        "Cierra la sesión actual antes de entrar con otra cuenta",
                        "Sign out before signing in with another account",
                    )
                    .into(),
                ));
            }
            let carried = inner.decrypted_items()?;
            let sealed = keypair.seal(&inner.device_key, account.user_id.as_bytes())?;
            let old_user = std::mem::replace(&mut inner.user_id, account.user_id);
            let old_keypair = std::mem::replace(&mut inner.keypair, keypair);

            let moved = inner.transact(|inner| {
                inner.db.execute_batch(
                    "DELETE FROM items; DELETE FROM teams; DELETE FROM conflicts;",
                )?;
                inner.set_meta("user_id", account.user_id.to_string().as_bytes())?;
                inner.set_meta("keypair", &sealed)?;
                for membership in &account.teams {
                    inner.upsert_team(membership)?;
                }
                inner.load_teams()?;
                let personal = inner
                    .teams
                    .iter()
                    .find(|t| t.personal)
                    .map(|t| t.id)
                    .ok_or(CoreError::NotFound("team personal"))?;
                for (id, plain) in &carried {
                    inner.put_plain(personal, *id, plain)?;
                }
                inner.set_meta("account", &serde_json::to_vec(&info)?)
            });
            if let Err(e) = moved {
                // Rolled back: this device is still the local identity.
                inner.user_id = old_user;
                inner.keypair = old_keypair;
                inner.reload()?;
                return Err(e);
            }
            inner.account = Some(info);
        } else {
            // Same user, but the key pair may be new (first sign-in after an
            // administrator created or reset the account, or a re-key done
            // on another device). The in-memory team keys still come from
            // the old pair, which lets pending changes be re-encrypted.
            let sealed = keypair.seal(&inner.device_key, account.user_id.as_bytes())?;
            inner.set_meta("keypair", &sealed)?;
            inner.keypair = keypair;
            inner.set_meta("account", &serde_json::to_vec(&info)?)?;
            inner.account = Some(info);
            inner.sync_memberships(&account.teams)?;
        }
        inner.reload()?;
        drop(inner);
        self.notify();
        Ok(())
    }

    /// Start of every sync cycle: memberships, roles and team keys as the
    /// server has them now. Returns whether anything visible changed.
    pub fn apply_account(&self, account: &remote::Account) -> Result<bool> {
        let mut inner = self.lock();
        if inner.user_id != account.user_id {
            return Err(CoreError::SessionExpired);
        }
        let mut changed = false;
        if let Some(info) = inner.account.clone() {
            let updated = AccountInfo {
                email: account.email.clone(),
                is_server_admin: account.is_server_admin,
                device_id: info.device_id,
                must_change_password: account.must_change_password,
            };
            if updated != info {
                inner.set_meta("account", &serde_json::to_vec(&updated)?)?;
                inner.account = Some(updated);
                changed = true;
            }
        }
        changed |= inner.sync_memberships(&account.teams)?;
        if changed {
            inner.reload()?;
        }
        Ok(changed)
    }

    /// Sign-out: forgets the account and everything synchronised, and starts
    /// a fresh local identity. Server list and known hosts are kept.
    pub fn reset_to_local(&self) -> Result<()> {
        let mut inner = self.lock();
        let tx = inner.db.unchecked_transaction()?;
        tx.execute_batch(
            "DELETE FROM items; DELETE FROM teams; DELETE FROM conflicts; DELETE FROM flags; DELETE FROM last_used;
             DELETE FROM meta WHERE key IN ('account', 'user_id', 'keypair');",
        )?;
        let (user_id, keypair) = new_identity(&tx, &inner.device_key)?;
        tx.commit()?;
        inner.user_id = user_id;
        inner.keypair = keypair;
        inner.account = None;
        inner.reload()
    }

    /// Ids of the hosts and keys that have a secret in the keychain.
    pub fn flagged_ids(&self) -> Vec<Uuid> {
        let inner = self.lock();
        let Ok(mut stmt) = inner.db.prepare("SELECT id FROM flags WHERE saved = 1") else {
            return Vec::new();
        };
        let ids = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map(|rows| rows.flatten().filter_map(|t| t.parse().ok()).collect())
            .unwrap_or_default();
        ids
    }

    // ----- settings ------------------------------------------------------

    pub fn servers(&self) -> Vec<String> {
        self.lock()
            .meta("servers")
            .ok()
            .flatten()
            .and_then(|v| serde_json::from_slice(&v).ok())
            .unwrap_or_default()
    }

    pub fn set_servers(&self, servers: &[String]) -> Result<()> {
        self.lock()
            .set_meta("servers", &serde_json::to_vec(servers)?)
    }

    pub fn last_server(&self) -> Option<String> {
        self.lock()
            .meta("last_server")
            .ok()
            .flatten()
            .and_then(|v| String::from_utf8(v).ok())
    }

    pub fn set_last_server(&self, server: &str) -> Result<()> {
        self.lock().set_meta("last_server", server.as_bytes())
    }

    // ----- sync ----------------------------------------------------------

    /// Teams to synchronise, with their pull cursor.
    pub fn sync_teams(&self) -> Result<Vec<(Uuid, i64)>> {
        let inner = self.lock();
        let mut stmt = inner.db.prepare("SELECT id, cursor FROM teams")?;
        let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get(1)?)))?;
        let mut teams = Vec::new();
        for row in rows {
            let (id, cursor) = row?;
            teams.push((parse_id(&id)?, cursor));
        }
        Ok(teams)
    }

    /// Local changes of a team that are waiting to be uploaded.
    pub fn dirty_changes(
        &self,
        team_id: Uuid,
        max_count: usize,
        max_bytes: usize,
    ) -> Result<Vec<remote::Change>> {
        let inner = self.lock();
        let team_version = inner.team(team_id)?.key_version;
        let mut stmt = inner.db.prepare(
            "SELECT id, rev, blob, deleted, change_id FROM items
             WHERE team_id = ?1 AND dirty = 1 ORDER BY id",
        )?;
        let mut rows = stmt.query(params![team_id.to_string()])?;
        let mut changes = Vec::new();
        let mut bytes = 0;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let blob: Vec<u8> = row.get(2)?;
            let deleted: bool = row.get(3)?;
            let change_id: Option<String> = row.get(4)?;
            let Some(change_id) = change_id else { continue };
            bytes += blob.len();
            if !changes.is_empty() && (changes.len() >= max_count || bytes > max_bytes) {
                break;
            }
            changes.push(remote::Change {
                change_id: parse_id(&change_id)?,
                id: parse_id(&id)?,
                base_rev: row.get(1)?,
                key_version: if deleted {
                    team_version
                } else {
                    item_key_version(&blob)?
                },
                deleted,
                blob,
            });
        }
        Ok(changes)
    }

    /// Records the server's verdict on each uploaded change.
    pub fn apply_push(
        &self,
        team_id: Uuid,
        sent: &[remote::Change],
        results: &[remote::ChangeResult],
    ) -> Result<PushSummary> {
        let mut inner = self.lock();
        let mut summary = PushSummary::default();
        let tx = inner.db.unchecked_transaction()?;
        for change in sent {
            let Some(result) = results.iter().find(|r| r.change_id == change.change_id) else {
                continue;
            };
            match (result.status.as_str(), &result.item) {
                ("applied", Some(item)) => {
                    // Still dirty if it was edited again while uploading.
                    tx.execute(
                        "UPDATE items SET rev = ?1,
                            dirty = CASE WHEN change_id = ?2 THEN 0 ELSE 1 END
                         WHERE id = ?3",
                        params![
                            item.rev,
                            change.change_id.to_string(),
                            change.id.to_string()
                        ],
                    )?;
                }
                ("conflict", Some(item)) => {
                    merge_remote(&tx, team_id, item, true)?;
                    summary.changed = true;
                }
                ("stale_key", _) => summary.stale_key = true,
                // Refused, or a conflict the server could not describe: keep
                // our version aside and download the team again.
                _ => {
                    save_conflict(&tx, team_id, change.id)?;
                    tx.execute(
                        "DELETE FROM items WHERE id = ?1",
                        params![change.id.to_string()],
                    )?;
                    tx.execute(
                        "UPDATE teams SET cursor = 0 WHERE id = ?1",
                        params![team_id.to_string()],
                    )?;
                    summary.changed = true;
                }
            }
        }
        tx.commit()?;
        if summary.changed {
            inner.reload()?;
        }
        Ok(summary)
    }

    /// Applies one downloaded page and advances the cursor, atomically.
    pub fn apply_pull(
        &self,
        team_id: Uuid,
        items: &[remote::Item],
        next_cursor: i64,
    ) -> Result<bool> {
        let mut inner = self.lock();
        let tx = inner.db.unchecked_transaction()?;
        let mut changed = false;
        for item in items {
            changed |= merge_remote(&tx, team_id, item, false)?;
        }
        tx.execute(
            "UPDATE teams SET cursor = ?1 WHERE id = ?2",
            params![next_cursor, team_id.to_string()],
        )?;
        tx.commit()?;
        if changed {
            inner.reload()?;
        }
        Ok(changed)
    }

    /// End of a full resynchronisation: drops the items the server no longer
    /// has. Local changes that were never uploaded are kept.
    pub fn finish_resync(&self, team_id: Uuid, seen: &HashSet<Uuid>) -> Result<bool> {
        let mut inner = self.lock();
        let stale: Vec<String> = {
            let mut stmt = inner
                .db
                .prepare("SELECT id FROM items WHERE team_id = ?1 AND dirty = 0")?;
            let rows = stmt.query_map(params![team_id.to_string()], |row| row.get(0))?;
            let mut stale = Vec::new();
            for id in rows {
                let id: String = id?;
                if !seen.contains(&parse_id(&id)?) {
                    stale.push(id);
                }
            }
            stale
        };
        for id in &stale {
            inner
                .db
                .execute("DELETE FROM items WHERE id = ?1", params![id])?;
        }
        if !stale.is_empty() {
            inner.reload()?;
        }
        Ok(!stale.is_empty())
    }

    pub fn pending_count(&self) -> u64 {
        self.count("SELECT COUNT(*) FROM items WHERE dirty = 1")
    }

    pub fn conflict_count(&self) -> u64 {
        self.count("SELECT COUNT(*) FROM conflicts")
    }

    fn count(&self, sql: &str) -> u64 {
        self.lock()
            .db
            .query_row(sql, [], |row| row.get::<_, i64>(0))
            .map(|n| n.max(0) as u64)
            .unwrap_or(0)
    }

    // ----- migration from phase 1 ---------------------------------------

    fn migrate_legacy(&self, dir: &Path) -> Result<()> {
        let path = dir.join(LEGACY_FILE);
        if !path.exists() {
            return Ok(());
        }
        let data: LegacyData = serde_json::from_slice(&fs::read(&path)?)?;
        let keys_dir = dir.join(LEGACY_KEYS_DIR);
        let mut inner = self.lock();
        let personal = inner.item_team(None, None)?;

        let tx = inner.db.unchecked_transaction()?;
        for c in data.categories {
            inner.put(
                personal,
                c.id,
                &Body::Category {
                    name: c.name,
                    parent_id: c.parent_id,
                },
            )?;
        }
        for k in data.keys {
            let Ok(material) = fs::read_to_string(keys_dir.join(format!("{}.key", k.id))) else {
                continue;
            };
            inner.put(
                personal,
                k.id,
                &Body::Key {
                    name: k.name,
                    key_type: k.key_type,
                    fingerprint: k.fingerprint,
                    public_key: k.public_key,
                    encrypted: k.encrypted,
                    material,
                    passphrase: None,
                },
            )?;
            if k.passphrase_saved {
                inner.set_flag(k.id, true)?;
            }
        }
        for h in data.hosts {
            inner.put(
                personal,
                h.id,
                &Body::Host {
                    name: h.name,
                    category_id: h.category_id,
                    endpoints: h.endpoints,
                    username: h.username,
                    auth: h.auth,
                    tags: h.tags,
                    notes: h.notes,
                },
            )?;
            if h.password_saved {
                inner.set_flag(h.id, true)?;
            }
        }
        for k in data.known_hosts {
            tx.execute(
                "INSERT OR REPLACE INTO known_hosts (address, port, key_type, fingerprint)
                 VALUES (?1, ?2, ?3, ?4)",
                params![k.address, k.port, k.key_type, k.fingerprint],
            )?;
        }
        tx.commit()?;
        inner.reload()?;

        // The data is now in the encrypted vault: remove the plaintext copies.
        fs::remove_file(&path)?;
        let _ = fs::remove_dir_all(&keys_dir);
        Ok(())
    }
}

impl Inner {
    fn open(dir: &Path, secrets: &dyn SecretStore) -> Result<Self> {
        let db = Connection::open(dir.join(DB_FILE))?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.execute_batch(SCHEMA)?;

        let stored_key = match secrets.get(Secret::DeviceKey)? {
            Some(text) => {
                let bytes = STANDARD_NO_PAD
                    .decode(text.as_bytes())
                    .ok()
                    .and_then(|b| <[u8; 32]>::try_from(b).ok())
                    .ok_or(CoreError::VaultLocked);
                Some(bytes)
            }
            None => None,
        };
        let identity: Option<(String, Vec<u8>)> = db
            .query_row(
                "SELECT u.value, k.value FROM meta u, meta k
                 WHERE u.key = 'user_id' AND k.key = 'keypair'",
                [],
                |row| {
                    let user: Vec<u8> = row.get(0)?;
                    Ok((String::from_utf8_lossy(&user).into_owned(), row.get(1)?))
                },
            )
            .optional()?;

        let (device_key, user_id, keypair) = match identity {
            Some((user_id, sealed)) => {
                let device_key = Zeroizing::new(stored_key.ok_or(CoreError::VaultLocked)??);
                let user_id = parse_id(&user_id)?;
                let keypair = UserKeypair::open(&device_key, user_id.as_bytes(), &sealed)
                    .map_err(|_| CoreError::VaultLocked)?;
                (device_key, user_id, keypair)
            }
            None => {
                let device_key = match stored_key {
                    Some(Ok(key)) => Zeroizing::new(key),
                    _ => {
                        let key = Zeroizing::new(sshpro_crypto::random_key()?);
                        secrets.set(Secret::DeviceKey, &STANDARD_NO_PAD.encode(key.as_ref()))?;
                        key
                    }
                };
                let tx = db.unchecked_transaction()?;
                let (user_id, keypair) = new_identity(&tx, &device_key)?;
                tx.commit()?;
                (device_key, user_id, keypair)
            }
        };

        let mut inner = Self {
            db,
            device_key,
            user_id,
            keypair,
            account: None,
            teams: Vec::new(),
            cache: Cache::default(),
        };
        inner.account = inner
            .meta("account")?
            .and_then(|v| serde_json::from_slice(&v).ok());
        inner.reload()?;
        Ok(inner)
    }

    /// Runs `f` inside one database transaction.
    fn transact<T>(&mut self, f: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        self.db.execute_batch("BEGIN IMMEDIATE")?;
        match f(self) {
            Ok(value) => {
                self.db.execute_batch("COMMIT")?;
                Ok(value)
            }
            Err(e) => {
                let _ = self.db.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    fn meta(&self, key: &str) -> Result<Option<Vec<u8>>> {
        Ok(self
            .db
            .query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| {
                r.get(0)
            })
            .optional()?)
    }

    fn set_meta(&self, key: &str, value: &[u8]) -> Result<()> {
        self.db.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES (?1, ?2)",
            params![key, value],
        )?;
        Ok(())
    }

    fn set_flag(&self, id: Uuid, saved: bool) -> Result<()> {
        self.db.execute(
            "INSERT OR REPLACE INTO flags (id, saved) VALUES (?1, ?2)",
            params![id.to_string(), saved],
        )?;
        Ok(())
    }

    fn team(&self, id: Uuid) -> Result<&TeamState> {
        self.teams
            .iter()
            .find(|t| t.id == id)
            .ok_or(CoreError::NotFound("team"))
    }

    fn team_list(&self) -> Vec<Team> {
        self.teams
            .iter()
            .map(|t| Team {
                id: t.id,
                name: t.name.clone(),
                personal: t.personal,
                role: t.role,
            })
            .collect()
    }

    fn host(&self, id: Uuid) -> Result<Host> {
        self.cache
            .hosts
            .iter()
            .find(|h| h.id == id)
            .cloned()
            .ok_or(CoreError::NotFound("host"))
    }

    fn category(&self, id: Uuid) -> Result<Category> {
        self.cache
            .categories
            .iter()
            .find(|c| c.id == id)
            .cloned()
            .ok_or(CoreError::NotFound("categoría"))
    }

    fn key(&self, id: Uuid) -> Result<SshKey> {
        self.cache
            .keys
            .iter()
            .find(|k| k.id == id)
            .cloned()
            .ok_or(CoreError::NotFound("clave"))
    }

    fn key_by_fingerprint(&self, team_id: Uuid, fingerprint: Option<&str>) -> Option<SshKey> {
        let fingerprint = fingerprint?;
        self.cache
            .keys
            .iter()
            .find(|k| k.team_id == team_id && k.fingerprint.as_deref() == Some(fingerprint))
            .cloned()
    }

    /// The stored form of a key, with its private half.
    fn key_body(&self, key: &SshKey) -> Result<Body> {
        let material = self
            .cache
            .materials
            .get(&key.id)
            .ok_or(CoreError::NotFound("clave"))?;
        Ok(Body::Key {
            name: key.name.clone(),
            key_type: key.key_type.clone(),
            fingerprint: key.fingerprint.clone(),
            public_key: key.public_key.clone(),
            encrypted: key.encrypted,
            material: material.as_str().to_string(),
            passphrase: self
                .cache
                .passphrases
                .get(&key.id)
                .map(|p| p.as_str().to_string()),
        })
    }

    /// Fails unless the user may write to the team.
    fn writable(&self, team_id: Uuid) -> Result<()> {
        match self.team(team_id)?.role {
            Role::Readonly => Err(CoreError::ReadOnly),
            _ => Ok(()),
        }
    }

    /// The team an item being saved belongs to: its current one when editing
    /// (items do not change team), the requested one or the personal team
    /// when creating.
    fn item_team(&self, existing: Option<Uuid>, requested: Option<Uuid>) -> Result<Uuid> {
        let team_id = match (existing, requested) {
            (Some(current), Some(wanted)) if current != wanted => {
                return Err(CoreError::Invalid(
                    tr(
                        "Un elemento no se puede mover a otro team",
                        "An item cannot be moved to another team",
                    )
                    .into(),
                ))
            }
            (Some(current), _) => current,
            (None, Some(wanted)) => wanted,
            (None, None) => self
                .teams
                .iter()
                .find(|t| t.personal)
                .map(|t| t.id)
                .ok_or(CoreError::NotFound("team personal"))?,
        };
        self.writable(team_id)?;
        Ok(team_id)
    }

    /// Encrypts and stores an item as a pending local change.
    fn put(&self, team_id: Uuid, id: Uuid, body: &Body) -> Result<()> {
        let plain = Zeroizing::new(serde_json::to_vec(body)?);
        self.put_plain(team_id, id, &plain)
    }

    fn put_plain(&self, team_id: Uuid, id: Uuid, plain: &[u8]) -> Result<()> {
        let team = self.team(team_id)?;
        if team.role == Role::Readonly {
            return Err(CoreError::ReadOnly);
        }
        let key = team.key.as_ref().ok_or_else(no_team_key)?;
        let blob = key.encrypt_item(team_id.as_bytes(), id.as_bytes(), plain)?;
        self.db.execute(
            "INSERT INTO items (id, team_id, rev, blob, deleted, dirty, change_id)
             VALUES (?1, ?2, 0, ?3, 0, 1, ?4)
             ON CONFLICT(id) DO UPDATE SET
                blob = excluded.blob, deleted = 0, dirty = 1, change_id = excluded.change_id",
            params![
                id.to_string(),
                team_id.to_string(),
                blob,
                Uuid::now_v7().to_string()
            ],
        )?;
        Ok(())
    }

    /// Deletes an item: a tombstone to upload, or nothing at all if it never
    /// left this device.
    fn remove(&self, id: Uuid) -> Result<()> {
        if self.account.is_none() {
            self.db.execute(
                "DELETE FROM items WHERE id = ?1 AND rev = 0",
                params![id.to_string()],
            )?;
        }
        self.db.execute(
            "UPDATE items SET blob = x'', deleted = 1, dirty = 1, change_id = ?2 WHERE id = ?1",
            params![id.to_string(), Uuid::now_v7().to_string()],
        )?;
        Ok(())
    }

    fn upsert_team(&self, m: &remote::Membership) -> Result<()> {
        let role = Role::parse(&m.role).unwrap_or(Role::Readonly);
        self.db.execute(
            "INSERT INTO teams (id, personal, role, key_version, wrapped_key, cursor)
             VALUES (?1, ?2, ?3, ?4, ?5, 0)
             ON CONFLICT(id) DO UPDATE SET
                personal = excluded.personal, role = excluded.role,
                key_version = excluded.key_version, wrapped_key = excluded.wrapped_key",
            params![
                m.team_id.to_string(),
                m.personal,
                role.as_str(),
                m.key_version,
                m.wrapped_key
            ],
        )?;
        Ok(())
    }

    /// Brings the local teams in line with the server's membership list.
    fn sync_memberships(&mut self, memberships: &[remote::Membership]) -> Result<bool> {
        self.transact(|inner| inner.sync_memberships_tx(memberships))
    }

    fn sync_memberships_tx(&mut self, memberships: &[remote::Membership]) -> Result<bool> {
        let mut changed = false;
        let tx = &self.db;

        let gone: Vec<Uuid> = self
            .teams
            .iter()
            .map(|t| t.id)
            .filter(|id| !memberships.iter().any(|m| m.team_id == *id))
            .collect();
        for id in gone {
            let id = id.to_string();
            tx.execute("DELETE FROM items WHERE team_id = ?1", params![id])?;
            tx.execute("DELETE FROM conflicts WHERE team_id = ?1", params![id])?;
            tx.execute("DELETE FROM teams WHERE id = ?1", params![id])?;
            changed = true;
        }

        // Pending changes encrypted with a key that has since been rotated
        // must be re-encrypted, so read them before the key is replaced.
        let mut reencrypt: Vec<(Uuid, Uuid, Zeroizing<Vec<u8>>)> = Vec::new();
        for m in memberships {
            let role = Role::parse(&m.role).unwrap_or(Role::Readonly);
            match self.teams.iter().find(|t| t.id == m.team_id) {
                Some(t)
                    if t.key_version == m.key_version
                        && t.role == role
                        && t.wrapped == m.wrapped_key =>
                {
                    continue
                }
                Some(t) if t.key_version != m.key_version => {
                    if let Some(key) = &t.key {
                        let mut stmt = tx.prepare(
                            "SELECT id, blob FROM items
                             WHERE team_id = ?1 AND dirty = 1 AND deleted = 0",
                        )?;
                        let rows = stmt.query_map(params![t.id.to_string()], |row| {
                            Ok((row.get::<_, String>(0)?, row.get::<_, Vec<u8>>(1)?))
                        })?;
                        for row in rows {
                            let (id, blob) = row?;
                            let id = parse_id(&id)?;
                            if let Ok(plain) =
                                key.decrypt_item(t.id.as_bytes(), id.as_bytes(), &blob)
                            {
                                reencrypt.push((t.id, id, plain));
                            }
                        }
                    }
                }
                _ => {}
            }
            self.upsert_team(m)?;
            changed = true;
        }

        if changed {
            self.load_teams()?;
            for (team_id, id, plain) in reencrypt {
                // The role may have dropped to read-only: then the change is
                // lost to a conflict on the next push, which is the truth.
                let _ = self.put_plain(team_id, id, &plain);
            }
        }
        Ok(changed)
    }

    /// Every live item of the vault, decrypted (to carry it to an account).
    fn decrypted_items(&self) -> Result<Vec<(Uuid, Zeroizing<Vec<u8>>)>> {
        let mut stmt = self
            .db
            .prepare("SELECT id, team_id, blob FROM items WHERE deleted = 0")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Vec<u8>>(2)?,
            ))
        })?;
        let mut items = Vec::new();
        for row in rows {
            let (id, team_id, blob) = row?;
            let (id, team_id) = (parse_id(&id)?, parse_id(&team_id)?);
            let Some(key) = self.team(team_id).ok().and_then(|t| t.key.as_ref()) else {
                continue;
            };
            if let Ok(plain) = key.decrypt_item(team_id.as_bytes(), id.as_bytes(), &blob) {
                items.push((id, plain));
            }
        }
        Ok(items)
    }

    fn load_teams(&mut self) -> Result<()> {
        let mut stmt = self
            .db
            .prepare("SELECT id, personal, role, key_version, wrapped_key FROM teams")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, bool>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, u32>(3)?,
                row.get::<_, Vec<u8>>(4)?,
            ))
        })?;
        let mut teams = Vec::new();
        for row in rows {
            let (id, personal, role, key_version, wrapped) = row?;
            let id = parse_id(&id)?;
            teams.push(TeamState {
                id,
                personal,
                role: Role::parse(&role).unwrap_or(Role::Readonly),
                key_version,
                key: TeamKey::unwrap(&self.keypair, id.as_bytes(), key_version, &wrapped).ok(),
                wrapped,
                name: if personal {
                    PERSONAL_NAME
                } else {
                    UNNAMED_TEAM
                }
                .to_string(),
            });
        }
        drop(stmt);
        self.teams = teams;
        Ok(())
    }

    /// Rebuilds the decrypted cache from the database.
    fn reload(&mut self) -> Result<()> {
        self.load_teams()?;

        let flags: HashSet<Uuid> = {
            let mut stmt = self.db.prepare("SELECT id FROM flags WHERE saved = 1")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.flatten().filter_map(|t| t.parse().ok()).collect()
        };

        let last_used: HashMap<Uuid, u64> = {
            let mut stmt = self.db.prepare("SELECT id, at FROM last_used")?;
            let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get(1)?)))?;
            rows.flatten()
                .filter_map(|(id, at): (String, i64)| Some((id.parse().ok()?, at.max(0) as u64)))
                .collect()
        };

        let mut cache = Cache::default();
        let mut names: HashMap<Uuid, String> = HashMap::new();
        {
            let mut stmt = self
                .db
                .prepare("SELECT id, team_id, blob FROM items WHERE deleted = 0 ORDER BY id")?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let (Ok(id), Ok(team_id)) = (
                    parse_id(&row.get::<_, String>(0)?),
                    parse_id(&row.get::<_, String>(1)?),
                ) else {
                    continue;
                };
                let blob: Vec<u8> = row.get(2)?;
                let Some(key) = self.team(team_id).ok().and_then(|t| t.key.as_ref()) else {
                    continue;
                };
                // Items this build cannot read (older key version until the
                // next pull, or a newer app's item type) are simply not shown.
                let Ok(plain) = key.decrypt_item(team_id.as_bytes(), id.as_bytes(), &blob) else {
                    continue;
                };
                let Ok(body) = serde_json::from_slice::<Body>(&plain) else {
                    continue;
                };
                match body {
                    Body::Host {
                        name,
                        category_id,
                        endpoints,
                        username,
                        auth,
                        tags,
                        notes,
                    } => cache.hosts.push(Host {
                        id,
                        team_id,
                        name,
                        category_id,
                        endpoints,
                        username,
                        auth,
                        tags,
                        notes,
                        password_saved: flags.contains(&id),
                        last_connected: last_used.get(&id).copied(),
                    }),
                    Body::Category { name, parent_id } => cache.categories.push(Category {
                        id,
                        team_id,
                        name,
                        parent_id,
                    }),
                    Body::Key {
                        name,
                        key_type,
                        fingerprint,
                        public_key,
                        encrypted,
                        material,
                        passphrase,
                    } => {
                        cache.materials.insert(id, Zeroizing::new(material));
                        let passphrase_shared = passphrase.is_some();
                        if let Some(passphrase) = passphrase {
                            cache.passphrases.insert(id, Zeroizing::new(passphrase));
                        }
                        cache.keys.push(SshKey {
                            id,
                            team_id,
                            name,
                            key_type,
                            fingerprint,
                            public_key,
                            encrypted,
                            passphrase_saved: flags.contains(&id),
                            passphrase_shared,
                        });
                    }
                    Body::TeamMeta { name } => {
                        names.insert(team_id, name);
                    }
                }
            }
        }

        // References to things deleted on another device.
        let category_ids: HashSet<Uuid> = cache.categories.iter().map(|c| c.id).collect();
        for h in &mut cache.hosts {
            if h.category_id.is_some_and(|c| !category_ids.contains(&c)) {
                h.category_id = None;
            }
        }
        for c in &mut cache.categories {
            if c.parent_id.is_some_and(|p| !category_ids.contains(&p)) {
                c.parent_id = None;
            }
        }

        for team in &mut self.teams {
            if let (false, Some(name)) = (team.personal, names.remove(&team.id)) {
                team.name = name;
            }
        }
        self.teams.sort_by(|a, b| {
            (!a.personal, a.name.to_lowercase()).cmp(&(!b.personal, b.name.to_lowercase()))
        });
        self.cache = cache;
        Ok(())
    }
}

/// Creates a key pair and its personal team inside `db`.
fn new_identity(db: &Connection, device_key: &[u8; 32]) -> Result<(Uuid, UserKeypair)> {
    let user_id = Uuid::now_v7();
    let keypair = UserKeypair::generate()?;
    let team_id = Uuid::now_v7();
    let wrapped = TeamKey::generate(1)?.wrap_for(team_id.as_bytes(), &keypair.public_key())?;
    db.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('user_id', ?1), ('keypair', ?2)",
        params![
            user_id.to_string().as_bytes(),
            keypair.seal(device_key, user_id.as_bytes())?
        ],
    )?;
    db.execute(
        "INSERT INTO teams (id, personal, role, key_version, wrapped_key, cursor)
         VALUES (?1, 1, 'admin', 1, ?2, 0)",
        params![team_id.to_string(), wrapped],
    )?;
    Ok((user_id, keypair))
}

/// Folds the server's version of an item into the local database.
///
/// `forced` is set for the answer to a rejected push, where the server's
/// version always differs from ours. Returns whether local data changed.
fn merge_remote(
    db: &Connection,
    team_id: Uuid,
    server: &remote::Item,
    forced: bool,
) -> Result<bool> {
    let id = server.id.to_string();
    let local: Option<(i64, Vec<u8>, bool, bool)> = db
        .query_row(
            "SELECT rev, blob, deleted, dirty FROM items WHERE id = ?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;

    let adopt = |db: &Connection| -> Result<bool> {
        db.execute(
            "INSERT INTO items (id, team_id, rev, blob, deleted, dirty, change_id)
             VALUES (?1, ?2, ?3, ?4, ?5, 0, NULL)
             ON CONFLICT(id) DO UPDATE SET
                team_id = excluded.team_id, rev = excluded.rev, blob = excluded.blob,
                deleted = excluded.deleted, dirty = 0, change_id = NULL",
            params![
                id,
                team_id.to_string(),
                server.rev,
                server.blob,
                server.deleted
            ],
        )?;
        Ok(true)
    };

    let Some((rev, blob, deleted, dirty)) = local else {
        return adopt(db);
    };
    if server.rev <= rev && !forced {
        return Ok(false);
    }
    if !dirty {
        return adopt(db);
    }
    if blob == server.blob && deleted == server.deleted {
        // Our own change: it was applied but the answer never arrived.
        db.execute(
            "UPDATE items SET rev = ?1, dirty = 0 WHERE id = ?2",
            params![server.rev, id],
        )?;
        return Ok(false);
    }
    if deleted {
        // We deleted it, someone else edited it: the edit wins.
        return adopt(db);
    }
    if server.deleted {
        // We edited it, someone else deleted it: our edit wins and is
        // uploaded again on top of the deletion.
        db.execute(
            "UPDATE items SET rev = ?1 WHERE id = ?2",
            params![server.rev, id],
        )?;
        return Ok(false);
    }
    save_conflict(db, team_id, server.id)?;
    adopt(db)
}

/// Keeps the local version of an item that lost a conflict.
fn save_conflict(db: &Connection, team_id: Uuid, id: Uuid) -> Result<()> {
    db.execute(
        "INSERT INTO conflicts (item_id, team_id, blob, deleted, at)
         SELECT id, ?2, blob, deleted, ?3 FROM items WHERE id = ?1",
        params![id.to_string(), team_id.to_string(), now_secs() as i64],
    )?;
    Ok(())
}

fn no_team_key() -> CoreError {
    CoreError::Crypto(
        tr(
            "no se pudo abrir la clave del team",
            "could not open the team key",
        )
        .into(),
    )
}

fn host_body(host: &Host) -> Body {
    Body::Host {
        name: host.name.clone(),
        category_id: host.category_id,
        endpoints: host.endpoints.clone(),
        username: host.username.clone(),
        auth: host.auth.clone(),
        tags: host.tags.clone(),
        notes: host.notes.clone(),
    }
}

/// Gives a copied host its own endpoint ids.
fn fresh_endpoints(mut body: Body) -> Body {
    if let Body::Host { endpoints, .. } = &mut body {
        for endpoint in endpoints {
            endpoint.id = Uuid::now_v7();
        }
    }
    body
}

fn parse_id(text: &str) -> Result<Uuid> {
    text.parse().map_err(|_| {
        CoreError::Storage(
            tr(
                "identificador dañado en la bóveda local",
                "damaged identifier in the local vault",
            )
            .into(),
        )
    })
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{AuthMethod, EndpointInput};
    use crate::secrets::MemoryStore;
    use crate::transfer;

    /// A throwaway private key, generated on the spot.
    fn test_key() -> String {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("id");
        let status = std::process::Command::new("ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", "", "-f"])
            .arg(&path)
            .status()
            .unwrap();
        assert!(status.success());
        fs::read_to_string(path).unwrap()
    }

    fn open(dir: &Path) -> Store {
        Store::open(dir, Arc::new(MemoryStore::default())).unwrap()
    }

    fn open_with(dir: &Path, secrets: &Arc<MemoryStore>) -> Store {
        Store::open(dir, secrets.clone()).unwrap()
    }

    fn server_item(id: Uuid, rev: i64, blob: &[u8]) -> remote::Item {
        remote::Item {
            id,
            rev,
            deleted: blob.is_empty(),
            blob: blob.to_vec(),
        }
    }

    fn row(store: &Store, id: Uuid) -> (i64, Vec<u8>, bool, bool) {
        store
            .lock()
            .db
            .query_row(
                "SELECT rev, blob, deleted, dirty FROM items WHERE id = ?1",
                params![id.to_string()],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap()
    }

    fn host_input(name: &str) -> HostInput {
        HostInput {
            id: None,
            team_id: None,
            name: name.into(),
            category_id: None,
            endpoints: vec![
                EndpointInput {
                    id: None,
                    label: "VPN1".into(),
                    address: "10.0.0.5".into(),
                    port: 22,
                },
                EndpointInput {
                    id: None,
                    label: "Pública".into(),
                    address: "example.com".into(),
                    port: 2222,
                },
            ],
            username: "root".into(),
            auth: AuthMethod::Password,
            tags: vec![" prod ".into(), "".into()],
            notes: String::new(),
        }
    }

    #[test]
    fn hosts_survive_reopen_and_keep_endpoint_order() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = Arc::new(MemoryStore::default());
        let store = open_with(dir.path(), &secrets);
        let saved = store.save_host(host_input("  web-1 ")).unwrap();
        assert_eq!(saved.name, "web-1");
        assert_eq!(saved.tags, vec!["prod"]);

        drop(store);
        let reopened = open_with(dir.path(), &secrets);
        let hosts = reopened.vault().hosts;
        assert_eq!(hosts, vec![saved]);
        assert_eq!(hosts[0].endpoints[0].label, "VPN1");
        assert_eq!(hosts[0].endpoints[1].port, 2222);
    }

    #[test]
    fn update_keeps_id_and_password_flag() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());
        let saved = store.save_host(host_input("web-1")).unwrap();
        store.set_password_saved(saved.id, true).unwrap();

        let mut edit = host_input("web-renamed");
        edit.id = Some(saved.id);
        edit.endpoints[0].id = Some(saved.endpoints[0].id);
        let updated = store.save_host(edit).unwrap();

        assert_eq!(updated.id, saved.id);
        assert_eq!(updated.name, "web-renamed");
        assert!(updated.password_saved);
        assert_eq!(updated.endpoints[0].id, saved.endpoints[0].id);
        assert_eq!(store.vault().hosts.len(), 1);
    }

    #[test]
    fn rejects_invalid_hosts() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());

        let mut no_name = host_input("   ");
        no_name.username = "root".into();
        assert!(matches!(
            store.save_host(no_name),
            Err(CoreError::Invalid(_))
        ));

        let mut no_endpoints = host_input("a");
        no_endpoints.endpoints.clear();
        assert!(matches!(
            store.save_host(no_endpoints),
            Err(CoreError::Invalid(_))
        ));

        let mut bad_port = host_input("a");
        bad_port.endpoints[0].port = 0;
        assert!(matches!(
            store.save_host(bad_port),
            Err(CoreError::Invalid(_))
        ));

        let mut unknown_category = host_input("a");
        unknown_category.category_id = Some(Uuid::now_v7());
        assert!(matches!(
            store.save_host(unknown_category),
            Err(CoreError::NotFound(_))
        ));

        assert!(store.vault().hosts.is_empty());
    }

    #[test]
    fn deleting_a_category_moves_children_up() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());
        let cat = |name: &str, parent| CategoryInput {
            id: None,
            team_id: None,
            name: name.into(),
            parent_id: parent,
        };
        let top = store.save_category(cat("Clientes", None)).unwrap();
        let mid = store.save_category(cat("IVC", Some(top.id))).unwrap();
        let leaf = store.save_category(cat("Prod", Some(mid.id))).unwrap();

        let mut input = host_input("web-1");
        input.category_id = Some(mid.id);
        let host = store.save_host(input).unwrap();

        store.delete_category(mid.id).unwrap();

        let vault = store.vault();
        assert_eq!(vault.categories.len(), 2);
        let leaf_now = vault.categories.iter().find(|c| c.id == leaf.id).unwrap();
        assert_eq!(leaf_now.parent_id, Some(top.id));
        assert_eq!(store.host(host.id).unwrap().category_id, Some(top.id));
    }

    #[test]
    fn category_cannot_become_its_own_descendant() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());
        let a = store
            .save_category(CategoryInput {
                id: None,
                team_id: None,
                name: "A".into(),
                parent_id: None,
            })
            .unwrap();
        let b = store
            .save_category(CategoryInput {
                id: None,
                team_id: None,
                name: "B".into(),
                parent_id: Some(a.id),
            })
            .unwrap();

        let result = store.save_category(CategoryInput {
            id: Some(a.id),
            team_id: None,
            name: "A".into(),
            parent_id: Some(b.id),
        });
        assert!(matches!(result, Err(CoreError::Invalid(_))));
    }

    #[test]
    fn trusting_a_host_replaces_the_previous_key() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());
        let known = |fp: &str| KnownHost {
            address: "10.0.0.5".into(),
            port: 22,
            key_type: "ssh-ed25519".into(),
            fingerprint: fp.into(),
        };
        store.trust_host(known("SHA256:old")).unwrap();
        store.trust_host(known("SHA256:new")).unwrap();

        assert_eq!(
            store.known_host("10.0.0.5", 22).unwrap().fingerprint,
            "SHA256:new"
        );
        assert!(store.known_host("10.0.0.5", 2222).is_none());
    }

    #[test]
    fn nothing_readable_is_written_to_disk() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());
        let mut input = host_input("servidor-secreto");
        input.notes = "nota-muy-privada".into();
        store.save_host(input).unwrap();
        let test_key = test_key();
        store.import_key(None, "mi clave", &test_key).unwrap();
        store
            .lock()
            .db
            .pragma_update(None, "wal_checkpoint", "TRUNCATE")
            .ok();
        drop(store);

        let key_body = test_key.lines().nth(1).unwrap();
        for entry in fs::read_dir(dir.path()).unwrap() {
            let bytes = fs::read(entry.unwrap().path()).unwrap();
            let text = String::from_utf8_lossy(&bytes);
            for secret in ["servidor-secreto", "nota-muy-privada", "10.0.0.5", key_body] {
                assert!(!text.contains(secret), "{secret} está en claro en disco");
            }
        }
    }

    #[test]
    fn a_vault_without_its_device_key_is_set_aside() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());
        store.save_host(host_input("web-1")).unwrap();
        drop(store);

        // A different keychain: the device key is gone.
        let fresh = open(dir.path());
        assert!(fresh.vault().hosts.is_empty());
        let kept = fs::read_dir(dir.path())
            .unwrap()
            .filter(|e| {
                e.as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .contains(".locked-")
            })
            .count();
        assert!(kept >= 1);
    }

    #[test]
    fn legacy_json_vault_is_migrated_and_removed() {
        let dir = tempfile::tempdir().unwrap();
        let test_key = test_key();
        let key_id = Uuid::now_v7();
        let host_id = Uuid::now_v7();
        let cat_id = Uuid::now_v7();
        let legacy = serde_json::json!({
            "version": 1,
            "categories": [{ "id": cat_id, "name": "Clientes", "parent_id": null }],
            "hosts": [{
                "id": host_id, "name": "web-1", "category_id": cat_id,
                "endpoints": [{ "id": Uuid::now_v7(), "label": "VPN", "address": "10.0.0.5", "port": 22 }],
                "username": "root", "auth": { "type": "key", "key_id": key_id },
                "tags": [], "notes": "", "password_saved": true
            }],
            "known_hosts": [{ "address": "10.0.0.5", "port": 22, "key_type": "ssh-ed25519", "fingerprint": "SHA256:x" }],
            "keys": [{ "id": key_id, "name": "equipo", "key_type": "ssh-ed25519",
                       "fingerprint": "SHA256:y", "encrypted": false, "passphrase_saved": false }]
        });
        fs::write(dir.path().join(LEGACY_FILE), legacy.to_string()).unwrap();
        fs::create_dir_all(dir.path().join(LEGACY_KEYS_DIR)).unwrap();
        fs::write(
            dir.path()
                .join(LEGACY_KEYS_DIR)
                .join(format!("{key_id}.key")),
            &test_key,
        )
        .unwrap();

        let store = open(dir.path());
        let vault = store.vault();
        let personal = vault.teams[0].id;
        assert!(vault.teams[0].personal);
        assert_eq!(vault.hosts.len(), 1);
        assert_eq!(vault.hosts[0].id, host_id);
        assert_eq!(vault.hosts[0].team_id, personal);
        assert_eq!(vault.hosts[0].category_id, Some(cat_id));
        assert!(vault.hosts[0].password_saved);
        assert_eq!(vault.keys[0].team_id, personal);
        assert_eq!(store.key_material(key_id).unwrap().as_str(), test_key);
        assert!(store.known_host("10.0.0.5", 22).is_some());
        assert!(!dir.path().join(LEGACY_FILE).exists());
        assert!(!dir.path().join(LEGACY_KEYS_DIR).exists());
    }

    #[test]
    fn local_mode_deletes_leave_no_tombstones() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());
        let host = store.save_host(host_input("web-1")).unwrap();
        store.delete_host(host.id).unwrap();
        let rows: i64 = store
            .lock()
            .db
            .query_row("SELECT COUNT(*) FROM items", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 0);
    }

    #[test]
    fn remote_changes_merge_by_the_rules_of_the_sync_spec() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());
        let team = store.vault().teams[0].id;
        let other = |name: &str, id: Uuid| -> Vec<u8> {
            // What another device would have uploaded for this item.
            let inner = store.lock();
            let key = inner.team(team).unwrap().key.as_ref().unwrap();
            let body = serde_json::to_vec(&Body::Category {
                name: name.into(),
                parent_id: None,
            })
            .unwrap();
            key.encrypt_item(team.as_bytes(), id.as_bytes(), &body)
                .unwrap()
        };
        let cat = |name: &str| CategoryInput {
            id: None,
            team_id: None,
            name: name.into(),
            parent_id: None,
        };

        // New remote item is adopted.
        let remote_id = Uuid::now_v7();
        let blob = other("Remota", remote_id);
        assert!(store
            .apply_pull(team, &[server_item(remote_id, 1, &blob)], 1)
            .unwrap());
        assert_eq!(store.vault().categories[0].name, "Remota");
        assert_eq!(store.sync_teams().unwrap()[0].1, 1);

        // Both edited: the server wins and ours is kept as a conflict.
        let mine = store.save_category(cat("Mía")).unwrap();
        let blob = other("De otro", mine.id);
        store
            .apply_pull(team, &[server_item(mine.id, 1, &blob)], 2)
            .unwrap();
        let names: Vec<String> = store
            .vault()
            .categories
            .into_iter()
            .map(|c| c.name)
            .collect();
        assert!(names.contains(&"De otro".to_string()) && !names.contains(&"Mía".to_string()));
        assert_eq!(store.conflict_count(), 1);
        assert_eq!(store.pending_count(), 0);

        // Our own upload echoed back (lost answer): just marked as synced.
        let echoed = store.save_category(cat("Eco")).unwrap();
        let (_, blob, _, _) = row(&store, echoed.id);
        store
            .apply_pull(team, &[server_item(echoed.id, 1, &blob)], 3)
            .unwrap();
        assert_eq!(row(&store, echoed.id).0, 1);
        assert!(!row(&store, echoed.id).3);
        assert_eq!(store.conflict_count(), 1);

        // We edited, the other side deleted: our edit survives, to be re-sent.
        store
            .save_category(CategoryInput {
                id: Some(echoed.id),
                team_id: None,
                name: "Eco editado".into(),
                parent_id: None,
            })
            .unwrap();
        store
            .apply_pull(team, &[server_item(echoed.id, 2, &[])], 4)
            .unwrap();
        let (rev, _, deleted, dirty) = row(&store, echoed.id);
        assert_eq!((rev, deleted, dirty), (2, false, true));

        // An older or equal revision never overwrites.
        let blob = other("Vieja", remote_id);
        assert!(!store
            .apply_pull(team, &[server_item(remote_id, 1, &blob)], 5)
            .unwrap());
    }

    #[test]
    fn pushes_report_applied_and_survive_edits_made_meanwhile() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());
        let team = store.vault().teams[0].id;
        let host = store.save_host(host_input("web-1")).unwrap();

        let sent = store.dirty_changes(team, 100, 1 << 20).unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!((sent[0].base_rev, sent[0].key_version), (0, 1));

        // Edited again while the request was in flight.
        let mut edit = host_input("web-2");
        edit.id = Some(host.id);
        store.save_host(edit).unwrap();

        let result = remote::ChangeResult {
            change_id: sent[0].change_id,
            status: "applied".into(),
            item: Some(server_item(host.id, 1, &sent[0].blob)),
        };
        store.apply_push(team, &sent, &[result]).unwrap();
        let (rev, _, _, dirty) = row(&store, host.id);
        assert_eq!((rev, dirty), (1, true));

        let again = store.dirty_changes(team, 100, 1 << 20).unwrap();
        assert_eq!(again[0].base_rev, 1);
        assert_ne!(again[0].change_id, sent[0].change_id);
    }

    fn shared_team(store: &Store) -> Uuid {
        let (id, wrapped_key) = store.new_team_material().unwrap();
        store
            .add_team(&remote::Membership {
                team_id: id,
                personal: false,
                role: "admin".into(),
                key_version: 1,
                wrapped_key,
            })
            .unwrap();
        id
    }

    fn category(store: &Store, name: &str, parent_id: Option<Uuid>) -> Uuid {
        let input = CategoryInput {
            id: None,
            team_id: None,
            name: name.into(),
            parent_id,
        };
        store.save_category(input).unwrap().id
    }

    #[test]
    fn a_passphrase_can_be_kept_with_its_key() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());

        // Generated with the passphrase kept: nobody is asked for it.
        let kept = store
            .generate_key(
                None,
                "compartida",
                keys::KeyAlgorithm::Ed25519,
                Some("zanahoria-42"),
                true,
            )
            .unwrap();
        assert!(kept.encrypted && kept.passphrase_shared);
        assert_eq!(
            store.key_passphrase(kept.id).unwrap().as_str(),
            "zanahoria-42"
        );

        // It is checked against the key, and only makes sense with one.
        let plain = store.add_key(None, "abierta", &test_key(), None).unwrap();
        assert!(store
            .set_key_passphrase(plain.id, Some("zanahoria-42"))
            .is_err());
        assert!(store.set_key_passphrase(kept.id, Some("otra")).is_err());
        assert_eq!(
            store.key_passphrase(kept.id).unwrap().as_str(),
            "zanahoria-42"
        );

        // Other changes to the key keep it.
        let renamed = store.rename_key(kept.id, "renombrada").unwrap();
        assert!(renamed.passphrase_shared);
        assert_eq!(
            store.key_passphrase(kept.id).unwrap().as_str(),
            "zanahoria-42"
        );

        // The key details the UI gets never carry it.
        let json = serde_json::to_string(&store.vault()).unwrap();
        assert!(!json.contains("zanahoria-42"));

        let key = store.set_key_passphrase(kept.id, None).unwrap();
        assert!(key.encrypted && !key.passphrase_shared);
        assert!(store.key_passphrase(kept.id).is_none());
    }

    #[test]
    fn pasted_and_generated_keys_and_deleting_one_in_use() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());

        let pasted = store.add_key(None, "pegada", &test_key(), None).unwrap();
        let line = pasted.public_key.clone().unwrap();
        assert!(line.starts_with("ssh-ed25519 "));

        let generated = store
            .generate_key(
                None,
                "nueva",
                keys::KeyAlgorithm::EcdsaP256,
                Some("frase"),
                false,
            )
            .unwrap();
        assert!(generated.encrypted);
        assert!(!generated.passphrase_shared);
        assert!(store.key_passphrase(generated.id).is_none());
        assert_eq!(generated.key_type.as_deref(), Some("ecdsa-sha2-nistp256"));
        assert!(generated.public_key.unwrap().ends_with(" nueva"));
        // The public key of one key cannot be attached to another.
        assert!(store.set_key_public(generated.id, &line).is_err());
        assert_eq!(
            store.set_key_public(pasted.id, &line).unwrap().fingerprint,
            pasted.fingerprint
        );

        let mut input = host_input("con clave");
        input.auth = AuthMethod::Key { key_id: pasted.id };
        let host = store.save_host(input).unwrap();
        let other = store.save_host(host_input("sin clave")).unwrap();

        store.delete_key(pasted.id).unwrap();
        assert!(store.key(pasted.id).is_err());
        assert_eq!(store.host(host.id).unwrap().auth, AuthMethod::Password);
        assert_eq!(store.host(other.id).unwrap().auth, AuthMethod::Password);
        assert_eq!(store.vault().keys.len(), 1);
    }

    #[test]
    fn hosts_are_moved_duplicated_published_and_remember_their_last_use() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());
        let team = shared_team(&store);
        let folder = category(&store, "Clientes", None);
        let key = store.add_key(None, "clave", &test_key(), None).unwrap();

        let mut input = host_input("web");
        input.auth = AuthMethod::Key { key_id: key.id };
        let host = store.save_host(input).unwrap();
        assert_eq!(host.last_connected, None);

        let moved = store.set_host_category(host.id, Some(folder)).unwrap();
        assert_eq!(moved.category_id, Some(folder));
        assert!(store
            .set_host_category(host.id, Some(Uuid::now_v7()))
            .is_err());

        let copy = store.duplicate_host(host.id, " web (copia) ").unwrap();
        assert_eq!(copy.name, "web (copia)");
        assert_eq!(
            (copy.team_id, copy.category_id),
            (host.team_id, Some(folder))
        );
        assert_eq!(copy.auth, moved.auth);
        assert_eq!(copy.endpoints.len(), 2);
        assert!(copy
            .endpoints
            .iter()
            .all(|e| !moved.endpoints.iter().any(|o| o.id == e.id)));

        // Publishing copies the key once, however many hosts use it.
        let first = store.publish_host(host.id, team).unwrap();
        let second = store.publish_host(copy.id, team).unwrap();
        assert_eq!((first.team_id, first.category_id), (team, None));
        let AuthMethod::Key { key_id } = first.auth.clone() else {
            panic!("the published host lost its key");
        };
        assert_ne!(key_id, key.id);
        assert_eq!(second.auth, first.auth);
        let published = store.key(key_id).unwrap();
        assert_eq!(
            (published.team_id, &published.fingerprint),
            (team, &key.fingerprint)
        );
        assert_eq!(
            store.key_material(key_id).unwrap(),
            store.key_material(key.id).unwrap()
        );
        assert_eq!(store.vault().keys.len(), 2);
        assert!(store.publish_host(first.id, team).is_err());
        assert_eq!(store.host(host.id).unwrap(), moved);
    }

    #[test]
    fn last_use_survives_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = Arc::new(MemoryStore::default());
        let store = open_with(dir.path(), &secrets);
        let host = store.save_host(host_input("web")).unwrap();
        store.touch_host(host.id).unwrap();
        let at = store.host(host.id).unwrap().last_connected.unwrap();
        assert!(at > 1_700_000_000);
        drop(store);
        let store = open_with(dir.path(), &secrets);
        assert_eq!(store.host(host.id).unwrap().last_connected, Some(at));
        store.delete_host(host.id).unwrap();
        let rows: i64 = store
            .lock()
            .db
            .query_row("SELECT COUNT(*) FROM last_used", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 0);
    }

    #[test]
    fn an_export_is_imported_into_another_vault() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());
        let team = shared_team(&store);
        let clients = category(&store, "Clientes", None);
        let acme = category(&store, "Acme", Some(clients));
        let key = store.add_key(None, "clave", &test_key(), None).unwrap();

        let mut input = host_input("web");
        input.category_id = Some(acme);
        input.auth = AuthMethod::Key { key_id: key.id };
        let web = store.save_host(input).unwrap();
        store.save_host(host_input("suelto")).unwrap();
        store.publish_host(web.id, team).unwrap();

        // One team: straight into the destination.
        let personal = store.vault().teams[0].id;
        let text = transfer::encode(
            &store.export_bundle(Some(personal)).unwrap(),
            "contraseña larga",
            1,
        )
        .unwrap();
        assert!(!text.contains("Acme") && !text.contains("PRIVATE KEY"));

        let other_dir = tempfile::tempdir().unwrap();
        let other = open(other_dir.path());
        let bundle = transfer::decode(&text, "contraseña larga").unwrap();
        let summary = other.import_bundle(None, bundle).unwrap();
        assert_eq!(
            summary,
            ImportSummary {
                categories: 2,
                hosts: 2,
                keys: 1
            }
        );
        let vault = other.vault();
        let new_acme = vault.categories.iter().find(|c| c.name == "Acme").unwrap();
        let new_clients = vault
            .categories
            .iter()
            .find(|c| c.name == "Clientes")
            .unwrap();
        assert_eq!(new_acme.parent_id, Some(new_clients.id));
        assert_ne!(new_acme.id, acme);
        let new_web = vault.hosts.iter().find(|h| h.name == "web").unwrap();
        assert_eq!(new_web.category_id, Some(new_acme.id));
        assert_eq!(new_web.endpoints.len(), 2);
        assert_eq!(new_web.tags, vec!["prod".to_string()]);
        let new_key = &vault.keys[0];
        assert_eq!(new_web.auth, AuthMethod::Key { key_id: new_key.id });
        assert_eq!(new_key.fingerprint, key.fingerprint);
        assert_eq!(
            other.key_material(new_key.id).unwrap(),
            store.key_material(key.id).unwrap()
        );

        // All teams: one category per team, and the key both teams share is
        // stored once (it is already there from the first import).
        let everything = store.export_bundle(None).unwrap();
        assert_eq!(everything.teams.len(), 2);
        let summary = other.import_bundle(None, everything).unwrap();
        assert_eq!(
            summary,
            ImportSummary {
                categories: 4,
                hosts: 3,
                keys: 0
            }
        );
        let vault = other.vault();
        assert_eq!(vault.keys.len(), 1);
        let group = vault
            .categories
            .iter()
            .find(|c| c.name == "Team sin nombre")
            .unwrap();
        assert_eq!(group.parent_id, None);
        assert!(vault
            .hosts
            .iter()
            .any(|h| h.category_id == Some(group.id) && h.name == "web"));
    }

    #[test]
    fn a_hostile_export_cannot_smuggle_bad_data_in() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());
        let ghost = Uuid::now_v7();
        let bundle = Bundle {
            teams: vec![BundleTeam {
                name: "x".into(),
                personal: true,
                categories: vec![BundleCategory {
                    id: ghost,
                    name: "bucle".into(),
                    parent_id: Some(ghost),
                }],
                hosts: vec![
                    BundleHost {
                        name: "sin endpoints".into(),
                        category_id: None,
                        endpoints: vec![],
                        username: "root".into(),
                        auth: AuthMethod::Password,
                        tags: vec![],
                        notes: String::new(),
                    },
                    BundleHost {
                        name: "clave fantasma".into(),
                        category_id: Some(Uuid::now_v7()),
                        endpoints: vec![Endpoint {
                            id: ghost,
                            label: String::new(),
                            address: "10.0.0.1".into(),
                            port: 22,
                        }],
                        username: "root".into(),
                        auth: AuthMethod::Key { key_id: ghost },
                        tags: vec![],
                        notes: String::new(),
                    },
                ],
                keys: vec![BundleKey {
                    id: ghost,
                    name: "falsa".into(),
                    key_type: Some("ssh-ed25519".into()),
                    fingerprint: Some("SHA256:mentira".into()),
                    public_key: None,
                    encrypted: false,
                    material: "no soy una clave".into(),
                    passphrase: None,
                }],
            }],
        };
        let summary = store.import_bundle(None, bundle).unwrap();
        assert_eq!(
            summary,
            ImportSummary {
                categories: 1,
                hosts: 1,
                keys: 0
            }
        );
        let vault = store.vault();
        assert_eq!(vault.categories[0].parent_id, None);
        let host = &vault.hosts[0];
        assert_eq!(host.auth, AuthMethod::Password);
        assert_eq!(host.category_id, None);
        assert_ne!(host.endpoints[0].id, ghost);
    }
}
