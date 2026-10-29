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
  if (req.url === "/api/health" || req.url?.startsWith("/api/health?")) {
    return sendJSON(res, 200, {
      ok: true,
      service: "lumi-api",
      time: Date.now(),
      configured: Boolean(process.env.MONGODB_URI),
    });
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
