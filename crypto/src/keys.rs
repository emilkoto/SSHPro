//! User, team and recovery keys (docs/crypto.md §2, §4, §6).

use crypto_box::aead::OsRng;
use crypto_box::{PublicKey, SecretKey};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::error::{CryptoError, Result};
use crate::kdf::expand;
use crate::{base32, context, envelope, random_array, KEY_LEN};

/// 16-byte identifier (a UUID) as stored on the server.
pub type Id = [u8; 16];

const TEAM_KEY_LABEL: &[u8] = b"sshpro/v1/team-key";
const FINGERPRINT_LABEL: &[u8] = b"sshpro/v1/fingerprint";
const FINGERPRINT_BYTES: usize = 10;

/// The user's X25519 key pair. Team keys are wrapped for its public half.
pub struct UserKeypair(SecretKey);

impl UserKeypair {
    pub fn generate() -> Result<Self> {
        Ok(Self(SecretKey::from_bytes(random_array()?)))
    }

    pub fn public_key(&self) -> [u8; KEY_LEN] {
        self.0.public_key().to_bytes()
    }

    /// Encrypts the private key under a key-encryption key (from the password
    /// or from the recovery key), bound to this user's id.
    pub fn seal(&self, kek: &[u8; KEY_LEN], user_id: &Id) -> Result<Vec<u8>> {
        let secret = Zeroizing::new(self.0.to_bytes());
        envelope::seal(kek, 0, &user_key_aad(user_id), secret.as_ref())
    }

    pub fn open(kek: &[u8; KEY_LEN], user_id: &Id, blob: &[u8]) -> Result<Self> {
        let secret = envelope::open(kek, &user_key_aad(user_id), blob)?;
        let bytes: [u8; KEY_LEN] = secret
            .as_slice()
            .try_into()
            .map_err(|_| CryptoError::Decrypt)?;
        Ok(Self(SecretKey::from_bytes(bytes)))
    }
}

fn user_key_aad(user_id: &Id) -> Vec<u8> {
    [context::USER_KEY_AAD, user_id].concat()
}

/// A short code two people can compare over another channel to confirm the
/// server handed out the right public key before a team key is shared.
pub fn public_key_fingerprint(public_key: &[u8; KEY_LEN]) -> String {
    let digest = Sha256::new()
        .chain_update(FINGERPRINT_LABEL)
        .chain_update(public_key)
        .finalize();
    base32::grouped(&base32::encode(&digest[..FINGERPRINT_BYTES]))
}

/// A team's symmetric key. Every item of the team is encrypted with it.
pub struct TeamKey {
    version: u32,
    key: Zeroizing<[u8; KEY_LEN]>,
}

impl TeamKey {
    /// `version` starts at 1 and increases by one on every rotation.
    pub fn generate(version: u32) -> Result<Self> {
        Ok(Self {
            version,
            key: Zeroizing::new(random_array()?),
        })
    }

    pub fn version(&self) -> u32 {
        self.version
    }

    /// Wraps the key for one member (anonymous sealed box to their public
    /// key). The team id and version travel inside, so the server cannot
    /// relabel a wrapped key as belonging to another team or version.
    pub fn wrap_for(&self, team_id: &Id, member_public_key: &[u8; KEY_LEN]) -> Result<Vec<u8>> {
        let mut plain = Zeroizing::new(Vec::with_capacity(TEAM_KEY_LABEL.len() + 16 + 4 + KEY_LEN));
        plain.extend_from_slice(TEAM_KEY_LABEL);
        plain.extend_from_slice(team_id);
        plain.extend_from_slice(&self.version.to_be_bytes());
        plain.extend_from_slice(self.key.as_ref());
        PublicKey::from_bytes(*member_public_key)
            .seal(&mut OsRng, &plain)
            .map_err(|_| CryptoError::Decrypt)
    }

    /// Unwraps a key the server says is `expected_version` of `team_id`.
    pub fn unwrap(
        keypair: &UserKeypair,
        team_id: &Id,
        expected_version: u32,
        wrapped: &[u8],
    ) -> Result<Self> {
        let plain = Zeroizing::new(
            keypair
                .0
                .unseal(wrapped)
                .map_err(|_| CryptoError::Decrypt)?,
        );
        let rest = plain
            .strip_prefix(TEAM_KEY_LABEL)
            .and_then(|rest| rest.strip_prefix(team_id.as_slice()))
            .ok_or(CryptoError::Decrypt)?;
        if rest.len() != 4 + KEY_LEN {
            return Err(CryptoError::Decrypt);
        }
        let version = u32::from_be_bytes([rest[0], rest[1], rest[2], rest[3]]);
        if version != expected_version {
            return Err(CryptoError::KeyVersion {
                expected: expected_version,
                found: version,
            });
        }
        let mut key = Zeroizing::new([0u8; KEY_LEN]);
        key.copy_from_slice(&rest[4..]);
        Ok(Self { version, key })
    }

