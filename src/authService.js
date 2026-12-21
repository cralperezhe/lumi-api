import {
  createSessionToken,
  hashPassword,
  hashToken,
  newId,
  verifyPassword,
} from "./security.js";
import { validateEmail, validateName, validatePassword } from "./validation.js";

const SESSION_TTL_MS = (days) => days * 24 * 60 * 60 * 1000;

export class AuthError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function createSession(db, userId, deviceId, ttlDays) {
  const { token, tokenHash } = createSessionToken();
  const now = new Date();
  await db.collection("sessions").insertOne({
    _id: newId(),
    userId,
    deviceId: typeof deviceId === "string" ? deviceId.slice(0, 120) : null,
    tokenHash,
    createdAt: now,
    lastUsedAt: now,
    expiresAt: new Date(now.getTime() + SESSION_TTL_MS(ttlDays)),
  });
  return token;
}

// Solo se emiten claves después de comprobar la contraseña o crear la cuenta.
// No se pueden solicitar con un token de sesión.
async function passwordSession(db, user, deviceId, ttlDays, enableRecovery) {
  const token = await createSession(db, user._id, deviceId, ttlDays);
  const users = db.collection("users");
  const sameCredentials = { _id: user._id, passwordHash: user.passwordHash };
  const key = enableRecovery === true ? createSessionToken() : null;
  // Si se cambió la contraseña durante el login, no entregar la sesión ni la clave.
  const valid = key
    ? (await users.updateOne(sameCredentials, {
        $push: {
          recoveryKeys: {
            $each: [{ hash: key.tokenHash, expiresAt: new Date(Date.now() + SESSION_TTL_MS(90)) }],
            $slice: -5,
          },
        },
      })).matchedCount
    : await users.findOne(sameCredentials, { projection: { _id: 1 } });
  if (!valid) {
    await logout(db, `Bearer ${token}`);
    throw new AuthError(401, "Vuelve a iniciar sesión.");
  }
  return {
    token,
    user: { id: user._id, email: user.email, ...(user.name ? { name: user.name } : {}) },
    ...(key ? { recoveryKey: key.token } : {}),
  };
}

export async function register(db, { email, password, name, deviceId, enableRecovery }, { allowRegistration, ttlDays }) {
  if (!allowRegistration) throw new AuthError(403, "El registro está deshabilitado.");

  const normalized = validateEmail(email);
  if (!normalized) throw new AuthError(400, "Introduce un correo válido.");

  const passwordProblem = validatePassword(password);
  if (passwordProblem) throw new AuthError(400, passwordProblem);

  const { passwordHash, passwordSalt } = await hashPassword(password);
  const cleanName = validateName(name);
  const userId = newId();

  try {
    await db.collection("users").insertOne({
      _id: userId,
      email: normalized,
      passwordHash,
      passwordSalt,
      ...(cleanName ? { name: cleanName } : {}),
      createdAt: new Date(),
    });
  } catch (error) {
    if (error?.code === 11000) throw new AuthError(409, "Ya existe una cuenta con ese correo.");
    throw error;
  }

  return passwordSession(db, { _id: userId, email: normalized, name: cleanName, passwordHash },
    deviceId, ttlDays, enableRecovery);
}

// Hash de referencia para que un correo inexistente tarde lo mismo que uno real.
let dummyCredentials = null;
async function getDummyCredentials() {
  if (!dummyCredentials) dummyCredentials = await hashPassword("contraseña-de-relleno-no-valida");
  return dummyCredentials;
}

export async function login(db, { email, password, deviceId, enableRecovery }, { ttlDays }) {
  const normalized = validateEmail(email);
  if (!normalized) throw new AuthError(400, "Introduce un correo válido.");
  if (typeof password !== "string" || password.length === 0) {
    throw new AuthError(400, "Introduce tu contraseña.");
  }

  const user = await db.collection("users").findOne({ email: normalized });
  if (!user) {
    await verifyPassword(password, await getDummyCredentials());
    throw new AuthError(401, "Correo o contraseña incorrectos.");
  }

  const ok = await verifyPassword(password, user);
  if (!ok) throw new AuthError(401, "Correo o contraseña incorrectos.");

  return passwordSession(db, user, deviceId, ttlDays, enableRecovery);
}

