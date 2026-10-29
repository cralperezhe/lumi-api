import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { AuthError } from "../src/authService.js";
import { verifyAppleIdentityToken } from "../src/appleAuth.js";
import { api, startTestServer } from "./helpers.js";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";

/** Verificador falso: simula lo que Apple devolvería, sin red. */
function fakeVerifier(identities) {
  return async (token) => {
    if (typeof token !== "string" || token.length === 0) {
      throw new AuthError(400, "Falta el token de Apple.");
    }
    const identity = identities[token];
    if (!identity) throw new AuthError(401, "No pudimos verificar tu cuenta de Apple.");
    return identity;
  };
}

const APPLE_SUB = "001234.abcdef0123456789.1234";
const RELAY_EMAIL = "abc123@privaterelay.appleid.com";

describe("Inicio de sesión con Apple", () => {
  let server;

  before(async () => {
    server = await startTestServer({
      appleVerifier: fakeVerifier({
        "token-valido": { sub: APPLE_SUB, email: RELAY_EMAIL },
        "token-valido-2": { sub: APPLE_SUB, email: null },
        "token-otro": { sub: "otro-sub", email: "otra@privaterelay.appleid.com" },
        "token-sin-correo": { sub: "sub-sin-correo", email: null },
        "token-invalido": null,
      }),
    });
  });

  after(async () => {
    await server.close();
  });

  it("crea la cuenta, emite sesión y permite sincronizar", async () => {
    const created = await api(server.base, "/api/auth/apple", {
      method: "POST",
      body: { identityToken: "token-valido", name: "Ana", deviceId: "mac" },
    });
    assert.equal(created.status, 200);
    assert.ok(created.body.token);
    assert.equal(created.body.user.email, RELAY_EMAIL);
    assert.equal(created.body.user.name, "Ana");

    const me = await api(server.base, "/api/auth/me", { token: created.body.token });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.email, RELAY_EMAIL);

    const pushed = await api(server.base, "/api/sync/push", {
      method: "POST",
      token: created.body.token,
      body: {
        changes: [
          {
            opId: "11111111-1111-4111-8111-111111111111",
            entity: "Habit",
            recordId: "22222222-2222-4222-8222-222222222222",
            op: "upsert",
            data: {
              name: "Caminar",
              icon: "figure.walk",
              tintIndex: 0,
              frequencyRaw: "daily",
              weekdayCSV: "",
              createdAt: 1_700_000_000_000,
              isArchived: false,
            },
            clientUpdatedAt: 1_700_000_000_000,
          },
        ],
      },
    });
    assert.equal(pushed.status, 200);
    assert.equal(pushed.body.results[0].status, "accepted");
  });

  it("el mismo Apple ID vuelve a la misma cuenta aunque no envíe correo", async () => {
    const first = await api(server.base, "/api/auth/apple", {
      method: "POST",
      body: { identityToken: "token-valido", deviceId: "mac" },
    });
    const again = await api(server.base, "/api/auth/apple", {
      method: "POST",
      body: { identityToken: "token-valido-2", deviceId: "iphone" },
    });
    assert.equal(again.status, 200);
    assert.equal(again.body.user.id, first.body.user.id);
    assert.equal(again.body.user.email, RELAY_EMAIL);
  });

  it("vincula una cuenta existente de correo y contraseña", async () => {
    const email = "vinculada@example.com";
    const password = "contraseña-segura-123";
    const registered = await api(server.base, "/api/auth/register", {
      method: "POST",
      body: { email, password, deviceId: "mac" },
    });
    assert.equal(registered.status, 201);

    const apple = await api(server.base, "/api/auth/apple", {
      method: "POST",
      body: {
        identityToken: "token-otro",
        name: "Ana",
        deviceId: "iphone",
      },
    });
    // El correo de Apple no coincide: debe crear otra cuenta, no mezclar.
    assert.equal(apple.status, 200);
    assert.notEqual(apple.body.user.id, registered.body.user.id);

    const linked = await api(server.base, "/api/auth/apple", {
      method: "POST",
      body: { identityToken: "token-otro", deviceId: "ipad" },
    });
    assert.equal(linked.body.user.id, apple.body.user.id);
    assert.equal(linked.body.user.email, "otra@privaterelay.appleid.com");

    // La contraseña original sigue funcionando.
    const login = await api(server.base, "/api/auth/login", {
      method: "POST",
      body: { email, password, deviceId: "mac" },
    });
    assert.equal(login.status, 200);
    assert.equal(login.body.user.id, registered.body.user.id);
  });

  it("rechaza tokens inválidos y cuentas nuevas sin correo", async () => {
    const invalid = await api(server.base, "/api/auth/apple", {
      method: "POST",
      body: { identityToken: "no-existe" },
    });
    assert.equal(invalid.status, 401);

    const missing = await api(server.base, "/api/auth/apple", {
      method: "POST",
      body: {},
    });
    assert.equal(missing.status, 400);

    const noEmail = await api(server.base, "/api/auth/apple", {
      method: "POST",
      body: { identityToken: "token-sin-correo" },
    });
    assert.equal(noEmail.status, 400);
  });
});

