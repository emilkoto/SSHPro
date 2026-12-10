# SSHPro

Cliente SSH/SFTP self-hosted con sincronización cifrada extremo a extremo.

Plan y fases: [PLAN.md](PLAN.md).

## Estructura

| Carpeta | Contenido |
|---|---|
| `app/` | App de escritorio: interfaz React + shell Tauri (`app/src-tauri/`) |
| `core/` | Núcleo Rust: SSH, SFTP, bóveda local, motor de sync |
| `crypto/` | Crate Rust de criptografía, compartido por escritorio y móvil |
| `server/` | Backend Go + SQLite |
| `api/openapi.yaml` | Contrato de la API entre app y backend |
| `docs/crypto.md` | Especificación de cifrado |
| `docs/sync.md` | Especificación de sincronización |

## Requisitos

- Rust estable (rustup), Node 20+, Go 1.24+.

## Comandos

```bash
# Backend
cd server && go test ./... && go run ./cmd/sshpro-server

# Crates Rust
cargo test --workspace

# App de escritorio
cd app && npm install && npm run tauri dev
```

## Instaladores

```bash
# macOS
cd app && npm run tauri build -- --bundles app

# Windows (x64), compilado desde macOS
./scripts/build-windows.sh
```

El script de Windows necesita, una sola vez, `rustup target add x86_64-pc-windows-msvc`,
`brew install llvm lld`, `cargo install --locked cargo-xwin` y Docker Desktop en marcha
(el instalador se empaqueta con `makensis` dentro de un contenedor). Al ejecutarlo se
acepta la licencia del SDK de Microsoft que descarga `cargo-xwin`. El resultado queda en
`target/x86_64-pc-windows-msvc/release/bundle/nsis/` y no está firmado.
