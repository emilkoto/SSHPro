# Especificación de sincronización — v1

Objetivo: la app funciona completa sin conexión y converge con el backend al reconectar, sin perder cambios en silencio. El servidor solo maneja blobs cifrados (ver [crypto.md](crypto.md)).

## 1. Modelo

Cada elemento sincronizable pertenece a un team:

| Campo | Quién lo fija | Descripción |
|---|---|---|
| `id` | cliente | UUIDv7 |
| `team_id` | cliente | Team propietario |
| `rev` | servidor | Entero; sube en 1 con cada escritura aceptada |
| `seq` | servidor | Posición en el registro de cambios del team; estrictamente creciente |
| `key_version` | cliente | Versión de la clave de team usada para cifrar |
| `deleted` | cliente | Marca de borrado (el blob queda vacío) |
| `blob` | cliente | Sobre cifrado |
| `updated_at`, `updated_by` | servidor | Fecha y usuario de la última escritura |

Cada team tiene un contador `seq`. Toda escritura aceptada recibe el siguiente valor. El cliente guarda, por team, el último `seq` que ha aplicado (su **cursor**).

## 2. Descargar cambios (pull)

```
GET /v1/teams/{team_id}/changes?since={cursor}&limit=500
→ { items: [...], next_cursor, has_more }
```

Devuelve los elementos con `seq > since`, ordenados. Una página se corta al llegar a `limit` o a 8 MiB de blobs, lo que ocurra antes (`has_more` lo indica). Si un elemento cambió varias veces, solo aparece su estado actual. El cliente repite mientras `has_more` sea verdadero y guarda `next_cursor` en la misma transacción local en la que aplica los elementos.

## 3. Subir cambios (push)

```
POST /v1/teams/{team_id}/changes
{ changes: [{ change_id, id, base_rev, key_version, deleted, blob }] }
→ { results: [{ change_id, status, item }] }
```

Cada cambio se evalúa por separado:

| Condición | `status` | Efecto |
|---|---|---|
| `base_rev` = `rev` actual (0 si es nuevo) | `applied` | `rev+1`, nuevo `seq` |
| `base_rev` ≠ `rev` actual | `conflict` | No se escribe; devuelve el elemento actual del servidor |
| `key_version` antigua | `stale_key` | No se escribe; el cliente debe obtener la clave nueva y recifrar |
| Rol de solo lectura | `forbidden` | No se escribe |

`change_id` (UUID generado por el cliente) hace el push **idempotente**: si se repite por un corte de red, el servidor devuelve el resultado original.

Precisiones:

- Solo se recuerdan los cambios `applied` (durante 90 días). Los demás estados no escribieron nada y se vuelven a evaluar, lo que permite reintentar con el mismo `change_id` tras recifrar por un `stale_key`.
- Reutilizar un `change_id` para otro elemento u otro contenido devuelve `conflict`.
- `stale_key` se devuelve cuando `key_version` es **distinta** de la actual del team, no solo cuando es anterior.
- Límites: 500 cambios por petición, 256 KiB por blob; el blob va vacío si y solo si `deleted` es verdadero.

## 4. Conflictos

Control de concurrencia optimista: **gana el primero que llega al servidor**; el segundo recibe `conflict`.

Ante un conflicto el cliente:

1. Adopta la versión del servidor como actual.
2. Guarda su versión perdedora en la tabla local `conflicts`.
3. Avisa al usuario, que puede ver ambas y reaplicar la suya.

Caso especial: borrado contra edición → gana la edición (se recupera el elemento) y se avisa.

No se fusionan campos automáticamente: el servidor no puede leerlos y, con ~10 usuarios, los conflictos serán raros.

## 5. Base local

| Tabla | Contenido |
|---|---|
| `items` | Último estado de cada elemento (blob cifrado, `rev`), con marca `dirty` y `change_id` si tiene un cambio local sin subir |
| `conflicts` | Versiones locales que perdieron un conflicto |
| `teams` | Teams, rol, clave envuelta, cursor |
| `meta` | Cuenta, dispositivo, ajustes de conexión |
| `known_hosts`, `flags` | Huellas SSH aceptadas y marcas de «secreto en el llavero»: locales, no se sincronizan |

**Modo local.** Sin cuenta, la app ya tiene identidad (par de claves) y team personal propios. Al registrarse se suben tal cual; al iniciar sesión en una cuenta existente, los elementos locales se recifran y pasan al team personal de la cuenta.

Los cambios pendientes («outbox») son las filas de `items` con `dirty`: como cada elemento se sube entero, solo importa su último estado, y cada edición nueva recibe un `change_id` nuevo. La base es SQLite (`vault.db`); los blobs se guardan cifrados igual que viajan, y la copia local de la clave privada del usuario va sellada con una llave de dispositivo que vive en el llavero del sistema. La interfaz siempre lee de la base local: funciona igual con o sin red.

## 6. Ciclo de sincronización

1. Refrescar cuenta y teams (`GET /v1/me`): altas, bajas, roles, claves nuevas.
2. Por cada team: subir `outbox`, luego descargar cambios.

Se dispara al arrancar, al recuperar la red, 2 segundos después de un cambio local, cada 60 segundos y a mano. Solo corre un ciclo a la vez. Ante fallos de red: reintento con espera exponencial hasta 5 minutos.

## 7. Conexión con el backend

- En ajustes se define una **lista ordenada de URLs** del backend (por ejemplo VPN1, VPN2, pública) y, opcionalmente, una CA propia.
- El cliente prueba `GET /healthz` en orden y usa la primera que responda; recuerda la última que funcionó.
- Indicador de estado en la app: sincronizado, sincronizando, sin conexión (con número de cambios pendientes), error.

## 8. Borrados y dispositivos muy desfasados

- Las marcas de borrado se conservan 90 días.
- Si el cursor de un cliente es anterior a lo que el servidor conserva, **o posterior a la cabeza del team** (servidor restaurado desde una copia), responde `410 Gone` y el cliente hace una **resincronización completa** del team: descarga todo y elimina localmente lo que ya no exista, conservando su `outbox`.

## 9. Rotación de clave de team

`POST /v1/teams/{team_id}/rotate-key` sustituye de forma atómica las claves envueltas y todos los blobs. Cada elemento recifrado recibe `rev+1` y un `seq` nuevo, así que el resto de clientes lo recibe como un cambio normal. Un cliente con cambios pendientes cifrados con la clave anterior recibe `stale_key`, obtiene la clave nueva y los recifra antes de reintentar.

## 10. Salida de un team

Cuando `GET /v1/me` deja de listar un team, el cliente borra sus elementos, su clave y sus cambios pendientes de la base local.

## 11. Pruebas obligatorias

- Dos clientes editan el mismo elemento sin conexión → uno aplica, el otro registra conflicto, ninguno pierde datos.
- Push repetido con el mismo `change_id` → sin duplicados.
- Corte de red a mitad de pull → al reanudar no se salta ni se duplica nada.
- Cliente con cursor caducado → resincronización completa correcta.
- Rotación de clave con cambios pendientes en otro cliente.
