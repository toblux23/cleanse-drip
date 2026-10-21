// Date-range + daily/monthly/yearly aggregation for the Executive Finance Center.
// Pure functions only, so the bucketing logic can be tested without React.

export type GroupBy = 'day' | 'month' | 'year';

export type RangePreset =
  | 'last7' | 'last30' | 'thisMonth' | 'lastMonth' | 'last3m' | 'last6m'
  | 'last12m' | 'thisYear' | 'lastYear' | 'all' | 'custom';

export const RANGE_PRESETS: { key: RangePreset; label: string }[] = [
  { key: 'last7', label: 'Last 7 days' },
  { key: 'last30', label: 'Last 30 days' },
  { key: 'thisMonth', label: 'This month' },
  { key: 'lastMonth', label: 'Last month' },
  { key: 'last3m', label: 'Last 3 months' },
  { key: 'last6m', label: 'Last 6 months' },
  { key: 'last12m', label: 'Last 12 months' },
  { key: 'thisYear', label: 'This year' },
  { key: 'lastYear', label: 'Last year' },
  { key: 'all', label: 'All time' },
  { key: 'custom', label: 'Custom range' },
];

export const GROUP_BY_OPTIONS: { key: GroupBy; label: string }[] = [
  { key: 'day', label: 'Daily' },
  { key: 'month', label: 'Monthly' },
  { key: 'year', label: 'Yearly' },
];

export const UNIT_LABEL: Record<GroupBy, string> = { day: 'Day', month: 'Month', year: 'Year' };

/** Daily view is capped so a long range cannot render thousands of rows. */
export const MAX_DAILY_BUCKETS = 366;

export interface AggInput {
  transactions: { date: string; type: string; amount: number | string }[];
  orders: {
    created_at: string;
    total_amount: number | string;
    payments: { paid_at: string; amount: number | string }[];
  }[];
  appointments: { scheduled_date: string }[];
  clients: { created_at: string }[];
}

export interface PeriodRow {
  key: string;
  label: string;
  tableLabel: string;
  income: number;
  expense: number;
  net: number;
  collected: number;
  billed: number;
  bookings: number;
  newClients: number;
}

export interface AggResult {
  rows: PeriodRow[];
  truncated: boolean;
  /** First day actually covered (differs from the requested start when truncated). */
  effectiveStart: string;
}

export interface ResolvedRange {
  start: string;
  end: string;
  error: string | null;
}

