# Servidor SSHPro

Backend autoalojado de SSHPro: un servidor de sincronización de **conocimiento cero**. Los clientes cifran todo de extremo a extremo; el servidor solo guarda blobs opacos y los metadatos mínimos (correos, pertenencia a teams, roles, revisiones). Contrato HTTP en [`../api/openapi.yaml`](../api/openapi.yaml); diseño en [`../docs/crypto.md`](../docs/crypto.md) y [`../docs/sync.md`](../docs/sync.md).

Es un único binario estático en Go con una base SQLite en un directorio de datos. No necesita nada más.

## 1. Configuración

Todo se configura con variables de entorno (plantilla en [`.env.example`](.env.example)):

| Variable | Obligatoria | Descripción |
|---|---|---|
| `SSHPRO_PEPPER` o `SSHPRO_PEPPER_FILE` | sí (una de las dos) | Secreto en base64 de al menos 32 bytes aleatorios. El servidor no arranca sin él. |
| `SSHPRO_BOOTSTRAP_TOKEN` | solo la primera vez | Permite registrar al **primer** usuario, que será administrador del servidor. Mínimo 16 caracteres. Deja de tener efecto en cuanto existe un usuario. |
| `SSHPRO_LISTEN` | no (`127.0.0.1:8080`) | Dirección de escucha. |
| `SSHPRO_DATA_DIR` | no (`./data`) | Directorio de la base de datos y las copias. |
| `SSHPRO_TLS_CERT`, `SSHPRO_TLS_KEY` | no | Si se definen las dos, el servidor sirve HTTPS directamente (TLS 1.2 o superior). |
| `SSHPRO_TRUST_PROXY` | no (`false`) | Con `true`, el límite de intentos usa la última entrada de `X-Forwarded-For` y las URL de las actualizaciones respetan `X-Forwarded-Proto`. Actívalo **solo** si el único camino de entrada es un proxy inverso tuyo. |
| `SSHPRO_UPDATES_DIR` | no (`<SSHPRO_DATA_DIR>/updates`) | Carpeta con las actualizaciones de la app (apartado 5). Solo se lee; puede no existir. Con Docker Compose es siempre la carpeta `updates/` junto a `docker-compose.yml`. |

### Generar el pepper y el token de arranque

```sh
openssl rand -base64 48   # SSHPRO_PEPPER
openssl rand -hex 24      # SSHPRO_BOOTSTRAP_TOKEN
```

**El pepper es crítico.** Con él se calcula el HMAC de las claves de autenticación y de recuperación antes de guardarlas:

- No está en la base de datos ni en las copias: **guárdalo aparte** (gestor de contraseñas de la empresa).
- Si se pierde o se cambia, **nadie puede iniciar sesión ni recuperar su cuenta**. Los datos cifrados siguen ahí, pero no hay forma de autenticarse.
- No lo subas al repositorio ni lo pegues en tickets o chats.

## 2. Arranque

### Con Docker Compose (recomendado)

```sh
cd server
cp .env.example .env      # rellena SSHPRO_PEPPER y SSHPRO_BOOTSTRAP_TOKEN
chmod 600 .env
docker compose up -d --build
curl http://127.0.0.1:8080/healthz      # {"status":"ok","version":"..."}
```

El contenedor corre sin privilegios (usuario 65532), con el sistema de ficheros en solo lectura y los datos en el volumen `sshpro-data`. Publica el puerto únicamente en `127.0.0.1`.

### Desplegar en un servidor

En el servidor hacen falta Docker con el plugin Compose y esta carpeta (`server/`); la imagen se construye allí mismo, así que no importa su arquitectura.

```sh
rsync -a --exclude data --exclude bin --exclude .env --exclude updates server/ usuario@servidor:/opt/sshpro/
ssh usuario@servidor
cd /opt/sshpro
mkdir -p updates                         # actualizaciones de la app (apartado 5)
cp .env.example .env && chmod 600 .env   # rellena SSHPRO_PEPPER y SSHPRO_BOOTSTRAP_TOKEN
docker compose up -d --build
```

Para que los equipos lleguen por la VPN, añade en `.env` la dirección del servidor **dentro de la VPN** y vuelve a levantar:

```sh
SSHPRO_PUBLISH=10.8.0.1:8080
```

