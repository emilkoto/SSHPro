//! End-to-end test of account and sync against the real Go backend.
//!
//! Builds `server/` with the local Go toolchain and runs it on a free port.
//! Skipped (with a message) when `go` is not installed.

use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use sshpro_core::model::{
    AuthMethod, CategoryInput, EndpointInput, Host, HostInput, Role, SyncState, TeamGrant,
};
use sshpro_core::secrets::{MemoryStore, Secret, SecretStore};
use sshpro_core::store::Store;
use sshpro_core::sync::SyncEngine;
use sshpro_core::CoreError;
use tempfile::TempDir;
use uuid::Uuid;

const BOOTSTRAP: &str = "bootstrap-token-for-tests";
const PASSWORD: &str = "una contraseña larga";

struct Server {
    child: Option<Child>,
    url: String,
    data: TempDir,
}

impl Server {
    /// Builds and starts the Go server, or uses the fresh one at
    /// `SSHPRO_TEST_SERVER` (e.g. the Docker image) if that is set. An
    /// external server must accept `BOOTSTRAP` and have no users yet, so run
    /// one test per instance.
    fn start() -> Option<Self> {
        if let Ok(url) = std::env::var("SSHPRO_TEST_SERVER") {
            return Some(Self {
                child: None,
                url,
                data: tempfile::tempdir().unwrap(),
            });
        }
        if Command::new("go").arg("version").output().is_err() {
            eprintln!("go no está instalado: se omite la prueba contra el backend");
            return None;
        }
        let server_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../server");
        let data = tempfile::tempdir().unwrap();
        let binary = data.path().join("sshpro-server");
        let built = Command::new("go")
            .args(["build", "-o"])
            .arg(&binary)
            .arg("./cmd/sshpro-server")
            .current_dir(&server_dir)
            .status()
            .unwrap();
        assert!(built.success(), "go build failed");

        let port = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let child = Command::new(&binary)
            .env("SSHPRO_LISTEN", format!("127.0.0.1:{port}"))
            .env("SSHPRO_DATA_DIR", data.path().join("data"))
            .env(
                "SSHPRO_PEPPER",
                "cGVwcGVyLXBlcHBlci1wZXBwZXItcGVwcGVyLXBlcHBlci0xMjM0",
            )
            .env("SSHPRO_BOOTSTRAP_TOKEN", BOOTSTRAP)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        Some(Self {
            child: Some(child),
            url: format!("http://127.0.0.1:{port}"),
            data,
        })
    }

