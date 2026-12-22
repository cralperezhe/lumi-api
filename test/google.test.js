import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, createLocalJWKSet, exportJWK, SignJWT } from "jose";
import { api, registerUser, startTestServer } from "./helpers.js";

test("Google valida la identidad y mantiene separadas las cuentas con contraseña", async (t) => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const googleKeys = createLocalJWKSet({
    keys: [{ ...(await exportJWK(publicKey)), kid: "fixture", alg: "RS256" }],
  });
  const audience = "lumi.apps.googleusercontent.com";
  const server = await startTestServer({
    googleKeys,
    overrides: { googleClientId: audience },
  });
  t.after(() => server.close());
  const login = async (email, sub, aud = audience) => {
    const identityToken = await new SignJWT({
      email,
      email_verified: true,
      name: "Ana",
    })
      .setProtectedHeader({ alg: "RS256", kid: "fixture" })
      .setIssuer("https://accounts.google.com")
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime("5m")
      .setAudience(aud)
      .sign(privateKey);
    return api(server.base, "/api/auth/google", {
      method: "POST",
      body: { identityToken },
    });
  };
  const first = await login("ana@example.com", "ana1");
  assert.equal(first.status, 200);
  const me = await api(server.base, "/api/auth/me", {
    token: first.body.token,
  });
  assert.equal(me.body.user.email, "ana@example.com");
  assert.equal(
    (await login("ana@example.com", "ana1")).body.user.id,
    first.body.user.id,
  );
  assert.equal((await login("ana@example.com", "ana1", "other")).status, 401);
  const existing = await registerUser(server.base);
  assert.equal((await login(existing.email, "other")).status, 409);
});
