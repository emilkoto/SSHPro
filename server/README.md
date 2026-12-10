# SSHPro server

Self-hosted backend for SSHPro: a **zero-knowledge** sync server. Clients encrypt everything end to end; the server only stores opaque blobs and the minimum metadata (emails, team membership, roles, revisions). HTTP contract in [`../api/openapi.yaml`](../api/openapi.yaml); design in [`../docs/crypto.md`](../docs/crypto.md) and [`../docs/sync.md`](../docs/sync.md).

It is a single static Go binary with a SQLite database in a data directory. It needs nothing else.

## 1. Configuration

Everything is configured with environment variables (template in [`.env.example`](.env.example)):

| Variable | Required | Description |
|---|---|---|
| `SSHPRO_PEPPER` or `SSHPRO_PEPPER_FILE` | yes (one of the two) | Base64 secret of at least 32 random bytes. The server does not start without it. |
| `SSHPRO_BOOTSTRAP_TOKEN` | first time only | Allows registering the **first** user, who becomes the server administrator. Minimum 16 characters. It stops having any effect as soon as a user exists. |
| `SSHPRO_LISTEN` | no (`127.0.0.1:8080`) | Listen address. |
| `SSHPRO_DATA_DIR` | no (`./data`) | Directory for the database and the backups. |
| `SSHPRO_TLS_CERT`, `SSHPRO_TLS_KEY` | no | If both are set, the server serves HTTPS directly (TLS 1.2 or higher). |
| `SSHPRO_TRUST_PROXY` | no (`false`) | With `true`, rate limiting uses the last entry of `X-Forwarded-For` and the update URLs honor `X-Forwarded-Proto`. Enable it **only** if the sole way in is a reverse proxy of yours. |
| `SSHPRO_UPDATES_DIR` | no (`<SSHPRO_DATA_DIR>/updates`) | Folder with the app updates (section 5). It is only read; it may not exist. With Docker Compose it is always the `updates/` folder next to `docker-compose.yml`. |

### Generating the pepper and the bootstrap token

```sh
openssl rand -base64 48   # SSHPRO_PEPPER
openssl rand -hex 24      # SSHPRO_BOOTSTRAP_TOKEN
```

**The pepper is critical.** It is used to compute the HMAC of the authentication and recovery keys before storing them:

- It is not in the database or in the backups: **store it separately** (the company password manager).
- If it is lost or changed, **nobody can sign in or recover their account**. The encrypted data is still there, but there is no way to authenticate.
- Do not commit it to the repository or paste it into tickets or chats.

## 2. Startup

### With Docker Compose (recommended)

```sh
cd server
cp .env.example .env      # fill in SSHPRO_PEPPER and SSHPRO_BOOTSTRAP_TOKEN
chmod 600 .env
docker compose up -d --build
curl http://127.0.0.1:8080/healthz      # {"status":"ok","version":"..."}
```

The container runs unprivileged (user 65532), with a read-only file system and the data in the `sshpro-data` volume. It publishes the port on `127.0.0.1` only.

### Deploying to a server

The server only needs Docker with the Compose plugin. The image is published at `ghcr.io/emilkoto/sshpro-server` for `linux/amd64` and `linux/arm64`, so nothing is built there: two files are enough.

```sh
mkdir -p /opt/sshpro/updates && cd /opt/sshpro     # updates/: app updates (section 5)
curl -fsSLO https://raw.githubusercontent.com/emilkoto/SSHPro/main/server/docker-compose.yml
curl -fsSL -o .env https://raw.githubusercontent.com/emilkoto/SSHPro/main/server/.env.example
chmod 600 .env                                     # fill in SSHPRO_PEPPER and SSHPRO_BOOTSTRAP_TOKEN
docker compose pull && docker compose up -d
```

`SSHPRO_VERSION` in `.env` pins a version (for example `1.0.0`); without it you get the latest one. To update, change it (or leave it unset) and run `docker compose pull && docker compose up -d` again; the data stays in the `sshpro-data` volume.

To build the image on the server instead, copy this whole folder there and use `docker compose up -d --build`.

For machines to reach it over the VPN, add the server's address **inside the VPN** to `.env` and bring it up again:

```sh
SSHPRO_PUBLISH=10.8.0.1:8080
```

The URL to enter in the app is then `http://10.8.0.1:8080`: traffic goes over plain HTTP, protected only by the VPN tunnel (and the content already travels end-to-end encrypted).

### Binary

```sh
cd server
go build -o bin/sshpro-server ./cmd/sshpro-server
set -a; . ./.env; set +a
./bin/sshpro-server
```

### HTTPS

Outside a VPN, always use HTTPS. Two options:

