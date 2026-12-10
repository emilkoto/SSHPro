# SSHPro — Analysis and work plan

Self-hosted SSH/SFTP client for the company (Termius replacement).
Status (2026-12-03): **phases 0, 1, 2, 3 and 4 done on macOS** — SSH terminal with saved keys and split; Go backend; cryptography; and the app connected to the backend: account (sign-up by invitation, login, expired session), encrypted local vault in SQLite, sync with conflicts, teams (create, rename, add members) and invitations. Tested end to end against the real server (`core/tests/backend.rs`). **Administration (decision of 2026-12-03: no invitations):** a server administrator creates users with a temporary password and assigns them to teams; the user chooses their password on first access and their personal key is regenerated; deactivate, reset, roles, remove members with key rotation and delete teams. **SFTP (phase 2):** file browser as just another panel, upload/download with queue and cancellation, drag from Finder and text editor (CodeMirror); the engine is tested against a real sshd, the screens only against the simulator. Missing: viewing and resolving conflicts, voluntary password change, recovery with the recovery key and device list; custom CA for TLS; verification on Windows.

Changes of 2026-12-04 (not yet verified on Windows): paste, generate (ed25519, ECDSA, RSA) and delete keys, with their public key; drag hosts into categories; sort by last use, name or order; duplicate and publish hosts; encrypted export and import (`.sshpro`); host search when opening a tab; per-platform terminal copy/paste shortcuts; interface and messages in Spanish and English. Windows installer with `scripts/build-windows.sh`; backend deployable with Docker (`server/README.md`).

## 1. Product summary

- Desktop app for **macOS and Windows** (iOS/Android later, with minimal features).
- SSH terminals in tabs, SFTP browser with drag and drop from Finder/Explorer and a mini editor for remote files.
- Own backend in **Go** with a database: multi-user, profiles, categories, hosts, SSH keys.
- Each host has metadata and **several entry addresses** (VPN1, VPN2, public IP...).
- Works **offline** and syncs when there is a connection. The backend URL is configured in settings (reachable over VPN).

## 2. Recommended stack

| Layer | Choice | Reason |
|---|---|---|
| App shell | **Tauri 2** (Rust core) | Fast startup, small binary, Mac/Windows today and iOS/Android with the same project |
| UI | React + TypeScript | Allows a Termius-like finish with far less effort than a pure Rust GUI |
| Terminal | xterm.js (WebGL rendering) | The most battle-tested emulator (VS Code uses it); building our own is a project in itself |
| SSH / SFTP | `russh` + `russh-sftp` (Rust) | Pure Rust, no OpenSSL/libssh2 dependencies, compiles the same on mobile |
| Editor | CodeMirror 6 | Lightweight, syntax highlighting, enough for a "micro editor" |
| Local data | Encrypted SQLite + system keychain (Keychain / Credential Manager) | Offline mode |
| Backend | Go + SQLite (WAL mode, pure Go driver), REST API (OpenAPI) | More than enough for ~10 users; a single binary and a single file to back up. Data access behind an interface in case PostgreSQL is ever needed |
| Cryptography | Shared Rust crate (Argon2id, X25519, XChaCha20-Poly1305) | A single codebase for desktop and mobile |

**About "frontend in Rust":** the logic (SSH, SFTP, encryption, sync) will indeed be 100 % Rust. What I do not recommend is drawing the interface with a pure Rust GUI (egui, iced, Slint, gpui): there is no mature terminal widget, native drag and drop and the editor would have to be built by hand, and mobile support is weak. Tauri gives Rust performance where it matters and a web UI where it is more productive.

## 3. Architecture

```
┌────────────── App (Tauri) ──────────────┐
│ React UI: hosts, tabs, SFTP, editor     │
│ ─────────── IPC ───────────             │
│ Rust core:                              │
│  · SSH / SFTP sessions (russh)          │         direct SSH
│  · encrypted local vault (SQLite)       │ ─────────────────────► Servers
│  · sync engine                          │
│  · cryptography                         │
└───────────────┬─────────────────────────┘
                │ HTTPS (over VPN), encrypted data only
        ┌───────▼────────┐
        │ Go backend     │── SQLite
        │ auth · sync    │
        └────────────────┘
```

Principles:

- **SSH connections go direct** from the client to the server; the backend never acts as a proxy and never sees the traffic.
- **Private keys are only decrypted in the Rust core**, they never reach the interface's JavaScript.
- The backend is a synchronized store; the app works fully without it once the first login is done.

## 4. Design of the delicate parts

### 4.1 Encryption

Decided: **end-to-end encryption**, as far as possible. The server only stores encrypted blobs.

- Password → Argon2id → two distinct keys: one to authenticate against the backend and another that protects the user's private key. **The server never receives the password or anything that allows decryption.**
- Each team has a symmetric key; it is "wrapped" with each member's public key.
- Adding a colleague = wrapping the team key for them. Removing them = rotating the key.
- Recovery: recovery key generated at sign-up (to keep printed or in a password manager). In shared teams, another admin can invite the user again. Without either, the personal team's data is lost: that is the price of the server not being able to read anything.

**What is encrypted in the database:** all content — host names, addresses, ports, users, private keys, passwords, notes, tags, category names and known_hosts fingerprints.

**What the server sees in the clear (the bare minimum needed to work):** user emails, which teams each one belongs to and their role, team names (optionally encrypted too), identifiers, revisions, dates and the size of each record.

Additional layers: TLS in transit, encrypted disk on the server, encrypted backups, and the app's local database encrypted with the key stored in the system keychain.

### 4.2 Data model

