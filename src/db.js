import { MongoClient } from "mongodb";

/**
 * Conexión y preparación del almacenamiento remoto.
 *
 * La base de datos solo es accesible desde este servidor: la app Swift nunca
 * recibe `MONGODB_URI` ni credenciales.
 */
export async function connectDatabase({ uri, dbName, clientOptions = {} }) {
  const client = new MongoClient(uri, {
    appName: "lumi-api",
    serverSelectionTimeoutMS: 8000,
    ...clientOptions,
  });
  await client.connect();
  const db = client.db(dbName);
  await ensureIndexes(db);
  return { client, db };
}

export async function ensureIndexes(db) {
  await Promise.all([
    db.collection("users").createIndex({ email: 1 }, { unique: true }),
    // Solo las cuentas creadas con Apple tienen `appleSub`.
    db.collection("users").createIndex(
      { appleSub: 1 },
      { unique: true, partialFilterExpression: { appleSub: { $type: "string" } } }
    ),
    db.collection("users").createIndex(
      { googleSub: 1 },
      { unique: true, partialFilterExpression: { googleSub: { $type: "string" } } }
    ),
    db.collection("sessions").createIndex({ tokenHash: 1 }, { unique: true }),
    db.collection("sessions").createIndex({ userId: 1 }),
    // Expiración automática de sesiones.
    db.collection("sessions").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection("passkeys").createIndex({ credentialID: 1 }, { unique: true }),
    db.collection("passkeys").createIndex({ userId: 1 }),
    db.collection("passkeyChallenges").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection("records").createIndex(
      { userId: 1, entity: 1, recordId: 1 },
      { unique: true }
    ),
    // Lectura incremental por cursor.
    db.collection("records").createIndex({ userId: 1, seq: 1 }),
    // Deduplicación de reintentos: la misma operación no se aplica dos veces.
    db.collection("syncOps").createIndex({ userId: 1, opId: 1 }, { unique: true }),
    db.collection("syncOps").createIndex(
      { createdAt: 1 },
      { expireAfterSeconds: 60 * 60 * 24 * 30 }
    ),
  ]);
}

/**
 * Secuencia monotónica por usuaria. Cada cambio aceptado recibe un número
 * mayor que el anterior; el cliente guarda el último que ha visto y pide solo
 * lo que vino después.
 */
export async function nextSequence(db, userId) {
  const doc = await db
    .collection("counters")
    .findOneAndUpdate(
      { _id: `seq:${userId}` },
      { $inc: { value: 1 } },
      { upsert: true, returnDocument: "after", includeResultMetadata: false }
    );
  return doc.value;
}