1. **Reverse proxy or VPN in front** (Caddy, nginx, Traefik…): the server listens on plain HTTP on loopback. If the proxy is the only access, set `SSHPRO_TRUST_PROXY=true` and make sure the proxy adds `X-Forwarded-For` and `X-Forwarded-Proto`.
2. **Direct TLS**: set `SSHPRO_TLS_CERT` and `SSHPRO_TLS_KEY` (for example with a certificate from your internal CA, which is then loaded in the app's settings).

Never expose the plain HTTP port outside the machine.

## 3. First user and invitations

Registration is always done by **the app**, because it is the app that generates and encrypts the keys; a useful account cannot be created with `curl`.

1. Start the server with `SSHPRO_BOOTSTRAP_TOKEN` set.
2. In the app: *Settings → Account*, add the server URL, open the *Set up a new server* tab and paste the bootstrap token into the *Server bootstrap code* field. That user becomes the **server administrator**.
3. Save the **recovery key** the app shows. Without the password or the recovery key, the personal team is unrecoverable (this is intentional).
4. Remove `SSHPRO_BOOTSTRAP_TOKEN` from `.env` and restart. It is no longer needed (and even if it stayed, the server ignores it as long as any user exists).

For the remaining users, the server administrator creates one invitation per person (from the app, or with the API):

```sh
curl -X POST https://sshpro.example.internal/v1/admin/invites \
  -H "Authorization: Bearer $ACCESS_TOKEN" -H "Content-Type: application/json" \
  -d '{"email":"person@example.com"}'
```

The response includes `token` **only once**. The invitation is valid for that email, a single use and 7 days. `GET /v1/admin/invites` lists the pending ones and `DELETE /v1/admin/invites/{invite_id}` revokes them. Creating another invitation for the same email replaces the previous one.

## 4. User administration

Besides inviting, the server administrator can **create accounts directly** with a temporary password. As always, this is done from the app: it is the administrator's client that generates the new user's keys; the server only stores opaque material and hashes.

| Operation | Effect |
|---|---|
| `POST /v1/admin/users` | Creates the account (with `must_change_password`), its personal team and, optionally, adds it to shared teams of which the administrator is an admin. Does not open a session. |
| `GET /v1/admin/users` | Lists all accounts by email: status, public key and teams. Never returns encrypted keys or hashes. |
| `PATCH /v1/admin/users/{user_id}` | `{"disabled": true}` disables the account and closes all its sessions instantly; `false` re-enables it. `{"is_server_admin": true|false}` grants or removes server administration. |
| `POST /v1/admin/users/{user_id}/reset` | For someone who lost both the password **and** the recovery key: new keys and a temporary password. |

Rules:

- **Temporary password.** On the first sign-in the app replaces *all* the key material (`POST /v1/me/rekey`): password, key pair, recovery key and team keys. Until then the account can only query `GET /v1/me`, make that change and sign out; everything else responds `403 password_change_required`. The administrator knew the temporary password, but not the keys the user generates afterwards.
- **Disabled account.** It cannot sign in (`403 account_disabled`, only if the password is correct; with a wrong one the response is the usual `401`) or use or refresh tokens, and it cannot recover with the recovery key either. Its data and team memberships are not touched. If its cryptographic access to a team must also be withdrawn, rotate that team's key.
- **Nobody modifies themselves** (`409 cannot_modify_self`) and there is always at least one active server administrator left (`409 last_admin`).
- **A reset destroys data.** The previous private key is lost, so the user's personal team is emptied (its items become tombstones and sync like any deletion) and gets a new key. In shared teams the user keeps only those the administrator gives back with the key wrapped again; they leave the rest. If that would leave a team with members but without any admin, the whole operation is rejected (`409 last_admin`); a team left without members is deleted.

The invitations from the previous section keep working the same way; both paths coexist.

## 5. App updates

The server also distributes the desktop app's updates. It neither builds nor signs them: it only serves the files you put in a folder (`updates/` next to `docker-compose.yml`; with the binary, `SSHPRO_UPDATES_DIR`, by default `<data>/updates`).

The folder contains a `manifest.json` and the packages it names, all at the top level:

```json
{
  "version": "0.2.0",
  "notes": "Free text",
  "pub_date": "2026-12-04T10:00:00Z",
  "platforms": {
    "darwin-aarch64": { "file": "SSHPro_0.2.0_aarch64.app.tar.gz", "signature": "…" },
    "windows-x86_64": { "file": "SSHPro_0.2.0_x64-setup.exe", "signature": "…" }
  }
}
```

- `version`: the version being offered. It is the app that compares it with the installed one and decides whether to update.
- `platforms`: one entry per platform (`<target>-<arch>`) with the file name and its signature (the contents of the `.sig` the build generates).
- `notes` and `pub_date` (RFC 3339) are optional.

### Publishing a version

None of this has to be written by hand. On the machine where the build is done, [`scripts/make-update.sh`](../scripts/make-update.sh) generates the signed packages and the `manifest.json` in `dist/updates/`; publishing means copying the contents of that folder:

```sh
scripts/make-update.sh --notes "What changes"
rsync -a dist/updates/ user@server:/opt/sshpro/updates/
```

**No restart is needed**: the server reads the manifest on every request and the apps see the new version on their next check. Details:

- Create the `updates/` folder before the first `docker compose up` (otherwise Docker creates it owned by root and `rsync` will not be able to write to it). Empty or without a manifest is fine: there are simply no updates.
- The container mounts it read-only and reads it as an unprivileged user: the usual permissions are enough (`644` on the files, `755` on the folder).
- Packages from earlier versions can be deleted: only those named by the current manifest are served.
- If the manifest is not valid (broken JSON, no `version`, an entry without a signature or with a file name that is not a plain name), the server ignores it entirely, responds as if there were no update and reports it **once** in the log (`update manifest unusable`). Once fixed, it is read again on its own.

### What it exposes

| Route | Response |
|---|---|
| `GET /v1/updates/{target}/{arch}` | `200` with the version, the signature and the download URL, or `204` if there is nothing for that platform (no manifest, platform missing, invalid manifest or a package that has not been copied yet). |
| `GET /v1/updates/files/{name}` | The package, with support for partial downloads. `404` for anything not named in the current manifest. |

Both are **public**, with no token: an app that is not signed in must be able to update too. They have a generous per-IP limit. The download URL is built with the host of the request itself, and with `https` if the server serves TLS or if `SSHPRO_TRUST_PROXY=true` and the proxy sends `X-Forwarded-Proto: https`. Downloads are not subject to the 120 s limit of the other responses: they are only cut off if the client stops receiving data for one minute, so an installer over a slow VPN finishes.

### The signing key does not live here

Packages are signed at build time, with a private key that stays **with whoever builds**; the app carries the public key inside and rejects any package whose signature does not match. The server never needs that private key: do not copy it to it. That is why a compromised server cannot slip in a malicious update; the worst it can do is not offer the new ones.

## 6. Backups and restore

The server makes a daily backup with `VACUUM INTO` at `<data>/backups/sshpro-YYYYMMDD-HHMMSS.db` (UTC time) and keeps the **14** most recent. Each file is a complete, consistent SQLite database, taken hot.

- The backups live on the same disk: **copy them elsewhere** (rsync, restic, volume snapshot…). With Docker: `docker compose cp sshpro:/data/backups ./backups`.
- They contain the same as the database: encrypted blobs, emails, public keys and hashes. They do not contain the pepper. Treat them as confidential all the same.
- Keep the pepper alongside the recovery plan, but **not** in the same place as the backups.

### Restoring

```sh
docker compose stop sshpro                    # or stop the binary
cd <data directory>
mv sshpro.db sshpro.db.broken
rm -f sshpro.db-wal sshpro.db-shm             # important: do not mix in the old WAL
cp backups/sshpro-YYYYMMDD-HHMMSS.db sshpro.db
chmod 600 sshpro.db
docker compose start sshpro
```

Use the **same pepper** the server had when the backup was made. After restoring:

- Clients whose cursor is ahead of the server receive `410` and do a full resync on their own; the changes they still have pending are uploaded again.
- Sessions created after the backup stop being valid: those users sign in again.
- Anything written to the server after the backup that no client retains is lost.

## 7. Automatic maintenance

Every hour the server:

- deletes tombstones older than 90 days (clients with an earlier cursor receive `410` and resync);
- deletes expired sessions (60 days without use) and expired invitations;
- checks whether the daily backup is due.

Schema migrations are embedded in the binary and applied automatically at startup.

## 8. Security: what the server does

- It never stores or logs authentication keys, tokens or request bodies. It stores `HMAC-SHA256(pepper, key)` and `SHA-256(token)`.
- 15-minute access token; per-device refresh token that rotates on every use. Reusing one that has already been rotated revokes that device.
- Rate limiting per email and per IP on `prelogin`, `login` and recovery (`429` with `Retry-After`). It lives in memory: it resets with the process.
- `prelogin` and `login` do not reveal whether an email exists, nor whether an account is disabled except to whoever presents its correct password.
- The logs (JSON on stdout) only carry method, route, status, duration and IP.
- Anyone who does not belong to a team receives `404`, just as if it did not exist.
- The update routes are public, but they only serve the files the manifest names; the authenticity of an update is verified by the app with the signature (section 5).

What the server **cannot** do: read hosts, SSH keys or team names. Nor recover the data of someone who loses their password: that is what each user's recovery key is for. A reset by an administrator (section 4) gives back access to the account, not to what was encrypted.

## 9. Development

```sh
gofmt -l .            # must print nothing
go vet ./...
go test -race ./...
```

Structure:

| Path | Contents |
|---|---|
| `cmd/sshpro-server` | Startup, HTTP/TLS server, graceful shutdown |
| `internal/config` | Configuration from the environment |
| `internal/httpapi` | Routes, validation, authentication, rate limiting, app updates |
| `internal/store` | Persistence contract (interface and types) |
| `internal/store/sqlite` | SQLite implementation and migrations |
| `internal/jobs` | Periodic purge and backups |
