import { supabase } from './supabase';

export interface TimeSlot {
  label: string;
  value: string;
}

const DEFAULT_SLOTS: TimeSlot[] = (() => {
  const slots: TimeSlot[] = [];
  for (let h = 7; h <= 21; h++) {
    for (const m of [0, 30]) {
      if (h === 21 && m === 30) break;
      const hour12 = h % 12 || 12;
      const ampm = h < 12 ? 'AM' : 'PM';
      slots.push({
        label: `${hour12}:${String(m).padStart(2, '0')} ${ampm}`,
        value: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
      });
    }
  }
  return slots;
})();

function formatTimeLabel(timeStr: string): string {
  const [h, m] = timeStr.split(':').map(Number);
  const hour12 = h % 12 || 12;
  const ampm = h < 12 ? 'AM' : 'PM';
  return `${hour12}:${String(m).padStart(2, '0')} ${ampm}`;
}

export async function fetchActiveTimeSlots(): Promise<TimeSlot[]> {
  const { data } = await supabase
    .from('booking_time_slots')
    .select('slot_time, label, display_order')
    .eq('is_active', true)
    .order('slot_time', { ascending: true });

  if (!data || data.length === 0) return DEFAULT_SLOTS;

  return data.map(row => ({
    label: row.label || formatTimeLabel(row.slot_time),
    value: row.slot_time,
  }));
}

/**
 * Times already taken on a date. Uses the get_availability() RPC rather than reading
 * client_bookings/appointments directly: the public booking form runs signed out, and
 * row-level security hides those tables from anonymous visitors, which made every
 * slot look free. The RPC sees all bookings and returns only each slot's status.
 */
export async function fetchBookedSlots(date: string): Promise<Set<string>> {
  if (!date) return new Set();
  const { data, error } = await supabase.rpc('get_availability', { p_start: date, p_end: date });
  if (error || !data) return new Set();
  const slots = new Set<string>();
  (data as { slot_time: string; status: string }[]).forEach(row => {
    if (row.status === 'booked') {
      slots.add(row.slot_time);                 // "16:00:00", same shape as booking_time_slots values
      slots.add(row.slot_time.slice(0, 5));     // "16:00", in case a caller uses the short form
    }
  });
  return slots;
}

export { DEFAULT_SLOTS };
