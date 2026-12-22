import { validFinance } from "./finance.js";
/**
 * Validación estricta del contenido que llega a la API.
 *
 * Solo se aceptan las entidades y los campos que la app conoce, con tipos y
 * tamaños acotados. Así un cliente comprometido no puede guardar datos
 * arbitrarios ni documentos gigantes en MongoDB.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DECIMAL_RE = /^-?\d{1,18}(\.\d{1,9})?$/;
const MIN_DATE = Date.UTC(1900, 0, 1);
const MAX_DATE = Date.UTC(2200, 0, 1);

const T = {
  string: (max) => ({ kind: "string", max }),
  optional: (rule) => ({ ...rule, optional: true }),
  text: (max) => ({ kind: "string", max, optional: false }),
  int: (min, max) => ({ kind: "int", min, max }),
  bool: () => ({ kind: "bool" }),
  date: () => ({ kind: "date" }),
  decimal: () => ({ kind: "decimal" }),
  uuid: () => ({ kind: "uuid", nullable: true }),
  uuidRequired: () => ({ kind: "uuid", nullable: false }),
  dateOptional: () => ({ kind: "date", nullable: true }),
};

/** Nombre visible: sin espacios de sobra y acotado, o `null`. */
export function validateName(name) {
  if (typeof name !== "string") return null;
  const trimmed = name.trim().replace(/\s+/g, " ");
  return trimmed.length > 0 ? trimmed.slice(0, 80) : null;
}

export const ENTITIES = {
  LumiFinance: {},
  Habit: {
    name: T.string(200),
    icon: T.string(80),
    tintIndex: T.int(0, 50),
    frequencyRaw: T.string(30),
    weekdayCSV: T.string(40),
    createdAt: T.date(),
    isArchived: T.bool(),
  },
  HabitCompletion: {
    habitId: T.uuid(),
    day: T.date(),
    completedAt: T.dateOptional(),
  },
  FinanceTransaction: {
    typeRaw: T.string(30),
    amount: T.decimal(),
    categoryRaw: T.string(80),
    accountName: T.optional(T.string(120)),
    note: T.string(2000),
    date: T.date(),
    isSettled: T.bool(),
  },
  Budget: {
    categoryRaw: T.string(80),
    sectionName: T.optional(T.string(80)),
    sectionPercent: T.optional(T.decimal()),
    monthlyAmount: T.decimal(),
    createdAt: T.date(),
  },
  CreditAccount: {
    name: T.string(120),
    statementBalance: T.decimal(),
    cutOffDay: T.int(1, 31),
    dueDay: T.int(1, 31),
    createdAt: T.date(),
  },
  Debt: {
    name: T.string(120),
    lender: T.string(120),
    originalAmount: T.decimal(),
    paidAmount: T.decimal(),
    dueDate: T.dateOptional(),
    notes: T.string(4000),
    isArchived: T.bool(),
  },
  DebtPayment: {
    debtId: T.uuid(),
    amount: T.decimal(),
    date: T.date(),
  },
  SavingsGoal: {
    name: T.string(120),
    targetAmount: T.decimal(),
    deadline: T.dateOptional(),
    isArchived: T.bool(),
  },
  SavingsContribution: {
    goalId: T.uuid(),
    amount: T.decimal(),
    date: T.date(),
  },
  MoodEntry: {
    date: T.date(),
    moodRaw: T.string(30),
    energy: T.int(1, 5),
    stress: T.int(1, 5),
    note: T.string(2000),
  },
  JournalEntry: {
    createdAt: T.date(),
    title: T.string(200),
    bodyText: T.string(100_000),
    moodRaw: T.string(30),
    tagsCSV: T.string(500),
  },
  MedicationSchedule: {
    name: T.string(120),
    hour: T.int(0, 23),
    minute: T.int(0, 59),
    formRaw: T.optional(T.string(30)),
    frequencyRaw: T.optional(T.string(30)),
    recurrenceRaw: T.optional(T.string(30)),
    intervalDays: T.optional(T.int(1, 365)),
    weekdaysCSV: T.optional(T.string(20)),
    timesCSV: T.optional(T.string(40)),
    doseAmount: T.optional(T.string(30)),
    doseUnit: T.optional(T.string(30)),
    unitsPerDose: T.optional(T.int(1, 20)),
    notes: T.string(2000),
    isActive: T.bool(),
    createdAt: T.date(),
  },
  MedicationLog: {
    scheduleId: T.uuid(),
    takenAt: T.date(),
    doseIndex: T.optional(T.int(0, 20)),
  },
};

