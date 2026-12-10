//! Account and synchronisation with the backend (`docs/sync.md`).
//!
//! [`SyncEngine`] owns the backend session (server choice, access and
//! refresh tokens) and runs the sync cycle: refresh the account, then for
//! each team upload pending changes and download new ones.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::json;
use sshpro_crypto::{
    public_key_fingerprint, KdfParams, MasterKey, RecoveryKey, TeamKey, UserKeypair,
};
use tokio::sync::Notify;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::error::{CoreError, Result};
use crate::i18n::tr;
use crate::model::{AccountState, AdminUser, Member, Role, SyncState, SyncStatus, Team, TeamGrant};
use crate::remote::{self, b64, Client, Method};
use crate::secrets::{Secret, SecretStore};
use crate::store::{AccountInfo, Store};
use crate::trf;

pub const MIN_PASSWORD_CHARS: usize = 10;

const PUSH_MAX_CHANGES: usize = 100;
const PUSH_MAX_BYTES: usize = 4 << 20;
const PULL_LIMIT: usize = 500;
const SYNC_INTERVAL: Duration = Duration::from_secs(60);
const CHANGE_DEBOUNCE: Duration = Duration::from_secs(2);
const MAX_BACKOFF: Duration = Duration::from_secs(300);
/// Refresh the access token this long before it expires.
const TOKEN_MARGIN: Duration = Duration::from_secs(30);

#[derive(Debug, Clone)]
pub enum SyncEvent {
    Status(SyncStatus),
    /// Synchronisation changed the vault: the UI should reload it.
    VaultChanged,
}

type Listener = Arc<dyn Fn(SyncEvent) + Send + Sync>;

#[derive(Default)]
struct Session {
    /// Server in use; cleared on a network failure so the list is retried.
    base: Option<String>,
    access: Option<(String, Instant)>,
}

struct StatusCore {
    state: SyncState,
    last_sync: Option<u64>,
    message: Option<String>,
    server: Option<String>,
}

pub struct SyncEngine {
    store: Arc<Store>,
    secrets: Arc<dyn SecretStore>,
    client: Client,
    session: tokio::sync::Mutex<Session>,
    /// Only one cycle runs at a time.
    cycle: tokio::sync::Mutex<()>,
    status: Mutex<StatusCore>,
    listener: Mutex<Option<Listener>>,
    wake: Notify,
    immediate: AtomicBool,
    /// The server no longer accepts this device's session.
    expired: AtomicBool,
    device_name: String,
}

impl SyncEngine {
    pub fn new(
        store: Arc<Store>,
        secrets: Arc<dyn SecretStore>,
        device_name: String,
    ) -> Result<Arc<Self>> {
        let signed_in = store.account().is_some();
        let engine = Arc::new(Self {
            client: Client::new()?,
            session: tokio::sync::Mutex::new(Session::default()),
            cycle: tokio::sync::Mutex::new(()),
            status: Mutex::new(StatusCore {
                state: if signed_in {
                    SyncState::Offline
                } else {
                    SyncState::Local
                },
                last_sync: None,
                message: None,
                server: None,
            }),
            listener: Mutex::new(None),
            wake: Notify::new(),
            immediate: AtomicBool::new(false),
            expired: AtomicBool::new(false),
            device_name,
            store,
            secrets,
        });
        // Weak: the store outlives nothing here, but a strong reference
        // would form a cycle and leak both.
        let weak = Arc::downgrade(&engine);
        engine.store.set_change_listener(Arc::new(move || {
            if let Some(engine) = weak.upgrade() {
                engine.emit_status();
                engine.wake.notify_one();
            }
        }));
        Ok(engine)
    }

    pub fn set_listener(&self, listener: Listener) {
        *lock(&self.listener) = Some(listener);
    }

    // ----- state ---------------------------------------------------------

    pub fn account_state(&self) -> AccountState {
        let account = self.store.account();
        AccountState {
            signed_in: account.is_some(),
            must_change_password: account.as_ref().is_some_and(|a| a.must_change_password),
            needs_login: account.is_some() && self.expired.load(Ordering::SeqCst),
            key_fingerprint: account
                .as_ref()
                .map(|_| public_key_fingerprint(&self.store.public_key())),
            email: account.as_ref().map(|a| a.email.clone()),
            is_server_admin: account.is_some_and(|a| a.is_server_admin),
            device_name: self.device_name.clone(),
            servers: self.store.servers(),
        }
    }

