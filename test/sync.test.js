import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { api, habitData, makeId, registerUser, startTestServer } from "./helpers.js";

const authLimit = { auth: { limit: 1000, windowMs: 60_000 } };

async function push(base, token, changes) {
  return api(base, "/api/sync/push", {
    method: "POST",
    token,
    body: { changes },
  });
}

async function pull(base, token, cursor = 0) {
  return api(base, `/api/sync/pull?cursor=${cursor}`, { token });
}

function upsert(recordId, data, baseVersion = null, opId = makeId(recordId.replace(/-/g, ""))) {
  return {
    opId,
    entity: "Habit",
    recordId,
    op: "upsert",
    baseVersion,
    data,
    clientUpdatedAt: Date.now(),
  };
}

describe("Protocolo de sincronización", () => {
  let server;

  before(async () => {
    server = await startTestServer({ overrides: { limits: authLimit } });
  });

  after(async () => {
    await server.close();
  });

  it("crea, descarga en otro dispositivo y sube versiones", async () => {
    const user = await registerUser(server.base);
    const recordId = makeId("aaaa1111bbbb2222cccc3333dddd4444");

    const created = await push(server.base, user.token, [upsert(recordId, habitData(), null, makeId("op1"))]);
    assert.equal(created.status, 200);
    assert.equal(created.body.results[0].status, "accepted");
    assert.equal(created.body.results[0].version, 1);

    // "Otro dispositivo" parte de cursor 0.
    const downloaded = await pull(server.base, user.token, 0);
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.body.changes.length, 1);
    assert.equal(downloaded.body.changes[0].recordId, recordId);
    assert.equal(downloaded.body.changes[0].data.name, "Leer 20 minutos");
    assert.equal(downloaded.body.changes[0].deleted, false);

    const cursor = downloaded.body.nextCursor;
    const empty = await pull(server.base, user.token, cursor);
    assert.deepEqual(empty.body.changes, []);

    const updated = await push(server.base, user.token, [
      upsert(recordId, habitData({ name: "Leer 30 minutos" }), 1, makeId("op2")),
    ]);
    assert.equal(updated.body.results[0].status, "accepted");
    assert.equal(updated.body.results[0].version, 2);

    const incremental = await pull(server.base, user.token, cursor);
    assert.equal(incremental.body.changes.length, 1);
    assert.equal(incremental.body.changes[0].data.name, "Leer 30 minutos");
  });

  it("detecta conflicto sin sobrescribir el cambio ajeno", async () => {
    const user = await registerUser(server.base);
    const recordId = makeId("bbbb1111cccc2222dddd3333eeee4444");

    await push(server.base, user.token, [
      upsert(recordId, habitData({ name: "Versión Mac" }), null, makeId("opA")),
    ]);

    // Mac actualiza desde la versión 1.
    const mac = await push(server.base, user.token, [
      upsert(recordId, habitData({ name: "Editado en Mac" }), 1, makeId("opB")),
    ]);
    assert.equal(mac.body.results[0].status, "accepted");
    assert.equal(mac.body.results[0].version, 2);

    // iPhone sigue creyendo que la versión es 1: conflicto, con la copia del servidor.
    const iphone = await push(server.base, user.token, [
      upsert(recordId, habitData({ name: "Editado en iPhone" }), 1, makeId("opC")),
    ]);
    assert.equal(iphone.body.results[0].status, "conflict");
    // El opId vuelve en el conflicto: el cliente sabe qué operación falló.
    assert.equal(iphone.body.results[0].opId, makeId("opC"));
    assert.equal(iphone.body.results[0].record.version, 2);
    assert.equal(iphone.body.results[0].record.data.name, "Editado en Mac");

    // El servidor conserva el dato aceptado.
    const stored = await server.db.collection("records").findOne({ recordId, entity: "Habit" });
    assert.equal(stored.data.name, "Editado en Mac");
    assert.equal(stored.version, 2);
  });

  it("propaga eliminaciones como tombstones", async () => {
    const user = await registerUser(server.base);
    const recordId = makeId("cccc1111dddd2222eeee3333ffff4444");

    await push(server.base, user.token, [upsert(recordId, habitData(), null, makeId("opD"))]);
    const before = await pull(server.base, user.token, 0);

    const removed = await push(server.base, user.token, [
      { opId: makeId("opE"), entity: "Habit", recordId, op: "delete", baseVersion: 1 },
    ]);
    assert.equal(removed.body.results[0].status, "accepted");
    assert.equal(removed.body.results[0].version, 2);

    const after = await pull(server.base, user.token, before.body.nextCursor);
    assert.equal(after.body.changes.length, 1);
    assert.equal(after.body.changes[0].deleted, true);
    assert.equal(after.body.changes[0].data, null);

    // Reintentar la misma eliminación no duplica ni falla.
    const retry = await push(server.base, user.token, [
      { opId: makeId("opE"), entity: "Habit", recordId, op: "delete", baseVersion: 1 },
    ]);
    assert.equal(retry.body.results[0].status, "accepted");
    assert.equal(retry.body.results[0].version, 2);
  });

  it("es idempotente al reintentar la misma operación", async () => {
    const user = await registerUser(server.base);
    const recordId = makeId("dddd1111eeee2222ffff3333aaaa4444");
    const change = upsert(recordId, habitData(), null, makeId("opIdempotente"));

    const first = await push(server.base, user.token, [change]);
    const second = await push(server.base, user.token, [change]);

    assert.equal(first.body.results[0].status, "accepted");
    assert.equal(second.body.results[0].version, first.body.results[0].version);
    assert.equal(second.body.results[0].seq, first.body.results[0].seq);

    const count = await server.db.collection("records").countDocuments({ recordId, entity: "Habit" });
    assert.equal(count, 1);
  });

  it("aísla los datos entre usuarias", async () => {
    const ana = await registerUser(server.base);
    const luis = await registerUser(server.base);

    const recordId = makeId("eeee1111ffff2222aaaa3333bbbb4444");
    await push(server.base, ana.token, [upsert(recordId, habitData({ name: "Privado de Ana" }), null, makeId("opAna"))]);

    const luisPull = await pull(server.base, luis.token, 0);
    assert.deepEqual(luisPull.body.changes, []);

    // Luis no puede pisar el registro de Ana aunque conozca el id.
    const intrusion = await push(server.base, luis.token, [
      upsert(recordId, habitData({ name: "Intrusión" }), 1, makeId("opLuis")),
    ]);
    assert.equal(intrusion.body.results[0].status, "conflict");

    const stored = await server.db.collection("records").findOne({ recordId, entity: "Habit" });
    assert.equal(stored.userId, ana.userId);
    assert.equal(stored.data.name, "Privado de Ana");
  });

  it("valida entidades, campos y tamaños", async () => {
    const user = await registerUser(server.base);
    const recordId = makeId("ffff1111aaaa2222bbbb3333cccc4444");

    const unknownEntity = await push(server.base, user.token, [
      { opId: makeId("opX"), entity: "Secreto", recordId, op: "upsert", baseVersion: null, data: {} },
    ]);
    assert.equal(unknownEntity.body.results[0].status, "rejected");

    const unknownField = await push(server.base, user.token, [
      upsert(recordId, habitData({ campoInventado: true }), null, makeId("opY")),
    ]);
    assert.equal(unknownField.body.results[0].status, "rejected");

    const badDecimal = await push(server.base, user.token, [
      {
        opId: makeId("opZ"),
        entity: "FinanceTransaction",
        recordId: makeId("finance1finance1finance1finance1"),
        op: "upsert",
        baseVersion: null,
        data: {
          typeRaw: "expense",
          amount: "no-es-un-numero",
          categoryRaw: "Otros",
          note: "",
          date: 1_700_000_000_000,
          isSettled: false,
        },
      },
    ]);
    assert.equal(badDecimal.body.results[0].status, "rejected");

    const tooMany = Array.from({ length: 101 }, (_, index) => ({
      opId: makeId(`op${index}`),
      entity: "Habit",
      recordId: makeId(`record${index}`),
      op: "upsert",
      baseVersion: null,
      data: habitData(),
    }));
    const overflow = await push(server.base, user.token, tooMany);
    assert.equal(overflow.status, 400);
  });

  it("pagina los cambios con cursor", async () => {
    const user = await registerUser(server.base);
    const changes = Array.from({ length: 5 }, (_, index) =>
      upsert(
        makeId(`aaaa${index}bbbb${index}cccc${index}dddd${index}`),
        habitData({ name: `Hábito ${index}` }),
        null,
        makeId(`opPage${index}`)
      )
    );
    await push(server.base, user.token, changes);

    const page1 = await api(server.base, "/api/sync/pull?cursor=0&limit=2", { token: user.token });
    assert.equal(page1.body.changes.length, 2);
    assert.equal(page1.body.hasMore, true);

    const page2 = await api(
      server.base,
      `/api/sync/pull?cursor=${page1.body.nextCursor}&limit=2`,
      { token: user.token }
    );
    assert.equal(page2.body.changes.length, 2);

    const page3 = await api(
      server.base,
      `/api/sync/pull?cursor=${page2.body.nextCursor}&limit=2`,
      { token: user.token }
    );
    assert.equal(page3.body.changes.length, 1);
    assert.equal(page3.body.hasMore, false);
  });

  it("sobrevive a un reinicio del servidor sin perder datos ni cursores", async () => {
    const user = await registerUser(server.base);
    const recordId = makeId("abcd1111abcd2222abcd3333abcd4444");
    await push(server.base, user.token, [upsert(recordId, habitData(), null, makeId("opRestart"))]);
    const firstPull = await pull(server.base, user.token, 0);
    const cursor = firstPull.body.nextCursor;

    // Se apaga el servidor y se levanta otro proceso contra la misma base de datos.
    await server.close({ drop: false });
    server = await startTestServer({ overrides: { limits: authLimit }, dbName: server.dbName });

    const resumed = await pull(server.base, user.token, cursor);
    assert.equal(resumed.status, 200);
    assert.deepEqual(resumed.body.changes, []);

    const full = await pull(server.base, user.token, 0);
    assert.equal(full.body.changes.length, 1);
    assert.equal(full.body.changes[0].recordId, recordId);
  });
});