La URL que se pone en la app es entonces `http://10.8.0.1:8080`: el tráfico va en HTTP plano, protegido solo por el túnel de la VPN (y el contenido ya viaja cifrado de extremo a extremo). Para actualizar, repite el `rsync` y `docker compose up -d --build`; los datos siguen en el volumen `sshpro-data`.

### Binario

```sh
cd server
go build -o bin/sshpro-server ./cmd/sshpro-server
set -a; . ./.env; set +a
./bin/sshpro-server
```

### HTTPS

Fuera de una VPN, usa siempre HTTPS. Dos opciones:

1. **Proxy inverso o VPN delante** (Caddy, nginx, Traefik…): el servidor escucha en HTTP plano en loopback. Si el proxy es el único acceso, pon `SSHPRO_TRUST_PROXY=true` y asegúrate de que el proxy añade `X-Forwarded-For` y `X-Forwarded-Proto`.
2. **TLS directo**: define `SSHPRO_TLS_CERT` y `SSHPRO_TLS_KEY` (por ejemplo con un certificado de vuestra CA interna, que luego se carga en los ajustes de la app).

Nunca expongas el puerto HTTP plano fuera de la máquina.

## 3. Primer usuario e invitaciones

El registro lo hace siempre **la app**, porque es ella la que genera y cifra las claves; no se puede crear una cuenta útil con `curl`.

1. Arranca el servidor con `SSHPRO_BOOTSTRAP_TOKEN` definido.
2. En la app: *Crear cuenta*, URL del servidor, y en el campo de invitación pega el token de arranque. Ese usuario queda como **administrador del servidor**.
3. Guarda la **clave de recuperación** que muestra la app. Sin contraseña ni clave de recuperación, el team personal es irrecuperable (es intencionado).
4. Quita `SSHPRO_BOOTSTRAP_TOKEN` del `.env` y reinicia. Ya no hace falta (y aunque se quedara, el servidor lo ignora mientras exista algún usuario).

Para el resto de usuarios, el administrador del servidor crea una invitación por persona (desde la app, o con la API):

```sh
curl -X POST https://sshpro.example.internal/v1/admin/invites \
  -H "Authorization: Bearer $ACCESS_TOKEN" -H "Content-Type: application/json" \
  -d '{"email":"persona@empresa.com"}'
```

La respuesta incluye `token` **una sola vez**. La invitación vale para ese correo, un solo uso y 7 días. `GET /v1/admin/invites` lista las pendientes y `DELETE /v1/admin/invites/{invite_id}` las revoca. Crear otra invitación para el mismo correo sustituye a la anterior.

## 4. Administración de usuarios

Además de invitar, el administrador del servidor puede **crear las cuentas directamente** con una contraseña temporal. Como siempre, lo hace desde la app: es el cliente del administrador el que genera las claves del usuario nuevo; el servidor solo guarda material opaco y hashes.

| Operación | Efecto |
|---|---|
| `POST /v1/admin/users` | Crea la cuenta (con `must_change_password`), su team personal y, opcionalmente, la añade a teams compartidos de los que el administrador sea admin. No abre sesión. |
| `GET /v1/admin/users` | Lista todas las cuentas por correo: estado, clave pública y teams. Nunca devuelve claves cifradas ni hashes. |
| `PATCH /v1/admin/users/{user_id}` | `{"disabled": true}` desactiva la cuenta y cierra todas sus sesiones al instante; `false` la reactiva. `{"is_server_admin": true|false}` da o quita la administración del servidor. |
| `POST /v1/admin/users/{user_id}/reset` | Para quien perdió contraseña **y** clave de recuperación: claves nuevas y contraseña temporal. |

Reglas:

- **Contraseña temporal.** En el primer inicio de sesión la app sustituye *todo* el material de claves (`POST /v1/me/rekey`): contraseña, par de claves, clave de recuperación y claves de team. Hasta entonces la cuenta solo puede consultar `GET /v1/me`, hacer ese cambio y cerrar sesión; lo demás responde `403 password_change_required`. El administrador conoció la contraseña temporal, pero no las claves que el usuario genera después.
- **Cuenta desactivada.** No puede iniciar sesión (`403 account_disabled`, solo si la contraseña es correcta; con una incorrecta la respuesta es el `401` de siempre) ni usar o refrescar tokens, y tampoco recuperarse con la clave de recuperación. Sus datos y pertenencias a teams no se tocan. Si además hay que retirarle el acceso criptográfico a un team, rota la clave de ese team.
- **Nadie se modifica a sí mismo** (`409 cannot_modify_self`) y siempre queda al menos un administrador del servidor activo (`409 last_admin`).
- **El restablecimiento destruye datos.** La clave privada anterior se pierde, así que el team personal del usuario se vacía (sus elementos pasan a marcas de borrado y se sincronizan como cualquier borrado) y recibe una clave nueva. En los teams compartidos el usuario conserva solo los que el administrador vuelva a darle con la clave envuelta de nuevo; sale del resto. Si eso dejara un team con miembros pero sin ningún admin, la operación se rechaza entera (`409 last_admin`); un team que se queda sin miembros se elimina.