describe("Verificación del token de Apple", () => {
  let keySet;
  let privateKey;
  const bundleId = "com.sarah.lumi";

  before(async () => {
    const pair = await generateKeyPair("RS256");
    privateKey = pair.privateKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: "prueba", alg: "RS256", use: "sig" };
    keySet = createLocalJWKSet({ keys: [jwk] });
  });

  async function token(claims = {}, { audience = bundleId, expires = "5m" } = {}) {
    return new SignJWT({ email: RELAY_EMAIL, email_verified: true, ...claims })
      .setProtectedHeader({ alg: "RS256", kid: "prueba" })
      .setIssuer("https://appleid.apple.com")
      .setAudience(audience)
      .setSubject(APPLE_SUB)
      .setIssuedAt()
      .setExpirationTime(expires)
      .sign(privateKey);
  }

  it("acepta un token firmado por Apple", async () => {
    const identity = await verifyAppleIdentityToken(await token(), { bundleId, keySet });
    assert.equal(identity.sub, APPLE_SUB);
    assert.equal(identity.email, RELAY_EMAIL);
  });

  it("rechaza otro público, otro emisor o un token caducado", async () => {
    const wrongAudience = await token({}, { audience: "com.otra.app" });
    await assert.rejects(
      () => verifyAppleIdentityToken(wrongAudience, { bundleId, keySet }),
      (error) => error.status === 401
    );

    const expired = await token({}, { expires: "-1h" });
    await assert.rejects(
      () => verifyAppleIdentityToken(expired, { bundleId, keySet }),
      (error) => error.status === 401
    );

    const forged = await new SignJWT({ email: RELAY_EMAIL })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("https://appleid.apple.com")
      .setAudience(bundleId)
      .setSubject("falso")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode("secreto-cualquiera"));
    await assert.rejects(
      () => verifyAppleIdentityToken(forged, { bundleId, keySet }),
      (error) => error.status === 401
    );
  });

  it("comprueba el nonce cuando la app lo envía", async () => {
    const { createHash } = await import("node:crypto");
    const nonce = "nonce-de-prueba";
    const hashed = createHash("sha256").update(nonce).digest("hex");

    const good = await token({ nonce: hashed });
    const identity = await verifyAppleIdentityToken(good, { bundleId, nonce, keySet });
    assert.equal(identity.sub, APPLE_SUB);

    const bad = await token({ nonce: hashed });
    await assert.rejects(
      () => verifyAppleIdentityToken(bad, { bundleId, nonce: "otro", keySet }),
      (error) => error.status === 401
    );
  });

  it("solo acepta correos verificados", async () => {
    const unverified = await token({ email_verified: "false" });
    const identity = await verifyAppleIdentityToken(unverified, { bundleId, keySet });
    assert.equal(identity.email, null);
  });
});