/** Devuelve la sesión (`{ userId, sessionId }`) o lanza 401. */
export async function authenticate(db, authorizationHeader) {
  if (typeof authorizationHeader !== "string" || !authorizationHeader.startsWith("Bearer ")) {
    throw new AuthError(401, "Falta la sesión.");
  }
  const token = authorizationHeader.slice("Bearer ".length).trim();
  if (token.length < 20 || token.length > 200) throw new AuthError(401, "Sesión inválida.");

  const session = await db.collection("sessions").findOne({ tokenHash: hashToken(token) });
  if (!session) throw new AuthError(401, "Sesión inválida o cerrada.");
  if (new Date(session.expiresAt).getTime() <= Date.now()) {
    throw new AuthError(401, "La sesión ha caducado.");
  }

  // Se actualiza como mucho una vez por hora para no escribir en cada petición.
  if (Date.now() - new Date(session.lastUsedAt).getTime() > 60 * 60 * 1000) {
    await db.collection("sessions").updateOne(
      { _id: session._id },
      { $set: { lastUsedAt: new Date() } }
    );
  }

  return { userId: session.userId, sessionId: session._id };
}

export async function logout(db, authorizationHeader) {
  if (typeof authorizationHeader !== "string" || !authorizationHeader.startsWith("Bearer ")) return;
  const token = authorizationHeader.slice("Bearer ".length).trim();
  if (!token) return;
  await db.collection("sessions").deleteOne({ tokenHash: hashToken(token) });
}

export async function changePassword(db, auth, { currentPassword, newPassword }) {
  if (typeof currentPassword !== "string" || !currentPassword) {
    throw new AuthError(400, "Introduce tu contraseña actual.");
  }
  const problem = validatePassword(newPassword);
  if (problem) throw new AuthError(400, problem);

  const users = db.collection("users");
  const user = await users.findOne({ _id: auth.userId });
  if (!user) throw new AuthError(401, "La cuenta ya no existe.");
  if (!(await verifyPassword(currentPassword, user))) {
    throw new AuthError(403, "La contraseña actual es incorrecta.");
  }

  const { passwordHash, passwordSalt } = await hashPassword(newPassword);
  const result = await users.updateOne(
    { _id: auth.userId, passwordHash: user.passwordHash },
    { $set: { passwordHash, passwordSalt, updatedAt: new Date() }, $unset: { recoveryKeys: "" } }
  );
  if (!result.matchedCount) throw new AuthError(401, "Vuelve a iniciar sesión.");
  // Mantiene la sesión actual y revoca el resto tras cambiar las credenciales.
  await db.collection("sessions").deleteMany({ userId: auth.userId, _id: { $ne: auth.sessionId } });
}

export async function recoverPassword(db, { email, recoveryKey, newPassword }) {
  const invalid = new AuthError(401, "La clave de recuperación no es válida o ha caducado.");
  const normalized = validateEmail(email);
  if (!normalized || typeof recoveryKey !== "string" || !/^[\w-]{43}$/.test(recoveryKey)) {
    throw invalid;
  }
  const problem = validatePassword(newPassword);
  if (problem) throw new AuthError(400, problem);

  const users = db.collection("users");
  const hash = hashToken(recoveryKey);
  const match = () => ({
    email: normalized,
    recoveryKeys: { $elemMatch: { hash, expiresAt: { $gt: new Date() } } },
  });
  // Comprobar la clave antes de calcular el hash costoso de la contraseña.
  const user = await users.findOne(match(), { projection: { _id: 1 } });
  if (!user) throw invalid;
  const credentials = await hashPassword(newPassword);
  // Consumir las claves y cambiar la contraseña en la misma operación atómica.
  const result = await users.updateOne(
    { _id: user._id, ...match() },
    { $set: { ...credentials, updatedAt: new Date() }, $unset: { recoveryKeys: "" } }
  );
  if (!result.matchedCount) throw invalid;
  await db.collection("sessions").deleteMany({ userId: user._id });
}

export async function deleteAccount(db, auth) {
  await db.collection("sessions").deleteMany({ userId: auth.userId });
  await db.collection("passkeys").deleteMany({ userId: auth.userId });
  await db.collection("passkeyChallenges").deleteMany({ userId: auth.userId });
  await db.collection("records").deleteMany({ userId: auth.userId });
  await db.collection("syncOps").deleteMany({ userId: auth.userId });
  await db.collection("counters").deleteOne({ _id: `seq:${auth.userId}` });
  const result = await db.collection("users").deleteOne({ _id: auth.userId });
  if (result.deletedCount !== 1) throw new AuthError(401, "La cuenta ya no existe.");
}
