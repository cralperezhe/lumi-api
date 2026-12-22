import { signInWithGoogle } from "./googleAuth.js";
import express from "express";
import { AuthError, authenticate, changePassword, deleteAccount, login, logout, recoverPassword, register } from "./authService.js";
import { signInWithApple } from "./appleAuth.js";
import { createRateLimiter } from "./security.js";
import { pullChanges, pushChanges } from "./syncService.js";
import { validateName } from "./validation.js";
import { finishRegistration, listPasskeys, registrationOptions, removePasskey } from "./passkeyService.js";

/**
 * API de sincronización de Lumi.
 *
 * La app Swift nunca recibe credenciales de MongoDB: solo habla con estas rutas
 * por HTTPS y con un token de sesión propio.
 */
export function createApp({ db, config, appleVerifier, googleKeys }) {
  const app = express();
  app.disable("x-powered-by");
  if (config.trustProxy) app.set("trust proxy", 1);

  const authLimiter = createRateLimiter({ limit: 12, windowMs: 60_000, ...config.limits?.auth });
  const syncLimiter = createRateLimiter({ limit: 240, windowMs: 60_000, ...config.limits?.sync });
  const globalLimiter = createRateLimiter({ limit: 900, windowMs: 60_000, ...config.limits?.global });

  app.use(express.json({ limit: "1mb" }));

  app.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Vary", "Authorization");
    next();
  });

  app.use((req, res, next) => {
    const verdict = globalLimiter(req.ip ?? "unknown");
    if (!verdict.allowed) {
      res.setHeader("Retry-After", String(verdict.retryAfterSeconds));
      return res.status(429).json({ error: "Demasiadas peticiones. Inténtalo más tarde." });
    }
    next();
  });

  const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

  const requireAuth = wrap(async (req, _res, next) => {
    req.auth = await authenticate(db, req.get("authorization"));
    next();
  });

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, service: "lumi-api", time: Date.now() });
  });

  app.get("/.well-known/apple-app-site-association", (_req, res) => {
    res.type("application/json").json({
      webcredentials: { apps: [config.appleAppID ?? "962D5MN44Q.com.sarah.example-app"] },
    });
  });

  // MARK: - Autenticación

  app.post("/api/auth/register", wrap(async (req, res) => {
    const verdict = authLimiter(req.ip ?? "unknown");
    if (!verdict.allowed) {
      res.setHeader("Retry-After", String(verdict.retryAfterSeconds));
      return res.status(429).json({ error: "Demasiados intentos. Espera un minuto." });
    }
    const { email, password, name, deviceId, enableRecovery } = req.body ?? {};
    const result = await register(db, { email, password, name, deviceId, enableRecovery }, {
      allowRegistration: config.allowRegistration,
      ttlDays: config.sessionTtlDays,
    });
    res.status(201).json(result);
  }));

  app.post("/api/auth/login", wrap(async (req, res) => {
    const verdict = authLimiter(`${req.ip ?? "unknown"}:login`);
    if (!verdict.allowed) {
      res.setHeader("Retry-After", String(verdict.retryAfterSeconds));
      return res.status(429).json({ error: "Demasiados intentos. Espera un minuto." });
    }
    const { email, password, deviceId, enableRecovery } = req.body ?? {};
    const result = await login(db, { email, password, deviceId, enableRecovery }, {
      ttlDays: config.sessionTtlDays,
    });
    res.json(result);
  }));

  app.post("/api/auth/recover", wrap(async (req, res) => {
    const verdict = authLimiter(`${req.ip ?? "unknown"}:recover`);
    if (!verdict.allowed) {
      res.setHeader("Retry-After", String(verdict.retryAfterSeconds));
      return res.status(429).json({ error: "Demasiados intentos. Espera un minuto." });
    }
    await recoverPassword(db, req.body ?? {});
    res.status(204).end();
  }));

  app.post("/api/auth/google", wrap(async (req, res) => {
    const verdict = authLimiter(`${req.ip ?? "unknown"}:google`);
    if (!verdict.allowed) {
      res.setHeader("Retry-After", String(verdict.retryAfterSeconds));
      return res.status(429).json({ error: "Demasiados intentos. Inténtalo más tarde." });
    }
    res.json(await signInWithGoogle(db, req.body?.identityToken, config, googleKeys));
  }));

  app.post("/api/auth/apple", wrap(async (req, res) => {
    const verdict = authLimiter(`${req.ip ?? "unknown"}:apple`);
    if (!verdict.allowed) {
      res.setHeader("Retry-After", String(verdict.retryAfterSeconds));
      return res.status(429).json({ error: "Demasiados intentos. Espera un minuto." });
    }
    const { identityToken, nonce, name, deviceId } = req.body ?? {};
    const result = await signInWithApple(db, { identityToken, nonce, name, deviceId }, {
      ttlDays: config.sessionTtlDays,
      allowRegistration: config.allowRegistration,
      bundleId: config.appleBundleId ?? "com.sarah.example-app",
      verifier: appleVerifier,
    });
    res.json(result);
  }));

  app.post("/api/auth/passkeys/registration-options", requireAuth, wrap(async (req, res) => {
    const result = await registrationOptions(db, req.auth, {
      rpID: config.passkeyRpID ?? "lumi-api-lime.vercel.app",
      rpName: "Lumi",
    });
    res.json({
      challenge: result.options.challenge,
      userID: result.options.user.id,
      rpID: result.options.rp.id,
      name: result.options.user.name,
      displayName: result.options.user.displayName,
    });
  }));

  app.post("/api/auth/passkeys/registration", requireAuth, wrap(async (req, res) => {
    const result = await finishRegistration(db, req.auth, req.body, {
      rpID: config.passkeyRpID ?? "lumi-api-lime.vercel.app",
      origin: config.passkeyOrigin ?? "https://lumi-api-lime.vercel.app",
    });
    res.status(201).json(result);
  }));

  app.get("/api/auth/passkeys", requireAuth, wrap(async (req, res) => {
    res.json({ passkeys: await listPasskeys(db, req.auth.userId) });
  }));

  app.delete("/api/auth/passkeys/:id", requireAuth, wrap(async (req, res) => {
    await removePasskey(db, req.auth.userId, req.params.id);
    res.status(204).end();
  }));

  app.post("/api/auth/logout", wrap(async (req, res) => {
    await logout(db, req.get("authorization"));
    res.status(204).end();
  }));

  app.get("/api/auth/me", requireAuth, wrap(async (req, res) => {
    const user = await db.collection("users").findOne(
      { _id: req.auth.userId },
      { projection: { email: 1, name: 1 } }
    );
    if (!user) throw new AuthError(401, "La cuenta ya no existe.");
    res.json({ user: { id: user._id, email: user.email, ...(user.name ? { name: user.name } : {}) } });
  }));

  app.patch("/api/auth/me", requireAuth, wrap(async (req, res) => {
    const name = validateName(req.body?.name);
    if (!name) throw new AuthError(400, "Escribe un nombre válido.");
    const result = await db.collection("users").findOneAndUpdate(
      { _id: req.auth.userId },
      { $set: { name, updatedAt: new Date() } },
      { returnDocument: "after", projection: { email: 1, name: 1 } }
    );
    if (!result) throw new AuthError(401, "La cuenta ya no existe.");
    res.json({ user: { id: req.auth.userId, email: result.email, name: result.name } });
  }));

  app.post("/api/auth/password", requireAuth, wrap(async (req, res) => {
    const verdict = authLimiter(`${req.auth.userId}:password`);
    if (!verdict.allowed) {
      res.setHeader("Retry-After", String(verdict.retryAfterSeconds));
      return res.status(429).json({ error: "Demasiados intentos. Espera un minuto." });
    }
    const { currentPassword, newPassword } = req.body ?? {};
    await changePassword(db, req.auth, { currentPassword, newPassword });
    res.status(204).end();
  }));

  app.delete("/api/auth/me", requireAuth, wrap(async (req, res) => {
    await deleteAccount(db, req.auth);
    res.status(204).end();
  }));

  // MARK: - Sincronización

  app.post("/api/sync/push", requireAuth, wrap(async (req, res) => {
    const verdict = syncLimiter(req.auth.userId);
    if (!verdict.allowed) {
      res.setHeader("Retry-After", String(verdict.retryAfterSeconds));
      return res.status(429).json({ error: "Sincronización demasiado frecuente." });
    }

    const result = await pushChanges(db, req.auth.userId, req.body?.changes);
    if (result.error) return res.status(400).json({ error: result.error });
    res.json(result);
  }));

  app.get("/api/sync/pull", requireAuth, wrap(async (req, res) => {
    const verdict = syncLimiter(req.auth.userId);
    if (!verdict.allowed) {
      res.setHeader("Retry-After", String(verdict.retryAfterSeconds));
      return res.status(429).json({ error: "Sincronización demasiado frecuente." });
    }

    const cursor = Number.parseInt(String(req.query.cursor ?? "0"), 10);
    const limit = Number.parseInt(String(req.query.limit ?? "200"), 10);
    if (!Number.isInteger(cursor) || cursor < 0) {
      return res.status(400).json({ error: "Cursor inválido." });
    }
    const finance = req.query.entity === "LumiFinance";
    const result = await pullChanges(db, req.auth.userId, { cursor, limit, finance });
    if (finance) result.entity = "LumiFinance";
    res.json(result);
  }));

  // Errores: nunca se filtra la traza ni el contenido de los datos.
  app.use((req, res) => {
    res.status(404).json({ error: "Ruta no encontrada." });
  });

  app.use((error, _req, res, _next) => {
    if (error instanceof AuthError) {
      return res.status(error.status).json({ error: error.message });
    }
    if (error?.type === "entity.too.large") {
      return res.status(413).json({ error: "El cuerpo de la petición es demasiado grande." });
    }
    if (error instanceof SyntaxError) {
      return res.status(400).json({ error: "JSON inválido." });
    }
    console.error("[lumi-api] error no controlado:", error?.message ?? error);
    res.status(500).json({ error: "Error interno del servidor." });
  });

  return app;
}