    pub fn status(&self) -> SyncStatus {
        let core = lock(&self.status);
        SyncStatus {
            state: core.state,
            pending: if core.state == SyncState::Local {
                0
            } else {
                self.store.pending_count()
            },
            conflicts: self.store.conflict_count(),
            last_sync: core.last_sync,
            message: core.message.clone(),
            server: core.server.clone(),
        }
    }

    fn set_status(&self, state: SyncState, message: Option<String>) {
        {
            let mut core = lock(&self.status);
            core.state = state;
            core.message = message;
            if state == SyncState::Synced {
                core.last_sync = Some(now_secs());
            }
        }
        self.emit_status();
    }

    fn emit_status(&self) {
        self.emit(SyncEvent::Status(self.status()));
    }

    fn emit(&self, event: SyncEvent) {
        let listener = lock(&self.listener).clone();
        if let Some(listener) = listener {
            listener(event);
        }
    }

    // ----- servers -------------------------------------------------------

    pub async fn set_servers(&self, servers: &[String]) -> Result<AccountState> {
        let mut normalized = Vec::new();
        for server in servers {
            let server = remote::normalize_server(server)?;
            if !normalized.contains(&server) {
                normalized.push(server);
            }
        }
        self.store.set_servers(&normalized)?;
        self.session.lock().await.base = None;
        self.sync_now();
        Ok(self.account_state())
    }

    pub async fn check_server(&self, url: &str) -> Result<String> {
        self.client.health(&remote::normalize_server(url)?).await
    }

    /// The first configured server that answers, preferring the last one
    /// that worked.
    async fn base(&self, session: &mut Session) -> Result<String> {
        if let Some(base) = &session.base {
            return Ok(base.clone());
        }
        let mut candidates = self.store.servers();
        if candidates.is_empty() {
            return Err(CoreError::Invalid(
                tr(
                    "Configura primero la URL del servidor",
                    "Set the server URL first",
                )
                .into(),
            ));
        }
        if let Some(last) = self.store.last_server() {
            if let Some(pos) = candidates.iter().position(|c| *c == last) {
                let last = candidates.remove(pos);
                candidates.insert(0, last);
            }
        }
        for candidate in candidates {
            if self.client.health(&candidate).await.is_ok() {
                self.store.set_last_server(&candidate)?;
                lock(&self.status).server = Some(candidate.clone());
                session.base = Some(candidate.clone());
                return Ok(candidate);
            }
        }
        Err(CoreError::Network(
            tr("ningún servidor responde", "no server is responding").into(),
        ))
    }

    // ----- session -------------------------------------------------------

    fn install_tokens(&self, session: &mut Session, tokens: &remote::Tokens) -> Result<()> {
        // The refresh token is single-use: store the new one before anything
        // else can fail.
        self.secrets
            .set(Secret::RefreshToken, &tokens.refresh_token)?;
        self.expired.store(false, Ordering::SeqCst);
        session.access = Some((
            tokens.access_token.clone(),
            Instant::now() + Duration::from_secs(tokens.expires_in),
        ));
        Ok(())
    }

    async fn access(&self, session: &mut Session, base: &str, force: bool) -> Result<String> {
        if !force {
            if let Some((token, expires)) = &session.access {
                if *expires > Instant::now() + TOKEN_MARGIN {
                    return Ok(token.clone());
                }
            }
        }
        let Some(refresh) = self.secrets.get(Secret::RefreshToken)? else {
            self.expired.store(true, Ordering::SeqCst);
            return Err(CoreError::SessionExpired);
        };
        let result: Result<remote::Tokens> = self
            .client
            .call(
                Method::POST,
                base,
                "/v1/auth/refresh",
                None,
                Some(&json!({ "refresh_token": refresh })),
            )
            .await;
        match result {
            Ok(tokens) => {
                self.install_tokens(session, &tokens)?;
                Ok(tokens.access_token)
            }
            Err(CoreError::Server { status: 401, .. }) => {
                session.access = None;
                self.secrets.delete(Secret::RefreshToken)?;
                self.expired.store(true, Ordering::SeqCst);
                Err(CoreError::SessionExpired)
            }
            Err(e) => Err(e),
        }
    }

