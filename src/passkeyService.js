import { generateRegistrationOptions, verifyRegistrationResponse } from "@simplewebauthn/server";
import { AuthError } from "./authService.js";

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export async function registrationOptions(db, auth, { rpID, rpName }) {
  const user = await db.collection("users").findOne(
    { _id: auth.userId },
    { projection: { email: 1, name: 1 } }
  );
  if (!user) throw new AuthError(401, "La cuenta ya no existe.");

  const existing = await db.collection("passkeys")
    .find({ userId: auth.userId }, { projection: { credentialID: 1, transports: 1 } })
    .toArray();
  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    userID: Buffer.from(user._id, "utf8"),
    userName: user.email,
    userDisplayName: user.name || user.email,
    attestationType: "none",
    excludeCredentials: existing.map((item) => ({
      id: item.credentialID,
      transports: item.transports,
    })),
    authenticatorSelection: {
      residentKey: "required",
      userVerification: "required",
    },
  });

  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);
  await db.collection("passkeyChallenges").updateOne(
    { _id: `${auth.userId}:registration` },
    { $set: { userId: auth.userId, sessionId: auth.sessionId, challenge: options.challenge, expiresAt } },
    { upsert: true }
  );
  return options;
}

export async function finishRegistration(db, auth, response, { rpID, origin }) {
  const challengeKey = `${auth.userId}:registration`;
  const pending = await db.collection("passkeyChallenges").findOne({
    _id: challengeKey,
    sessionId: auth.sessionId,
    expiresAt: { $gt: new Date() },
  });
  if (!pending) throw new AuthError(400, "La solicitud de passkey venció. Inténtalo de nuevo.");

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: pending.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    });
  } catch {
    throw new AuthError(400, "El sistema no pudo verificar la passkey.");
  }
  if (!verification.verified || !verification.registrationInfo) {
    throw new AuthError(400, "El sistema no confirmó el registro de la passkey.");
  }

  const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
  try {
    await db.collection("passkeys").insertOne({
      userId: auth.userId,
      credentialID: credential.id,
      publicKey: Buffer.from(credential.publicKey),
      counter: credential.counter,
      transports: credential.transports ?? [],
      deviceType: credentialDeviceType,
      backedUp: credentialBackedUp,
      createdAt: new Date(),
    });
  } catch (error) {
    if (error?.code === 11000) throw new AuthError(409, "Esta passkey ya está asociada a una cuenta.");
    throw error;
  }
  await db.collection("passkeyChallenges").deleteOne({ _id: challengeKey });
  return { id: credential.id, createdAt: new Date().toISOString() };
}

export async function listPasskeys(db, userId) {
  return db.collection("passkeys")
    .find({ userId }, { projection: { credentialID: 1, createdAt: 1, deviceType: 1, backedUp: 1 } })
    .sort({ createdAt: 1 })
    .toArray()
    .then((items) => items.map((item) => ({
      id: item.credentialID,
      createdAt: item.createdAt,
      deviceType: item.deviceType,
      backedUp: item.backedUp,
    })));
}

export async function removePasskey(db, userId, id) {
  if (typeof id !== "string" || id.length < 16 || id.length > 1024) {
    throw new AuthError(400, "La passkey solicitada no es válida.");
  }
  const result = await db.collection("passkeys").deleteOne({ userId, credentialID: id });
  if (result.deletedCount !== 1) throw new AuthError(404, "No encontramos esa passkey en esta cuenta.");
}
