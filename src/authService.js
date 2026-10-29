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

export async function register(db, { email, password, name, deviceId }, { allowRegistration, ttlDays }) {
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

  const token = await createSession(db, userId, deviceId, ttlDays);
  return { token, user: { id: userId, email: normalized, ...(cleanName ? { name: cleanName } : {}) } };
}

// Hash de referencia para que un correo inexistente tarde lo mismo que uno real.
let dummyCredentials = null;
async function getDummyCredentials() {
  if (!dummyCredentials) dummyCredentials = await hashPassword("contraseña-de-relleno-no-valida");
  return dummyCredentials;
}

export async function login(db, { email, password, deviceId }, { ttlDays }) {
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

  const token = await createSession(db, user._id, deviceId, ttlDays);
  return {
    token,
    user: { id: user._id, email: user.email, ...(user.name ? { name: user.name } : {}) },
  };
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
  await users.updateOne(
    { _id: auth.userId },
    { $set: { passwordHash, passwordSalt, updatedAt: new Date() } }
  );
  // Mantiene la sesión actual y revoca el resto tras cambiar las credenciales.
  await db.collection("sessions").deleteMany({ userId: auth.userId, _id: { $ne: auth.sessionId } });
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
