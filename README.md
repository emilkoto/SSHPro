<div align="center">

<img src="app/app-icon.svg" width="96" alt="" />

# SSHPro

**Cliente SSH y SFTP de escritorio, autoalojado y con sincronización cifrada de extremo a extremo.**

Tus hosts, tus claves y tu equipo, en tu propio servidor.

[![Versión](https://img.shields.io/github/v/release/emilkoto/SSHPro?label=versi%C3%B3n&color=4fd1a5)](https://github.com/emilkoto/SSHPro/releases/latest)
[![CI](https://github.com/emilkoto/SSHPro/actions/workflows/ci.yml/badge.svg)](https://github.com/emilkoto/SSHPro/actions/workflows/ci.yml)
![Plataformas](https://img.shields.io/badge/plataformas-macOS%20%C2%B7%20Windows-333a47)
![Hecho con](https://img.shields.io/badge/Tauri%202-Rust%20%C2%B7%20React%20%C2%B7%20Go-333a47)

[**Descargar**](https://github.com/emilkoto/SSHPro/releases/latest) · [Desplegar el servidor](server/README.md) · [Cómo se cifra](docs/crypto.md)

<br />

<img src="docs/img/sesiones.png" width="820" alt="Un terminal y un explorador SFTP del mismo servidor, lado a lado" />

</div>

## Qué hace

- **Terminales SSH en pestañas y en pantalla dividida.** Arrastra una pestaña al borde de otra para verlas a la vez, como los grupos de editores de VS Code, o sácala a otra ventana sin cortar la sesión.
- **Explorador SFTP.** Arrastra archivos desde Finder o el Explorador, compara este equipo con el servidor en vista dividida y edita archivos remotos sin salir de la app.
- **Hosts con varias direcciones.** Cada host puede tener varias entradas (VPN, IP pública…); la app prueba cuál responde y entra por ella.
- **Claves SSH dentro de la app.** Impórtalas, pégalas o genéralas (Ed25519, ECDSA, RSA). Se guardan cifradas y su contenido nunca se muestra.
- **Teams.** Comparte hosts y claves con tu equipo, con roles de administrador, miembro y solo lectura.
- **Funciona sin conexión.** Todo vive en una bóveda local cifrada y se sincroniza cuando hay red. También funciona sin cuenta, solo en tu equipo.
- **Ocho temas de terminal,** fuente, tamaño y cursor a tu gusto, en español o en inglés.

<div align="center">
<img src="docs/img/ajustes.png" width="820" alt="Ajustes del terminal con los ocho temas" />
</div>

## Privacidad por diseño

El servidor es de **conocimiento cero**: la app cifra todo antes de enviarlo y el servidor solo guarda bloques opacos. Quien administra el servidor no puede leer tus hosts, tus claves ni el nombre de tus teams.

| | |
|---|---|
| Derivación de claves | Argon2id |
| Intercambio de claves | X25519 |
| Cifrado | XChaCha20-Poly1305 |
| Contraseñas recordadas | En el llavero del sistema; no se sincronizan |

El detalle está en [docs/crypto.md](docs/crypto.md) y [docs/sync.md](docs/sync.md).

## Instalar

Descarga el instalador de la [última versión](https://github.com/emilkoto/SSHPro/releases/latest):

| Sistema | Archivo |
|---|---|
| macOS (Apple Silicon e Intel) | `SSHPro_x.y.z_universal.dmg` |
| Windows 10 y 11 (64 bits) | `SSHPro_x.y.z_x64-setup.exe` |

Los instaladores **no están firmados**, así que el sistema avisa la primera vez:

- **macOS:** abre el `.dmg`, arrastra SSHPro a Aplicaciones y, la primera vez, ábrela con clic derecho → *Abrir*. Si macOS dice que está dañada, ejecuta `xattr -dr com.apple.quarantine /Applications/SSHPro.app`.
- **Windows:** en el aviso de SmartScreen, pulsa *Más información* → *Ejecutar de todas formas*.

## Servidor propio

El backend es un único binario en Go con una base SQLite. Se despliega con Docker Compose en un par de minutos:

```sh
git clone https://github.com/emilkoto/SSHPro.git && cd SSHPro/server
cp .env.example .env      # rellena SSHPRO_PEPPER y SSHPRO_BOOTSTRAP_TOKEN
docker compose up -d --build
```

La guía completa (HTTPS, primer usuario, copias de seguridad, actualizaciones de la app) está en [server/README.md](server/README.md).

## Atajos

| Acción | macOS | Windows / Linux |
|---|---|---|
| Nueva pestaña (buscar un host) | ⌘T | Ctrl+Shift+T |
| Nueva ventana | ⌘N | Ctrl+Shift+N |
| Cerrar pestaña | ⌘W | Ctrl+Shift+W |
| Pestaña siguiente / anterior | ⇧⌘] / ⇧⌘[ | Ctrl+Tab / Ctrl+Shift+Tab |
| Poner la pestaña a la derecha / abajo | ⌘D / ⇧⌘D | Ctrl+Shift+D / Ctrl+Shift+E |
| Pasar el foco a otro grupo | ⌥⌘ + flechas | Ctrl+Alt + flechas |
| Barra lateral | ⌘B | Ctrl+Shift+B |
| Ajustes | ⌘, | Ctrl+, |

## Desarrollo

Hace falta Rust estable (rustup), Node 20 o posterior y Go 1.24 o posterior.

```sh
# App de escritorio
cd app && npm install && npm run tauri dev

# Solo la interfaz, en el navegador y con un núcleo simulado
cd app && npm run dev

# Crates Rust
cargo test --workspace

# Backend
cd server && go test ./... && go run ./cmd/sshpro-server
```

| Carpeta | Contenido |
|---|---|
| `app/` | Interfaz React y shell Tauri (`app/src-tauri/`) |
| `core/` | Núcleo Rust: SSH, SFTP, bóveda local y motor de sincronización |
| `crypto/` | Criptografía, compartida por escritorio y móvil |
| `server/` | Backend Go + SQLite |
| `api/openapi.yaml` | Contrato entre la app y el backend |
| `docs/` | Especificaciones de cifrado, sincronización e IPC |

### Compilar los instaladores

```sh
./scripts/set-version.sh 1.0.0

# macOS, universal
cd app && npm run tauri build -- --target universal-apple-darwin --bundles app,dmg

# Windows x64, desde macOS
./scripts/build-windows.sh
```

El script de Windows necesita, una sola vez, `rustup target add x86_64-pc-windows-msvc`, `brew install llvm lld`, `cargo install --locked cargo-xwin` y Docker Desktop en marcha (el instalador se empaqueta con `makensis` dentro de un contenedor). Al ejecutarlo se acepta la licencia del SDK de Microsoft que descarga `cargo-xwin`.

El plan del proyecto y sus fases están en [PLAN.md](PLAN.md).
