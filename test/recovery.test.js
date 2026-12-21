import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { api, startTestServer } from "./helpers.js";
import { hashToken } from "../src/security.js";

describe("Recuperación con clave del dispositivo", () => {
  let server;
  before(async () => { server = await startTestServer(); });
  after(async () => { await server?.close(); });
  const password = "clave-anterior-123";
  const newPassword = "mi-nueva-clave-321";
  const post = (action, body, token) => api(server.base, "/api/auth/" + action, {
    method: "POST", body, token,
  });

  it("la clave es opcional y solo se emite al autenticar", async () => {
    const email = "movil@example.com";
    const account = await post("register", { email, password });
    assert.equal(account.status, 201);
    assert.equal(account.body.recoveryKey, undefined);
    const wrong = await post("login", { email, password: "incorrecta", enableRecovery: true });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.recoveryKey, undefined);
    const login = await post("login", { email, password, enableRecovery: true });
    assert.equal(login.status, 200);
    const { recoveryKey, token } = login.body;
    assert.notEqual(recoveryKey, token);
    const user = await server.db.collection("users").findOne({ email });
    assert.equal(user.recoveryKeys[0].hash, hashToken(recoveryKey));
    assert.ok(!JSON.stringify(user).includes(recoveryKey));
    for (const body of [
      { email, newPassword }, { email, newPassword, recoveryKey: token },
      { email: "otra@example.com", newPassword, recoveryKey },
    ]) {
      assert.equal((await post("recover", body, token)).status, 401);
    }
    const reset = { email, recoveryKey, newPassword };
    assert.equal((await post("recover", { ...reset, newPassword: "corta" })).status, 400);
    const results = await Promise.all([post("recover", reset), post("recover", reset)]);
    assert.deepEqual(results.map(r => r.status).sort(), [204, 401]);
    for (const session of [token, account.body.token]) {
      assert.equal((await api(server.base, "/api/auth/me", { token: session })).status, 401);
    }
    assert.equal((await post("login", { email, password })).status, 401);
    assert.equal((await post("login", { email, password: newPassword })).status, 200);
  });

  it("invalida las claves de otros dispositivos y las que caducaron", async () => {
    const email = "otros@example.com";
    const account = await post("register", { email, password, enableRecovery: true });
    const login = await post("login", { email, password, enableRecovery: true });
    const recoveryKey = account.body.recoveryKey;
    await server.db.collection("users").updateOne({ email }, {
      $set: { "recoveryKeys.0.expiresAt": new Date(0) },
    });
    assert.equal((await post("recover", { email, newPassword, recoveryKey })).status, 401);
    assert.equal((await post("recover", {
      email, newPassword, recoveryKey: login.body.recoveryKey,
    })).status, 204);
    const user = await server.db.collection("users").findOne({ email });
    assert.equal(user.recoveryKeys, undefined);
  });

  it("revoca la clave si se cambia la contraseña en una sesión abierta", async () => {
    const email = "cambio@example.com";
    const { body } = await post("register", { email, password, enableRecovery: true });
    const change = await post("password", { currentPassword: password, newPassword }, body.token);
    assert.equal(change.status, 204);
    assert.equal((await post("recover", {
      email, recoveryKey: body.recoveryKey, newPassword: password,
    })).status, 401);
  });
});
