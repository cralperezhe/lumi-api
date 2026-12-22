import { createApp } from "../src/app.js";
import { connectDatabase } from "../src/db.js";

/**
 * Entrada serverless para Vercel.
 *
 * El proceso no es persistente: la conexión a MongoDB se crea una vez por
 * instancia y se reutiliza entre invocaciones. `src/index.js` sigue siendo el
 * arranque local (`npm start`).
 */
let cachedApp;

async function build() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("Falta MONGODB_URI en las variables de entorno.");

  const { db } = await connectDatabase({
    uri,
    dbName: process.env.MONGODB_DB ?? "lumi",
    clientOptions: { maxPoolSize: 5, maxIdleTimeMS: 60_000 },
  });

  return createApp({
    db,
    config: {
      sessionTtlDays: Number.parseInt(process.env.SESSION_TTL_DAYS ?? "30", 10),
      allowRegistration: (process.env.ALLOW_REGISTRATION ?? "true") !== "false",
      googleClientId: process.env.GOOGLE_WEB_CLIENT_ID,
      appleBundleId: process.env.APPLE_BUNDLE_ID ?? "com.sarah.example-app",
      appleAppID: process.env.APPLE_APP_ID ?? "962D5MN44Q.com.sarah.example-app",
      passkeyRpID: process.env.PASSKEY_RP_ID ?? "lumi-api-lime.vercel.app",
      passkeyOrigin: process.env.PASSKEY_ORIGIN ?? "https://lumi-api-lime.vercel.app",
      // Vercel siempre está detrás de su proxy: la IP real llega en X-Forwarded-For.
      trustProxy: true,
    },
  });
}

function getApp() {
  if (!cachedApp) {
    cachedApp = build().catch((error) => {
      // No dejamos cacheado un fallo: la siguiente invocación reintenta.
      cachedApp = undefined;
      throw error;
    });
  }
  return cachedApp;
}

export default async function handler(req, res) {
  // Salud sin base de datos: distingue un fallo de runtime de uno de configuración.
  // Con `?deep=1` intenta conectar y devuelve una causa categorizada (sin secretos).
  if (req.url === "/api/health" || req.url?.startsWith("/api/health?")) {
    const deep = new URL(req.url, "http://lumi.local").searchParams.get("deep") === "1";
    const payload = {
      ok: true,
      service: "lumi-api",
      time: Date.now(),
      configured: Boolean(process.env.MONGODB_URI),
    };
    if (deep) {
      try {
        await getApp();
        payload.database = "ok";
      } catch (error) {
        console.error("[lumi-api] health profundo:", error);
        payload.ok = false;
        payload.database = "error";
        payload.reason = classify(error);
      }
    }
    return sendJSON(res, payload.ok ? 200 : 503, payload);
  }

  // Vercel entrega el JSON ya parseado; evitamos que body-parser lo pise.
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    req._body = true;
  }

  try {
    const app = await getApp();
    return app(req, res);
  } catch (error) {
    // El detalle queda en los logs de Vercel; al cliente no se le expone nada.
    console.error("[lumi-api] no se pudo iniciar la petición:", error);
    if (!res.headersSent) {
      return sendJSON(res, 503, {
        error: "Servicio no disponible. Revisa la configuración del servidor.",
        reason: classify(error),
      });
    }
    return res.end();
  }
}

function sendJSON(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

/**
 * Categoría del fallo de conexión. Devuelve solo un código: nunca la cadena de
 * conexión ni el mensaje original, que pueden contener datos sensibles.
 */
function classify(error) {
  const name = error?.name ?? "";
  const message = String(error?.message ?? "");
  if (message.includes("Falta MONGODB_URI")) return "missing_uri";
  if (message.includes("Invalid scheme")) return "invalid_uri";
  if (/tlsv1 alert internal error|SSL alert number 80/i.test(message)) return "atlas_ip_blocked";
  if (/Authentication failed|bad auth|SCRAM/i.test(message) || error?.codeName === "AuthenticationFailed") {
    return "atlas_auth";
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(message)) return "dns";
  if (/timed out|timeout/i.test(`${name} ${message}`)) return "timeout";
  if (name === "MongoServerSelectionError") return "connection_failed";
  return "internal";
}
