function label(row, field) {
  return String(row[field] ?? "").trim().replace(/\s+/g, " ") ||
    (field === "vendor" ? "Unknown vendor" : "Uncategorized");
}

const keyFor = (row, field) => label(row, field).toLowerCase();
const cents = row => Math.round(Number(row.total_amount) * 100);

function groupExpenses(items, previous, field) {
  const groups = new Map();
  for (const item of items) {
    const key = keyFor(item, field);
    if (!groups.has(key)) groups.set(key, { key, name: label(item, field), count: 0, amount: 0, prior: 0 });
    const group = groups.get(key);
    group.count++;
    group.amount += cents(item);
  }
  for (const item of previous || []) {
    const group = groups.get(keyFor(item, field));
    if (group) group.prior += cents(item);
  }
  const rows = [...groups.values()].sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name));
  const positive = rows.reduce((sum, row) => sum + Math.max(0, row.amount), 0);
  return rows.map(row => ({
    ...row, share: positive ? Math.max(0, row.amount) / positive : 0,
    change: previous == null ? null : row.amount - row.prior,
  }));
}

export function analyzeExpenses(items, previous, filters = {}) {
  const select = (rows, except) => rows.filter(item =>
    (except === "category" || !filters.category || keyFor(item, "category") === filters.category) &&
    (except === "vendor" || !filters.vendor || keyFor(item, "vendor") === filters.vendor));
  const selected = select(items);
  const total = rows => rows.reduce((sum, item) => sum + cents(item), 0);
  const amount = total(selected);
  const groups = field => groupExpenses(select(items, field), previous && select(previous, field), field);
  return {
    items: selected, amount, change: previous == null ? null : amount - total(select(previous)),
    category: groups("category"), vendor: groups("vendor"),
  };
}