```
User ────┬─ member of ──► Team (always a personal one + the shared ones, with role)
         │                   ├─ Categories (tree)
         │                   ├─ Hosts
         │                   │    ├─ metadata (tags, notes, user, port, color...)
         │                   │    ├─ Endpoints[] (label, address, port, priority)
         │                   │    └─ reference to Identity
         │                   ├─ Identities (user + key or password)
         │                   ├─ SSH keys (encrypted private, public, passphrase)
         │                   └─ known_hosts (verified fingerprints)
         └─ Devices (sessions, revocable)
```

**Multiple endpoints:** when connecting, the app tries the endpoints by priority (fast TCP probe in parallel) and uses the first reachable one; one can also be chosen by hand.

### 4.3 Offline and sync

- Each item is an encrypted record with `id`, `revision` and a deletion marker.
- Incremental sync by cursor: "give me what changed since X" / "upload my changes".
- Conflicts: the first to reach the server wins; the other keeps its version locally and gets a notice to reapply it (details in `docs/sync.md`). No CRDT: for this kind of data it is not worth it.
- The app supports **several backend URLs** (VPN / public), just like hosts.

### 4.4 SFTP and drag and drop

- Dropping **from** Finder/Explorer **into** the app (uploading files and folders): direct with Tauri.
- Dragging **from** the app **into** Finder/Explorer (downloading): more complex, because the system expects a file that does not exist yet. First version: "Download" button and dragging between panels; dragging out in a later phase.
- Transfer queue with progress, cancellation, retry and collision resolution.
- Editor: opens the remote file, edits, saves back over SFTP (with a warning if it changed on the server). Reasonable size limit (e.g. 5 MB).

## 5. Realistic scope

This is not a trivial app: it is a **medium-to-large** project. The easy part is opening an SSH terminal; what takes time is:

1. End-to-end encryption + sharing between users + recovery.
2. Reliable offline sync.
3. Terminal quality (resizing, copy/paste, fonts, reconnection, performance with lots of output).
4. SFTP UX (large folders, permissions, symbolic links, errors mid-transfer).
5. Packaging: signing and notarization on macOS, code signing on Windows, auto-update.

**Out of the MVP** (can be added later): jump hosts / ProxyJump, port forwarding, snippets, agent forwarding, SSH certificates, FIDO2 keys, session recording, SSO/LDAP, importer from Termius.

Legal note: the interface may follow the same general layout (sidebar, tabs, panels), but with its own design, icons and name; do not copy graphic assets from Termius.

## 6. Phases

Each phase ends in something usable and verifiable.

| Phase | Deliverable | Done when |
|---|---|---|
| **0. Foundations** | Monorepo (`app/`, `core/`, `server/`, `crypto/`), CI, OpenAPI contract, encryption and sync specification | The contracts are written and reviewed; a "hello world" builds on Mac and Windows |
| **1. Terminal** | Local app without backend: host list, SSH tabs, key/password auth, fingerprint verification, multiple endpoints | A normal day's work is done against real servers |
| **2. SFTP + editor** | File browser, upload by dropping from Finder/Explorer, transfer queue, mini editor | Uploading a folder of thousands of files and editing a remote config without failures |
| **3. Backend** | Go + SQLite: sign-up/login by email and password, devices, teams, encrypted blob store, sync endpoint, single binary + Docker, automatic backup | API integration tests green; deployed on a test server |
| **4. Vault and sync** | Client-side encryption, encrypted local database, sync, offline mode, backend connection settings | Two machines see the same hosts; changes made offline sync on reconnect |
| **5. Teams** | Shared teams, roles (admin / member / read-only), invitations, audit log, recovery | An admin adds a user to a team and then removes them |
| **6. Distribution** | Signed installers, auto-update, visual polish, shortcuts, themes | Clean install on a new Mac and a new Windows machine |
| **7. Mobile** | iOS/Android: synced host list + basic terminal | Connecting to a host from the phone |

### Execution with agents

Phase 0 is done serially (it defines the contracts). After that there are four workstreams that share no files and can run in parallel:

- **A — Rust core:** SSH, SFTP, transfers (`core/`).
- **B — Interface:** React, xterm.js, CodeMirror (`app/`), against a simulated core at first.
- **C — Go backend:** API, database, deployment (`server/`).
- **D — Cryptography and sync:** shared crate with test vectors (`crypto/`).

Phases 1-2 use A+B; phase 3 uses C and can start at the same time as phase 1; phase 4 joins D with everything else. Each workstream carries its own tests, and the cryptography an independent security review before phase 5.

## 6.1 Pending decisions (came up while implementing the backend)

- **Offboarding a user:** there is no way to deactivate an account. Today an employee who leaves can be removed from the teams, but can still log in to their account and their personal team. Proposal: `DELETE /v1/admin/users/{id}` that revokes devices and blocks login.
- **Leaving a team:** a member cannot leave on their own; only an admin removes them (with key rotation).
- **Strict session renewal:** if the response to a renewal is lost (VPN drop), the device ends up revoked and has to log in again. Alternative: short grace window.
- **Key rotation in a single request:** limits the size of a team to 64 MiB of encrypted data. Plenty for the intended use.

## 7. Decisions made (2026-12-03)

1. **Encryption:** end to end, as far as possible (see 4.1).
2. **Teams:** each user always has a personal team and can belong to others (e.g. "IVC"). Each team has its own categories, hosts and keys.
3. **Authentication:** users registered in the backend with email and password. No SSO. TOTP remains an optional later improvement.
4. **UI:** Tauri 2 + React.
5. **Size:** at most ~10 users and 4-5 teams → SQLite on the backend, simple roles.