    /// An authenticated request. Holding the session lock for its duration
    /// keeps token refreshes from racing each other (a reused refresh token
    /// would revoke the device).
    async fn authed<B: Serialize + ?Sized, R: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        body: Option<&B>,
    ) -> Result<R> {
        if self.store.account().is_none() {
            return Err(CoreError::NotSignedIn);
        }
        let mut session = self.session.lock().await;
        let base = self.base(&mut session).await?;
        let token = self.access(&mut session, &base, false).await?;
        let first = self
            .client
            .call(method.clone(), &base, path, Some(&token), body)
            .await;
        let result = match first {
            Err(CoreError::Server { status: 401, .. }) => {
                let token = self.access(&mut session, &base, true).await?;
                self.client
                    .call(method, &base, path, Some(&token), body)
                    .await
            }
            other => other,
        };
        if matches!(&result, Err(e) if e.is_network()) {
            session.base = None;
        }
        result
    }

    // ----- sign-up, sign-in, sign-out -----------------------------------

    /// Creates the account from this device's identity and returns the
    /// recovery key, which is shown once and never stored.
    pub async fn register(
        &self,
        email: &str,
        password: &str,
        invite_token: &str,
    ) -> Result<Zeroizing<String>> {
        let email = check_email(email)?;
        check_password(password)?;
        if self.store.account().is_some() {
            return Err(CoreError::Invalid(
                tr("Ya hay una sesión iniciada", "You are already signed in").into(),
            ));
        }
        let mut session = self.session.lock().await;
        let base = self.base(&mut session).await?;
        let identity = self.store.identity()?;

        let store = self.store.clone();
        let password = Zeroizing::new(password.to_string());
        let material = blocking(move || {
            let kdf = KdfParams::generate()?;
            let master = MasterKey::derive(&password, &kdf)?;
            let recovery = RecoveryKey::generate()?;
            Ok((
                remote::Kdf::from_params(&kdf),
                b64::encode(master.auth_key().as_ref()),
                store.seal_keypair(&master.kek())?,
                store.seal_keypair(&recovery.kek())?,
                b64::encode(recovery.auth_key().as_ref()),
                recovery.to_display(),
            ))
        })
        .await?;
        let (kdf, auth_key, enc_private_key, enc_recovery, recovery_auth_key, recovery_text) =
            material;

        let body = json!({
            "invite_token": invite_token.trim(),
            "user_id": identity.user_id,
            "email": email,
            "auth_key": auth_key,
            "kdf": kdf,
            "public_key": b64::encode(&identity.public_key),
            "enc_private_key": b64::encode(&enc_private_key),
            "enc_private_key_recovery": b64::encode(&enc_recovery),
            "recovery_auth_key": recovery_auth_key,
            "personal_team": {
                "id": identity.personal_team,
                "wrapped_key": b64::encode(&identity.personal_wrapped_key),
            },
            "device_name": self.device_name,
        });
        let created: remote::Session = self
            .client
            .call(Method::POST, &base, "/v1/auth/register", None, Some(&body))
            .await?;

        self.install_tokens(&mut session, &created.tokens)?;
        self.store.set_account(AccountInfo {
            email: created.account.email,
            is_server_admin: created.account.is_server_admin,
            device_id: created.device_id,
            must_change_password: false,
        })?;
        drop(session);
        self.set_status(SyncState::Syncing, None);
        self.sync_now();
        Ok(recovery_text)
    }

    pub async fn login(&self, email: &str, password: &str) -> Result<AccountState> {
        let email = check_email(email)?;
        if password.is_empty() {
            return Err(CoreError::Invalid(
                tr("Escribe la contraseña", "Enter the password").into(),
            ));
        }
        let mut session = self.session.lock().await;
        let base = self.base(&mut session).await?;

        let kdf: remote::Kdf = self
            .client
            .call(
                Method::POST,
                &base,
                "/v1/auth/prelogin",
                None,
                Some(&json!({ "email": email })),
            )
            .await?;
        let params = kdf.to_params()?;
        let password = Zeroizing::new(password.to_string());
        let (auth_key, kek) = blocking(move || {
            let master = MasterKey::derive(&password, &params).map_err(|_| {
                CoreError::Crypto(
                    tr(
                        "el servidor pide parámetros de derivación de clave no admitidos",
                        "the server asks for unsupported key-derivation parameters",
                    )
                    .into(),
                )
            })?;
            Ok((b64::encode(master.auth_key().as_ref()), master.kek()))
        })
        .await?;

        let opened: remote::Session = self
            .client
            .call(
                Method::POST,
                &base,
                "/v1/auth/login",
                None,
                Some(&json!({
                    "email": email,
                    "auth_key": auth_key,
                    "device_name": self.device_name,
                })),
            )
            .await?;

        // The server is not trusted: the private key must open with our
        // password and match the public key it claims for this account.
        let keypair = UserKeypair::open(
            &kek,
            opened.account.user_id.as_bytes(),
            &opened.account.enc_private_key,
        )
        .ok()
        .filter(|k| k.public_key().as_slice() == opened.account.public_key.as_slice());
        let adopted = match keypair {
            Some(keypair) => self
                .store
                .adopt_account(&opened.account, keypair, opened.device_id),
            None => Err(CoreError::Crypto(
                tr(
                    "la clave de la cuenta no coincide con la contraseña",
                    "the account key does not match the password",
                )
                .into(),
            )),
        };
        if let Err(e) = adopted {
            // Do not leave a device session behind on the server.
            let _: Result<()> = self
                .client
                .call(
                    Method::POST,
                    &base,
                    "/v1/auth/logout",
                    Some(&opened.tokens.access_token),
                    None::<&()>,
                )
                .await;
            return Err(e);
        }
        self.install_tokens(&mut session, &opened.tokens)?;
        drop(session);
        self.emit(SyncEvent::VaultChanged);
        self.set_status(SyncState::Syncing, None);
        self.sync_now();
        Ok(self.account_state())
    }

    /// Signs out and erases the account's data from this device. Refused
    /// while changes are waiting to be uploaded, unless `force`.
    pub async fn logout(&self, force: bool) -> Result<()> {
        if self.store.account().is_none() {
            return Ok(());
        }
        let pending = self.store.pending_count();
        if pending > 0 && !force {
            return Err(CoreError::Invalid(trf!(
                "Hay {pending} cambios sin subir al servidor. Si cierras sesión ahora se perderán.",
                "There are {pending} changes not yet uploaded to the server. If you sign out now they will be lost."
            )));
        }
        // Wait for a running cycle so it cannot write after the wipe.
        let _cycle = self.cycle.lock().await;
        // Best effort: without network the device session simply expires.
        let _: Result<()> = self
            .authed(Method::POST, "/v1/auth/logout", None::<&()>)
            .await;

        let mut session = self.session.lock().await;
        session.access = None;
        self.secrets.delete(Secret::RefreshToken)?;
        for id in self.store.flagged_ids() {
            let _ = self.secrets.delete(Secret::Host(id));
            let _ = self.secrets.delete(Secret::KeyPassphrase(id));
        }
        self.store.reset_to_local()?;
        self.expired.store(false, Ordering::SeqCst);
        drop(session);
        {
            let mut core = lock(&self.status);
            core.last_sync = None;
            core.server = None;
        }
        self.emit(SyncEvent::VaultChanged);
        self.set_status(SyncState::Local, None);
        Ok(())
    }

    /// First sign-in with a temporary password: sets the user's own
    /// password and replaces the key pair the administrator generated, so
    /// that nobody else has ever seen the user's private key. Returns the
    /// new recovery key.
    pub async fn set_password(&self, current: &str, new: &str) -> Result<Zeroizing<String>> {
        check_password(new)?;
        if current == new {
            return Err(CoreError::Invalid(
                tr(
                    "La contraseña nueva debe ser distinta de la temporal",
                    "The new password must be different from the temporary one",
                )
                .into(),
            ));
        }
        let account = self.store.account().ok_or(CoreError::NotSignedIn)?;
        let user_id = self.store.identity()?.user_id;

        let kdf: remote::Kdf = {
            let mut session = self.session.lock().await;
            let base = self.base(&mut session).await?;
            self.client
                .call(
                    Method::POST,
                    &base,
                    "/v1/auth/prelogin",
                    None,
                    Some(&json!({ "email": account.email })),
                )
                .await?
        };
        let old_params = kdf.to_params()?;
        let (current, new) = (
            Zeroizing::new(current.to_string()),
            Zeroizing::new(new.to_string()),
        );
        let (body, keypair, recovery_text) = {
            let store = self.store.clone();
            blocking(move || {
                let current_auth = MasterKey::derive(&current, &old_params)?.auth_key();
                let fresh = NewCredentials::generate(user_id, &new)?;
                let wrapped: Vec<_> = store
                    .rewrap_all(&fresh.keypair.public_key())?
                    .into_iter()
                    .map(|(team_id, key_version, wrapped)| {
                        json!({
                            "team_id": team_id,
                            "key_version": key_version,
                            "wrapped_key": b64::encode(&wrapped),
                        })
                    })
                    .collect();
                let mut body = fresh.fields.clone();
                let new_auth = body
                    .as_object_mut()
                    .and_then(|fields| fields.remove("auth_key"))
                    .unwrap_or_default();
                body["new_auth_key"] = new_auth;
                body["current_auth_key"] = json!(b64::encode(current_auth.as_ref()));
                body["wrapped_keys"] = json!(wrapped);
                Ok((body, fresh.keypair, fresh.recovery_text))
            })
            .await?
        };

        let updated: remote::Account = self
            .authed(Method::POST, "/v1/me/rekey", Some(&body))
            .await
            .map_err(|e| match e {
                CoreError::Server { status: 401, .. } => CoreError::Invalid(
                    tr(
                        "La contraseña temporal no es correcta",
                        "The temporary password is wrong",
                    )
                    .into(),
                ),
                other => other,
            })?;
        self.store
            .adopt_account(&updated, keypair, account.device_id)?;
        self.emit(SyncEvent::VaultChanged);
        self.sync_now();
        Ok(recovery_text)
    }

    // ----- administration ------------------------------------------------

    pub async fn admin_users(&self) -> Result<Vec<AdminUser>> {
        let users: Vec<remote::WireAdminUser> = self
            .authed(Method::GET, "/v1/admin/users", None::<&()>)
            .await?;
        users.into_iter().map(admin_user).collect()
    }

    /// Creates a user with a temporary password and adds them to `teams`.
    /// The key material made here is replaced on the user's first sign-in.
    pub async fn admin_create_user(
        &self,
        email: &str,
        password: &str,
        is_server_admin: bool,
        teams: &[TeamGrant],
    ) -> Result<AdminUser> {
        let email = check_email(email)?;
        check_password(password)?;
        let user_id = Uuid::now_v7();
        let password = Zeroizing::new(password.to_string());
        let fresh = blocking(move || NewCredentials::generate(user_id, &password)).await?;
        let public_key = fresh.keypair.public_key();

        let personal = Uuid::now_v7();
        let mut body = fresh.fields;
        body["user_id"] = json!(user_id);
        body["email"] = json!(email);
        body["is_server_admin"] = json!(is_server_admin);
        body["personal_team"] = json!({
            "id": personal,
            "wrapped_key": b64::encode(
                &TeamKey::generate(1)?.wrap_for(personal.as_bytes(), &public_key)?
            ),
        });
        body["teams"] = self.grants(teams, &public_key)?;
        let created: remote::WireAdminUser = self
            .authed(Method::POST, "/v1/admin/users", Some(&body))
            .await?;
        admin_user(created)
    }

    pub async fn admin_update_user(
        &self,
        user_id: Uuid,
        disabled: Option<bool>,
        is_server_admin: Option<bool>,
    ) -> Result<AdminUser> {
        let mut body = serde_json::Map::new();
        if let Some(disabled) = disabled {
            body.insert("disabled".into(), json!(disabled));
        }
        if let Some(admin) = is_server_admin {
            body.insert("is_server_admin".into(), json!(admin));
        }
        let updated: remote::WireAdminUser = self
            .authed(
                Method::PATCH,
                &format!("/v1/admin/users/{user_id}"),
                Some(&body),
            )
            .await?;
        admin_user(updated)
    }

    /// Gives a user who lost their password a new temporary one. Their old
    /// key pair is gone, so their personal data cannot be recovered and the
    /// teams they keep are the ones re-granted here.
    pub async fn admin_reset_user(
        &self,
        user_id: Uuid,
        password: &str,
        teams: &[TeamGrant],
    ) -> Result<AdminUser> {
        check_password(password)?;
        let users: Vec<remote::WireAdminUser> = self
            .authed(Method::GET, "/v1/admin/users", None::<&()>)
            .await?;
        let personal = users
            .iter()
            .find(|u| u.user_id == user_id)
            .and_then(|u| u.teams.iter().find(|t| t.personal))
            .ok_or(CoreError::NotFound("usuario"))?;

        let password = Zeroizing::new(password.to_string());
        let fresh = blocking(move || NewCredentials::generate(user_id, &password)).await?;
        let public_key = fresh.keypair.public_key();
        let version = personal.key_version + 1;

        let mut body = fresh.fields;
        body["personal_team"] = json!({
            "key_version": version,
            "wrapped_key": b64::encode(
                &TeamKey::generate(version)?.wrap_for(personal.team_id.as_bytes(), &public_key)?
            ),
        });
        body["teams"] = self.grants(teams, &public_key)?;
        let updated: remote::WireAdminUser = self
            .authed(
                Method::POST,
                &format!("/v1/admin/users/{user_id}/reset"),
                Some(&body),
            )
            .await?;
        admin_user(updated)
    }

    /// Team keys wrapped for a user's public key, as the API expects them.
    fn grants(&self, teams: &[TeamGrant], public_key: &[u8; 32]) -> Result<serde_json::Value> {
        let mut grants = Vec::new();
        for grant in teams {
            let (key_version, wrapped) = self.store.wrap_team_key(grant.team_id, public_key)?;
            grants.push(json!({
                "team_id": grant.team_id,
                "role": grant.role.as_str(),
                "key_version": key_version,
                "wrapped_key": b64::encode(&wrapped),
            }));
        }
        Ok(json!(grants))
    }

    // ----- teams ---------------------------------------------------------

    /// Removes a member. The team key is rotated and every item encrypted
    /// again, so the removed user's copy of the old key opens nothing new.
    pub async fn remove_member(&self, team_id: Uuid, user_id: Uuid) -> Result<()> {
        if self.store.identity()?.user_id == user_id {
            return Err(CoreError::Invalid(
                tr(
                    "No puedes quitarte a ti mismo del team",
                    "You cannot remove yourself from the team",
                )
                .into(),
            ));
        }
        let path = format!("/v1/teams/{team_id}/rotate-key");
        // Retried once if someone else wrote to the team meanwhile.
        for attempt in 0..2 {
            // The rotation must start from the team's latest state.
            self.sync_once().await?;
            let members: Vec<remote::WireMember> = self
                .authed(
                    Method::GET,
                    &format!("/v1/teams/{team_id}/members"),
                    None::<&()>,
                )
                .await?;
            if !members.iter().any(|m| m.user_id == user_id) {
                return Err(CoreError::NotFound("miembro"));
            }
            let remaining = members
                .iter()
                .filter(|m| m.user_id != user_id)
                .map(|m| Ok((m.user_id, public_key_array(&m.public_key)?)))
                .collect::<Result<Vec<_>>>()?;
            let rotation = self.store.rotation(team_id, &remaining)?;
            let body = json!({
                "base_seq": rotation.base_seq,
                "new_key_version": rotation.new_key_version,
                "wrapped_keys": rotation.wrapped_keys.iter().map(|(user, wrapped)| json!({
                    "user_id": user, "wrapped_key": b64::encode(wrapped),
                })).collect::<Vec<_>>(),
                "remove_members": [user_id],
                "items": rotation.items.iter().map(|(id, blob)| json!({
                    "id": id, "blob": b64::encode(blob),
                })).collect::<Vec<_>>(),
            });
            let result: Result<remote::Membership> =
                self.authed(Method::POST, &path, Some(&body)).await;
            match result {
                Ok(_) => {
                    // The new key and the re-encrypted items come down here.
                    self.sync_once().await?;
                    return Ok(());
                }
                Err(CoreError::Server { status: 409, .. }) if attempt == 0 => continue,
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    pub async fn set_role(&self, team_id: Uuid, user_id: Uuid, role: Role) -> Result<Member> {
        let updated: remote::WireMember = self
            .authed(
                Method::PATCH,
                &format!("/v1/teams/{team_id}/members/{user_id}"),
                Some(&json!({ "role": role.as_str() })),
            )
            .await?;
        member(updated)
    }

    pub async fn delete_team(&self, team_id: Uuid) -> Result<()> {
        let _: () = self
            .authed(Method::DELETE, &format!("/v1/teams/{team_id}"), None::<&()>)
            .await?;
        // The membership is gone from the account: this drops the team here.
        self.sync_once().await
    }

    pub async fn create_team(&self, name: &str) -> Result<Team> {
        if name.trim().is_empty() {
            return Err(CoreError::Invalid(
                tr(
                    "El nombre del team no puede estar vacío",
                    "The team name cannot be empty",
                )
                .into(),
            ));
        }
        let (id, wrapped) = self.store.new_team_material()?;
        let membership: remote::Membership = self
            .authed(
                Method::POST,
                "/v1/teams",
                Some(&json!({ "id": id, "wrapped_key": b64::encode(&wrapped) })),
            )
            .await?;
        self.store.add_team(&membership)?;
        self.store.rename_team(id, name)
    }

    pub async fn members(&self, team_id: Uuid) -> Result<Vec<Member>> {
        let members: Vec<remote::WireMember> = self
            .authed(
                Method::GET,
                &format!("/v1/teams/{team_id}/members"),
                None::<&()>,
            )
            .await?;
        members.into_iter().map(member).collect()
    }

    /// Adds an existing user to a team, wrapping the team key for the
    /// public key the server reports for them.
    pub async fn add_member(&self, team_id: Uuid, email: &str, role: Role) -> Result<Member> {
        let email = check_email(email)?;
        let user: remote::PublicUser = self
            .authed(
                Method::POST,
                "/v1/users/lookup",
                Some(&json!({ "email": email })),
            )
            .await?;
        let public_key = public_key_array(&user.public_key)?;
        let (key_version, wrapped) = self.store.wrap_team_key(team_id, &public_key)?;
        let added: remote::WireMember = self
            .authed(
                Method::POST,
                &format!("/v1/teams/{team_id}/members"),
                Some(&json!({
                    "user_id": user.user_id,
                    "role": role.as_str(),
                    "key_version": key_version,
                    "wrapped_key": b64::encode(&wrapped),
                })),
            )
            .await?;
        member(added)
    }

    pub async fn create_invite(&self, email: &str) -> Result<remote::Invite> {
        let email = check_email(email)?;
        self.authed(
            Method::POST,
            "/v1/admin/invites",
            Some(&json!({ "email": email })),
        )
        .await
    }

    // ----- sync cycle ----------------------------------------------------

    /// Asks for a cycle right now (no debounce).
    pub fn sync_now(&self) {
        self.immediate.store(true, Ordering::SeqCst);
        self.wake.notify_one();
    }

    /// Background loop: a cycle at start, after local changes, on request
    /// and every minute; exponential back-off while the server is away.
    pub async fn run(self: Arc<Self>) {
        let mut backoff = Duration::from_secs(5);
        loop {
            let wait = if self.store.account().is_none() {
                Duration::from_secs(3600)
            } else {
                match self.sync_once().await {
                    Err(e) if e.is_network() => {
                        backoff = (backoff * 2).min(MAX_BACKOFF);
                        backoff
                    }
                    _ => {
                        backoff = Duration::from_secs(5);
                        SYNC_INTERVAL
                    }
                }
            };
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = self.wake.notified() => {
                    if !self.immediate.swap(false, Ordering::SeqCst) {
                        tokio::time::sleep(CHANGE_DEBOUNCE).await;
                    }
                }
            }
            self.immediate.store(false, Ordering::SeqCst);
        }
    }

    /// Runs one cycle and publishes its outcome as the sync status.
    pub async fn sync_once(&self) -> Result<()> {
        let _cycle = self.cycle.lock().await;
        if self.store.account().is_none() {
            self.set_status(SyncState::Local, None);
            return Ok(());
        }
        if self.store.account().is_some_and(|a| a.must_change_password) {
            let e = CoreError::Invalid(
                tr(
                    "Antes tienes que elegir tu contraseña",
                    "You have to choose your password first",
                )
                .into(),
            );
            self.set_status(SyncState::Error, Some(e.to_string()));
            return Err(e);
        }
        self.set_status(SyncState::Syncing, None);
        let mut changed = false;
        let result = self.cycle(&mut changed).await;
        if changed {
            self.emit(SyncEvent::VaultChanged);
        }
        match &result {
            Ok(()) => self.set_status(SyncState::Synced, None),
            Err(e) if e.is_network() => self.set_status(SyncState::Offline, Some(e.to_string())),
            Err(e) => self.set_status(SyncState::Error, Some(e.to_string())),
        }
        result
    }

    async fn cycle(&self, changed: &mut bool) -> Result<()> {
        // A rotated team key shows up as `stale_key`: refresh and go again.
        for _ in 0..3 {
            let account: remote::Account = self.authed(Method::GET, "/v1/me", None::<&()>).await?;
            *changed |= self.store.apply_account(&account)?;

            let mut stale = false;
            for (team_id, cursor) in self.store.sync_teams()? {
                stale |= self.push(team_id, changed).await?;
                self.pull(team_id, cursor, changed).await?;
            }
            if !stale {
                return Ok(());
            }
        }
        Ok(())
    }

    /// Uploads a team's pending changes. Returns true on `stale_key`.
    async fn push(&self, team_id: Uuid, changed: &mut bool) -> Result<bool> {
        let path = format!("/v1/teams/{team_id}/changes");
        // Bounded: each round settles its batch unless the user keeps editing.
        for _ in 0..50 {
            let changes = self
                .store
                .dirty_changes(team_id, PUSH_MAX_CHANGES, PUSH_MAX_BYTES)?;
            if changes.is_empty() {
                return Ok(false);
            }
            let response: remote::PushResponse = self
                .authed(Method::POST, &path, Some(&json!({ "changes": changes })))
                .await?;
            let summary = self
                .store
                .apply_push(team_id, &changes, &response.results)?;
            *changed |= summary.changed;
            if summary.stale_key {
                return Ok(true);
            }
        }
        Ok(false)
    }

    async fn pull(&self, team_id: Uuid, mut cursor: i64, changed: &mut bool) -> Result<()> {
        // `Some` while doing a full resynchronisation: ids seen so far.
        let mut resync: Option<HashSet<Uuid>> = None;
        loop {
            let path = format!("/v1/teams/{team_id}/changes?since={cursor}&limit={PULL_LIMIT}");
            let page: remote::PullResponse =
                match self.authed(Method::GET, &path, None::<&()>).await {
                    Ok(page) => page,
                    // The cursor is outside what the server keeps.
                    Err(CoreError::Server { status: 410, .. }) if resync.is_none() => {
                        cursor = 0;
                        resync = Some(HashSet::new());
                        continue;
                    }
                    // No longer a member: the next cycle removes the team.
                    Err(CoreError::Server {
                        status: 403 | 404, ..
                    }) => return Ok(()),
                    Err(e) => return Err(e),
                };
            if let Some(seen) = &mut resync {
                seen.extend(page.items.iter().map(|i| i.id));
            }
            *changed |= self
                .store
                .apply_pull(team_id, &page.items, page.next_cursor)?;
            cursor = page.next_cursor;
            if !page.has_more {
                break;
            }
        }
        if let Some(seen) = resync {
            *changed |= self.store.finish_resync(team_id, &seen)?;
        }
        Ok(())
    }
}

/// Credentials and key material for a new password: used when an
/// administrator creates or resets a user, and when a user re-keys.
struct NewCredentials {
    keypair: UserKeypair,
    /// `auth_key`, `kdf`, `public_key`, `enc_private_key`,
    /// `enc_private_key_recovery` and `recovery_auth_key`, ready to send.
    fields: serde_json::Value,
    recovery_text: Zeroizing<String>,
}

impl NewCredentials {
    /// Slow (Argon2id): call it through [`blocking`].
    fn generate(user_id: Uuid, password: &str) -> Result<Self> {
        let kdf = KdfParams::generate()?;
        let master = MasterKey::derive(password, &kdf)?;
        let recovery = RecoveryKey::generate()?;
        let keypair = UserKeypair::generate()?;
        let fields = json!({
            "auth_key": b64::encode(master.auth_key().as_ref()),
            "kdf": remote::Kdf::from_params(&kdf),
            "public_key": b64::encode(&keypair.public_key()),
            "enc_private_key": b64::encode(&keypair.seal(&master.kek(), user_id.as_bytes())?),
            "enc_private_key_recovery":
                b64::encode(&keypair.seal(&recovery.kek(), user_id.as_bytes())?),
            "recovery_auth_key": b64::encode(recovery.auth_key().as_ref()),
        });
        Ok(Self {
            keypair,
            fields,
            recovery_text: recovery.to_display(),
        })
    }
}

fn admin_user(u: remote::WireAdminUser) -> Result<AdminUser> {
    Ok(AdminUser {
        key_fingerprint: public_key_fingerprint(&public_key_array(&u.public_key)?),
        team_ids: u
            .teams
            .iter()
            .filter(|t| !t.personal)
            .map(|t| t.team_id)
            .collect(),
        user_id: u.user_id,
        email: u.email,
        is_server_admin: u.is_server_admin,
        disabled: u.disabled,
        must_change_password: u.must_change_password,
        created_at: u.created_at,
    })
}

/// Runs CPU-heavy work (Argon2id) off the async runtime.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(work).await.map_err(|_| {
        CoreError::Crypto(
            tr(
                "la derivación de clave se interrumpió",
                "the key derivation was interrupted",
            )
            .into(),
        )
    })?
}

