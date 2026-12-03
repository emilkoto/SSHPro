//! Local data store for phase 1: one JSON file in the app data directory.
//!
//! It holds no secrets (those live in the system keychain). Phase 4 replaces
//! it with the encrypted, synchronised vault described in `docs/sync.md`.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::{CoreError, Result};
use crate::keys;
use crate::model::{
    AuthMethod, Category, CategoryInput, Endpoint, Host, HostInput, KnownHost, SshKey, Vault,
};

const FILE_NAME: &str = "vault.json";
const KEYS_DIR: &str = "keys";
const FORMAT_VERSION: u32 = 1;

#[derive(Debug, Default, Serialize, Deserialize)]
struct Data {
    version: u32,
    #[serde(default)]
    categories: Vec<Category>,
    #[serde(default)]
    hosts: Vec<Host>,
    #[serde(default)]
    known_hosts: Vec<KnownHost>,
    #[serde(default)]
    keys: Vec<SshKey>,
}

pub struct Store {
    path: PathBuf,
    data: Mutex<Data>,
}

impl Store {
    /// Opens (or creates) the store inside `dir`.
    pub fn open(dir: &Path) -> Result<Self> {
        fs::create_dir_all(dir)?;
        let path = dir.join(FILE_NAME);
        let data = if path.exists() {
            let data: Data = serde_json::from_slice(&fs::read(&path)?)?;
            if data.version > FORMAT_VERSION {
                return Err(CoreError::Storage(format!(
                    "los datos son de una versión más reciente de la app (formato {})",
                    data.version
                )));
            }
            data
        } else {
            Data {
                version: FORMAT_VERSION,
                ..Data::default()
            }
        };
        Ok(Self {
            path,
            data: Mutex::new(data),
        })
    }

    pub fn vault(&self) -> Vault {
        let data = self.lock();
        Vault {
            categories: data.categories.clone(),
            hosts: data.hosts.clone(),
            keys: data.keys.clone(),
        }
    }

    pub fn host(&self, id: Uuid) -> Result<Host> {
        self.lock()
            .hosts
            .iter()
            .find(|h| h.id == id)
            .cloned()
            .ok_or(CoreError::NotFound("host"))
    }

    pub fn save_host(&self, input: HostInput) -> Result<Host> {
        let input = input.normalize()?;
        let mut data = self.lock();

        if let Some(cat) = input.category_id {
            if !data.categories.iter().any(|c| c.id == cat) {
                return Err(CoreError::NotFound("categoría"));
            }
        }

        if let AuthMethod::Key { key_id } = &input.auth {
            if !data.keys.iter().any(|k| k.id == *key_id) {
                return Err(CoreError::NotFound("clave"));
            }
        }

        let endpoints = input
            .endpoints
            .into_iter()
            .map(|e| Endpoint {
                id: e.id.unwrap_or_else(Uuid::now_v7),
                label: e.label,
                address: e.address,
                port: e.port,
            })
            .collect();

        let host = match input.id {
            Some(id) => {
                let existing = data
                    .hosts
                    .iter_mut()
                    .find(|h| h.id == id)
                    .ok_or(CoreError::NotFound("host"))?;
                existing.name = input.name;
                existing.category_id = input.category_id;
                existing.endpoints = endpoints;
                existing.username = input.username;
                existing.auth = input.auth;
                existing.tags = input.tags;
                existing.notes = input.notes;
                existing.clone()
            }
            None => {
                let host = Host {
                    id: Uuid::now_v7(),
                    name: input.name,
                    category_id: input.category_id,
                    endpoints,
                    username: input.username,
                    auth: input.auth,
                    tags: input.tags,
                    notes: input.notes,
                    password_saved: false,
                };
                data.hosts.push(host.clone());
                host
            }
        };

        self.persist(&data)?;
        Ok(host)
    }

    pub fn delete_host(&self, id: Uuid) -> Result<()> {
        let mut data = self.lock();
        let before = data.hosts.len();
        data.hosts.retain(|h| h.id != id);
        if data.hosts.len() == before {
            return Err(CoreError::NotFound("host"));
        }
        self.persist(&data)
    }

    pub fn set_password_saved(&self, id: Uuid, saved: bool) -> Result<Host> {
        let mut data = self.lock();
        let host = data
            .hosts
            .iter_mut()
            .find(|h| h.id == id)
            .ok_or(CoreError::NotFound("host"))?;
        host.password_saved = saved;
        let host = host.clone();
        self.persist(&data)?;
        Ok(host)
    }