    /// Encrypts one item. The team, the item and the key version are bound
    /// into the ciphertext, so the server cannot move a blob elsewhere.
    pub fn encrypt_item(&self, team_id: &Id, item_id: &Id, plaintext: &[u8]) -> Result<Vec<u8>> {
        envelope::seal(
            &self.key,
            self.version,
            &item_aad(team_id, item_id, self.version),
            plaintext,
        )
    }

    pub fn decrypt_item(
        &self,
        team_id: &Id,
        item_id: &Id,
        blob: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>> {
        let found = envelope::key_version(blob)?;
        if found != self.version {
            return Err(CryptoError::KeyVersion {
                expected: self.version,
                found,
            });
        }
        envelope::open(&self.key, &item_aad(team_id, item_id, self.version), blob)
    }

    #[cfg(test)]
    pub(crate) fn from_bytes(version: u32, key: [u8; KEY_LEN]) -> Self {
        Self {
            version,
            key: Zeroizing::new(key),
        }
    }
}

/// The key version of an item blob, to choose which [`TeamKey`] to use.
pub fn item_key_version(blob: &[u8]) -> Result<u32> {
    envelope::key_version(blob)
}

fn item_aad(team_id: &Id, item_id: &Id, key_version: u32) -> Vec<u8> {
    [
        context::ITEM_AAD,
        team_id.as_slice(),
        item_id.as_slice(),
        &key_version.to_be_bytes(),
    ]
    .concat()
}

/// The recovery key shown once at sign-up. It can restore the account when
/// the password is forgotten.
pub struct RecoveryKey(Zeroizing<[u8; KEY_LEN]>);

impl RecoveryKey {
    pub fn generate() -> Result<Self> {
        Ok(Self(Zeroizing::new(random_array()?)))
    }

    /// Text for the user to print or store: 13 dash-separated groups.
    pub fn to_display(&self) -> Zeroizing<String> {
        Zeroizing::new(base32::grouped(&base32::encode(self.0.as_ref())))
    }

    /// Parses what the user typed; case, spaces and dashes are ignored.
    pub fn parse(text: &str) -> Result<Self> {
        let bytes =
            Zeroizing::new(base32::decode(text).ok_or(CryptoError::Format("not a recovery key"))?);
        let key: [u8; KEY_LEN] = bytes
            .as_slice()
            .try_into()
            .map_err(|_| CryptoError::Format("not a recovery key"))?;
        Ok(Self(Zeroizing::new(key)))
    }

    /// Proves knowledge of the recovery key to the server.
    pub fn auth_key(&self) -> Zeroizing<[u8; KEY_LEN]> {
        expand(&self.0, context::RECOVERY_AUTH)
    }

