import { FINANCE_ID } from "./finance.js";
import { nextSequence } from "./db.js";
import {
  MAX_RECORDS_PER_PUSH,
  isKnownEntity,
  isUUID,
  validateRecordData,
} from "./validation.js";

const OPS = new Set(["upsert", "delete"]);

function publicRecord(doc) {
  return {
    entity: doc.entity,
    recordId: doc.recordId,
    version: doc.version,
    deleted: doc.deleted === true,
    data: doc.deleted === true ? null : doc.data,
    updatedAt: doc.updatedAt,
    seq: doc.seq,
  };
}

function conflict(opId, doc, reason = "El registro cambió en otro dispositivo.") {
  return {
    opId,
    status: "conflict",
    reason,
    record: doc ? publicRecord(doc) : undefined,
  };
}

/**
 * Aplica un cambio local de un dispositivo.
 *
 * - `baseVersion` es la versión del servidor que el dispositivo conocía:
 *   `null` para un registro nuevo, un entero para una edición.
 * - Si la versión actual no coincide, se devuelve conflicto con la versión del
 *   servidor. Nunca se sobrescribe un cambio ajeno en silencio.
 * - `opId` hace la operación idempotente: reintentar no duplica ni reaplica.
 */
async function applyChange(db, userId, change, now) {
  const { opId, entity, recordId, op, baseVersion, data, clientUpdatedAt } = change ?? {};

  if (!isUUID(opId)) return { opId, status: "rejected", reason: "opId inválido." };
  if (!isKnownEntity(entity)) return { opId, status: "rejected", reason: "Entidad no permitida." };
  if (!isUUID(recordId)) return { opId, status: "rejected", reason: "recordId inválido." };
  if (!OPS.has(op)) return { opId, status: "rejected", reason: "Operación no permitida." };

  if (entity === "LumiFinance" && (recordId !== FINANCE_ID || op !== "upsert")) {
    return { opId, status: "rejected", reason: "Usa el registro financiero único de la cuenta." };
  }

  const hasBase = Number.isInteger(baseVersion) && baseVersion >= 0;
  if (baseVersion !== null && baseVersion !== undefined && !hasBase) {
    return { opId, status: "rejected", reason: "baseVersion inválido." };
  }

  if (op === "upsert") {
    const problem = validateRecordData(entity, data);
    if (problem) return { opId, status: "rejected", reason: problem };
  } else if (data !== undefined && data !== null) {
    return { opId, status: "rejected", reason: "Una eliminación no lleva datos." };
  }

  // Idempotencia: si esta operación ya se aplicó, devolvemos el mismo resultado.
  const previous = await db.collection("syncOps").findOne({ userId, opId });
  if (previous) return previous.result;

  const filter = { userId, entity, recordId };
  let doc;

  // Un registro nuevo se crea aunque el cliente no conozca versión previa.
  const isCreate = op === "upsert" && (!hasBase || baseVersion === 0);
  let result;

  if (isCreate) {
    const seq = await nextSequence(db, userId);
    try {
      await db.collection("records").insertOne({
        userId,
        entity,
        recordId,
        lastOpId: opId,
        version: 1,
        deleted: false,
        data,
        clientUpdatedAt: Number.isInteger(clientUpdatedAt) ? clientUpdatedAt : null,
        updatedAt: now,
        seq,
      });
      result = { opId, status: "accepted", version: 1, seq };
    } catch (error) {
      if (error?.code === 11000) {
        // Otro dispositivo lo creó antes: conflicto, no se pisa.
        doc = await db.collection("records").findOne(filter);
        result = doc?.lastOpId === opId
          ? { opId, status: "accepted", version: doc.version, seq: doc.seq }
          : conflict(opId, doc, "El registro ya existía en el servidor.");
      } else {
        throw error;
      }
    }
  } else {
    if (!hasBase) {
      result = { opId, status: "rejected", reason: "Falta baseVersion para modificar o eliminar." };
    } else {
      const seq = await nextSequence(db, userId);
      const update = op === "delete"
        ? { deleted: true, data: null, updatedAt: now, seq }
        : {
            data,
            deleted: false,
            updatedAt: now,
            seq,
            clientUpdatedAt: Number.isInteger(clientUpdatedAt) ? clientUpdatedAt : null,
          };

      const updated = await db.collection("records").findOneAndUpdate(
        { ...filter, version: baseVersion, deleted: false },
        { $set: { ...update, lastOpId: opId }, $inc: { version: 1 } },
        { returnDocument: "after", includeResultMetadata: false }
      );

      if (updated) {
        result = { opId, status: "accepted", version: updated.version, seq: updated.seq };
      } else {
        const current = await db.collection("records").findOne(filter);
        if (current?.lastOpId === opId || (current?.deleted && op === "delete")) {
          result = { opId, status: "accepted", version: current.version, seq: current.seq };
        } else if (!current) {
          result = { opId, status: "conflict", reason: "El registro ya no existe en el servidor." };
        } else {
          result = conflict(opId, current);
        }
      }
    }
  }

  // Dos reintentos pueden llegar antes de que exista el recibo del primero.
  const receipt = await db.collection("syncOps").findOneAndUpdate(
    { userId, opId },
    { $setOnInsert: { entity, recordId, result, createdAt: new Date(now) } },
    { upsert: true, returnDocument: "after", includeResultMetadata: false }
  );
  return receipt.result;
}

export async function pushChanges(db, userId, changes, { now = Date.now() } = {}) {
  if (!Array.isArray(changes)) {
    return { error: "El cuerpo debe incluir una lista `changes`." };
  }
  if (changes.length === 0) {
    return { results: [], serverTime: now };
  }
  if (changes.length > MAX_RECORDS_PER_PUSH) {
    return { error: `Máximo ${MAX_RECORDS_PER_PUSH} cambios por lote.` };
  }

  const results = [];
  for (const change of changes) {
    results.push(await applyChange(db, userId, change, now));
  }
  return { results, serverTime: now };
}

/**
 * Cambios remotos posteriores al cursor, en orden de secuencia.
 * Incluye eliminaciones (tombstones) para que el otro dispositivo las aplique.
 */
export async function pullChanges(db, userId, { cursor = 0, limit = 200, finance = false } = {}) {
  const safeCursor = Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
  const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), 500);

  const docs = await db
    .collection("records")
    .find({ userId, ...(finance ? { entity: "LumiFinance" } : {}), seq: { $gt: safeCursor } })
    .sort({ seq: 1 })
    .limit(safeLimit)
    .toArray();

  return {
    changes: docs.map(publicRecord),
    nextCursor: docs.length > 0 ? docs[docs.length - 1].seq : safeCursor,
    hasMore: docs.length === safeLimit,
    serverTime: Date.now(),
  };
}
