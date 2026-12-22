import { createHash } from "node:crypto";
import { MongoClient } from "mongodb";
import { createApp } from "../src/app.js";
import { ensureIndexes } from "../src/db.js";

export const TEST_MONGODB_URI =
  process.env.MONGODB_URI_TEST ?? "mongodb://127.0.0.1:27018";

export async function startTestServer({ overrides = {}, dbName, appleVerifier, googleKeys } = {}) {
  const client = new MongoClient(TEST_MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const name = dbName ?? `lumi_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const db = client.db(name);
  await ensureIndexes(db);

  const config = {
    allowRegistration: true,
    sessionTtlDays: 30,
    trustProxy: false,
    ...overrides,
  };

  const app = createApp({ db, config, appleVerifier, googleKeys });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  return {
    base,
    db,
    client,
    dbName: name,
    async close({ drop = true } = {}) {
      await new Promise((resolve) => server.close(resolve));
      if (drop) await db.dropDatabase();
      await client.close();
    },
  };
}

export async function api(base, path, { method = "GET", token, body } = {}) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: response.status, body: json, headers: response.headers };
}

export async function registerUser(
  base,
  email = `lumi-${Math.random().toString(36).slice(2, 8)}@example.com`
) {
  const result = await api(base, "/api/auth/register", {
    method: "POST",
    body: { email, password: "contraseña-segura-123", deviceId: "test-device" },
  });
  if (result.status !== 201) {
    throw new Error(`No se pudo registrar: ${result.status} ${JSON.stringify(result.body)}`);
  }
  return { email, token: result.body.token, userId: result.body.user.id };
}

/** UUID determinista y válido a partir de una semilla legible. */
export function makeId(seed) {
  const hex = createHash("sha256").update(String(seed)).digest("hex").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function habitData(overrides = {}) {
  return {
    name: "Leer 20 minutos",
    icon: "book",
    tintIndex: 1,
    frequencyRaw: "daily",
    weekdayCSV: "",
    createdAt: 1_700_000_000_000,
    isArchived: false,
    ...overrides,
  };
}
