# Encryption specification — v1

Goal: the backend stores and syncs data it **cannot read**. Whoever obtains a full copy of the server database gets no hosts, addresses or SSH keys.

All context strings carry the prefix `sshpro/v1/`. Changing any primitive means a new version (`v2`), never modifying `v1`.

## 1. Primitives

| Use | Algorithm | Rust crate |
|---|---|---|
| Derivation from password | Argon2id, m = 64 MiB, t = 3, p = 4, 32-byte output | `argon2` |
| Key separation | HKDF-SHA256 | `hkdf`, `sha2` |
| Symmetric encryption | XChaCha20-Poly1305, random 24-byte nonce | `chacha20poly1305` |
| Key wrapping for a user | X25519 sealed box (compatible with libsodium's `crypto_box_seal`) | `crypto_box` |
| Randomness | System CSPRNG | `rand` (`OsRng`) |
| Memory wiping | — | `zeroize` |

The Argon2id parameters are stored per user, so they can be hardened in the future without breaking existing accounts.

Since the server is not trusted, **the client rejects weak parameters**: memory between 19 MiB and 1 GiB, between 2 and 16 iterations, parallelism between 1 and 16, salt of 16 to 64 bytes. Without this, a compromised server could request a cheap derivation and brute-force the authentication key.

The password is normalized to Unicode NFKC before deriving, so that the same password with accents or "ñ" yields the same key on macOS and on Windows.

## 2. Key hierarchy

```
password + salt (16 bytes, per user)
      │ Argon2id
      ▼
   master key (MK, 32 bytes) ── never leaves the device
      │ HKDF
      ├─ info "sshpro/v1/auth" ─► authentication key (AK) ─► sent to the server at login
      └─ info "sshpro/v1/kek"  ─► encryption key (KEK)    ─► encrypts the user's private key

user's X25519 pair
      ├─ public: in the clear on the server
      └─ private: encrypted with KEK (and another copy with the recovery key)

team key (TK, 32 random bytes, versioned)
      └─ wrapped (sealed box) with each member's public key

items (hosts, categories, SSH keys...)
      └─ encrypted with the TK of the team they belong to
```

Properties:

- AK and KEK are independent: knowing AK (what the server sees) does not allow computing KEK.
- Changing the password only re-encrypts the user's private key; team keys and items are untouched.

## 3. Sign-up and login

**Sign-up** (by invitation only; the first user uses the server's bootstrap token):

1. The client generates `salt`, derives MK → AK and KEK.
2. It generates the X25519 pair and the recovery key (section 4).
3. It generates the TK of their personal team and wraps it for themselves.
4. It sends: email, AK, salt and KDF parameters, public key, encrypted private key (two copies: KEK and recovery), recovery verifier and the wrapped personal TK.

**Login:**

1. `prelogin(email)` → salt and KDF parameters. For nonexistent emails the server returns a deterministic fake salt (`HMAC(server_secret, email)`), so as not to reveal which accounts exist.
2. The client derives AK and sends it.
3. The server compares `HMAC-SHA256(pepper, AK)` with the stored value, in constant time. The `pepper` lives outside the database (environment variable or separate file).
4. It returns session tokens, the encrypted private key and the wrapped TKs.

**Sessions:** opaque access token (15 min) + per-device refresh token, rotating and revocable. Only its SHA-256 hash is stored in the database.

**Protections:** attempt limit per email and per IP; minimum password of 12 characters with a strength check on the client.

## 4. Recovery

At sign-up a **recovery key** (RK, 32 random bytes) is generated and shown only once, in base32 groups, to print or store in a password manager.

- `HKDF(RK, "sshpro/v1/recovery-kek")` encrypts a second copy of the private key.
- `HKDF(RK, "sshpro/v1/recovery-auth")` authenticates the recovery request (the server stores its HMAC with pepper).

With the RK the user sets a new password and keeps everything. Without password or RK:

- Shared teams: an admin removes them and invites them again with a reset account.
- Personal team: **the data is unrecoverable**. This is intentional.

## 5. Format of an encrypted item

Plaintext: JSON of the item, **including its type** (`host`, `category`, `identity`, `ssh_key`, `known_host`, `team_meta`). The server does not know what type of item it stores.

Padding: ISO/IEC 7816-4 (byte `0x80` and zeros) up to a multiple of 256 bytes, so as not to leak exact sizes.

Binary envelope:

```
byte 0        format version = 0x01
bytes 1-4     TK version (u32 big-endian)
bytes 5-28    nonce (24 bytes)
bytes 29-     ciphertext + Poly1305 tag (16 bytes)
```

Authenticated data (AAD):

```
"sshpro/v1/item" ‖ team_id (16 bytes) ‖ item_id (16 bytes) ‖ TK version (u32 BE)
```

The AAD prevents the server from moving a blob to another item or to another team without the client detecting it.

The user's private key uses the same envelope with AAD `"sshpro/v1/user-key" ‖ user_id`.

## 6. Teams: adding, removing and rotation

**Adding a member:** an admin obtains the invitee's public key, wraps the current TK for them and uploads it.

Contents of the wrapped key (inside the sealed box):

```
"sshpro/v1/team-key" ‖ team_id (16 bytes) ‖ version (u32 BE) ‖ TK (32 bytes)
```

The client checks the team and the version when unwrapping, so the server cannot pass a key off as another team's or as another version.

Risk: a compromised server could hand over a fake public key. Mitigation: the app shows the invitee's **public key fingerprint** to confirm it over another channel before accepting. The fingerprint is the first 10 bytes of `SHA-256("sshpro/v1/fingerprint" ‖ public key)` in base32, in four groups (`ABCD-EFGH-IJKL-MNOP`). With a small team this is an acceptable step.

**Removing a member:** the admin's client, in a single atomic operation (`rotate-key`):

1. Generates TK version n+1.
2. Wraps it for the remaining members.
3. Re-encrypts all the team's items with the new TK.

The server rejects writes with an old TK version.

**Important:** rotation prevents reading *new* data, but the removed member could already have copied the SSH keys they saw. After a removal, **the real credentials on the servers must be rotated**. The app will remind you by listing the affected keys.

**Roles:** the "read-only" role is enforced by the server (it rejects their writes). Cryptographically that user has the TK; it is not a cryptographic barrier.

## 7. Local storage

- The local SQLite database stores **the same encrypted blobs** as the server; they are decrypted only in memory.
- The user's private key is stored in the system keychain (Keychain on macOS, Credential Manager on Windows) so the app can be opened without a connection.
- Optional setting: ask for the password when opening the app (nothing is stored in the keychain).
- Decrypted secrets live only in the Rust core, with `zeroize` on drop. **They are never sent to the web interface**: the UI receives names and metadata, not private keys or passwords.

## 8. Transport

- HTTPS mandatory. A custom CA can be loaded in settings (internal backend behind VPN).
- SSH connections go direct from the client to the host; the backend is not involved.
- Verified host fingerprints (`known_host`) are synced as just another encrypted item.

## 9. What the server sees

| In the clear | Encrypted |
|---|---|
| Email, public key, salt and KDF parameters | Host names and addresses, ports, users |
| Team membership and role | Private SSH keys, passphrases, passwords |
| IDs, revisions, dates, size (rounded to 256 bytes) | Categories, tags, notes, known_hosts fingerprints |
| Device name, request IP | Team name (`team_meta`) and type of each item |

## 10. Threat model

| Scenario | Outcome |
|---|---|
| Theft of the server database | No access to content. What remains is a brute-force attack on weak passwords against the encrypted private key, slowed by Argon2id |
| Actively compromised server | Can deny service or return old data; cannot read or forge items. Can try to substitute public keys → fingerprint verification |
| Theft of a powered-off laptop | Local data encrypted; key in the keychain protected by the system session. Revoke the device from another machine |
| Machine with malware and an open session | Out of scope: whoever controls the unlocked machine controls the app |
| Removed member | Loses access to new data; the credentials they knew must be rotated |

## 11. Mandatory tests for the `crypto` crate

- Fixed test vectors for each operation (KDF, HKDF, envelope, sealed box), shared with any future implementation.
- Decryption with altered AAD, altered nonce or one flipped bit → must fail.
- Padding round trip for sizes 0, 255, 256 and 257 bytes.
- Independent security review before phase 5.

Current status: HKDF is cross-checked against an independent implementation (Python `hmac`/`hashlib`) and base32 against the RFC 4648 vectors. The pinned Argon2id value and the rest are regression vectors generated by this same code: they detect accidental changes, but **Argon2id, XChaCha20-Poly1305 and the sealed box still need to be cross-checked against another implementation** (for example libsodium).