fn member(m: remote::WireMember) -> Result<Member> {
    Ok(Member {
        user_id: m.user_id,
        email: m.email,
        role: Role::parse(&m.role).unwrap_or(Role::Readonly),
        key_fingerprint: public_key_fingerprint(&public_key_array(&m.public_key)?),
        added_at: m.added_at,
    })
}

fn public_key_array(bytes: &[u8]) -> Result<[u8; 32]> {
    bytes.try_into().map_err(|_| {
        CoreError::Crypto(
            tr(
                "clave pública con formato incorrecto",
                "malformed public key",
            )
            .into(),
        )
    })
}

fn check_email(email: &str) -> Result<String> {
    let email = email.trim().to_lowercase();
    let valid = email
        .split_once('@')
        .is_some_and(|(user, domain)| !user.is_empty() && domain.contains('.'))
        && !email.chars().any(char::is_whitespace);
    if !valid {
        return Err(CoreError::Invalid(
            tr("El correo no es válido", "The email is not valid").into(),
        ));
    }
    Ok(email)
}

fn check_password(password: &str) -> Result<()> {
    if password.chars().count() < MIN_PASSWORD_CHARS {
        return Err(CoreError::Invalid(trf!(
            "La contraseña debe tener al menos {MIN_PASSWORD_CHARS} caracteres",
            "The password must be at least {MIN_PASSWORD_CHARS} characters long"
        )));
    }
    Ok(())
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}