    /// Encrypts the second copy of the user's private key.
    pub fn kek(&self) -> Zeroizing<[u8; KEY_LEN]> {
        expand(&self.0, context::RECOVERY_KEK)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEAM: Id = [1; 16];
    const OTHER_TEAM: Id = [2; 16];
    const ITEM: Id = [3; 16];
    const OTHER_ITEM: Id = [4; 16];
    const USER: Id = [5; 16];

    #[test]
    fn private_key_round_trips_only_with_the_right_kek_and_user() {
        let keypair = UserKeypair::generate().unwrap();
        let kek = [7; KEY_LEN];
        let blob = keypair.seal(&kek, &USER).unwrap();

        let opened = UserKeypair::open(&kek, &USER, &blob).unwrap();
        assert_eq!(opened.public_key(), keypair.public_key());

        assert!(matches!(
            UserKeypair::open(&[8; KEY_LEN], &USER, &blob),
            Err(CryptoError::Decrypt)
        ));
        assert!(
            matches!(
                UserKeypair::open(&kek, &[6; 16], &blob),
                Err(CryptoError::Decrypt)
            ),
            "a private key blob must not open under another user id"
        );
    }

    #[test]
    fn team_key_reaches_only_the_member_it_was_wrapped_for() {
        let alice = UserKeypair::generate().unwrap();
        let bob = UserKeypair::generate().unwrap();
        let team_key = TeamKey::generate(1).unwrap();
        let wrapped = team_key.wrap_for(&TEAM, &alice.public_key()).unwrap();

        let unwrapped = TeamKey::unwrap(&alice, &TEAM, 1, &wrapped).unwrap();
        assert_eq!(unwrapped.key, team_key.key);
        assert!(matches!(
            TeamKey::unwrap(&bob, &TEAM, 1, &wrapped),
            Err(CryptoError::Decrypt)
        ));
    }

    #[test]
    fn a_wrapped_team_key_cannot_be_relabelled_by_the_server() {
        let alice = UserKeypair::generate().unwrap();
        let wrapped = TeamKey::generate(1)
            .unwrap()
            .wrap_for(&TEAM, &alice.public_key())
            .unwrap();

        assert!(matches!(
            TeamKey::unwrap(&alice, &OTHER_TEAM, 1, &wrapped),
            Err(CryptoError::Decrypt)
        ));
        assert_eq!(
            TeamKey::unwrap(&alice, &TEAM, 2, &wrapped).err(),
            Some(CryptoError::KeyVersion {
                expected: 2,
                found: 1
            })
        );
    }

    #[test]
    fn items_are_bound_to_their_team_item_and_key_version() {
        let key = TeamKey::from_bytes(1, [9; KEY_LEN]);
        let blob = key
            .encrypt_item(&TEAM, &ITEM, b"{\"kind\":\"host\"}")
            .unwrap();

        assert_eq!(item_key_version(&blob).unwrap(), 1);
        assert_eq!(
            &key.decrypt_item(&TEAM, &ITEM, &blob).unwrap()[..],
            b"{\"kind\":\"host\"}"
        );
        assert_eq!(
            key.decrypt_item(&OTHER_TEAM, &ITEM, &blob),
            Err(CryptoError::Decrypt)
        );
        assert_eq!(
            key.decrypt_item(&TEAM, &OTHER_ITEM, &blob),
            Err(CryptoError::Decrypt)
        );

        // Same key bytes under another version number: the header no longer
        // matches, and rewriting the header breaks the authenticated data.
        let same_bytes_v2 = TeamKey::from_bytes(2, [9; KEY_LEN]);
        assert_eq!(
            same_bytes_v2.decrypt_item(&TEAM, &ITEM, &blob),
            Err(CryptoError::KeyVersion {
                expected: 2,
                found: 1
            })
        );
        let mut relabelled = blob.clone();
        relabelled[1..5].copy_from_slice(&2u32.to_be_bytes());
        assert_eq!(
            same_bytes_v2.decrypt_item(&TEAM, &ITEM, &relabelled),
            Err(CryptoError::Decrypt)
        );
    }

    #[test]
    fn rotation_makes_old_blobs_unreadable_with_the_new_key() {
        let old = TeamKey::generate(1).unwrap();
        let new = TeamKey::generate(2).unwrap();
        let blob = old.encrypt_item(&TEAM, &ITEM, b"secret").unwrap();
        assert!(new.decrypt_item(&TEAM, &ITEM, &blob).is_err());

        let reencrypted = new
            .encrypt_item(
                &TEAM,
                &ITEM,
                &old.decrypt_item(&TEAM, &ITEM, &blob).unwrap(),
            )
            .unwrap();
        assert_eq!(
            &new.decrypt_item(&TEAM, &ITEM, &reencrypted).unwrap()[..],
            b"secret"
        );
        assert!(old.decrypt_item(&TEAM, &ITEM, &reencrypted).is_err());
    }

    #[test]
    fn recovery_key_survives_being_written_down_and_typed_back() {
        let key = RecoveryKey::generate().unwrap();
        let shown = key.to_display();
        assert_eq!(shown.split('-').count(), 13);

        let typed = shown.to_lowercase().replace('-', " ");
        let parsed = RecoveryKey::parse(&typed).unwrap();
        assert_eq!(parsed.auth_key(), key.auth_key());
        assert_eq!(parsed.kek(), key.kek());
        assert_ne!(key.auth_key(), key.kek());

        assert!(RecoveryKey::parse("ABCD-EFGH").is_err());
        assert!(RecoveryKey::parse("not a key at all!").is_err());
    }

    #[test]
    fn recovery_restores_the_private_key() {
        let keypair = UserKeypair::generate().unwrap();
        let recovery = RecoveryKey::generate().unwrap();
        let blob = keypair.seal(&recovery.kek(), &USER).unwrap();

        let typed_back = RecoveryKey::parse(&recovery.to_display()).unwrap();
        let restored = UserKeypair::open(&typed_back.kek(), &USER, &blob).unwrap();
        assert_eq!(restored.public_key(), keypair.public_key());
    }

    #[test]
    fn fingerprints_are_short_stable_and_key_specific() {
        let a = public_key_fingerprint(&[1; KEY_LEN]);
        assert_eq!(a, public_key_fingerprint(&[1; KEY_LEN]));
        assert_ne!(a, public_key_fingerprint(&[2; KEY_LEN]));
        assert_eq!(a.len(), 19, "{a}");
        assert_eq!(a.split('-').count(), 4);
    }
}
