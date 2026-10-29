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
  // Vercel entrega el JSON ya parseado; evitamos que body-parser lo pise.
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    req._body = true;
  }

  const app = await getApp();
  return app(req, res);
}
