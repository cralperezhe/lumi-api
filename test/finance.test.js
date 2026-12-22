import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { api, registerUser, startTestServer } from "./helpers.js";
import { FINANCE_ID } from "../src/finance.js";
import { validateRecordData } from "../src/validation.js";

const card = {
  limit: 300000,
  opening: 0,
  payment: 31,
  cutoff: 10,
  entries: [
    { category: "Comida", amount: 199, note: "Café", date: Date.now() },
  ],
};
const data = {
  currency: "MXN",
  split: 15,
  plan: {
    income: 100000,
    amounts: [500, 0, 0, 0, 0],
    subsections: { 0: [{ name: "Agua", amount: 500 }] },
  },
  cards: { BBVA: card },
};
test("rechaza datos financieros inconsistentes o ajenos al esquema", () => {
  for (const invalid of [
    { secret: "x" },
    { split: 30 },
    { cards: { Otro: card } },
    { cards: { Nu: { ...card, payment: 0 } } },
    {
      cards: {
        Nu: { ...card, entries: [{ ...card.entries[0], category: "Pago" }] },
      },
    },
    { plan: { ...data.plan, amounts: [499, 0, 0, 0, 0] } },
  ]) {
    assert.ok(validateRecordData("LumiFinance", { ...data, ...invalid }));
  }
});
test("sincroniza, aísla cuentas, reintenta y protege versiones", async (t) => {
  const server = await startTestServer();
  t.after(() => server.close());
  const { base } = server;
  const { token } = await registerUser(base);
  const other = await registerUser(base);
  const read = async (token) =>
    (await api(base, "/api/sync/pull?entity=LumiFinance", { token })).body;
  const write = async (version, opId = randomUUID(), recordId = FINANCE_ID) =>
    (
      await api(base, "/api/sync/push", {
        token,
        method: "POST",
        body: {
          changes: [
            {
              entity: "LumiFinance",
              op: "upsert",
              baseVersion: version,
              opId,
              recordId,
              data,
            },
          ],
        },
      })
    ).body.results[0];
  const id = randomUUID();
  assert.equal((await write(0, id)).version, 1);
  assert.equal((await write(0, id)).version, 1);
  assert.equal((await write(1)).version, 2);
  assert.equal((await write(1)).status, "conflict");
  assert.equal((await write(0, randomUUID(), randomUUID())).status, "rejected");
  assert.deepEqual((await read(other.token)).changes, []);
  const page = await read(token);
  assert.equal(page.entity, "LumiFinance");
  assert.deepEqual(page.changes[0].data, data);
  assert.equal(page.changes[0].version, 2);
});

test("reintentos concurrentes comparten un recibo sin duplicar la versión", async (t) => {
  const server = await startTestServer();
  t.after(() => server.close());
  const { token } = await registerUser(server.base);
  for (const baseVersion of [0, 1]) {
    const change = {
      opId: randomUUID(),
      entity: "LumiFinance",
      recordId: FINANCE_ID,
      baseVersion,
      op: "upsert",
      data,
    };
    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        api(server.base, "/api/sync/push", {
          method: "POST",
          token,
          body: { changes: [change] },
        }),
      ),
    );
    for (const response of responses) {
      assert.equal(response.status, 200);
      assert.equal(response.body.results[0].status, "accepted");
      assert.equal(response.body.results[0].version, baseVersion + 1);
      assert.deepEqual(response.body.results, responses[0].body.results);
    }
  }
});
