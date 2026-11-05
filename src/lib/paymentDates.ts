// Business-date helpers for payments. The clinic reports in Manila time, so every
// "today" and every day boundary here is Asia/Manila, not the device's time zone.

export const PH_TZ = 'Asia/Manila';

const dayFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: PH_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
});

/** Manila calendar date (YYYY-MM-DD) of a moment. */
export function manilaDateOf(value: Date | string): string {
  return dayFormatter.format(typeof value === 'string' ? new Date(value) : value);
}

export function manilaToday(now: Date = new Date()): string {
  return manilaDateOf(now);
}

/**
 * The timestamp to store in payments.paid_at for a chosen received date.
 * Today keeps the real time. Any other day is stamped at noon Manila time, so a
 * reader that slices the UTC date still lands on the same calendar day.
 */
export function paidAtForDate(date: string, now: Date = new Date()): string {
  if (date === manilaToday(now)) return now.toISOString();
  return new Date(`${date}T12:00:00+08:00`).toISOString();
}

/** A collection's received date, falling back to its collection day on legacy rows. */
export function collectionReceivedDate(c: { received_date?: string | null; collected_at: string }): string {
  return c.received_date ?? manilaDateOf(c.collected_at);
}

export function fmtReceivedDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}
