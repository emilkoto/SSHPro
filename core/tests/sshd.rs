//! End-to-end tests against a real OpenSSH server.
//!
//! Each test starts a private `sshd` on a random localhost port, running as
//! the current user with throwaway keys. They are skipped when OpenSSH is not
//! installed (for example on Windows CI).
#![cfg(unix)]

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use sshpro_core::model::{AuthMethod, EndpointInput, Host, HostInput, KnownHost};
use sshpro_core::secrets::{MemoryStore, Secret, SecretStore};
use sshpro_core::session::{Emit, OpenRequest, SecretKind, SessionEvent, SessionManager, Stage};
use sshpro_core::store::Store;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};

const SSHD: &str = "/usr/sbin/sshd";
const STEP_TIMEOUT: Duration = Duration::from_secs(20);

struct Sshd {
    child: Child,
    port: u16,
    dir: tempfile::TempDir,
}

impl Drop for Sshd {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Sshd {
    /// Returns `None` when OpenSSH is not available.
    async fn start(passphrase: &str) -> Option<Self> {
        if !Path::new(SSHD).exists() {
            eprintln!("skipping: {SSHD} not found");
            return None;
        }
        let dir = tempfile::tempdir().unwrap();
        let host_key = dir.path().join("host_key");
        let client_key = dir.path().join("client_key");
        keygen(&host_key, "");
        keygen(&client_key, passphrase);
        std::fs::copy(
            client_key.with_extension("pub"),
            dir.path().join("authorized_keys"),
        )
        .unwrap();

        let port = {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            listener.local_addr().unwrap().port()
        };
        let child = Command::new(SSHD)
            .arg("-D")
            .arg("-e")
            .args(["-f", "/dev/null"])
            .args(["-p", &port.to_string()])
            .arg("-h")
            .arg(&host_key)
            .args(["-o", "ListenAddress=127.0.0.1"])
            .args(["-o", "PidFile=none"])
            .args(["-o", "StrictModes=no"])
            .args(["-o", "UsePAM=no"])
            .args(["-o", "PasswordAuthentication=no"])
            .args(["-o", "KbdInteractiveAuthentication=no"])
            .arg("-o")
            .arg(format!(
                "AuthorizedKeysFile={}",
                dir.path().join("authorized_keys").display()
            ))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();

        // Owned from here on, so `Drop` reaps the process on every path.
        let server = Self { child, port, dir };
        for _ in 0..100 {
            if tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .is_ok()
            {
                return Some(server);
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("sshd did not start listening");
    }

    fn client_key(&self) -> PathBuf {
        self.dir.path().join("client_key")
    }
}

fn keygen(path: &Path, passphrase: &str) {
    let status = Command::new("ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", passphrase, "-f"])
        .arg(path)
        .status()
        .unwrap();
    assert!(status.success(), "ssh-keygen failed");
}

struct Fixture {
    _data: tempfile::TempDir,
    store: Arc<Store>,
    secrets: Arc<MemoryStore>,
    manager: SessionManager,
    host: Host,
}

impl Fixture {
    fn new(sshd: &Sshd) -> Self {
        let data = tempfile::tempdir().unwrap();
        let secrets = Arc::new(MemoryStore::default());
        let store = Arc::new(Store::open(data.path(), secrets.clone()).unwrap());
        let manager = SessionManager::new(store.clone(), secrets.clone());
        let unreachable = {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            listener.local_addr().unwrap().port()
        };
        let host = store
            .save_host(HostInput {
                id: None,
                name: "local".into(),
                team_id: None,
                category_id: None,
                endpoints: vec![
                    EndpointInput {
                        id: None,
                        label: "caído".into(),
                        address: "127.0.0.1".into(),
                        port: unreachable,
                    },
                    EndpointInput {
                        id: None,
                        label: "bueno".into(),
                        address: "127.0.0.1".into(),
                        port: sshd.port,
                    },
                ],
                username: std::env::var("USER").expect("USER"),
                auth: AuthMethod::KeyFile {
                    path: sshd.client_key().display().to_string(),
                },
                tags: vec![],
                notes: String::new(),
            })
            .unwrap();
        Self {
            _data: data,
            store,
            secrets,
            manager,
            host,
        }
    }

