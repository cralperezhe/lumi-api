import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { api, registerUser, startTestServer } from "./helpers.js";

describe("Autenticación", () => {
  let server;

  before(async () => {
    server = await startTestServer();
  });

  after(async () => {
    await server.close();
  });

  it("rechaza contraseñas cortas y correos inválidos", async () => {
    const short = await api(server.base, "/api/auth/register", {
      method: "POST",
      body: { email: "a@b.co", password: "corta" },
    });
    assert.equal(short.status, 400);

    const badEmail = await api(server.base, "/api/auth/register", {
      method: "POST",
      body: { email: "no-es-correo", password: "contraseña-segura-123" },
    });
    assert.equal(badEmail.status, 400);
  });

  it("registra, inicia sesión y cierra sesión", async () => {
    const email = "sarita@example.com";
    const created = await api(server.base, "/api/auth/register", {
      method: "POST",
      body: { email, password: "contraseña-segura-123", deviceId: "mac" },
    });
    assert.equal(created.status, 201);
    assert.ok(created.body.token);
    assert.equal(created.body.user.email, email);

    const duplicate = await api(server.base, "/api/auth/register", {
      method: "POST",
      body: { email, password: "contraseña-segura-123" },
    });
    assert.equal(duplicate.status, 409);

    const me = await api(server.base, "/api/auth/me", { token: created.body.token });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.email, email);

    const wrong = await api(server.base, "/api/auth/login", {
      method: "POST",
      body: { email, password: "contraseña-incorrecta" },
    });
    assert.equal(wrong.status, 401);

    const login = await api(server.base, "/api/auth/login", {
      method: "POST",
      body: { email, password: "contraseña-segura-123", deviceId: "iphone" },
    });
    assert.equal(login.status, 200);
    assert.ok(login.body.token);

    const logout = await api(server.base, "/api/auth/logout", {
      method: "POST",
      token: login.body.token,
    });
    assert.equal(logout.status, 204);

    const afterLogout = await api(server.base, "/api/auth/me", { token: login.body.token });
    assert.equal(afterLogout.status, 401);
  });

  it("guarda y devuelve el nombre de la cuenta", async () => {
    const email = "con-nombre@example.com";
    const created = await api(server.base, "/api/auth/register", {
      method: "POST",
      body: { email, password: "contraseña-segura-123", name: "  Sarita   Hernández ", deviceId: "mac" },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.user.name, "Sarita Hernández");

    const login = await api(server.base, "/api/auth/login", {
      method: "POST",
      body: { email, password: "contraseña-segura-123", deviceId: "iphone" },
    });
    assert.equal(login.status, 200);
    assert.equal(login.body.user.name, "Sarita Hernández");

    const me = await api(server.base, "/api/auth/me", { token: login.body.token });
    assert.equal(me.body.user.name, "Sarita Hernández");

    const renamed = await api(server.base, "/api/auth/me", {
      method: "PATCH",
      token: login.body.token,
      body: { name: "  Sarita H.  " },
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.user.name, "Sarita H.");

    const blank = await api(server.base, "/api/auth/me", {
      method: "PATCH",
      token: login.body.token,
      body: { name: "   " },
    });
    assert.equal(blank.status, 400);

    const anonymous = await api(server.base, "/api/auth/me", {
      method: "PATCH",
      body: { name: "Intrusa" },
    });
    assert.equal(anonymous.status, 401);

    // Sin nombre no se inventa ninguno.
    const anon = await api(server.base, "/api/auth/register", {
      method: "POST",
      body: { email: "sin-nombre@example.com", password: "contraseña-segura-123" },
    });
    assert.equal(anon.status, 201);
    assert.equal(anon.body.user.name, undefined);
  });

  it("no guarda contraseñas en claro", async () => {
    const user = await server.db.collection("users").findOne({ email: "sarita@example.com" });
    assert.ok(user);
    assert.ok(user.passwordHash);
    assert.ok(user.passwordSalt);
    assert.equal(user.password, undefined);
  });

  it("exige sesión para sincronizar", async () => {
    const response = await api(server.base, "/api/sync/pull?cursor=0");
    assert.equal(response.status, 401);
  });
});

describe("Registro deshabilitado", () => {
  it("devuelve 403", async () => {
    const server = await startTestServer({ overrides: { allowRegistration: false } });
    try {
      const response = await api(server.base, "/api/auth/register", {
        method: "POST",
        body: { email: "otra@example.com", password: "contraseña-segura-123" },
      });
      assert.equal(response.status, 403);
    } finally {
      await server.close();
    }
  });
});

describe("Límite de intentos", () => {
  it("bloquea tras superar el máximo de inicios de sesión", async () => {
    const server = await startTestServer({
      overrides: { limits: { auth: { limit: 2, windowMs: 60_000 } } },
    });
    try {
      const user = await registerUser(server.base);
      const statuses = [];
      for (let i = 0; i < 4; i += 1) {
        const response = await api(server.base, "/api/auth/login", {
          method: "POST",
          body: { email: user.email, password: "contraseña-segura-123" },
        });
        statuses.push(response.status);
      }
      assert.deepEqual(statuses.slice(0, 2), [200, 200]);
      assert.equal(statuses[2], 429);
      assert.equal(statuses[3], 429);
    } finally {
      await server.close();
    }
  });
});