const pad2 = (n: number) => String(n).padStart(2, '0');
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export function ymd(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function parseYmd(s: string): Date {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/**
 * Calendar day in the viewer's local time. Date-only strings (finance_transactions.date,
 * appointments.scheduled_date) pass through unchanged; timestamps (created_at, paid_at)
 * are converted to local time so a payment made at 1 AM in Manila lands on that day,
 * not the previous UTC day.
 */
export function localDay(value: string): string {
  if (DATE_ONLY.test(value)) return value;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value.slice(0, 10);
  return ymd(d);
}

export function resolveRange(
  preset: RangePreset,
  today: Date,
  customFrom: string,
  customTo: string,
  earliest: string | null,
): ResolvedRange {
  const y = today.getFullYear();
  const m = today.getMonth();
  const d = today.getDate();
  const end = ymd(today);
  const ok = (start: string, e: string = end): ResolvedRange => ({ start, end: e, error: null });

  switch (preset) {
    case 'last7': return ok(ymd(new Date(y, m, d - 6)));
    case 'last30': return ok(ymd(new Date(y, m, d - 29)));
    case 'thisMonth': return ok(ymd(new Date(y, m, 1)));
    case 'lastMonth': return ok(ymd(new Date(y, m - 1, 1)), ymd(new Date(y, m, 0)));
    case 'last3m': return ok(ymd(new Date(y, m - 2, 1)));
    case 'last6m': return ok(ymd(new Date(y, m - 5, 1)));
    case 'last12m': return ok(ymd(new Date(y, m - 11, 1)));
    case 'thisYear': return ok(`${y}-01-01`);
    case 'lastYear': return ok(`${y - 1}-01-01`, `${y - 1}-12-31`);
    case 'all': return ok(earliest && earliest < end ? earliest : end);
    case 'custom':
      if (!customFrom || !customTo) {
        return { start: '', end: '', error: 'Choose both a start date and an end date.' };
      }
      if (customFrom > customTo) {
        return { start: '', end: '', error: 'The start date must be on or before the end date.' };
      }
      return ok(customFrom, customTo);
  }
}

export function keyOf(day: string, groupBy: GroupBy): string {
  if (groupBy === 'day') return day;
  if (groupBy === 'month') return day.slice(0, 7);
  return day.slice(0, 4);
}

export function buildKeys(start: string, end: string, groupBy: GroupBy): string[] {
  const keys: string[] = [];
  const s = parseYmd(start);
  const e = parseYmd(end);
  if (groupBy === 'day') {
    for (let c = s; c <= e; c = new Date(c.getFullYear(), c.getMonth(), c.getDate() + 1)) keys.push(ymd(c));
  } else if (groupBy === 'month') {
    for (let c = new Date(s.getFullYear(), s.getMonth(), 1); c <= e; c = new Date(c.getFullYear(), c.getMonth() + 1, 1)) {
      keys.push(`${c.getFullYear()}-${pad2(c.getMonth() + 1)}`);
    }
  } else {
    for (let yr = s.getFullYear(); yr <= e.getFullYear(); yr++) keys.push(String(yr));
  }
  return keys;
}

export function chartLabel(key: string, groupBy: GroupBy): string {
  if (groupBy === 'year') return key;
  if (groupBy === 'month') {
    const [y, m] = key.split('-');
    return new Date(Number(y), Number(m) - 1, 1).toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
  }
  return parseYmd(key).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function tableLabel(key: string, groupBy: GroupBy): string {
  if (groupBy === 'year') return key;
  if (groupBy === 'month') {
    const [y, m] = key.split('-');
    return new Date(Number(y), Number(m) - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  }
  return parseYmd(key).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

/** Earliest day present in the data, used as the start of the "All time" range. */
export function earliestDate(input: AggInput): string | null {
  const days: string[] = [
    ...input.transactions.map(t => localDay(t.date)),
    ...input.orders.flatMap(o => [localDay(o.created_at), ...o.payments.map(p => localDay(p.paid_at))]),
    ...input.appointments.map(a => localDay(a.scheduled_date)),
    ...input.clients.map(c => localDay(c.created_at)),
  ].filter(Boolean);
  if (days.length === 0) return null;
  return days.reduce((min, d) => (d < min ? d : min));
}

export function aggregate(
  input: AggInput,
  start: string,
  end: string,
  groupBy: GroupBy,
  maxDailyBuckets: number = MAX_DAILY_BUCKETS,
): AggResult {
  let keys = buildKeys(start, end, groupBy);
  let truncated = false;
  if (groupBy === 'day' && keys.length > maxDailyBuckets) {
    keys = keys.slice(-maxDailyBuckets);
    truncated = true;
  }
  const lower = truncated ? keys[0] : start;

  const rows = new Map<string, PeriodRow>(
    keys.map(k => [k, {
      key: k,
      label: chartLabel(k, groupBy),
      tableLabel: tableLabel(k, groupBy),
      income: 0, expense: 0, net: 0, collected: 0, billed: 0, bookings: 0, newClients: 0,
    }]),
  );
  const bucket = (day: string): PeriodRow | undefined =>
    day >= lower && day <= end ? rows.get(keyOf(day, groupBy)) : undefined;

  for (const t of input.transactions) {
    const row = bucket(localDay(t.date));
    if (!row) continue;
    if (t.type === 'income') row.income += Number(t.amount);
    else if (t.type === 'expense') row.expense += Number(t.amount);
  }

  for (const o of input.orders) {
    const billedRow = bucket(localDay(o.created_at));
    if (billedRow) billedRow.billed += Number(o.total_amount);
    // Cash is attributed to the day it was paid, not the day the order was created.
    for (const p of o.payments) {
      const row = bucket(localDay(p.paid_at));
      if (row) row.collected += Number(p.amount);
    }
  }

  for (const a of input.appointments) {
    const row = bucket(localDay(a.scheduled_date));
    if (row) row.bookings += 1;
  }

  for (const c of input.clients) {
    const row = bucket(localDay(c.created_at));
    if (row) row.newClients += 1;
  }

  const out = Array.from(rows.values());
  for (const r of out) r.net = r.income - r.expense;
  return { rows: out, truncated, effectiveStart: lower };
}

export function totalsOf(rows: PeriodRow[]) {
  return rows.reduce(
    (t, r) => ({
      income: t.income + r.income,
      expense: t.expense + r.expense,
      net: t.net + r.net,
      collected: t.collected + r.collected,
      billed: t.billed + r.billed,
      bookings: t.bookings + r.bookings,
      newClients: t.newClients + r.newClients,
    }),
    { income: 0, expense: 0, net: 0, collected: 0, billed: 0, bookings: 0, newClients: 0 },
  );
}
