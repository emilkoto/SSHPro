//! Interactive SSH terminal sessions.
//!
//! Each session is one tokio task that owns the SSH connection. The UI talks
//! to it through [`SessionManager`] and receives [`SessionEvent`]s through
//! the callback given to [`SessionManager::open`]. The event protocol is
//! specified in `docs/ipc.md`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use russh::client;
use russh::keys::{HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKey};
use russh::{ChannelMsg, Disconnect};
use russh_sftp::client::SftpSession;
use serde::{Deserialize, Serialize};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, Notify};
use uuid::Uuid;

use crate::error::{CoreError, Result};
use crate::i18n::tr;
use crate::model::{AuthMethod, Endpoint, Host, KnownHost};
use crate::probe;
use crate::secrets::{Secret, SecretStore};
use crate::sftp::{Sftp, Transfer};
use crate::store::Store;
use crate::trf;

const TERM: &str = "xterm-256color";
const MAX_SECRET_ATTEMPTS: usize = 3;
const KEEPALIVE: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Stage {
    Probing,
    Connecting,
    Authenticating,
    Connected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SecretKind {
    Password,
    Passphrase,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SessionEvent {
    Status {
        stage: Stage,
        endpoint_label: Option<String>,
    },
    HostKeyPrompt {
        host: String,
        port: u16,
        key_type: String,
        fingerprint: String,
        /// `Some` means the key differs from the one accepted earlier.
        previous_fingerprint: Option<String>,
    },
    SecretPrompt {
        kind: SecretKind,
        retry: bool,
    },
    /// Terminal output, base64.
    Data {
        data: String,
    },
    Closed {
        reason: Option<String>,
        exit_status: Option<u32>,
    },
    /// An SFTP session is ready to browse; `home` is where to start.
    SftpReady {
        home: String,
    },
    /// A file transfer was queued or made progress.
    Transfer {
        transfer: Transfer,
    },
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionKind {
    #[default]
    Terminal,
    Sftp,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OpenRequest {
    pub host_id: Uuid,
    /// `None` = pick the first reachable endpoint by priority.
    #[serde(default)]
    pub endpoint_id: Option<Uuid>,
    #[serde(default)]
    pub kind: SessionKind,
    /// Terminal size; ignored by SFTP sessions.
    #[serde(default)]
    pub cols: u32,
    #[serde(default)]
    pub rows: u32,
}

pub type Emit = Arc<dyn Fn(SessionEvent) + Send + Sync>;

enum Input {
    Data(Vec<u8>),
    Resize { cols: u32, rows: u32 },
}

struct SecretAnswer {
    secret: Option<String>,
    remember: bool,
}

struct SessionHandle {
    input: mpsc::UnboundedSender<Input>,
    host_key: mpsc::Sender<bool>,
    secret: mpsc::Sender<SecretAnswer>,
    cancel: Arc<Notify>,
    /// Filled once an SFTP session is ready.
    sftp: SftpSlot,
}

type SftpSlot = Arc<Mutex<Option<Arc<Sftp>>>>;

type Sessions = Arc<Mutex<HashMap<Uuid, SessionHandle>>>;

pub struct SessionManager {
    store: Arc<Store>,
    secrets: Arc<dyn SecretStore>,
    sessions: Sessions,
}

impl SessionManager {
    pub fn new(store: Arc<Store>, secrets: Arc<dyn SecretStore>) -> Self {
        Self {
            store,
            secrets,
            sessions: Arc::default(),
        }
    }

    /// Starts a session and returns at once; progress arrives through `emit`.
    /// The last event is always [`SessionEvent::Closed`].
    ///
    /// Must be called from within a tokio runtime.
    pub fn open(&self, request: OpenRequest, emit: Emit) -> Result<Uuid> {
        let host = self.store.host(request.host_id)?;
        if let Some(id) = request.endpoint_id {
            if !host.endpoints.iter().any(|e| e.id == id) {
                return Err(CoreError::NotFound("endpoint"));
            }
        }

        let id = Uuid::now_v7();
        // Unbounded so that `write` never blocks and keystrokes keep their order.
        let (input_tx, input_rx) = mpsc::unbounded_channel();
        let (host_key_tx, host_key_rx) = mpsc::channel(1);
        let (secret_tx, secret_rx) = mpsc::channel(1);
        let cancel = Arc::new(Notify::new());
        let sftp_slot = SftpSlot::default();

        lock(&self.sessions).insert(
            id,
            SessionHandle {
                input: input_tx,
                host_key: host_key_tx,
                secret: secret_tx,
                cancel: cancel.clone(),
                sftp: sftp_slot.clone(),
            },
        );

        let task = SessionTask {
            host,
            request,
            store: self.store.clone(),
            secrets: self.secrets.clone(),
            emit: emit.clone(),
            input: input_rx,
            secret_answers: secret_rx,
            sftp: sftp_slot.clone(),
        };
        let sessions = self.sessions.clone();

        tokio::spawn(async move {
            let outcome = tokio::select! {
                outcome = task.run(host_key_rx) => outcome,
                _ = cancel.notified() => Err(CoreError::Cancelled),
            };
            lock(&sessions).remove(&id);
            // Dropping the task closed the connection; stop its transfers.
            let sftp = sftp_slot.lock().unwrap_or_else(|e| e.into_inner()).take();
            if let Some(sftp) = sftp {
                sftp.shutdown();
            }
            emit(match outcome {
                Ok(exit_status) => SessionEvent::Closed {
                    reason: None,
                    exit_status,
                },
                Err(CoreError::Cancelled) => SessionEvent::Closed {
                    reason: None,
                    exit_status: None,
                },
                Err(e) => SessionEvent::Closed {
                    reason: Some(e.to_string()),
                    exit_status: None,
                },
            });
        });

        Ok(id)
    }

    /// Sends keyboard input. Input for a session that has already ended is
    /// dropped silently: the UI may still be flushing keystrokes.
    pub fn write(&self, session_id: Uuid, data: Vec<u8>) {
        if let Some(session) = lock(&self.sessions).get(&session_id) {
            let _ = session.input.send(Input::Data(data));
        }
    }

    pub fn resize(&self, session_id: Uuid, cols: u32, rows: u32) {
        if let Some(session) = lock(&self.sessions).get(&session_id) {
            let _ = session.input.send(Input::Resize { cols, rows });
        }
    }

    pub fn close(&self, session_id: Uuid) {
        if let Some(session) = lock(&self.sessions).get(&session_id) {
            session.cancel.notify_one();
        }
    }

    pub fn answer_host_key(&self, session_id: Uuid, accept: bool) -> Result<()> {
        let sessions = lock(&self.sessions);
        let session = sessions
            .get(&session_id)
            .ok_or(CoreError::NotFound("sesión"))?;
        let _ = session.host_key.try_send(accept);
        Ok(())
    }

    pub fn answer_secret(
        &self,
        session_id: Uuid,
        secret: Option<String>,
        remember: bool,
    ) -> Result<()> {
        let sessions = lock(&self.sessions);
        let session = sessions
            .get(&session_id)
            .ok_or(CoreError::NotFound("sesión"))?;
        let _ = session.secret.try_send(SecretAnswer { secret, remember });
        Ok(())
    }

    /// The SFTP side of a session of kind `sftp`, once it is ready.
    pub fn sftp(&self, session_id: Uuid) -> Result<Arc<Sftp>> {
        lock(&self.sessions)
            .get(&session_id)
            .and_then(|s| s.sftp.lock().unwrap_or_else(|e| e.into_inner()).clone())
            .ok_or(CoreError::NotFound("sesión SFTP"))
    }

    pub fn active_sessions(&self) -> usize {
        lock(&self.sessions).len()
    }
}

fn lock(sessions: &Sessions) -> std::sync::MutexGuard<'_, HashMap<Uuid, SessionHandle>> {
    sessions.lock().unwrap_or_else(|e| e.into_inner())
}

struct SessionTask {
    host: Host,
    request: OpenRequest,
    store: Arc<Store>,
    secrets: Arc<dyn SecretStore>,
    emit: Emit,
    input: mpsc::UnboundedReceiver<Input>,
    secret_answers: mpsc::Receiver<SecretAnswer>,
    sftp: SftpSlot,
}

impl SessionTask {
    /// Runs the whole session; returns the remote exit status if there was one.
    async fn run(mut self, host_key_answers: mpsc::Receiver<bool>) -> Result<Option<u32>> {
        let (endpoint, stream) = self.reach().await?;
        self.status(Stage::Connecting, Some(&endpoint));

        let config = Arc::new(client::Config {
            keepalive_interval: Some(KEEPALIVE),
            keepalive_max: 3,
            nodelay: true,
            ..Default::default()
        });
        let handler = ClientHandler {
            address: endpoint.address.clone(),
            port: endpoint.port,
            store: self.store.clone(),
            emit: self.emit.clone(),
            answers: host_key_answers,
        };
        let mut session = client::connect_stream(config, stream, handler).await?;

        self.status(Stage::Authenticating, Some(&endpoint));
        self.authenticate(&mut session).await?;

        if self.request.kind == SessionKind::Sftp {
            return self.run_sftp(session, &endpoint).await;
        }

        let mut channel = session.channel_open_session().await?;
        channel
            .request_pty(false, TERM, self.request.cols, self.request.rows, 0, 0, &[])
            .await?;
        channel.request_shell(false).await?;
        self.connected(&endpoint);

        let mut exit_status = None;
        loop {
            tokio::select! {
                message = channel.wait() => match message {
                    Some(ChannelMsg::Data { data }) => self.emit_data(&data),
                    Some(ChannelMsg::ExtendedData { data, .. }) => self.emit_data(&data),
                    Some(ChannelMsg::ExitStatus { exit_status: code }) => exit_status = Some(code),
                    Some(ChannelMsg::Close) | None => break,
                    Some(_) => {}
                },
                input = self.input.recv() => match input {
                    Some(Input::Data(bytes)) => channel.data_bytes(bytes).await?,
                    Some(Input::Resize { cols, rows }) => {
                        channel.window_change(cols, rows, 0, 0).await?;
                    }
                    None => break,
                },
            }
        }

        let _ = session
            .disconnect(Disconnect::ByApplication, "", "en")
            .await;
        Ok(exit_status)
    }

    /// Opens the `sftp` subsystem and keeps the connection alive while the
    /// UI works through [`SessionManager::sftp`].
    async fn run_sftp(
        &mut self,
        session: client::Handle<ClientHandler>,
        endpoint: &Endpoint,
    ) -> Result<Option<u32>> {
        let channel = session.channel_open_session().await?;
        channel.request_subsystem(true, "sftp").await?;
        let sftp = SftpSession::new(channel.into_stream()).await.map_err(|e| {
            CoreError::Sftp(trf!(
                "El servidor no ofrece SFTP ({e})",
                "The server does not offer SFTP ({e})"
            ))
        })?;
        let sftp = Sftp::new(sftp, self.emit.clone());
        let home = sftp.home().await;
        *self.sftp.lock().unwrap_or_else(|e| e.into_inner()) = Some(sftp);
        self.connected(endpoint);
        (self.emit)(SessionEvent::SftpReady { home });

        while !session.is_closed() {
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        Err(CoreError::Sftp(
            tr("Se perdió la conexión", "The connection was lost").to_string(),
        ))
    }

    async fn reach(&self) -> Result<(Endpoint, TcpStream)> {
        match self.request.endpoint_id {
            Some(id) => {
                let endpoint = self
                    .host
                    .endpoints
                    .iter()
                    .find(|e| e.id == id)
                    .cloned()
                    .ok_or(CoreError::NotFound("endpoint"))?;
                self.status(Stage::Connecting, Some(&endpoint));
                let stream = probe::connect(&endpoint).await?;
                Ok((endpoint, stream))
            }
            None => {
                self.status(Stage::Probing, None);
                probe::first_reachable(&self.host.endpoints).await
            }
        }
    }

    async fn authenticate(&mut self, session: &mut client::Handle<ClientHandler>) -> Result<()> {
        let username = self.host.username.clone();
        let key = match self.host.auth.clone() {
            AuthMethod::Password => return self.authenticate_password(session).await,
            AuthMethod::Key { key_id } => {
                let missing = |_| {
                    CoreError::Invalid(
                        tr(
                            "La clave guardada de este host ya no existe. Edita el host y elige otra.",
                            "The saved key for this host no longer exists. Edit the host and choose another one.",
                        )
                        .into(),
                    )
                };
                let saved = self.store.key(key_id).map_err(missing)?.passphrase_saved;
                let material = self.store.key_material(key_id).map_err(missing)?;
                self.unlock_key(
                    KeySource::Saved(material),
                    Remembered::Key { key_id, saved },
                )
                .await?
            }
            AuthMethod::KeyFile { path } => {
                let saved = self.host.password_saved;
                self.unlock_key(
                    KeySource::File(expand_home(&path)),
                    Remembered::Host { saved },
                )
                .await?
            }
        };

        let hash = session.best_supported_rsa_hash().await?.flatten();
        let result = session
            .authenticate_publickey(
                username.as_str(),
                PrivateKeyWithHashAlg::new(Arc::new(key), hash),
            )
            .await?;
        if result.success() {
            Ok(())
        } else {
            Err(CoreError::AuthFailed)
        }
    }

    async fn authenticate_password(
        &mut self,
        session: &mut client::Handle<ClientHandler>,
    ) -> Result<()> {
        let username = self.host.username.clone();
        let slot = Remembered::Host {
            saved: self.host.password_saved,
        };
        let mut saved = self.recall(slot)?;
        let mut retry = false;
        for _ in 0..MAX_SECRET_ATTEMPTS {
            let (password, remember) = match saved.take() {
                Some(password) => (password, false),
                None => self.ask_secret(SecretKind::Password, retry).await?,
            };
            let result = session
                .authenticate_password(username.as_str(), password.as_str())
                .await?;
            if result.success() {
                if remember {
                    self.remember(slot, &password)?;
                }
                return Ok(());
            }
            retry = true;
        }
        Err(CoreError::AuthFailed)
    }

    /// Decodes a private key, asking for its passphrase if it has one.
    async fn unlock_key(&mut self, source: KeySource, slot: Remembered) -> Result<PrivateKey> {
        match source.clone().decode(None).await {
            Ok(key) => return Ok(key),
            Err(russh::keys::Error::KeyIsEncrypted) => {}
            Err(e) => return Err(CoreError::KeyUnreadable(e.to_string())),
        }

        // A passphrase stored with the key comes first; if it no longer opens
        // the key, the one remembered on this computer gets its turn.
        if let Remembered::Key { key_id, .. } = slot {
            if let Some(shared) = self.store.key_passphrase(key_id) {
                if let Ok(key) = source.clone().decode(Some(shared.to_string())).await {
                    return Ok(key);
                }
            }
        }

        let mut saved = self.recall(slot)?;
        let mut retry = false;
        for _ in 0..MAX_SECRET_ATTEMPTS {
            let (passphrase, remember) = match saved.take() {
                Some(passphrase) => (passphrase, false),
                None => self.ask_secret(SecretKind::Passphrase, retry).await?,
            };
            if let Ok(key) = source.clone().decode(Some(passphrase.clone())).await {
                if remember {
                    self.remember(slot, &passphrase)?;
                }
                return Ok(key);
            }
            retry = true;
        }
        Err(CoreError::KeyUnreadable(
            tr("passphrase incorrecta", "wrong passphrase").into(),
        ))
    }

    async fn ask_secret(&mut self, kind: SecretKind, retry: bool) -> Result<(String, bool)> {
        (self.emit)(SessionEvent::SecretPrompt { kind, retry });
        match self.secret_answers.recv().await {
            Some(SecretAnswer {
                secret: Some(secret),
                remember,
            }) => Ok((secret, remember)),
            _ => Err(CoreError::Cancelled),
        }
    }

    /// The secret stored for `slot`, if one was remembered.
    fn recall(&self, slot: Remembered) -> Result<Option<String>> {
        match slot {
            Remembered::Host { saved: true } => self.secrets.get(Secret::Host(self.host.id)),
            Remembered::Key {
                key_id,
                saved: true,
            } => self.secrets.get(Secret::KeyPassphrase(key_id)),
            _ => Ok(None),
        }
    }

    fn remember(&mut self, slot: Remembered, secret: &str) -> Result<()> {
        match slot {
            Remembered::Host { .. } => {
                self.secrets.set(Secret::Host(self.host.id), secret)?;
                self.store.set_password_saved(self.host.id, true)?;
            }
            Remembered::Key { key_id, .. } => {
                self.secrets.set(Secret::KeyPassphrase(key_id), secret)?;
                self.store.set_key_passphrase_saved(key_id, true)?;
            }
        }
        Ok(())
    }

    /// The session is usable: remember when, then tell the UI.
    fn connected(&self, endpoint: &Endpoint) {
        // Only feeds the "recently used" order; never worth failing over.
        let _ = self.store.touch_host(self.host.id);
        self.status(Stage::Connected, Some(endpoint));
    }

    fn status(&self, stage: Stage, endpoint: Option<&Endpoint>) {
        (self.emit)(SessionEvent::Status {
            stage,
            endpoint_label: endpoint.map(|e| {
                if e.label.is_empty() {
                    format!("{}:{}", e.address, e.port)
                } else {
                    e.label.clone()
                }
            }),
        });
    }

    fn emit_data(&self, data: &[u8]) {
        (self.emit)(SessionEvent::Data {
            data: BASE64.encode(data),
        });
    }
}

/// Where a remembered password or passphrase is kept.
#[derive(Clone, Copy)]
enum Remembered {
    /// Per host: its password, or the passphrase of its local key file.
    Host { saved: bool },
    /// Per saved key, shared by every host that uses it.
    Key { key_id: Uuid, saved: bool },
}

#[derive(Clone)]
enum KeySource {
    /// Text of a key stored in the app.
    Saved(zeroize::Zeroizing<String>),
    /// A key file on this computer.
    File(PathBuf),
}

impl KeySource {
    /// Key parsing and passphrase derivation are CPU-bound, so they run off
    /// the async executor.
    async fn decode(
        self,
        passphrase: Option<String>,
    ) -> std::result::Result<PrivateKey, russh::keys::Error> {
        tokio::task::spawn_blocking(move || match self {
            KeySource::Saved(text) => {
                russh::keys::decode_secret_key(text.as_str(), passphrase.as_deref())
            }
            KeySource::File(path) => russh::keys::load_secret_key(path, passphrase.as_deref()),
        })
        .await
        .unwrap_or(Err(russh::keys::Error::CouldNotReadKey))
    }
}

fn expand_home(path: &str) -> PathBuf {
    let rest = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\"));
    match (rest, home_dir()) {
        (Some(rest), Some(home)) => home.join(rest),
        _ => PathBuf::from(path),
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

/// Verifies the server host key against the keys the user has accepted,
/// asking the user when it is unknown or has changed.
struct ClientHandler {
    address: String,
    port: u16,
    store: Arc<Store>,
    emit: Emit,
    answers: mpsc::Receiver<bool>,
}

impl client::Handler for ClientHandler {
    type Error = CoreError;

    async fn check_server_key(
        &mut self,
        server_key: &russh::keys::PublicKeyOrCertificate,
    ) -> Result<bool> {
        let key = match server_key {
            russh::keys::PublicKeyOrCertificate::PublicKey { key, .. } => key.clone(),
            russh::keys::PublicKeyOrCertificate::Certificate(cert) => {
                PublicKey::from(cert.public_key().clone())
            }
        };
        let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();
        let key_type = key.algorithm().to_string();

        let known = self.store.known_host(&self.address, self.port);
        if known.as_ref().is_some_and(|k| k.fingerprint == fingerprint) {
            return Ok(true);
        }

        (self.emit)(SessionEvent::HostKeyPrompt {
            host: self.address.clone(),
            port: self.port,
            key_type: key_type.clone(),
            fingerprint: fingerprint.clone(),
            previous_fingerprint: known.map(|k| k.fingerprint),
        });

        if self.answers.recv().await != Some(true) {
            return Err(CoreError::HostKeyRejected);
        }
        self.store.trust_host(KnownHost {
            address: self.address.clone(),
            port: self.port,
            key_type,
            fingerprint,
        })?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_serialize_as_documented() {
        let json = serde_json::to_value(SessionEvent::Status {
            stage: Stage::Probing,
            endpoint_label: None,
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "type": "status", "stage": "probing", "endpoint_label": null })
        );

        let json = serde_json::to_value(SessionEvent::SecretPrompt {
            kind: SecretKind::Passphrase,
            retry: true,
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "type": "secret_prompt", "kind": "passphrase", "retry": true })
        );

        let json = serde_json::to_value(SessionEvent::Closed {
            reason: None,
            exit_status: Some(0),
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "type": "closed", "reason": null, "exit_status": 0 })
        );
    }

    #[test]
    fn expands_home_prefix_only() {
        let home = home_dir().expect("home directory");
        assert_eq!(
            expand_home("~/.ssh/id_ed25519"),
            home.join(".ssh/id_ed25519")
        );
        assert_eq!(expand_home("/etc/key"), PathBuf::from("/etc/key"));
        assert_eq!(expand_home("~other/key"), PathBuf::from("~other/key"));
    }
}