Las invitaciones del apartado anterior siguen funcionando igual; ambos caminos conviven.

## 5. Actualizaciones de la app

El servidor reparte también las actualizaciones de la app de escritorio. No las construye ni las firma: solo sirve los ficheros que dejes en una carpeta (`updates/` junto a `docker-compose.yml`; con el binario, `SSHPRO_UPDATES_DIR`, por defecto `<datos>/updates`).

La carpeta contiene un `manifest.json` y los paquetes que este nombra, todos en el primer nivel:

```json
{
  "version": "0.2.0",
  "notes": "Texto libre",
  "pub_date": "2026-12-04T10:00:00Z",
  "platforms": {
    "darwin-aarch64": { "file": "SSHPro_0.2.0_aarch64.app.tar.gz", "signature": "…" },
    "windows-x86_64": { "file": "SSHPro_0.2.0_x64-setup.exe", "signature": "…" }
  }
}
```

- `version`: la versión que se ofrece. Es la app la que la compara con la instalada y decide si actualiza.
- `platforms`: una entrada por plataforma (`<sistema>-<arquitectura>`) con el nombre del fichero y su firma (el contenido del `.sig` que genera la compilación).
- `notes` y `pub_date` (RFC 3339) son opcionales.

### Publicar una versión

No hay que escribir nada de esto a mano. En el equipo donde se compila, [`scripts/make-update.sh`](../scripts/make-update.sh) genera los paquetes firmados y el `manifest.json` en `dist/updates/`; publicar es copiar el contenido de esa carpeta:

```sh
scripts/make-update.sh --notes "Qué cambia"
rsync -a dist/updates/ usuario@servidor:/opt/sshpro/updates/
```

**No hace falta reiniciar**: el servidor lee el manifiesto en cada consulta y las apps ven la versión nueva en su siguiente comprobación. Detalles:

- Crea la carpeta `updates/` antes del primer `docker compose up` (si no, la crea Docker a nombre de root y el `rsync` no podrá escribir en ella). Vacía o sin manifiesto no pasa nada: simplemente no hay actualizaciones.
- El contenedor la monta en solo lectura y la lee como usuario sin privilegios: bastan los permisos habituales (`644` en los ficheros, `755` en la carpeta).
- Los paquetes de versiones anteriores se pueden borrar: solo se sirven los que nombra el manifiesto actual.
- Si el manifiesto no es válido (JSON roto, sin `version`, una entrada sin firma o con un nombre de fichero que no sea un nombre simple), el servidor lo ignora entero, responde como si no hubiera actualización y lo avisa **una vez** en el log (`update manifest unusable`). Al corregirlo se vuelve a leer solo.

### Qué expone

| Ruta | Respuesta |
|---|---|
| `GET /v1/updates/{sistema}/{arquitectura}` | `200` con la versión, la firma y la URL de descarga, o `204` si no hay nada para esa plataforma (sin manifiesto, plataforma ausente, manifiesto no válido o paquete que aún no se ha copiado). |
| `GET /v1/updates/files/{nombre}` | El paquete, con soporte de descargas parciales. `404` para todo lo que no esté nombrado en el manifiesto actual. |

Las dos son **públicas**, sin token: una app sin sesión iniciada también tiene que poder actualizarse. Llevan un límite holgado por IP. La URL de descarga se construye con el host de la propia petición, y con `https` si el servidor sirve TLS o si `SSHPRO_TRUST_PROXY=true` y el proxy envía `X-Forwarded-Proto: https`. Las descargas no están sujetas al límite de 120 s del resto de respuestas: solo se cortan si el cliente deja de recibir datos durante un minuto, así que un instalador por una VPN lenta termina.

