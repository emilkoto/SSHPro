# SSHPro — Análisis y plan de trabajo

Cliente SSH/SFTP self-hosted para la empresa (sustituto de Termius).
Estado (2026-12-03): **fases 0, 1, 2, 3 y 4 hechas en macOS** — terminal SSH con claves guardadas y split; backend Go; criptografía; y la app conectada al backend: cuenta (registro con invitación, login, sesión caducada), bóveda local cifrada en SQLite, sincronización con conflictos, teams (crear, renombrar, añadir miembros) e invitaciones. Probado de extremo a extremo contra el servidor real (`core/tests/backend.rs`). **Administración (decisión del 2026-12-03: sin invitaciones):** un administrador del servidor da de alta usuarios con contraseña temporal y los asigna a teams; el usuario elige su contraseña en el primer acceso y se regenera su clave personal; desactivar, restablecer, roles, quitar miembros con rotación de clave y borrar teams. **SFTP (fase 2):** explorador de archivos como un panel más, subir/bajar con cola y cancelación, arrastrar desde Finder y editor de texto (CodeMirror); el motor está probado contra sshd real, las pantallas solo contra el simulador. Falta: ver y resolver conflictos, cambio de contraseña voluntario, recuperación con la clave de recuperación y lista de dispositivos; CA propia para TLS; verificación en Windows.

Ajustes del 2026-12-04 (sin verificar aún en Windows): pegar, generar (ed25519, ECDSA, RSA) y borrar claves, con su clave pública; arrastrar hosts a categorías; orden por último uso, nombre u orden; duplicar y publicar hosts; exportación e importación cifradas (`.sshpro`); buscador de hosts al abrir pestaña; atajos de copiar/pegar del terminal por plataforma; interfaz y mensajes en español e inglés. Instalador de Windows con `scripts/build-windows.sh`; backend desplegable con Docker (`server/README.md`).

## 1. Resumen del producto

- App de escritorio para **macOS y Windows** (iOS/Android más adelante, con funciones mínimas).
- Terminales SSH en pestañas, navegador SFTP con arrastrar y soltar desde Finder/Explorer y un mini editor de archivos remotos.
- Backend propio en **Go** con base de datos: multiusuario, perfiles, categorías, hosts, claves SSH.
- Cada host tiene metadatos y **varias direcciones de entrada** (VPN1, VPN2, IP pública...).
- Funciona **offline** y sincroniza cuando hay conexión. La URL del backend se configura en ajustes (accesible por VPN).

## 2. Stack recomendado

| Capa | Elección | Motivo |
|---|---|---|
| Shell de la app | **Tauri 2** (núcleo en Rust) | Arranque rápido, binario pequeño, Mac/Windows hoy e iOS/Android con el mismo proyecto |
| UI | React + TypeScript | Permite un acabado tipo Termius con mucho menos esfuerzo que una GUI Rust pura |
| Terminal | xterm.js (render WebGL) | El emulador más probado (lo usa VS Code); hacer uno propio es un proyecto en sí |
| SSH / SFTP | `russh` + `russh-sftp` (Rust) | Rust puro, sin dependencias de OpenSSL/libssh2, compila igual en móvil |
| Editor | CodeMirror 6 | Ligero, resaltado de sintaxis, suficiente para un "micro editor" |
| Datos locales | SQLite cifrado + llavero del sistema (Keychain / Credential Manager) | Modo offline |
| Backend | Go + SQLite (modo WAL, driver Go puro), API REST (OpenAPI) | Para ~10 usuarios sobra; un solo binario y un solo archivo que respaldar. Acceso a datos tras una interfaz por si algún día hace falta PostgreSQL |
| Criptografía | Crate Rust compartido (Argon2id, X25519, XChaCha20-Poly1305) | Un solo código para escritorio y móvil |

**Sobre "frontend en Rust":** la lógica (SSH, SFTP, cifrado, sync) sí será 100 % Rust. Lo que no recomiendo es pintar la interfaz con una GUI Rust pura (egui, iced, Slint, gpui): no hay un widget de terminal maduro, el arrastrar y soltar nativo y el editor habría que construirlos a mano, y el soporte móvil es flojo. Tauri da el rendimiento de Rust donde importa y una UI web donde es más productivo.

## 3. Arquitectura

```
┌────────────── App (Tauri) ──────────────┐
│ UI React: hosts, pestañas, SFTP, editor │
│ ─────────── IPC ───────────             │
│ Núcleo Rust:                            │
│  · sesiones SSH / SFTP (russh)          │         SSH directo
│  · bóveda local cifrada (SQLite)        │ ─────────────────────► Servidores
│  · motor de sincronización              │
│  · criptografía                         │
└───────────────┬─────────────────────────┘
                │ HTTPS (por VPN), solo datos cifrados
        ┌───────▼────────┐
        │ Backend Go     │── SQLite
        │ auth · sync    │
        └────────────────┘
```

