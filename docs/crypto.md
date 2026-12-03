# Especificación de cifrado — v1

Objetivo: el backend almacena y sincroniza datos que **no puede leer**. Quien obtenga una copia completa de la base de datos del servidor no obtiene hosts, direcciones ni claves SSH.

Todas las cadenas de contexto llevan el prefijo `sshpro/v1/`. Cambiar cualquier primitiva implica una versión nueva (`v2`), nunca modificar `v1`.

## 1. Primitivas

| Uso | Algoritmo | Crate Rust |
|---|---|---|
| Derivación desde contraseña | Argon2id, m = 64 MiB, t = 3, p = 4, salida 32 bytes | `argon2` |
| Separación de claves | HKDF-SHA256 | `hkdf`, `sha2` |
| Cifrado simétrico | XChaCha20-Poly1305, nonce aleatorio de 24 bytes | `chacha20poly1305` |
| Envoltura de claves para un usuario | Sealed box X25519 (compatible con `crypto_box_seal` de libsodium) | `crypto_box` |
| Aleatoriedad | CSPRNG del sistema | `rand` (`OsRng`) |
| Borrado de memoria | — | `zeroize` |

Los parámetros de Argon2id se guardan por usuario, de modo que se pueden endurecer en el futuro sin romper cuentas existentes.

Como el servidor no es de confianza, **el cliente rechaza parámetros débiles**: memoria entre 19 MiB y 1 GiB, entre 2 y 16 iteraciones, paralelismo entre 1 y 16, salt de 16 a 64 bytes. Sin esto, un servidor comprometido podría pedir una derivación barata y atacar por fuerza bruta la clave de autenticación.

La contraseña se normaliza a Unicode NFKC antes de derivar, para que la misma contraseña con tildes o «ñ» dé la misma clave en macOS y en Windows.

## 2. Jerarquía de claves

```
contraseña + salt (16 bytes, por usuario)
      │ Argon2id
      ▼
   clave maestra (MK, 32 bytes) ── nunca sale del dispositivo
      │ HKDF
      ├─ info "sshpro/v1/auth" ─► clave de autenticación (AK) ─► se envía al servidor en el login
      └─ info "sshpro/v1/kek"  ─► clave de cifrado (KEK)      ─► cifra la clave privada del usuario

par X25519 del usuario
      ├─ pública: en claro en el servidor
      └─ privada: cifrada con KEK (y otra copia con la clave de recuperación)

clave de team (TK, 32 bytes aleatorios, versionada)
      └─ envuelta (sealed box) con la clave pública de cada miembro

elementos (hosts, categorías, claves SSH...)
      └─ cifrados con la TK del team al que pertenecen
```

Propiedades:

- AK y KEK son independientes: conocer AK (lo que ve el servidor) no permite calcular KEK.
- Cambiar la contraseña solo recifra la clave privada del usuario; las claves de team y los elementos no se tocan.

## 3. Registro e inicio de sesión

**Registro** (solo con invitación; el primer usuario usa el token de arranque del servidor):

1. El cliente genera `salt`, deriva MK → AK y KEK.
2. Genera el par X25519 y la clave de recuperación (apartado 4).
3. Genera la TK de su team personal y la envuelve para sí mismo.
4. Envía: correo, AK, salt y parámetros KDF, clave pública, clave privada cifrada (dos copias: KEK y recuperación), verificador de recuperación y la TK personal envuelta.

**Inicio de sesión:**

1. `prelogin(correo)` → salt y parámetros KDF. Para correos inexistentes el servidor devuelve un salt falso determinista (`HMAC(secreto_servidor, correo)`), para no revelar qué cuentas existen.
2. El cliente deriva AK y la envía.
3. El servidor compara `HMAC-SHA256(pepper, AK)` con el valor guardado, en tiempo constante. El `pepper` vive fuera de la base de datos (variable de entorno o archivo aparte).
4. Devuelve tokens de sesión, la clave privada cifrada y las TK envueltas.

**Sesiones:** token de acceso opaco (15 min) + token de refresco por dispositivo, rotatorio y revocable. En la base de datos solo se guarda su hash SHA-256.

**Protecciones:** límite de intentos por correo y por IP; contraseña mínima de 12 caracteres con comprobación de fortaleza en el cliente.

## 4. Recuperación

Al registrarse se genera una **clave de recuperación** (RK, 32 bytes aleatorios) que se muestra una sola vez, en grupos base32, para imprimir o guardar en un gestor de contraseñas.

- `HKDF(RK, "sshpro/v1/recovery-kek")` cifra una segunda copia de la clave privada.
- `HKDF(RK, "sshpro/v1/recovery-auth")` autentica la petición de recuperación (el servidor guarda su HMAC con pepper).

Con la RK el usuario fija una contraseña nueva y conserva todo. Sin contraseña ni RK:

- Teams compartidos: un admin lo expulsa y lo vuelve a invitar con una cuenta restablecida.
- Team personal: **los datos son irrecuperables**. Es intencionado.

## 5. Formato de un elemento cifrado

Texto en claro: JSON del elemento, **incluido su tipo** (`host`, `category`, `identity`, `ssh_key`, `known_host`, `team_meta`). El servidor no sabe qué tipo de elemento guarda.

Relleno: ISO/IEC 7816-4 (byte `0x80` y ceros) hasta un múltiplo de 256 bytes, para no filtrar tamaños exactos.

