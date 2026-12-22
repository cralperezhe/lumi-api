import { createApp } from "./app.js";
import { connectDatabase } from "./db.js";

const env = process.env;

const config = {
  host: env.HOST ?? "127.0.0.1",
  port: Number.parseInt(env.PORT ?? "8080", 10),
  mongodbUri: env.MONGODB_URI ?? "mongodb://127.0.0.1:27017",
  mongodbDb: env.MONGODB_DB ?? "lumi",
  sessionTtlDays: Number.parseInt(env.SESSION_TTL_DAYS ?? "30", 10),
  allowRegistration: (env.ALLOW_REGISTRATION ?? "true") !== "false",
  googleClientId: env.GOOGLE_WEB_CLIENT_ID,
  appleAppID: env.APPLE_APP_ID,
  appleBundleId: env.APPLE_BUNDLE_ID ?? "com.sarah.example-app",
  trustProxy: env.TRUST_PROXY === "1",
};

if (!Number.isInteger(config.port) || config.port <= 0) {
  console.error("PORT inválido.");
  process.exit(1);
}

const { client, db } = await connectDatabase({ uri: config.mongodbUri, dbName: config.mongodbDb });
const app = createApp({ db, config });

const server = app.listen(config.port, config.host, () => {
  console.log(`[lumi-api] escuchando en http://${config.host}:${config.port}`);
  console.log(`[lumi-api] base de datos: ${config.mongodbDb} (MongoDB)`);
  if (!config.allowRegistration) console.log("[lumi-api] registro de cuentas deshabilitado");
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    console.log(`\n[lumi-api] cerrando (${signal})…`);
    server.close(async () => {
      await client.close();
      process.exit(0);
    });
  });
}