    pub fn save_category(&self, input: CategoryInput) -> Result<Category> {
        let name = input.name.trim().to_string();
        if name.is_empty() {
            return Err(CoreError::Invalid(
                "El nombre de la categoría no puede estar vacío".into(),
            ));
        }
        let mut data = self.lock();

        if let Some(parent) = input.parent_id {
            if !data.categories.iter().any(|c| c.id == parent) {
                return Err(CoreError::NotFound("categoría superior"));
            }
            // A category cannot be moved inside itself or one of its descendants.
            if let Some(id) = input.id {
                let mut cursor = Some(parent);
                while let Some(current) = cursor {
                    if current == id {
                        return Err(CoreError::Invalid(
                            "Una categoría no puede estar dentro de sí misma".into(),
                        ));
                    }
                    cursor = data
                        .categories
                        .iter()
                        .find(|c| c.id == current)
                        .and_then(|c| c.parent_id);
                }
            }
        }

        let category = match input.id {
            Some(id) => {
                let existing = data
                    .categories
                    .iter_mut()
                    .find(|c| c.id == id)
                    .ok_or(CoreError::NotFound("categoría"))?;
                existing.name = name;
                existing.parent_id = input.parent_id;
                existing.clone()
            }
            None => {
                let category = Category {
                    id: Uuid::now_v7(),
                    name,
                    parent_id: input.parent_id,
                };
                data.categories.push(category.clone());
                category
            }
        };

        self.persist(&data)?;
        Ok(category)
    }

    /// Deletes a category; its hosts and subcategories move up one level.
    pub fn delete_category(&self, id: Uuid) -> Result<()> {
        let mut data = self.lock();
        let parent = data
            .categories
            .iter()
            .find(|c| c.id == id)
            .ok_or(CoreError::NotFound("categoría"))?
            .parent_id;
        data.categories.retain(|c| c.id != id);
        for c in data
            .categories
            .iter_mut()
            .filter(|c| c.parent_id == Some(id))
        {
            c.parent_id = parent;
        }
        for h in data.hosts.iter_mut().filter(|h| h.category_id == Some(id)) {
            h.category_id = parent;
        }
        self.persist(&data)
    }

    /// Imports a private key. `content` is the text of the key file.
    ///
    /// Importing a key that is already stored (same fingerprint) returns the
    /// existing entry instead of creating a duplicate.
    pub fn import_key(&self, name: &str, content: &str) -> Result<SshKey> {
        if content.len() > keys::MAX_KEY_BYTES {
            return Err(CoreError::Invalid(
                "El archivo es demasiado grande para ser una clave privada".into(),
            ));
        }
        let info = keys::inspect(content)?;
        let mut data = self.lock();

        if let Some(fingerprint) = &info.fingerprint {
            if let Some(existing) = data
                .keys
                .iter()
                .find(|k| k.fingerprint.as_ref() == Some(fingerprint))
            {
                return Ok(existing.clone());
            }
        }

        let name = name.trim();
        let key = SshKey {
            id: Uuid::now_v7(),
            name: if name.is_empty() { "Clave" } else { name }.to_string(),
            key_type: info.key_type,
            fingerprint: info.fingerprint,
            encrypted: info.encrypted,
            passphrase_saved: false,
        };

        fs::create_dir_all(self.keys_dir())?;
        write_private(&self.key_path(key.id), content.as_bytes())?;
        data.keys.push(key.clone());
        if let Err(e) = self.persist(&data) {
            let _ = fs::remove_file(self.key_path(key.id));
            return Err(e);
        }
        Ok(key)
    }

    pub fn key(&self, id: Uuid) -> Result<SshKey> {
        self.lock()
            .keys
            .iter()
            .find(|k| k.id == id)
            .cloned()
            .ok_or(CoreError::NotFound("clave"))
    }

    /// The private key text. Must never be sent to the UI.
    pub fn key_material(&self, id: Uuid) -> Result<String> {
        self.key(id)?;
        fs::read_to_string(self.key_path(id)).map_err(|e| {
            CoreError::KeyUnreadable(format!("no se encuentra la clave guardada ({e})"))
        })
    }

    pub fn rename_key(&self, id: Uuid, name: &str) -> Result<SshKey> {
        let name = name.trim();
        if name.is_empty() {
            return Err(CoreError::Invalid(
                "El nombre de la clave no puede estar vacío".into(),
            ));
        }
        self.update_key(id, |k| k.name = name.to_string())
    }

