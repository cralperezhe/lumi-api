// Un único documento versionado por usuario mantiene saldos y movimientos atómicos.
export const FINANCE_ID = "1f7286e3-f269-45f5-9513-56ae77c9fe4f";
const fields = (obj, names) =>
  obj &&
  typeof obj === "object" &&
  !Array.isArray(obj) &&
  Object.keys(obj).every((k) => names.includes(k));
const amount = (n) => Number.isSafeInteger(n) && n >= 0 && n < 1e12;
const day = (n) => Number.isInteger(n) && n >= 1 && n <= 31;
const categories = [
  "Compras",
  "Comida",
  "Transporte",
  "Ocio",
  "Servicios",
  "Otros",
  "Pago",
];

function validPlan(plan) {
  if (
    !fields(plan, ["income", "amounts", "subsections"]) ||
    !amount(plan.income) ||
    !Array.isArray(plan.amounts) ||
    plan.amounts.length !== 5 ||
    !plan.amounts.every(amount)
  )
    return false;
  if (plan.subsections === undefined) return true;
  if (!fields(plan.subsections, ["0", "1", "2", "3", "4"])) return false;
  return Object.entries(plan.subsections).every(
    ([index, items]) =>
      Array.isArray(items) &&
      items.every(
        (item) =>
          fields(item, ["name", "amount"]) &&
          typeof item.name === "string" &&
          item.name.trim() &&
          item.name.length <= 200 &&
          amount(item.amount),
      ) &&
      items.reduce((sum, item) => sum + item.amount, 0) <= plan.amounts[index],
  );
}

function validCard(card) {
  if (
    !fields(card, ["opening", "limit", "cutoff", "payment", "entries"]) ||
    !amount(card.opening) ||
    !amount(card.limit) ||
    !card.limit ||
    !day(card.cutoff) ||
    !day(card.payment) ||
    !Array.isArray(card.entries)
  )
    return false;
  let total = card.opening;
  for (const entry of card.entries) {
    if (
      !fields(entry, ["date", "note", "amount", "category"]) ||
      !categories.includes(entry.category) ||
      !amount(entry.amount) ||
      !entry.amount ||
      typeof entry.note !== "string" ||
      entry.note.length > 2000 ||
      !Number.isSafeInteger(entry.date) ||
      entry.date < 0 ||
      entry.date > Date.UTC(2200, 0, 1)
    )
      return false;
    total += entry.category === "Pago" ? -entry.amount : entry.amount;
    if (!Number.isSafeInteger(total)) return false;
  }
  return total >= 0;
}

export function validFinance(data) {
  return (
    fields(data, ["currency", "split", "plan", "cards"]) &&
    ["MXN", "USD", "EUR"].includes(data.currency) &&
    [14, 15, 16].includes(data.split) &&
    (data.plan === undefined || validPlan(data.plan)) &&
    (data.cards === undefined ||
      (fields(data.cards, ["BBVA", "Nu"]) &&
        Object.values(data.cards).every(validCard)))
  );
}
