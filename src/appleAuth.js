import { createHash } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { AuthError, createSession } from "./authService.js";
import { newId } from "./security.js";

/**
 * Inicio de sesión con Apple.
 *
 * La app obtiene un `identityToken` firmado por Apple y lo envía aquí. El
 * servidor lo verifica contra las claves públicas de Apple y emite el mismo
 * token de sesión que usa el correo/contraseña: el resto del protocolo de
 * sincronización no cambia.
 */

const APPLE_ISSUER = "https://appleid.apple.com";
const APPLE_JWKS_URL = "https://appleid.apple.com/auth/keys";

// Claves públicas de Apple, cacheadas por jose entre invocaciones.
const remoteKeySet = createRemoteJWKSet(new URL(APPLE_JWKS_URL));

/** Apple envía `true` o `"true"` según el caso. */
function isTrue(value) {
  return value === true || value === "true";
}

export async function verifyAppleIdentityToken(identityToken, { bundleId, nonce, keySet } = {}) {
  if (typeof identityToken !== "string" || identityToken.length < 100 || identityToken.length > 8192) {
    throw new AuthError(400, "Falta el token de Apple.");
  }
  if (typeof bundleId !== "string" || bundleId.length === 0) {
    throw new AuthError(500, "Falta configurar el identificador de la app.");
  }

  let payload;
  try {
    ({ payload } = await jwtVerify(identityToken, keySet ?? remoteKeySet, {
      issuer: APPLE_ISSUER,
      audience: bundleId,
      clockTolerance: 60,
    }));
  } catch {
    throw new AuthError(401, "No pudimos verificar tu cuenta de Apple.");
  }

  if (!payload.sub) throw new AuthError(401, "No pudimos verificar tu cuenta de Apple.");

  // Si la app mandó un nonce, el token debe traer su hash: evita reutilizar
  // un token capturado en otra petición.
  if (typeof nonce === "string" && nonce.length > 0) {
    const expected = createHash("sha256").update(nonce).digest("hex");
    if (payload.nonce !== expected) {
      throw new AuthError(401, "No pudimos verificar tu cuenta de Apple.");
    }
  }

  const emailVerified = isTrue(payload.email_verified);
  const email = typeof payload.email === "string" && emailVerified
    ? payload.email.trim().toLowerCase()
    : null;

  return { sub: payload.sub, email };
}

function cleanName(name) {
  if (typeof name !== "string") return null;
  const trimmed = name.trim().replace(/\s+/g, " ");
  return trimmed.length > 0 ? trimmed.slice(0, 80) : null;
}

async function linkOrCreateUser(db, { sub, email, name }, { allowRegistration }) {
  const users = db.collection("users");
  const now = new Date();

  const byApple = await users.findOne({ appleSub: sub });
  if (byApple) {
    if (name && !byApple.name) {
      await users.updateOne({ _id: byApple._id }, { $set: { name, updatedAt: now } });
      byApple.name = name;
    }
    return byApple;
  }

  if (email) {
    const existing = await users.findOne({ email });
    if (existing) {
      if (existing.appleSub && existing.appleSub !== sub) {
        throw new AuthError(409, "Ese correo ya está vinculado a otra cuenta de Apple.");
      }
      // La cuenta existente (correo/contraseña) pasa a admitir también Apple.
      await users.updateOne(
        { _id: existing._id },
        { $set: { appleSub: sub, updatedAt: now, ...(name && !existing.name ? { name } : {}) } }
      );
      return existing;
    }
  }

  if (!allowRegistration) throw new AuthError(403, "El registro está deshabilitado.");
  if (!email) {
    throw new AuthError(
      400,
      "Apple no compartió tu correo. Vuelve a intentarlo y elige compartir tu correo para crear la cuenta."
    );
  }

  const user = {
    _id: newId(),
    email,
    appleSub: sub,
    ...(name ? { name } : {}),
    createdAt: now,
  };

  try {
    await users.insertOne(user);
  } catch (error) {
    if (error?.code === 11000) {
      // Otra petición creó la cuenta con el mismo correo a la vez.
      const existing = await users.findOne({ email });
      if (existing) {
        if (existing.appleSub && existing.appleSub !== sub) {
          throw new AuthError(409, "Ese correo ya está vinculado a otra cuenta de Apple.");
        }
        await users.updateOne({ _id: existing._id }, { $set: { appleSub: sub, updatedAt: now } });
        return existing;
      }
    }
    throw error;
  }

  return user;
}

export async function signInWithApple(
  db,
  { identityToken, nonce, name, deviceId },
  { ttlDays, bundleId, allowRegistration, verifier = verifyAppleIdentityToken }
) {
  const identity = await verifier(identityToken, { bundleId, nonce });
  const user = await linkOrCreateUser(
    db,
    { sub: identity.sub, email: identity.email, name: cleanName(name) },
    { allowRegistration }
  );

  const token = await createSession(db, user._id, deviceId, ttlDays);
  return {
    token,
    user: {
      id: user._id,
      email: user.email,
      ...(user.name ? { name: user.name } : {}),
    },
  };
}
