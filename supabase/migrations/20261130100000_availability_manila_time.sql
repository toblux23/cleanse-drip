/*
  # get_availability: judge "past" and "buffer" in Manila time

  slot_date + slot_time is a timestamp without time zone. Compared against
  now() it was read in the session time zone (UTC), so every slot was treated
  as 8 hours later than it really is. At 15:20 Manila the function reported
  09:00-15:00 and 15:30-17:00 as "available" instead of "past"/"buffer".

  The public website hid past times with its own clock check, but nothing
  enforced the booking buffer: the website showed slots inside it as open and
  partner-intake (which checks this function before inserting) accepted them.

  Fix: interpret each slot as Asia/Manila local time before comparing. Same
  signature, same output columns; only the status of today's slots changes.
*/

CREATE OR REPLACE FUNCTION public.get_availability(p_start date, p_end date)
RETURNS TABLE(slot_date date, slot_time time, label text, status text)
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
DECLARE
  v_buffer_minutes integer;
BEGIN
  IF p_end < p_start THEN
    RAISE EXCEPTION 'p_end must not be before p_start';
  END IF;
  IF p_end - p_start > 60 THEN
    RAISE EXCEPTION 'Range too large: max 60 days per call';
  END IF;

  SELECT CASE bs.buffer_unit WHEN 'hours' THEN bs.buffer_value * 60 ELSE bs.buffer_value END
  INTO v_buffer_minutes
  FROM booking_buffer_settings bs
  WHERE bs.is_active = true AND bs.effective_date <= (now() AT TIME ZONE 'Asia/Manila')::date
  ORDER BY bs.created_at DESC
  LIMIT 1;
  v_buffer_minutes := COALESCE(v_buffer_minutes, 120); -- same fallback as bookingBuffer.ts

  RETURN QUERY
  WITH days AS (
    SELECT generate_series(p_start, p_end, '1 day')::date AS d
  ),
  candidate AS (
    SELECT d.d AS slot_date, ts.slot_time, ts.label,
           ((d.d + ts.slot_time) AT TIME ZONE 'Asia/Manila') AS slot_at
    FROM days d
    CROSS JOIN booking_time_slots ts
    WHERE ts.is_active = true
  ),
  booked AS (
    SELECT cb.preferred_date AS slot_date, cb.preferred_time AS slot_time
    FROM client_bookings cb
    WHERE cb.status IN ('NEW', 'CONFIRMED')
      AND cb.preferred_date BETWEEN p_start AND p_end
    UNION
    SELECT a.scheduled_date, a.scheduled_time::time
    FROM appointments a
    WHERE a.status <> 'cancelled'
      AND a.scheduled_date BETWEEN p_start AND p_end
  )
  SELECT
    c.slot_date, c.slot_time, c.label,
    CASE
      WHEN c.slot_at < now() THEN 'past'
      WHEN c.slot_at < now() + make_interval(mins => v_buffer_minutes) THEN 'buffer'
      WHEN b.slot_date IS NOT NULL THEN 'booked'
      ELSE 'available'
    END AS status
  FROM candidate c
  LEFT JOIN booked b ON b.slot_date = c.slot_date AND b.slot_time = c.slot_time
  ORDER BY c.slot_date, c.slot_time;
END;
$$;

REVOKE ALL ON FUNCTION public.get_availability(date, date) FROM public;
GRANT EXECUTE ON FUNCTION public.get_availability(date, date) TO anon, authenticated;

-- Retire the leftover walkthrough key: it can still submit bookings and has
-- not been used since 2026-09-29.
UPDATE public.api_keys
   SET revoked_at = now()
 WHERE label = 'Walkthrough Test Key'
   AND revoked_at IS NULL;