export const MAX_RECORDS_PER_PUSH = 100;
export const MAX_PAYLOAD_BYTES = 256 * 1024;

export function isKnownEntity(entity) {
  return typeof entity === "string" && Object.hasOwn(ENTITIES, entity);
}

export function isUUID(value) {
  return typeof value === "string" && UUID_RE.test(value);
}

/** Devuelve `null` si es válido o un mensaje en español si no lo es. */
export function validateRecordData(entity, data) {
  const spec = ENTITIES[entity];
  if (!spec) return "Entidad no permitida.";

  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return "Los datos deben ser un objeto.";
  }

  let serialized;
  try {
    serialized = JSON.stringify(data);
  } catch {
    return "Los datos no son serializables.";
  }
  if (Buffer.byteLength(serialized, "utf8") > (entity === "LumiFinance" ? 900 * 1024 : MAX_PAYLOAD_BYTES)) {
    return "El registro supera el tamaño máximo permitido.";
  }

  if (entity === "LumiFinance") return validFinance(data) ? null : "Plan o tarjetas inválidos.";

  for (const key of Object.keys(data)) {
    if (!Object.hasOwn(spec, key)) return `Campo no permitido: ${key}.`;
  }

  for (const [key, rule] of Object.entries(spec)) {
    const value = data[key];
    const nullable = rule.nullable === true;

    if (value === undefined) {
      if (rule.optional === true) continue;
      return `Falta el campo ${key}.`;
    }
    if (value === null) {
      if (nullable) continue;
      return `El campo ${key} no puede ser nulo.`;
    }

    switch (rule.kind) {
      case "string": {
        if (typeof value !== "string") return `El campo ${key} debe ser texto.`;
        if (value.length > rule.max) return `El campo ${key} es demasiado largo.`;
        break;
      }
      case "int": {
        if (!Number.isInteger(value)) return `El campo ${key} debe ser un entero.`;
        if (value < rule.min || value > rule.max) return `El campo ${key} está fuera de rango.`;
        break;
      }
      case "bool": {
        if (typeof value !== "boolean") return `El campo ${key} debe ser booleano.`;
        break;
      }
      case "date": {
        if (!Number.isInteger(value)) return `El campo ${key} debe ser una fecha en milisegundos.`;
        if (value < MIN_DATE || value > MAX_DATE) return `El campo ${key} tiene una fecha fuera de rango.`;
        break;
      }
      case "decimal": {
        if (typeof value !== "string" || !DECIMAL_RE.test(value)) {
          return `El campo ${key} debe ser un decimal como texto (por ejemplo "1234.56").`;
        }
        break;
      }
      case "uuid": {
        if (!isUUID(value)) return `El campo ${key} debe ser un UUID válido.`;
        break;
      }
      default:
        return `Tipo desconocido para ${key}.`;
    }
  }

  return null;
}

export function validateEmail(email) {
  if (typeof email !== "string") return null;
  const normalized = email.trim().toLowerCase();
  if (normalized.length < 5 || normalized.length > 254) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalized)) return null;
  return normalized;
}

export function validatePassword(password) {
  if (typeof password !== "string") return "La contraseña debe ser texto.";
  if (password.length < 10) return "La contraseña debe tener al menos 10 caracteres.";
  if (password.length > 200) return "La contraseña es demasiado larga.";
  return null;
}