    pub fn set_key_passphrase_saved(&self, id: Uuid, saved: bool) -> Result<SshKey> {
        self.update_key(id, |k| k.passphrase_saved = saved)
    }

    /// Deletes a key and its material. Refused while any host uses it.
    pub fn delete_key(&self, id: Uuid) -> Result<()> {
        let mut data = self.lock();
        if !data.keys.iter().any(|k| k.id == id) {
            return Err(CoreError::NotFound("clave"));
        }
        let users: Vec<&str> = data
            .hosts
            .iter()
            .filter(|h| h.auth == AuthMethod::Key { key_id: id })
            .map(|h| h.name.as_str())
            .collect();
        if !users.is_empty() {
            return Err(CoreError::Invalid(format!(
                "La clave está en uso por: {}",
                users.join(", ")
            )));
        }
        data.keys.retain(|k| k.id != id);
        self.persist(&data)?;
        match fs::remove_file(self.key_path(id)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    }

    fn update_key(&self, id: Uuid, change: impl FnOnce(&mut SshKey)) -> Result<SshKey> {
        let mut data = self.lock();
        let key = data
            .keys
            .iter_mut()
            .find(|k| k.id == id)
            .ok_or(CoreError::NotFound("clave"))?;
        change(key);
        let key = key.clone();
        self.persist(&data)?;
        Ok(key)
    }

    fn keys_dir(&self) -> PathBuf {
        self.path.with_file_name(KEYS_DIR)
    }

    fn key_path(&self, id: Uuid) -> PathBuf {
        self.keys_dir().join(format!("{id}.key"))
    }

    pub fn known_host(&self, address: &str, port: u16) -> Option<KnownHost> {
        self.lock()
            .known_hosts
            .iter()
            .find(|k| k.address == address && k.port == port)
            .cloned()
    }

    /// Records an accepted host key, replacing any previous one for the same
    /// address and port.
    pub fn trust_host(&self, known: KnownHost) -> Result<()> {
        let mut data = self.lock();
        data.known_hosts
            .retain(|k| !(k.address == known.address && k.port == known.port));
        data.known_hosts.push(known);
        self.persist(&data)
    }

    fn lock(&self) -> MutexGuard<'_, Data> {
        // A poisoned lock only means another thread panicked mid-update; the
        // in-memory data is still the best copy we have.
        self.data.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Writes to a temporary file and renames it, so a crash never leaves a
    /// half-written vault.
    fn persist(&self, data: &Data) -> Result<()> {
        let tmp = self.path.with_extension("json.tmp");
        write_private(&tmp, &serde_json::to_vec_pretty(data)?)?;
        fs::rename(&tmp, &self.path)?;
        Ok(())
    }
}

/// Writes a file readable only by the current user (on Unix).
fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{AuthMethod, EndpointInput};

    fn host_input(name: &str) -> HostInput {
        HostInput {
            id: None,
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
        let store = Store::open(dir.path()).unwrap();
        let saved = store.save_host(host_input("  web-1 ")).unwrap();
        assert_eq!(saved.name, "web-1");
        assert_eq!(saved.tags, vec!["prod"]);

        let reopened = Store::open(dir.path()).unwrap();
        let hosts = reopened.vault().hosts;
        assert_eq!(hosts, vec![saved]);
        assert_eq!(hosts[0].endpoints[0].label, "VPN1");
        assert_eq!(hosts[0].endpoints[1].port, 2222);
    }

    #[test]
    fn update_keeps_id_and_password_flag() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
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
        let store = Store::open(dir.path()).unwrap();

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
        let store = Store::open(dir.path()).unwrap();
        let cat = |name: &str, parent| CategoryInput {
            id: None,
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
        let store = Store::open(dir.path()).unwrap();
        let a = store
            .save_category(CategoryInput {
                id: None,
                name: "A".into(),
                parent_id: None,
            })
            .unwrap();
        let b = store
            .save_category(CategoryInput {
                id: None,
                name: "B".into(),
                parent_id: Some(a.id),
            })
            .unwrap();

        let result = store.save_category(CategoryInput {
            id: Some(a.id),
            name: "A".into(),
            parent_id: Some(b.id),
        });
        assert!(matches!(result, Err(CoreError::Invalid(_))));
    }

    #[test]
    fn trusting_a_host_replaces_the_previous_key() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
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
}
