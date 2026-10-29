import { randomBytes, scrypt as scryptCallback, timingSafeEqual, createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);

const SCRYPT_KEYLEN = 64;
const SCRYPT_COST = { N: 16384, r: 8, p: 1 };

/** Contraseñas con scrypt (incluido en Node, sin dependencias externas). */
export async function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, SCRYPT_KEYLEN, SCRYPT_COST);
  return {
    passwordSalt: salt.toString("base64"),
    passwordHash: Buffer.from(derived).toString("base64"),
  };
}

export async function verifyPassword(password, { passwordSalt, passwordHash }) {
  if (!passwordSalt || !passwordHash) return false;
  const salt = Buffer.from(passwordSalt, "base64");
  const expected = Buffer.from(passwordHash, "base64");
  const derived = Buffer.from(await scrypt(password, salt, expected.length || SCRYPT_KEYLEN, SCRYPT_COST));
  return expected.length === derived.length && timingSafeEqual(expected, derived);
}

/**
 * Token de sesión opaco. En la base de datos solo se guarda su SHA-256, así que
 * una copia de la base de datos no permite suplantar sesiones.
 */
export function createSessionToken() {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashToken(token) };
}

export function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

export function newId() {
  return randomUUID();
}

/**
 * Limitador de peticiones en memoria (ventana deslizante simple).
 * Suficiente para una API personal; en varias instancias se sustituiría por
 * un almacén compartido (por ejemplo, Redis).
 */
export function createRateLimiter({ limit, windowMs }) {
  const hits = new Map();

  return function rateLimit(key, now = Date.now()) {
    // Limpieza ocasional para que el mapa no crezca sin control.
    if (hits.size > 5_000) {
      for (const [k, bucket] of hits) {
        if (now - bucket.start >= windowMs) hits.delete(k);
      }
    }
    const bucket = hits.get(key);
    if (!bucket || now - bucket.start >= windowMs) {
      hits.set(key, { start: now, count: 1 });
      return { allowed: true, retryAfterSeconds: 0 };
    }
    bucket.count += 1;
    if (bucket.count > limit) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((bucket.start + windowMs - now) / 1000)),
      };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  };
}
