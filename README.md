<div align="center">

<img src="app/app-icon.svg" width="96" alt="" />

# SSHPro

**A self-hosted desktop SSH and SFTP client with end-to-end encrypted sync.**

Your hosts, your keys and your team, on your own server.

[![Release](https://img.shields.io/github/v/release/emilkoto/SSHPro?color=4fd1a5)](https://github.com/emilkoto/SSHPro/releases/latest)
[![CI](https://github.com/emilkoto/SSHPro/actions/workflows/ci.yml/badge.svg)](https://github.com/emilkoto/SSHPro/actions/workflows/ci.yml)
![Platforms](https://img.shields.io/badge/platforms-macOS%20(Apple%20Silicon)%20%C2%B7%20Windows-333a47)
![Built with](https://img.shields.io/badge/Tauri%202-Rust%20%C2%B7%20React%20%C2%B7%20Go-333a47)

[**Download**](https://github.com/emilkoto/SSHPro/releases/latest) · [Deploy the server](server/README.md) · [How encryption works](docs/crypto.md)

<br />

<img src="docs/img/sessions.png" width="820" alt="A terminal and an SFTP browser for the same server, side by side" />

</div>

## Features

- **SSH terminals in tabs and split view.** Drag a tab to the edge of another to see both at once, like editor groups in VS Code, or pull it out into another window without dropping the session.
- **SFTP browser.** Drag files in from Finder or Explorer, compare this computer with the server in a split view, and edit remote files without leaving the app.
- **Hosts with several addresses.** A host can have several endpoints (VPN, public IP…); the app finds the one that answers and connects through it.
- **SSH keys inside the app.** Import, paste or generate them (Ed25519, ECDSA, RSA). They are stored encrypted and their contents are never shown.
- **Teams.** Share hosts and keys with your team, with admin, member and read-only roles.
- **Works offline.** Everything lives in an encrypted local vault and syncs when there is a connection. It also works with no account at all, on your machine only.
- **Eight terminal themes,** with your choice of font, size and cursor, in English or Spanish.

<div align="center">
<img src="docs/img/settings.png" width="820" alt="Terminal settings with the eight themes" />
</div>

## Private by design

The server is **zero-knowledge**: the app encrypts everything before sending it and the server only stores opaque blobs. Whoever runs the server cannot read your hosts, your keys or the names of your teams.

| | |
|---|---|
| Key derivation | Argon2id |
| Key exchange | X25519 |
| Encryption | XChaCha20-Poly1305 |
| Remembered passwords | In the system keychain; never synced |

The details are in [docs/crypto.md](docs/crypto.md) and [docs/sync.md](docs/sync.md).

## Install

Download the installer from the [latest release](https://github.com/emilkoto/SSHPro/releases/latest):

| System | File |
|---|---|
| macOS (Apple Silicon) | `SSHPro_x.y.z_aarch64.dmg` |
| Windows 10 and 11 (64-bit) | `SSHPro_x.y.z_x64-setup.exe` |

The installers are **not signed**, so the system warns you the first time:

- **macOS:** open the `.dmg`, drag SSHPro to Applications and, the first time, open it with right-click → *Open*. If macOS says the app is damaged, run `xattr -dr com.apple.quarantine /Applications/SSHPro.app`.
- **Windows:** on the SmartScreen prompt, click *More info* → *Run anyway*.

## Your own server

The backend is a single Go binary with a SQLite database. It deploys with Docker Compose in a couple of minutes:

```sh
mkdir -p sshpro/updates && cd sshpro
curl -fsSLO https://raw.githubusercontent.com/emilkoto/SSHPro/main/server/docker-compose.yml
curl -fsSL -o .env https://raw.githubusercontent.com/emilkoto/SSHPro/main/server/.env.example
# fill in SSHPRO_PEPPER and SSHPRO_BOOTSTRAP_TOKEN in .env, then:
docker compose pull && docker compose up -d
```

The image is published at `ghcr.io/emilkoto/sshpro-server` for `linux/amd64` and `linux/arm64`.

The full guide (HTTPS, first user, backups, app updates) is in [server/README.md](server/README.md).

## Shortcuts

| Action | macOS | Windows / Linux |
|---|---|---|
| New tab (search for a host) | ⌘T | Ctrl+Shift+T |
| New window | ⌘N | Ctrl+Shift+N |
| Close tab | ⌘W | Ctrl+Shift+W |
| Next / previous tab | ⇧⌘] / ⇧⌘[ | Ctrl+Tab / Ctrl+Shift+Tab |
| Put the tab on the right / below | ⌘D / ⇧⌘D | Ctrl+Shift+D / Ctrl+Shift+E |
| Move focus to another group | ⌥⌘ + arrows | Ctrl+Alt + arrows |
| Sidebar | ⌘B | Ctrl+Shift+B |
| Settings | ⌘, | Ctrl+, |

## Development

You need stable Rust (rustup), Node 20 or later and Go 1.24 or later.

```sh
# Desktop app
cd app && npm install && npm run tauri dev

# The interface alone, in a browser with a simulated core
cd app && npm run dev

# Rust crates
cargo test --workspace

# Backend
cd server && go test ./... && go run ./cmd/sshpro-server
```

| Folder | Contents |
|---|---|
| `app/` | React interface and Tauri shell (`app/src-tauri/`) |
| `core/` | Rust core: SSH, SFTP, local vault and sync engine |
| `crypto/` | Cryptography, shared by desktop and mobile |
| `server/` | Go + SQLite backend |
| `api/openapi.yaml` | Contract between the app and the backend |
| `docs/` | Encryption, sync and IPC specifications |

### Building the installers

```sh
./scripts/set-version.sh 1.0.0

# macOS (Apple Silicon)
cd app && npm run tauri build -- --target aarch64-apple-darwin --bundles app,dmg

# Windows x64, from macOS
./scripts/build-windows.sh
```

The Windows script needs, once, `rustup target add x86_64-pc-windows-msvc`, `brew install llvm lld`, `cargo install --locked cargo-xwin` and Docker Desktop running (the installer is packed by `makensis` inside a container). Running it accepts the licence of the Microsoft SDK that `cargo-xwin` downloads.

The project plan and its phases are in [PLAN.md](PLAN.md).