Principios:

- **Las conexiones SSH van directas** del cliente al servidor; el backend nunca hace de proxy ni ve el tráfico.
- **Las claves privadas solo se descifran en el núcleo Rust**, nunca llegan al JavaScript de la interfaz.
- El backend es un almacén sincronizado; la app funciona completa sin él una vez hecho el primer login.

## 4. Diseño de las partes delicadas

### 4.1 Cifrado

Decidido: **cifrado extremo a extremo**, al máximo posible. El servidor solo guarda blobs cifrados.

- Contraseña → Argon2id → dos claves distintas: una para autenticarse contra el backend y otra que protege la clave privada del usuario. **El servidor nunca recibe la contraseña ni nada que permita descifrar.**
- Cada team tiene una clave simétrica; se "envuelve" con la clave pública de cada miembro.
- Añadir a un compañero = envolver la clave del team para él. Expulsarlo = rotar la clave.
- Recuperación: clave de recuperación que se genera al registrarse (para guardar impresa o en un gestor). En teams compartidos, otro admin puede volver a invitar al usuario. Sin ninguna de las dos, los datos del team personal se pierden: es el precio de que el servidor no pueda leer nada.

**Qué va cifrado en la base de datos:** todo el contenido — nombres de host, direcciones, puertos, usuarios, claves privadas, contraseñas, notas, etiquetas, nombres de categoría y huellas known_hosts.

**Qué ve el servidor en claro (mínimo imprescindible para funcionar):** correos de los usuarios, a qué teams pertenece cada uno y su rol, nombres de team (opcionalmente cifrados también), identificadores, revisiones, fechas y tamaño de cada registro.

Capas adicionales: TLS en tránsito, disco cifrado en el servidor, copias de seguridad cifradas, y base local de la app cifrada con la clave guardada en el llavero del sistema.

### 4.2 Modelo de datos

```
Usuario ─┬─ miembro de ─► Team (siempre uno personal + los compartidos, con rol)
         │                   ├─ Categorías (árbol)
         │                   ├─ Hosts
         │                   │    ├─ metadatos (etiquetas, notas, usuario, puerto, color...)
         │                   │    ├─ Endpoints[] (etiqueta, dirección, puerto, prioridad)
         │                   │    └─ referencia a Identidad
         │                   ├─ Identidades (usuario + clave o contraseña)
         │                   ├─ Claves SSH (privada cifrada, pública, passphrase)
         │                   └─ known_hosts (huellas verificadas)
         └─ Dispositivos (sesiones, revocables)
```

**Endpoints múltiples:** al conectar, la app prueba los endpoints por prioridad (sondeo TCP rápido en paralelo) y usa el primero alcanzable; también se puede elegir a mano.

### 4.3 Offline y sincronización

- Cada elemento es un registro cifrado con `id`, `revisión` y marca de borrado.
- Sync incremental por cursor: "dame lo cambiado desde X" / "sube mis cambios".
- Conflictos: gana el primero que llega al servidor; el otro conserva su versión en local y recibe un aviso para reaplicarla (detalle en `docs/sync.md`). Sin CRDT: para este tipo de datos no compensa.
- La app admite **varias URLs de backend** (VPN / pública), igual que los hosts.

### 4.4 SFTP y arrastrar y soltar

- Soltar **desde** Finder/Explorer **hacia** la app (subir archivos y carpetas): directo con Tauri.
- Arrastrar **desde** la app **hacia** Finder/Explorer (descargar): más complejo, porque el sistema espera un archivo que aún no existe. Primera versión: botón "Descargar" y arrastre entre paneles; arrastre hacia fuera en una fase posterior.
- Cola de transferencias con progreso, cancelación, reintento y resolución de colisiones.
- Editor: abre el archivo remoto, edita, guarda de vuelta por SFTP (con aviso si cambió en el servidor). Límite de tamaño razonable (p. ej. 5 MB).

## 5. Alcance realista

No es una app trivial: es un proyecto **mediano-grande**. Lo fácil es abrir un terminal SSH; lo que lleva tiempo es:

1. Cifrado extremo a extremo + compartir entre usuarios + recuperación.
2. Sincronización offline fiable.
3. Calidad del terminal (redimensionado, copiar/pegar, fuentes, reconexión, rendimiento con mucha salida).
4. UX de SFTP (carpetas grandes, permisos, enlaces simbólicos, errores a mitad de transferencia).
5. Empaquetado: firma y notarización en macOS, firma de código en Windows, auto-actualización.

