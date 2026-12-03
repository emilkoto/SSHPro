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
