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
| `PASSKEY_RP_ID` | Dominio de WebAuthn; en pruebas `lumi-api-lime.vercel.app`. |
| `PASSKEY_ORIGIN` | Origen HTTPS asociado al RP ID. |
| `APPLE_APP_ID` | App ID en formato `TEAM_ID.bundle_id` para el AASA. |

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

## Despliegue en Vercel

El repositorio ya incluye la función serverless `api/index.js` y `vercel.json`
(todas las rutas se enrutan a esa función). En Vercel:

1. **Framework Preset**: Other.
2. **Build Command**: vacío (no hay paso de compilación).
3. **Output Directory**: vacío.
4. **Install Command**: `npm install` (valor por defecto).
5. **Environment Variables** (entorno *Production and Preview*):

   | Key | Value |
   |---|---|
   | `MONGODB_URI` | `mongodb+srv://…` de Atlas |
   | `MONGODB_DB` | `lumi` |
   | `SESSION_TTL_DAYS` | `30` |
   | `ALLOW_REGISTRATION` | `true` (ponlo en `false` cuando ya tengas tu cuenta) |
   | `TRUST_PROXY` | `1` |

6. En **Atlas → Network Access** permite las IPs de Vercel. Como son dinámicas,
   la opción práctica es `0.0.0.0/0` (el acceso sigue protegido por usuario y
   contraseña).
7. Deploy y comprueba `https://<proyecto>.vercel.app/api/health`.

Notas del entorno serverless:

- La conexión a MongoDB se crea una vez por instancia y se reutiliza
  (`maxPoolSize: 5`); no hay procesos en segundo plano.
- El límite de peticiones es en memoria y por instancia, no global.
- `maxDuration` es de 30 s (`vercel.json`).
- `src/index.js` sigue siendo el arranque local con `npm start`.
- La app Swift debe apuntar a la URL HTTPS de Vercel, no a `127.0.0.1`.

## Protocolo

- `POST /api/auth/register` · `POST /api/auth/login` · `POST /api/auth/logout` · `GET /api/auth/me`
- El registro y el inicio con contraseña aceptan `enableRecovery: true` para
  devolver una `recoveryKey` al cliente autenticado. El cliente la protege
  con Face ID en el llavero. El servidor solo conserva los hashes de las
  cinco claves más recientes, con una validez de 90 días por clave.
- `POST /api/auth/recover` recibe `email`, `recoveryKey` y `newPassword`.
  El servidor comprueba la clave de la cuenta y consume todas sus claves
  al cambiar la contraseña. Revoca las sesiones y responde HTTP 204.
  La app debe iniciar sesión de nuevo. La ruta habitual `POST /api/auth/password`
  sigue exigiendo sesión y contraseña actual y también revoca las claves.
- `POST /api/sync/push` — lote de cambios con `opId`, `baseVersion` y datos.
- `GET /api/sync/pull?cursor=&limit=` — cambios posteriores al cursor, con tombstones.
- `POST /api/auth/passkeys/registration-options` y
  `POST /api/auth/passkeys/registration` — reto y verificación de registro
  autenticado; `GET /api/auth/passkeys` y `DELETE /api/auth/passkeys/:id`
  consultan y revocan credenciales.

El archivo `.well-known/apple-app-site-association` publica el App ID para
`webcredentials`. La app debe incluir el mismo dominio en la capability
Associated Domains y firmarse con un equipo que tenga esa capability habilitada.

Cada registro tiene `version` (concurrencia optimista por registro) y `seq`
(cursor global por usuaria). Los conflictos se devuelven por registro y nunca se
sobrescriben en silencio.

### Plan quincenal y tarjetas de Lumi

Despliega la API antes de actualizar el cliente. En el archivo de entorno de
`my-app`, configura `EXPO_PUBLIC_API_URL` con el origen HTTPS de esta API sin
`/api`. No se necesitan índices adicionales ni credenciales de MongoDB en iOS.

`GET /api/sync/pull?entity=LumiFinance` devuelve solo la copia financiera
de la cuenta autenticada. `POST /api/sync/push` recibe un `upsert` de esa
entidad con el identificador fijo de `src/finance.js`. Cada cuenta tiene su
propia versión. Importes en centavos, fechas de movimientos en milisegundos,
límite de 900 KiB para la copia completa. El plan contiene cinco secciones
en el orden definido en la app. Las tarjetas son BBVA y Nu. Los registros
anteriores de Budget, CreditAccount y FinanceTransaction se conservan por
separado. El borrado de cuenta elimina también LumiFinance.

Al abrir la sesión se recuperan los datos o se sube el plan local existente.
En caso de conflicto, exporta los datos en Ajustes antes de elegir qué copia
conservar en Sincronizar ahora. El cliente guarda los cambios pendientes en
el dispositivo. Abrir o desbloquear una sesión requiere validar el token.

Para la prueba entre repositorios instala dependencias en ambos proyectos,
ubícalos como carpetas hermanas `lumi-api` y `my-app`, y ejecuta
`node test/finance-contract.js` desde `lumi-api` con la misma base de pruebas
que usa `npm test`. La prueba crea y elimina su propia base temporal.

### Acceso en iPhone

Activa Sign in with Apple en el identificador de Apple Developer y en el
perfil de firma. Configura `APPLE_BUNDLE_ID` con el identificador exacto de
la aplicación instalada y `APPLE_APP_ID` con el prefijo del equipo seguido
de ese identificador. Si ya usas un identificador diferente del predeterminado
`com.sarah.example-app`, define ambas variables antes del despliegue.

Para Google, crea clientes OAuth iOS y web del mismo proyecto. Configura
`GOOGLE_WEB_CLIENT_ID` en la API y el mismo valor en
`EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` en la app. Define también
`EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID` en el entorno de Expo. Son identificadores
públicos. No incluyas secretos OAuth en la app. Se necesita un binario nuevo
para registrar el esquema de retorno y los módulos nativos.

`POST /api/auth/google` valida el token de identidad antes de emitir la sesión
de Lumi. Las cuentas que ya usan otro método deben conservarlo.
