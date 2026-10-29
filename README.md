# lumi-api

API de sincronización de **Lumi**. Guarda los datos en MongoDB y es el único
componente que habla con la base de datos: la app Swift nunca recibe la cadena de
conexión ni credenciales.

Repositorio independiente de la app (`app-demo`). La app se conecta por HTTPS a
esta API.

## Requisitos

- Node.js 20.6 o superior (probado con 24).
- MongoDB 7 u 8, local o en un proveedor (Atlas, etc.).

## Configuración

```sh
cp .env.example .env
```

Variables:

| Variable | Descripción |
|---|---|
| `HOST` | Interfaz de escucha. En desarrollo `127.0.0.1`; detrás de un proxy, `0.0.0.0`. |
| `PORT` | Puerto HTTP (por defecto 8080). |
| `MONGODB_URI` | Cadena de conexión de MongoDB. En producción, usuario limitado a la base de datos de Lumi. |
| `MONGODB_DB` | Nombre de la base de datos (por defecto `lumi`). |
| `SESSION_TTL_DAYS` | Duración de las sesiones (por defecto 30). |
| `ALLOW_REGISTRATION` | `false` para cerrar el registro cuando ya tengas tu cuenta. |
| `TRUST_PROXY` | `1` si está detrás de un proxy inverso con TLS. |

## Arranque

```sh
npm install
npm start          # lee .env
npm run dev        # con recarga automática
```

Comprobación:

```sh
curl http://127.0.0.1:8080/api/health
# {"ok":true,"service":"lumi-api","time":...}
```

## Pruebas

Las pruebas usan un MongoDB real (no hay mocks de base de datos):

```sh
MONGODB_URI_TEST=mongodb://127.0.0.1:27018 npm test
```

Cubren autenticación, aislamiento entre cuentas, versionado, conflictos,
tombstones, idempotencia, paginación por cursor, validación, límites de
peticiones y reinicio del servidor sin pérdida de datos.

## Seguridad

- Contraseñas con `scrypt` y sal por usuaria.
- Sesiones con token opaco: en la base de datos solo se guarda su SHA-256.
- Aislamiento por `userId` derivado de la sesión, nunca del cuerpo de la petición.
- Validación estricta de entidades, campos, tipos y tamaños.
- Límites de peticiones por IP y por cuenta.
- Sin secretos en el cliente. Sin CORS abierto (la app nativa no lo necesita).

En producción: termina TLS en un proxy inverso (Caddy, nginx, Fly, Render…),
escucha en `127.0.0.1`, activa `TRUST_PROXY=1` y restringe MongoDB por red.

## Protocolo

- `POST /api/auth/register` · `POST /api/auth/login` · `POST /api/auth/logout` · `GET /api/auth/me`
- `POST /api/sync/push` — lote de cambios con `opId`, `baseVersion` y datos.
- `GET /api/sync/pull?cursor=&limit=` — cambios posteriores al cursor, con tombstones.

Cada registro tiene `version` (concurrencia optimista por registro) y `seq`
(cursor global por usuaria). Los conflictos se devuelven por registro y nunca se
sobrescriben en silencio.