    /// True if `needle` appears anywhere in the server's data directory
    /// (always false for an external server, whose data is out of reach).
    fn stores_plaintext(&self, needle: &str) -> bool {
        fn scan(dir: &Path, needle: &[u8]) -> bool {
            std::fs::read_dir(dir)
                .into_iter()
                .flatten()
                .flatten()
                .any(|entry| {
                    let path = entry.path();
                    if path.is_dir() {
                        scan(&path, needle)
                    } else {
                        let bytes = std::fs::read(&path).unwrap_or_default();
                        bytes.windows(needle.len()).any(|w| w == needle)
                    }
                })
        }
        scan(&self.data.path().join("data"), needle.as_bytes())
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        if let Some(child) = &mut self.child {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// One installation of the app: its own data directory and keychain.
struct Device {
    dir: TempDir,
    secrets: Arc<MemoryStore>,
    store: Arc<Store>,
    engine: Arc<SyncEngine>,
}

impl Device {
    async fn new(server: &Server, name: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let secrets = Arc::new(MemoryStore::default());
        let (store, engine) = Self::open(dir.path(), &secrets, name);
        // The server may still be starting.
        for _ in 0..100 {
            if engine.check_server(&server.url).await.is_ok() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        engine
            .set_servers(std::slice::from_ref(&server.url))
            .await
            .unwrap();
        Self {
            dir,
            secrets,
            store,
            engine,
        }
    }

    fn open(dir: &Path, secrets: &Arc<MemoryStore>, name: &str) -> (Arc<Store>, Arc<SyncEngine>) {
        let store = Arc::new(Store::open(dir, secrets.clone()).unwrap());
        let engine = SyncEngine::new(store.clone(), secrets.clone(), name.to_string()).unwrap();
        (store, engine)
    }

    /// Closes and reopens the app on the same data.
    fn restart(self) -> Self {
        let Device {
            dir,
            secrets,
            store,
            engine,
        } = self;
        drop(engine);
        drop(store);
        let (store, engine) = Self::open(dir.path(), &secrets, "reabierto");
        Self {
            dir,
            secrets,
            store,
            engine,
        }
    }

    async fn sync(&self) {
        self.engine.sync_once().await.unwrap();
        let status = self.engine.status();
        assert_eq!(status.state, SyncState::Synced, "{:?}", status.message);
        assert_eq!(status.pending, 0);
    }

    fn save(&self, id: Option<Uuid>, team: Option<Uuid>, name: &str, auth: AuthMethod) -> Host {
        self.store
            .save_host(HostInput {
                id,
                team_id: team,
                name: name.into(),
                category_id: None,
                endpoints: vec![EndpointInput {
                    id: None,
                    label: "VPN".into(),
                    address: "10.20.30.40".into(),
                    port: 22,
                }],
                username: "root".into(),
                auth,
                tags: vec![],
                notes: String::new(),
            })
            .unwrap()
    }

    fn host_names(&self) -> Vec<String> {
        let mut names: Vec<String> = self
            .store
            .vault()
            .hosts
            .into_iter()
            .map(|h| h.name)
            .collect();
        names.sort();
        names
    }
}

fn private_key(dir: &Path) -> String {
    let path: PathBuf = dir.join("id_test");
    let status = Command::new("ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", "", "-f"])
        .arg(&path)
        .status()
        .unwrap();
    assert!(status.success());
    std::fs::read_to_string(path).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn account_sync_and_team_sharing_against_the_real_backend() {
    let Some(server) = Server::start() else {
        return;
    };
    let scratch = tempfile::tempdir().unwrap();
    let key_text = private_key(scratch.path());

    // --- Ana starts in local mode, then signs up: her data is uploaded ---
    let ana = Device::new(&server, "portátil de Ana").await;
    let key = ana
        .store
        .import_key(None, "clave-equipo", &key_text)
        .unwrap();
    let web = ana.save(
        None,
        None,
        "web-secreto",
        AuthMethod::Key { key_id: key.id },
    );
    assert_eq!(ana.engine.status().state, SyncState::Local);

    let recovery = ana
        .engine
        .register(" Ana@Example.com ", PASSWORD, BOOTSTRAP)
        .await
        .unwrap();
    assert_eq!(recovery.split('-').count(), 13);
    let state = ana.engine.account_state();
    assert!(state.signed_in && state.is_server_admin);
    assert_eq!(state.email.as_deref(), Some("ana@example.com"));
    ana.sync().await;

    // --- Wrong password ---
    let intruder = Device::new(&server, "otro").await;
    let wrong = intruder
        .engine
        .login("ana@example.com", "no es esta clave")
        .await;
    assert!(
        matches!(&wrong, Err(CoreError::Server { status: 401, .. })),
        "{wrong:?}"
    );
    assert_eq!(
        wrong.unwrap_err().to_string(),
        "Correo o contraseña incorrectos"
    );

    // --- Second computer: has local data, signs in, gets everything ---
    let ana2 = Device::new(&server, "sobremesa de Ana").await;
    ana2.save(None, None, "solo-en-el-sobremesa", AuthMethod::Password);
    ana2.engine
        .login("ana@example.com", PASSWORD)
        .await
        .unwrap();
    ana2.sync().await;
    assert_eq!(ana2.host_names(), ["solo-en-el-sobremesa", "web-secreto"]);
    assert_eq!(
        ana2.store.key_material(key.id).unwrap().as_str(),
        key_text,
        "la clave privada debe llegar íntegra al otro equipo"
    );
    assert_eq!(
        ana2.engine.account_state().key_fingerprint,
        ana.engine.account_state().key_fingerprint
    );
    ana.sync().await;
    assert_eq!(ana.host_names(), ["solo-en-el-sobremesa", "web-secreto"]);

    // --- Both edit the same host offline: first wins, second keeps a copy ---
    ana.save(
        Some(web.id),
        None,
        "web-desde-portatil",
        AuthMethod::Password,
    );
    ana2.save(
        Some(web.id),
        None,
        "web-desde-sobremesa",
        AuthMethod::Password,
    );
    ana.sync().await;
    ana2.sync().await;
    assert_eq!(ana2.store.host(web.id).unwrap().name, "web-desde-portatil");
    assert_eq!(ana2.engine.status().conflicts, 1);
    ana.sync().await;
    assert_eq!(ana.store.host(web.id).unwrap().name, "web-desde-portatil");
    assert_eq!(ana.engine.status().conflicts, 0);

    // --- Deletions travel ---
    let extra = ana2
        .store
        .vault()
        .hosts
        .into_iter()
        .find(|h| h.name == "solo-en-el-sobremesa")
        .unwrap();
    ana2.store.delete_host(extra.id).unwrap();
    ana2.sync().await;
    ana.sync().await;
    assert_eq!(ana.host_names(), ["web-desde-portatil"]);

    // --- The session survives a restart (refresh token in the keychain) ---
    let ana = ana.restart();
    assert!(ana.engine.account_state().signed_in);
    ana.sync().await;
    assert_eq!(ana.host_names(), ["web-desde-portatil"]);

    // --- Ana invites Bruno and shares a team with him ---
    let invite = ana.engine.create_invite("bruno@example.com").await.unwrap();
    let bruno = Device::new(&server, "portátil de Bruno").await;
    let no_invite = bruno
        .engine
        .register("bruno@example.com", PASSWORD, "inventada")
        .await;
    assert!(no_invite.is_err());
    bruno
        .engine
        .register("bruno@example.com", PASSWORD, &invite.token)
        .await
        .unwrap();
    assert!(!bruno.engine.account_state().is_server_admin);
    bruno.sync().await;

    let team = ana.engine.create_team("IVC").await.unwrap();
    assert_eq!((team.name.as_str(), team.role), ("IVC", Role::Admin));
    let shared_key = ana
        .store
        .import_key(Some(team.id), "clave-ivc", &key_text)
        .unwrap();
    let category = ana
        .store
        .save_category(CategoryInput {
            id: None,
            team_id: Some(team.id),
            name: "Producción".into(),
            parent_id: None,
        })
        .unwrap();
    let shared = ana.save(
        None,
        Some(team.id),
        "ivc-db",
        AuthMethod::Key {
            key_id: shared_key.id,
        },
    );
    // A host cannot use a key or category of another team.
    let crossed = ana.store.save_host(HostInput {
        id: None,
        team_id: Some(team.id),
        name: "cruzado".into(),
        category_id: None,
        endpoints: vec![EndpointInput {
            id: None,
            label: String::new(),
            address: "h".into(),
            port: 22,
        }],
        username: "root".into(),
        auth: AuthMethod::Key { key_id: key.id },
        tags: vec![],
        notes: String::new(),
    });
    assert!(matches!(crossed, Err(CoreError::Invalid(_))));
    let _ = category;

    let unknown = ana
        .engine
        .add_member(team.id, "nadie@example.com", Role::Member)
        .await;
    assert_eq!(
        unknown.unwrap_err().to_string(),
        "No existe ningún usuario con ese correo en el servidor"
    );
    let member = ana
        .engine
        .add_member(team.id, "bruno@example.com", Role::Member)
        .await
        .unwrap();
    assert_eq!(
        Some(member.key_fingerprint),
        bruno.engine.account_state().key_fingerprint
    );
    ana.sync().await;
    assert_eq!(ana.engine.members(team.id).await.unwrap().len(), 2);

    bruno.sync().await;
    let vault = bruno.store.vault();
    let theirs = vault.teams.iter().find(|t| t.id == team.id).unwrap();
    assert_eq!((theirs.name.as_str(), theirs.role), ("IVC", Role::Member));
    assert!(vault.teams[0].personal);
    assert_eq!(bruno.host_names(), ["ivc-db"]);
    assert_eq!(vault.categories[0].name, "Producción");
    assert_eq!(
        bruno.store.key_material(shared_key.id).unwrap().as_str(),
        key_text,
        "Bruno debe poder usar la clave compartida del team"
    );
    // Ana's personal data never reaches Bruno.
    assert!(bruno.store.key_material(key.id).is_err());

    // Bruno edits the shared host; Ana sees it.
    bruno.save(
        Some(shared.id),
        None,
        "ivc-db-renombrado",
        AuthMethod::Key {
            key_id: shared_key.id,
        },
    );
    bruno.sync().await;
    ana.sync().await;
    assert_eq!(ana.store.host(shared.id).unwrap().name, "ivc-db-renombrado");

    // --- A revoked session asks for the password again and loses nothing ---
    ana.secrets.delete(Secret::RefreshToken).unwrap();
    let ana = ana.restart();
    ana.save(None, None, "hecho-sin-sesion", AuthMethod::Password);
    assert!(matches!(
        ana.engine.sync_once().await,
        Err(CoreError::SessionExpired)
    ));
    let state = ana.engine.account_state();
    assert!(state.signed_in && state.needs_login);
    assert_eq!(ana.engine.status().state, SyncState::Error);
    ana.engine.login("ana@example.com", PASSWORD).await.unwrap();
    assert!(!ana.engine.account_state().needs_login);
    ana.sync().await;
    assert_eq!(
        ana.host_names(),
        [
            "hecho-sin-sesion",
            "ivc-db-renombrado",
            "web-desde-portatil"
        ]
    );

    // --- Sign-out erases the account from the device, which keeps working ---
    ana2.sync().await;
    ana2.engine.logout(false).await.unwrap();
    assert!(!ana2.engine.account_state().signed_in);
    assert!(ana2.store.vault().hosts.is_empty());
    assert_eq!(ana2.engine.status().state, SyncState::Local);
    ana2.save(None, None, "local-otra-vez", AuthMethod::Password);
    assert_eq!(ana2.host_names(), ["local-otra-vez"]);

    // --- The server never saw anything readable ---
    for secret in [
        "web-secreto",
        "web-desde-portatil",
        "ivc-db",
        "IVC",
        "Producción",
        "10.20.30.40",
        key_text.lines().nth(1).unwrap(),
        PASSWORD,
    ] {
        assert!(
            !server.stores_plaintext(secret),
            "el servidor guarda en claro: {secret}"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_administrator_manages_users_and_teams() {
    const TEMP: &str = "temporal-1234567";
    const TEMP2: &str = "temporal-7654321";
    const OWN: &str = "la contraseña de bruno";

    let Some(server) = Server::start() else {
        return;
    };
    let ana = Device::new(&server, "Ana").await;
    ana.engine
        .register("ana@example.com", PASSWORD, BOOTSTRAP)
        .await
        .unwrap();
    ana.sync().await;
    let team = ana.engine.create_team("Ops").await.unwrap();
    ana.save(None, Some(team.id), "ops-db", AuthMethod::Password);
    ana.sync().await;
    let grant = |role| TeamGrant {
        team_id: team.id,
        role,
    };

    // --- Create a user with a temporary password, already in the team ---
    let created = ana
        .engine
        .admin_create_user("Bruno@Example.com", TEMP, false, &[grant(Role::Member)])
        .await
        .unwrap();
    assert!(created.must_change_password && !created.disabled && !created.is_server_admin);
    assert_eq!(created.team_ids, [team.id]);
    let duplicate = ana
        .engine
        .admin_create_user("bruno@example.com", TEMP, false, &[])
        .await;
    assert_eq!(
        duplicate.unwrap_err().to_string(),
        "Ya existe una cuenta con ese correo"
    );

    // --- First sign-in: blocked until he chooses his own password ---
    let bruno = Device::new(&server, "Bruno").await;
    let state = bruno.engine.login("bruno@example.com", TEMP).await.unwrap();
    assert!(state.signed_in && state.must_change_password);
    assert!(bruno.engine.sync_once().await.is_err());
    assert!(bruno.engine.admin_users().await.is_err());

    let wrong = bruno.engine.set_password("no-es-la-temporal", OWN).await;
    assert_eq!(
        wrong.unwrap_err().to_string(),
        "La contraseña temporal no es correcta"
    );
    let recovery = bruno.engine.set_password(TEMP, OWN).await.unwrap();
    assert_eq!(recovery.split('-').count(), 13);
    let state = bruno.engine.account_state();
    assert!(!state.must_change_password);
    // The key pair the administrator generated has been replaced.
    assert_ne!(state.key_fingerprint, Some(created.key_fingerprint.clone()));
    bruno.sync().await;
    assert_eq!(bruno.host_names(), ["ops-db"]);
    bruno.save(None, None, "privado-de-bruno", AuthMethod::Password);
    bruno.sync().await;

    // The new password works on another computer. (Sign-in attempts are
    // rate-limited per account, so this test keeps them few.)
    let other = Device::new(&server, "Bruno 2").await;
    other.engine.login("bruno@example.com", OWN).await.unwrap();
    other.sync().await;
    assert_eq!(other.host_names(), ["ops-db", "privado-de-bruno"]);

    let users = ana.engine.admin_users().await.unwrap();
    assert_eq!(users.len(), 2);
    let listed = users.iter().find(|u| u.user_id == created.user_id).unwrap();
    assert!(!listed.must_change_password);
    assert_eq!(Some(listed.key_fingerprint.clone()), state.key_fingerprint);
    // Non-admins cannot administer.
    assert!(bruno.engine.admin_users().await.is_err());
    assert!(bruno
        .engine
        .admin_create_user("x@example.com", TEMP, false, &[])
        .await
        .is_err());

    // --- Roles ---
    ana.engine
        .set_role(team.id, created.user_id, Role::Readonly)
        .await
        .unwrap();
    bruno.sync().await;
    let shared = bruno
        .store
        .vault()
        .hosts
        .into_iter()
        .find(|h| h.name == "ops-db")
        .unwrap();
    let denied = bruno.store.delete_host(shared.id);
    assert!(matches!(denied, Err(CoreError::ReadOnly)), "{denied:?}");
    ana.engine
        .set_role(team.id, created.user_id, Role::Member)
        .await
        .unwrap();
    bruno.sync().await;
    bruno.save(None, Some(team.id), "ops-web", AuthMethod::Password);
    bruno.sync().await;

    // --- Removing a member rotates the team key ---
    ana.engine
        .remove_member(team.id, created.user_id)
        .await
        .unwrap();
    let mut ops: Vec<String> = ana
        .store
        .vault()
        .hosts
        .into_iter()
        .filter(|h| h.team_id == team.id)
        .map(|h| h.name)
        .collect();
    ops.sort();
    assert_eq!(
        ops,
        ["ops-db", "ops-web"],
        "nada se pierde al rotar la clave"
    );
    assert_eq!(ana.engine.members(team.id).await.unwrap().len(), 1);
    ana.save(None, Some(team.id), "ops-nuevo", AuthMethod::Password);
    ana.sync().await;
    bruno.sync().await;
    assert_eq!(bruno.host_names(), ["privado-de-bruno"]);
    assert!(bruno.store.vault().teams.iter().all(|t| t.personal));

    // --- Disabling an account ---
    assert!(ana
        .engine
        .admin_update_user(ana.store.identity().unwrap().user_id, Some(true), None)
        .await
        .is_err());
    let off = ana
        .engine
        .admin_update_user(created.user_id, Some(true), None)
        .await
        .unwrap();
    assert!(off.disabled);
    assert!(bruno.engine.sync_once().await.is_err());
    let refused = other.engine.login("bruno@example.com", OWN).await;
    assert_eq!(
        refused.unwrap_err().to_string(),
        "Esta cuenta está desactivada; habla con tu administrador"
    );
    ana.engine
        .admin_update_user(created.user_id, Some(false), None)
        .await
        .unwrap();
    bruno.engine.login("bruno@example.com", OWN).await.unwrap();
    bruno.sync().await;
    assert_eq!(bruno.host_names(), ["privado-de-bruno"]);

    // --- Forgotten password: reset by the administrator ---
    ana.engine
        .admin_reset_user(created.user_id, TEMP2, &[grant(Role::Member)])
        .await
        .unwrap();
    assert!(bruno.engine.sync_once().await.is_err());
    let state = bruno
        .engine
        .login("bruno@example.com", TEMP2)
        .await
        .unwrap();
    assert!(state.must_change_password);
    bruno.engine.set_password(TEMP2, OWN).await.unwrap();
    bruno.sync().await;
    // His personal data is gone (nobody had the key); the team is back.
    assert_eq!(bruno.host_names(), ["ops-db", "ops-nuevo", "ops-web"]);

    // --- Deleting a team ---
    ana.engine.delete_team(team.id).await.unwrap();
    assert!(ana.store.vault().teams.iter().all(|t| t.personal));
    bruno.sync().await;
    assert!(bruno.host_names().is_empty());
}