### La clave de firma no vive aquí

Los paquetes se firman al compilar, con una clave privada que se queda **con quien compila**; la app lleva dentro la clave pública y rechaza cualquier paquete cuya firma no cuadre. El servidor nunca necesita esa clave privada: no la copies a él. Por eso un servidor comprometido no puede colar una actualización maliciosa; lo peor que puede hacer es no ofrecer las nuevas.

## 6. Copias de seguridad y restauración

El servidor hace una copia diaria con `VACUUM INTO` en `<datos>/backups/sshpro-AAAAMMDD-HHMMSS.db` (hora UTC) y conserva las **14** más recientes. Cada fichero es una base SQLite completa y coherente, tomada en caliente.

- Las copias viven en el mismo disco: **cópialas fuera** (rsync, restic, snapshot del volumen…). Con Docker: `docker compose cp sshpro:/data/backups ./backups`.
- Contienen lo mismo que la base: blobs cifrados, correos, claves públicas y hashes. No contienen el pepper. Trátalas como confidenciales igualmente.
- Guarda el pepper junto al plan de recuperación, pero **no** en el mismo sitio que las copias.

### Restaurar

```sh
docker compose stop sshpro                    # o detén el binario
cd <directorio de datos>
mv sshpro.db sshpro.db.roto
rm -f sshpro.db-wal sshpro.db-shm             # importante: no mezclar el WAL antiguo
cp backups/sshpro-AAAAMMDD-HHMMSS.db sshpro.db
chmod 600 sshpro.db
docker compose start sshpro
```

Usa el **mismo pepper** que tenía el servidor cuando se hizo la copia. Tras restaurar:

- Los clientes cuyo cursor va por delante del servidor reciben `410` y hacen una resincronización completa por sí solos; los cambios que aún tengan pendientes se vuelven a subir.
- Las sesiones posteriores a la copia dejan de valer: esos usuarios vuelven a iniciar sesión.
- Lo escrito en el servidor después de la copia y que ningún cliente conserve se pierde.

## 7. Mantenimiento automático

Cada hora el servidor:

- elimina las marcas de borrado con más de 90 días (los clientes con un cursor anterior reciben `410` y resincronizan);
- elimina sesiones caducadas (60 días sin uso) e invitaciones vencidas;
- comprueba si toca la copia diaria.

Las migraciones del esquema van embebidas en el binario y se aplican solas al arrancar.

## 8. Seguridad: qué hace el servidor

- Nunca guarda ni registra claves de autenticación, tokens ni cuerpos de petición. Guarda `HMAC-SHA256(pepper, clave)` y `SHA-256(token)`.
- Token de acceso de 15 minutos; token de refresco por dispositivo que rota en cada uso. Reutilizar uno ya rotado revoca ese dispositivo.
- Límite de intentos por correo y por IP en `prelogin`, `login` y recuperación (`429` con `Retry-After`). Vive en memoria: se reinicia con el proceso.
- `prelogin` y `login` no revelan si un correo existe, ni si una cuenta está desactivada salvo a quien presenta su contraseña correcta.
- Los logs (JSON por stdout) solo llevan método, ruta, estado, duración e IP.
- Quien no pertenece a un team recibe `404`, igual que si no existiera.
- Las rutas de actualizaciones son públicas, pero solo sirven los ficheros que nombra el manifiesto; la autenticidad de una actualización la comprueba la app con la firma (apartado 5).

Lo que el servidor **no** puede hacer: leer hosts, claves SSH ni nombres de team. Tampoco recuperar los datos de quien pierde su contraseña: para eso está la clave de recuperación de cada usuario. El restablecimiento por un administrador (apartado 4) devuelve el acceso a la cuenta, no a lo que estaba cifrado.

## 9. Desarrollo

```sh
gofmt -l .            # no debe imprimir nada
go vet ./...
go test -race ./...
```

Estructura:

| Ruta | Contenido |
|---|---|
| `cmd/sshpro-server` | Arranque, servidor HTTP/TLS, apagado ordenado |
| `internal/config` | Configuración desde el entorno |
| `internal/httpapi` | Rutas, validación, autenticación, límite de intentos, actualizaciones de la app |
| `internal/store` | Contrato de persistencia (interfaz y tipos) |
| `internal/store/sqlite` | Implementación SQLite y migraciones |
| `internal/jobs` | Purga periódica y copias de seguridad |