Sobre binario:

```
byte 0        versión de formato = 0x01
bytes 1-4     versión de la TK (u32 big-endian)
bytes 5-28    nonce (24 bytes)
bytes 29-     texto cifrado + etiqueta Poly1305 (16 bytes)
```

Datos autenticados (AAD):

```
"sshpro/v1/item" ‖ team_id (16 bytes) ‖ item_id (16 bytes) ‖ versión de la TK (u32 BE)
```

El AAD impide que el servidor mueva un blob a otro elemento o a otro team sin que el cliente lo detecte.

La clave privada del usuario usa el mismo sobre con AAD `"sshpro/v1/user-key" ‖ user_id`.

## 6. Teams: altas, bajas y rotación

**Añadir un miembro:** un admin obtiene la clave pública del invitado, envuelve la TK actual para él y la sube.

Contenido de la clave envuelta (dentro del sealed box):

```
"sshpro/v1/team-key" ‖ team_id (16 bytes) ‖ versión (u32 BE) ‖ TK (32 bytes)
```

El cliente comprueba el team y la versión al desenvolver, así que el servidor no puede hacer pasar una clave por la de otro team ni por otra versión.

Riesgo: un servidor comprometido podría entregar una clave pública falsa. Mitigación: la app muestra la **huella de la clave pública** del invitado para confirmarla por otro canal antes de aceptar. La huella son los primeros 10 bytes de `SHA-256("sshpro/v1/fingerprint" ‖ clave pública)` en base32, en cuatro grupos (`ABCD-EFGH-IJKL-MNOP`). Con un equipo pequeño es un paso asumible.

**Expulsar a un miembro:** el cliente del admin, en una sola operación atómica (`rotate-key`):

1. Genera la TK versión n+1.
2. La envuelve para los miembros restantes.
3. Recifra todos los elementos del team con la nueva TK.

El servidor rechaza escrituras con una versión de TK antigua.

**Importante:** la rotación impide leer datos *nuevos*, pero el miembro expulsado ya pudo copiar las claves SSH que vio. Tras una baja hay que **rotar las credenciales reales en los servidores**. La app lo recordará listando las claves afectadas.

**Roles:** el rol "solo lectura" lo aplica el servidor (rechaza sus escrituras). Criptográficamente ese usuario tiene la TK; no es una barrera criptográfica.

## 7. Almacenamiento local

- La base SQLite local guarda **los mismos blobs cifrados** que el servidor; se descifran solo en memoria.
- La clave privada del usuario se guarda en el llavero del sistema (Keychain en macOS, Credential Manager en Windows) para poder abrir la app sin conexión.
- Ajuste opcional: pedir la contraseña al abrir la app (no se guarda nada en el llavero).
- Los secretos descifrados viven solo en el núcleo Rust, con `zeroize` al soltarlos. **Nunca se envían a la interfaz web**: la UI recibe nombres y metadatos, no claves privadas ni contraseñas.

## 8. Transporte

- HTTPS obligatorio. En ajustes se puede cargar una CA propia (backend interno tras VPN).
- Las conexiones SSH van directas del cliente al host; el backend no interviene.
- Las huellas de host verificadas (`known_host`) se sincronizan como un elemento cifrado más.

## 9. Qué ve el servidor

| En claro | Cifrado |
|---|---|
| Correo, clave pública, salt y parámetros KDF | Nombres y direcciones de hosts, puertos, usuarios |
| Pertenencia a teams y rol | Claves SSH privadas, passphrases, contraseñas |
| IDs, revisiones, fechas, tamaño (redondeado a 256 bytes) | Categorías, etiquetas, notas, huellas known_hosts |
| Nombre de dispositivo, IP de las peticiones | Nombre del team (`team_meta`) y tipo de cada elemento |

## 10. Modelo de amenazas

| Escenario | Resultado |
|---|---|
| Robo de la base de datos del servidor | Sin acceso a contenido. Queda el ataque de fuerza bruta a contraseñas débiles contra la clave privada cifrada, frenado por Argon2id |
| Servidor comprometido de forma activa | Puede negar servicio o devolver datos antiguos; no puede leer ni falsificar elementos. Puede intentar sustituir claves públicas → verificación de huella |
| Robo de un portátil apagado | Datos locales cifrados; clave en el llavero protegido por la sesión del sistema. Revocar el dispositivo desde otro equipo |
| Equipo con malware y sesión abierta | Fuera de alcance: quien controla el equipo desbloqueado controla la app |
| Miembro expulsado | Pierde acceso a datos nuevos; hay que rotar las credenciales que conoció |

## 11. Pruebas obligatorias del crate `crypto`

- Vectores de prueba fijos para cada operación (KDF, HKDF, sobre, sealed box), compartidos con cualquier implementación futura.
- Descifrado con AAD alterado, nonce alterado o un bit cambiado → debe fallar.
- Ida y vuelta del relleno para tamaños 0, 255, 256 y 257 bytes.
- Revisión de seguridad independiente antes de la fase 5.

Estado actual: HKDF está contrastado con una implementación independiente (Python `hmac`/`hashlib`) y base32 con los vectores del RFC 4648. El valor fijado de Argon2id y el resto son vectores de regresión generados por este mismo código: detectan cambios accidentales, pero **falta contrastar Argon2id, XChaCha20-Poly1305 y el sealed box con otra implementación** (por ejemplo libsodium).
