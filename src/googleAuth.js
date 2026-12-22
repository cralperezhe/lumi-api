import { createRemoteJWKSet, jwtVerify } from "jose";
import { AuthError, createSession } from "./authService.js";
import { newId } from "./security.js";
import { validateEmail, validateName } from "./validation.js";

const googleKeys = createRemoteJWKSet(
  new URL("https://www.googleapis.com/oauth2/v3/certs"),
);

export async function signInWithGoogle(
  db,
  identityToken,
  config,
  keys = googleKeys,
) {
  const audience = config.googleClientId;
  if (!audience) throw new AuthError(503, "Google no está configurado.");
  if (
    typeof identityToken !== "string" ||
    !identityToken ||
    identityToken.length > 8192
  )
    throw new AuthError(400, "Falta el token de Google.");
  let payload;
  try {
    ({ payload } = await jwtVerify(identityToken, keys, {
      algorithms: ["RS256"],
      issuer: ["accounts.google.com", "https://accounts.google.com"],
      audience,
      requiredClaims: ["exp", "iat", "sub"],
      clockTolerance: 30,
    }));
  } catch {
    throw new AuthError(401, "No se pudo verificar tu cuenta de Google.");
  }
  const googleSub = payload.sub;
  const email = validateEmail(payload.email);
  if (
    typeof googleSub !== "string" ||
    !googleSub ||
    !email ||
    payload.email_verified !== true
  )
    throw new AuthError(401, "Se necesita un correo verificado por Google.");
  const users = db.collection("users");
  let user = await users.findOne({ googleSub });
  if (!user) {
    // El correo puede cambiar o pertenecer a otra identidad de Lumi.
    if (await users.findOne({ email }))
      throw new AuthError(409, "Usa el método original de inicio de sesión.");
    if (!config.allowRegistration)
      throw new AuthError(403, "El registro está deshabilitado.");
    const name = validateName(payload.name);
    user = {
      _id: newId(),
      googleSub,
      email,
      ...(name ? { name } : {}),
      createdAt: new Date(),
    };
    try {
      await users.insertOne(user);
    } catch (error) {
      if (error.code !== 11000) throw error;
      user = await users.findOne({ googleSub });
      if (!user)
        throw new AuthError(409, "Usa el método original de inicio de sesión.");
    }
  }
  const token = await createSession(db, user._id, null, config.sessionTtlDays);
  return {
    token,
    user: {
      id: user._id,
      email: user.email,
      ...(user.name ? { name: user.name } : {}),
    },
  };
}