**Fuera del MVP** (añadibles después): jump hosts / ProxyJump, reenvío de puertos, snippets, reenvío de agente, certificados SSH, llaves FIDO2, grabación de sesiones, SSO/LDAP, importador desde Termius.

Nota legal: la interfaz puede seguir la misma disposición general (barra lateral, pestañas, paneles), pero con diseño, iconos y nombre propios; no copiar recursos gráficos de Termius.

## 6. Fases

Cada fase termina en algo usable y verificable.

| Fase | Entregable | Hecho cuando |
|---|---|---|
| **0. Cimientos** | Monorepo (`app/`, `core/`, `server/`, `crypto/`), CI, contrato OpenAPI, especificación de cifrado y de sync | Los contratos están escritos y revisados; compila un "hola mundo" en Mac y Windows |
| **1. Terminal** | App local sin backend: lista de hosts, pestañas SSH, auth por clave/contraseña, verificación de huella, endpoints múltiples | Se trabaja un día normal contra servidores reales |
| **2. SFTP + editor** | Navegador de archivos, subir soltando desde Finder/Explorer, cola de transferencias, mini editor | Subir una carpeta de miles de archivos y editar un config remoto sin fallos |
| **3. Backend** | Go + SQLite: registro/login por correo y contraseña, dispositivos, teams, almacén de blobs cifrados, endpoint de sync, binario único + Docker, copia de seguridad automática | Tests de integración de la API en verde; desplegado en un servidor de pruebas |
| **4. Bóveda y sync** | Cifrado en cliente, base local cifrada, sync, modo offline, ajustes de conexión al backend | Dos equipos ven los mismos hosts; cambios hechos offline se sincronizan al reconectar |
| **5. Teams** | Teams compartidos, roles (admin / miembro / solo lectura), invitaciones, registro de auditoría, recuperación | Un admin añade a un usuario a un team y luego lo expulsa |
| **6. Distribución** | Instaladores firmados, auto-actualización, pulido visual, atajos, temas | Instalación limpia en un Mac y un Windows nuevos |
| **7. Móvil** | iOS/Android: lista de hosts sincronizada + terminal básico | Conectar a un host desde el móvil |

### Ejecución con agentes

La fase 0 se hace en serie (define los contratos). Después hay cuatro líneas de trabajo que no comparten archivos y pueden ir en paralelo:

- **A — Núcleo Rust:** SSH, SFTP, transferencias (`core/`).
- **B — Interfaz:** React, xterm.js, CodeMirror (`app/`), contra un núcleo simulado al principio.
- **C — Backend Go:** API, base de datos, despliegue (`server/`).
- **D — Criptografía y sync:** crate compartido con vectores de prueba (`crypto/`).

Las fases 1-2 usan A+B; la 3 usa C y puede arrancar a la vez que la 1; la 4 une D con todo lo demás. Cada línea lleva sus propios tests, y la criptografía una revisión de seguridad independiente antes de la fase 5.

## 6.1 Pendiente de decidir (salió al implementar el backend)

- **Baja de un usuario:** no existe forma de desactivar una cuenta. Hoy un empleado que se va puede ser expulsado de los teams, pero sigue pudiendo entrar a su cuenta y a su team personal. Propuesta: `DELETE /v1/admin/users/{id}` que revoque dispositivos y bloquee el login.
- **Salir de un team:** un miembro no puede salirse por sí mismo; solo un admin lo expulsa (con rotación de clave).
- **Renovación de sesión estricta:** si se pierde la respuesta de una renovación (corte de VPN), el dispositivo queda revocado y hay que volver a entrar. Alternativa: ventana de gracia corta.
- **Rotación de clave en una sola petición:** limita el tamaño de un team a 64 MiB de datos cifrados. De sobra para el uso previsto.

## 7. Decisiones tomadas (2026-12-03)

1. **Cifrado:** extremo a extremo, al máximo posible (ver 4.1).
2. **Teams:** cada usuario tiene siempre un team personal y puede pertenecer a otros (p. ej. "IVC"). Cada team tiene sus propias categorías, hosts y claves.
3. **Autenticación:** usuarios registrados en el backend con correo y contraseña. Sin SSO. TOTP queda como mejora opcional posterior.
4. **UI:** Tauri 2 + React.
5. **Tamaño:** máximo ~10 usuarios y 4-5 teams → SQLite en el backend, roles sencillos.