    fn open(&self) -> (uuid::Uuid, UnboundedReceiver<SessionEvent>) {
        let (tx, rx) = unbounded_channel();
        let emit: Emit = Arc::new(move |event| {
            let _ = tx.send(event);
        });
        let id = self
            .manager
            .open(
                OpenRequest {
                    host_id: self.host.id,
                    endpoint_id: None,
                    cols: 80,
                    rows: 24,
                },
                emit,
            )
            .unwrap();
        (id, rx)
    }
}

async fn next(rx: &mut UnboundedReceiver<SessionEvent>) -> SessionEvent {
    tokio::time::timeout(STEP_TIMEOUT, rx.recv())
        .await
        .expect("timed out waiting for a session event")
        .expect("event stream ended without a Closed event")
}

/// Skips status and data events until `wanted` matches; fails on `Closed`.
async fn until<T>(
    rx: &mut UnboundedReceiver<SessionEvent>,
    mut wanted: impl FnMut(&SessionEvent) -> Option<T>,
) -> T {
    loop {
        let event = next(rx).await;
        if let Some(found) = wanted(&event) {
            return found;
        }
        if let SessionEvent::Closed { reason, .. } = &event {
            panic!("session closed early: {reason:?}");
        }
    }
}

async fn until_connected(rx: &mut UnboundedReceiver<SessionEvent>) -> String {
    until(rx, |e| match e {
        SessionEvent::Status {
            stage: Stage::Connected,
            endpoint_label,
        } => Some(endpoint_label.clone().unwrap_or_default()),
        SessionEvent::HostKeyPrompt { .. } => panic!("unexpected host key prompt"),
        _ => None,
    })
    .await
}

/// Collects terminal output until it contains `marker`.
async fn until_output(rx: &mut UnboundedReceiver<SessionEvent>, marker: &str) {
    let mut output = String::new();
    until(rx, |e| {
        if let SessionEvent::Data { data } = e {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(data)
                .unwrap();
            output.push_str(&String::from_utf8_lossy(&bytes));
        }
        output.contains(marker).then_some(())
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn connects_runs_a_command_and_remembers_the_host_key() {
    let Some(sshd) = Sshd::start("").await else {
        return;
    };
    let fx = Fixture::new(&sshd);

    // First connection: unknown host key, the user accepts it.
    let (id, mut rx) = fx.open();
    assert_eq!(
        next(&mut rx).await,
        SessionEvent::Status {
            stage: Stage::Probing,
            endpoint_label: None
        }
    );
    let fingerprint = until(&mut rx, |e| match e {
        SessionEvent::HostKeyPrompt {
            port,
            fingerprint,
            previous_fingerprint,
            key_type,
            ..
        } => {
            assert_eq!(*port, sshd.port);
            assert_eq!(key_type, "ssh-ed25519");
            assert!(previous_fingerprint.is_none());
            Some(fingerprint.clone())
        }
        _ => None,
    })
    .await;
    assert!(fingerprint.starts_with("SHA256:"), "{fingerprint}");
    fx.manager.answer_host_key(id, true).unwrap();

    // The unreachable first endpoint was skipped.
    assert_eq!(until_connected(&mut rx).await, "bueno");

    // The command line is echoed as typed; only its result contains "hello-42".
    fx.manager.write(id, b"echo hello-$((40+2))\n".to_vec());
    until_output(&mut rx, "hello-42").await;
    fx.manager.resize(id, 120, 40);
    fx.manager.write(id, b"stty size\n".to_vec());
    until_output(&mut rx, "40 120").await;

    fx.manager.write(id, b"exit\n".to_vec());
    let closed = until(&mut rx, |e| match e {
        SessionEvent::Closed { .. } => Some(e.clone()),
        _ => None,
    })
    .await;
    assert_eq!(
        closed,
        SessionEvent::Closed {
            reason: None,
            exit_status: Some(0)
        }
    );
    assert_eq!(fx.manager.active_sessions(), 0);

    // Second connection: the key is known, no prompt.
    let (id, mut rx) = fx.open();
    until_connected(&mut rx).await;
    fx.manager.close(id);
    let closed = until(&mut rx, |e| match e {
        SessionEvent::Closed { .. } => Some(e.clone()),
        _ => None,
    })
    .await;
    assert_eq!(
        closed,
        SessionEvent::Closed {
            reason: None,
            exit_status: None
        }
    );

    // Third connection: the stored key differs, so the change is reported and
    // rejecting it aborts before authentication.
    fx.store
        .trust_host(KnownHost {
            address: "127.0.0.1".into(),
            port: sshd.port,
            key_type: "ssh-ed25519".into(),
            fingerprint: "SHA256:someone-else".into(),
        })
        .unwrap();
    let (id, mut rx) = fx.open();
    let previous = until(&mut rx, |e| match e {
        SessionEvent::HostKeyPrompt {
            previous_fingerprint,
            ..
        } => previous_fingerprint.clone(),
        SessionEvent::Status {
            stage: Stage::Authenticating | Stage::Connected,
            ..
        } => {
            panic!("connected despite a changed host key")
        }
        _ => None,
    })
    .await;
    assert_eq!(previous, "SHA256:someone-else");
    fx.manager.answer_host_key(id, false).unwrap();
    loop {
        match next(&mut rx).await {
            SessionEvent::Closed { reason, .. } => {
                assert!(reason.unwrap().contains("Huella"));
                break;
            }
            SessionEvent::Status {
                stage: Stage::Authenticating | Stage::Connected,
                ..
            } => {
                panic!("continued after the host key was rejected")
            }
            _ => {}
        }
    }
    assert_eq!(
        fx.store
            .known_host("127.0.0.1", sshd.port)
            .unwrap()
            .fingerprint,
        "SHA256:someone-else",
        "a rejected key must not replace the trusted one"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn asks_for_the_key_passphrase_and_can_remember_it() {
    let Some(sshd) = Sshd::start("correct horse").await else {
        return;
    };
    let fx = Fixture::new(&sshd);

    let (id, mut rx) = fx.open();
    until(&mut rx, |e| {
        matches!(e, SessionEvent::HostKeyPrompt { .. }).then_some(())
    })
    .await;
    fx.manager.answer_host_key(id, true).unwrap();

    let prompt = |retry| SessionEvent::SecretPrompt {
        kind: SecretKind::Passphrase,
        retry,
    };
    until(&mut rx, |e| (*e == prompt(false)).then_some(())).await;
    fx.manager
        .answer_secret(id, Some("wrong".into()), true)
        .unwrap();
    until(&mut rx, |e| (*e == prompt(true)).then_some(())).await;
    assert!(
        fx.secrets.get(Secret::Host(fx.host.id)).unwrap().is_none(),
        "a wrong passphrase must not be saved"
    );
    fx.manager
        .answer_secret(id, Some("correct horse".into()), true)
        .unwrap();
    until_connected(&mut rx).await;
    fx.manager.close(id);

    assert_eq!(
        fx.secrets.get(Secret::Host(fx.host.id)).unwrap().as_deref(),
        Some("correct horse")
    );
    assert!(fx.store.host(fx.host.id).unwrap().password_saved);

    // With the passphrase remembered, reconnecting needs no prompt at all.
    let (id, mut rx) = fx.open();
    until(&mut rx, |e| match e {
        SessionEvent::SecretPrompt { .. } => panic!("asked again for a remembered passphrase"),
        SessionEvent::Status {
            stage: Stage::Connected,
            ..
        } => Some(()),
        _ => None,
    })
    .await;
    fx.manager.close(id);
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_the_passphrase_prompt_closes_the_session() {
    let Some(sshd) = Sshd::start("secret").await else {
        return;
    };
    let fx = Fixture::new(&sshd);

    let (id, mut rx) = fx.open();
    until(&mut rx, |e| {
        matches!(e, SessionEvent::HostKeyPrompt { .. }).then_some(())
    })
    .await;
    fx.manager.answer_host_key(id, true).unwrap();
    until(&mut rx, |e| {
        matches!(e, SessionEvent::SecretPrompt { .. }).then_some(())
    })
    .await;
    fx.manager.answer_secret(id, None, false).unwrap();

    loop {
        if let SessionEvent::Closed {
            reason,
            exit_status,
        } = next(&mut rx).await
        {
            assert_eq!((reason, exit_status), (None, None));
            break;
        }
    }
    assert_eq!(fx.manager.active_sessions(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn authenticates_with_a_key_saved_in_the_app() {
    let Some(sshd) = Sshd::start("correct horse").await else {
        return;
    };
    let mut fx = Fixture::new(&sshd);

    // Import the private key into the app.
    let content = std::fs::read_to_string(sshd.client_key()).unwrap();
    let key = fx.store.import_key(None, "equipo", &content).unwrap();
    assert!(key.encrypted);
    assert_eq!(key.key_type.as_deref(), Some("ssh-ed25519"));
    assert!(key.fingerprint.as_deref().unwrap().starts_with("SHA256:"));
    assert_eq!(
        fx.store.import_key(None, "otra vez", &content).unwrap().id,
        key.id,
        "importing the same key twice must not duplicate it"
    );
    let public = std::fs::read_to_string(sshd.client_key().with_extension("pub")).unwrap();
    assert!(matches!(
        fx.store.import_key(None, "pública", &public),
        Err(sshpro_core::CoreError::Invalid(_))
    ));
    assert_eq!(fx.store.vault().keys.len(), 1);

    // Point the host at the saved key and delete the original file: from now
    // on only the copy inside the app can authenticate.
    fx.host = fx
        .store
        .save_host(HostInput {
            id: Some(fx.host.id),
            name: fx.host.name.clone(),
            team_id: None,
            category_id: None,
            endpoints: fx
                .host
                .endpoints
                .iter()
                .map(|e| EndpointInput {
                    id: Some(e.id),
                    label: e.label.clone(),
                    address: e.address.clone(),
                    port: e.port,
                })
                .collect(),
            username: fx.host.username.clone(),
            auth: AuthMethod::Key { key_id: key.id },
            tags: vec![],
            notes: String::new(),
        })
        .unwrap();
    std::fs::remove_file(sshd.client_key()).unwrap();

    let (id, mut rx) = fx.open();
    until(&mut rx, |e| {
        matches!(e, SessionEvent::HostKeyPrompt { .. }).then_some(())
    })
    .await;
    fx.manager.answer_host_key(id, true).unwrap();
    until(&mut rx, |e| {
        matches!(
            e,
            SessionEvent::SecretPrompt {
                kind: SecretKind::Passphrase,
                retry: false
            }
        )
        .then_some(())
    })
    .await;
    fx.manager
        .answer_secret(id, Some("correct horse".into()), true)
        .unwrap();
    until_connected(&mut rx).await;
    fx.manager.close(id);

    // The passphrase belongs to the key, not to the host.
    assert_eq!(
        fx.secrets
            .get(Secret::KeyPassphrase(key.id))
            .unwrap()
            .as_deref(),
        Some("correct horse")
    );
    assert!(fx.store.key(key.id).unwrap().passphrase_saved);
    assert!(!fx.store.host(fx.host.id).unwrap().password_saved);

    // Reconnecting needs no prompt.
    let (id, mut rx) = fx.open();
    until(&mut rx, |e| match e {
        SessionEvent::SecretPrompt { .. } => panic!("asked again for a remembered passphrase"),
        SessionEvent::Status {
            stage: Stage::Connected,
            ..
        } => Some(()),
        _ => None,
    })
    .await;
    fx.manager.close(id);

    // A key in use cannot be deleted; once free, its material goes with it.
    match fx.store.delete_key(key.id) {
        Err(sshpro_core::CoreError::Invalid(msg)) => assert!(msg.contains("local"), "{msg}"),
        other => panic!("expected a refusal, got {other:?}"),
    }
    fx.store.delete_host(fx.host.id).unwrap();
    fx.store.delete_key(key.id).unwrap();
    assert!(fx.store.vault().keys.is_empty());
    assert!(fx.store.key_material(key.id).is_err());
}
