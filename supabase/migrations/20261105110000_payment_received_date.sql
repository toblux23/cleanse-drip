/*
# Payment received date, backdating permissions, and date review

## Why
A payment's reporting month was decided by when it was *confirmed*
(AdminRemittanceReview sets payments.paid_at = now()), not when the money was
received. 15 of 43 confirmed payments landed in a different Manila month than
the one they were collected in. Late-entered payments had the same problem.

## What this adds
1. Two permissions, assignable per role in Settings > Roles & Permissions
   (Superadmin gets both):
   - payments.backdate           record a payment with a past received date
   - payments.edit_received_date change the date of an existing payment
2. nurse_collections.received_date / received_date_reason. NULL on legacy rows,
   which are treated as the Manila date of collected_at.
3. payments.created_at, so the recorded time survives now that paid_at carries
   the business date. Existing rows are back-filled from paid_at.
4. Guards (triggers) so the rules hold even if the browser is bypassed:
   - nurse_collections: no future dates; past dates need payments.backdate and a
     reason; a missing received_date defaults to the collection date.
   - payments: no future paid_at; a past paid_at needs payments.backdate,
     payments.confirm_remittance or payments.edit_received_date.
   Calls with no signed-in user (service role, SQL editor) skip the permission
   checks but still reject future dates.
5. set_payment_received_date(): the only supported way to change an existing
   payment's date. Updates the collection, the official payment and the finance
   income row together and writes an audit entry.
6. collection_date_review view: confirmed collections whose payment month differs
   from the month they were received in. Drives the "Needs date review" filter
   so the legacy mismatches can be corrected by hand.

## Not changed
No existing payment, finance or collection row is modified (apart from the
payments.created_at back-fill). Historical months move only when someone edits a
received date.
*/

-- ─── 1. Permissions ──────────────────────────────────────────────────────────

INSERT INTO permissions (key, label, description)
SELECT 'payments.backdate', 'Backdate Payments',
       'Record a payment with a received date earlier than today'
WHERE NOT EXISTS (SELECT 1 FROM permissions WHERE key = 'payments.backdate');

INSERT INTO permissions (key, label, description)
SELECT 'payments.edit_received_date', 'Edit Payment Received Date',
       'Change the received date of a payment that is already recorded or confirmed'
WHERE NOT EXISTS (SELECT 1 FROM permissions WHERE key = 'payments.edit_received_date');

DO $$
DECLARE
  v_role_id int;
  v_perm_id int;
  v_perm_key text;
BEGIN
  SELECT id INTO v_role_id FROM roles WHERE key = 'superadmin' LIMIT 1;
  IF v_role_id IS NULL THEN
    RAISE NOTICE 'superadmin role not found, skipping grants';
    RETURN;
  END IF;
  FOREACH v_perm_key IN ARRAY ARRAY['payments.backdate', 'payments.edit_received_date']
  LOOP
    SELECT id INTO v_perm_id FROM permissions WHERE key = v_perm_key;
    INSERT INTO role_permissions (role_id, permission_id)
    VALUES (v_role_id, v_perm_id)
    ON CONFLICT DO NOTHING;
  END LOOP;
END $$;

-- ─── 2. Columns ──────────────────────────────────────────────────────────────

ALTER TABLE nurse_collections
  ADD COLUMN IF NOT EXISTS received_date date,
  ADD COLUMN IF NOT EXISTS received_date_reason text;

ALTER TABLE payments ADD COLUMN IF NOT EXISTS created_at timestamptz;
UPDATE payments SET created_at = COALESCE(paid_at, now()) WHERE created_at IS NULL;
ALTER TABLE payments ALTER COLUMN created_at SET DEFAULT now();
ALTER TABLE payments ALTER COLUMN created_at SET NOT NULL;

-- Audit trail needs a dedicated action for date corrections.
ALTER TABLE nurse_collection_audit DROP CONSTRAINT IF EXISTS nurse_collection_audit_action_check;
ALTER TABLE nurse_collection_audit ADD CONSTRAINT nurse_collection_audit_action_check
  CHECK (action = ANY (ARRAY[
    'recorded', 'edited', 'remittance_submitted', 'remittance_returned',
    'remittance_rejected', 'remittance_confirmed', 'official_payment_created',
    'receipt_created', 'cancelled', 'received_date_changed'
  ]));

-- ─── 3. Helper ───────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.manila_today()
RETURNS date
LANGUAGE sql
STABLE
SET search_path = public
AS $$ SELECT (now() AT TIME ZONE 'Asia/Manila')::date $$;

-- ─── 4. Guards ───────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.guard_collection_received_date()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_today date := manila_today();
BEGIN
  IF TG_OP = 'INSERT' AND NEW.received_date IS NULL THEN
    NEW.received_date := (NEW.collected_at AT TIME ZONE 'Asia/Manila')::date;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.received_date IS NOT DISTINCT FROM OLD.received_date THEN
    RETURN NEW;
  END IF;

  IF NEW.received_date IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.received_date > v_today THEN
    RAISE EXCEPTION 'The received date cannot be in the future' USING ERRCODE = '22023';
  END IF;

  -- Service role / SQL editor: no signed-in user, so no permission to check.
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.received_date < v_today THEN
    IF TG_OP = 'INSERT' THEN
      IF NOT has_permission('payments.backdate') THEN
        RAISE EXCEPTION 'You do not have permission to record a payment dated before today'
          USING ERRCODE = '42501';
      END IF;
    ELSIF NOT (has_permission('payments.backdate') OR has_permission('payments.edit_received_date')) THEN
      RAISE EXCEPTION 'You do not have permission to change a payment to an earlier date'
        USING ERRCODE = '42501';
    END IF;

    IF COALESCE(btrim(NEW.received_date_reason), '') = '' THEN
      RAISE EXCEPTION 'A reason is required when the received date is not today'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_collection_received_date ON nurse_collections;
CREATE TRIGGER trg_guard_collection_received_date
  BEFORE INSERT OR UPDATE OF received_date ON nurse_collections
  FOR EACH ROW EXECUTE FUNCTION guard_collection_received_date();

CREATE OR REPLACE FUNCTION public.guard_payment_paid_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_today date := manila_today();
  v_day date;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.paid_at IS NOT DISTINCT FROM OLD.paid_at THEN
    RETURN NEW;
  END IF;
  IF NEW.paid_at IS NULL THEN
    RETURN NEW;
  END IF;

  v_day := (NEW.paid_at AT TIME ZONE 'Asia/Manila')::date;

  IF v_day > v_today THEN
    RAISE EXCEPTION 'The payment date cannot be in the future' USING ERRCODE = '22023';
  END IF;

  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  -- payments.confirm_remittance is accepted so a confirmer can stamp the date a
  -- nurse already recorded (that date was itself checked at collection time).
  IF v_day < v_today AND NOT (
    has_permission('payments.backdate')
    OR has_permission('payments.confirm_remittance')
    OR has_permission('payments.edit_received_date')
  ) THEN
    RAISE EXCEPTION 'You do not have permission to record a payment dated before today'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_payment_paid_at ON payments;
CREATE TRIGGER trg_guard_payment_paid_at
  BEFORE INSERT OR UPDATE OF paid_at ON payments
  FOR EACH ROW EXECUTE FUNCTION guard_payment_paid_at();

-- ─── 5. Correcting an existing payment's date ────────────────────────────────

CREATE OR REPLACE FUNCTION public.set_payment_received_date(
  p_collection_id uuid,
  p_date date,
  p_reason text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c nurse_collections%ROWTYPE;
  v_uid uuid := auth.uid();
  v_email text;
  v_role text;
  v_old date;
  v_paid_at timestamptz;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in' USING ERRCODE = '42501';
  END IF;
  IF NOT has_permission('payments.edit_received_date') THEN
    RAISE EXCEPTION 'Permission denied: payments.edit_received_date required' USING ERRCODE = '42501';
  END IF;
  IF p_date IS NULL THEN
    RAISE EXCEPTION 'A received date is required' USING ERRCODE = '22023';
  END IF;
  IF p_date > manila_today() THEN
    RAISE EXCEPTION 'The received date cannot be in the future' USING ERRCODE = '22023';
  END IF;
  IF COALESCE(btrim(p_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO c FROM nurse_collections WHERE id = p_collection_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Collection not found' USING ERRCODE = 'P0002';
  END IF;

  v_old := COALESCE(c.received_date, (c.collected_at AT TIME ZONE 'Asia/Manila')::date);
  IF c.received_date IS NOT NULL AND c.received_date = p_date THEN
    RAISE EXCEPTION 'The received date is already %', p_date USING ERRCODE = '22023';
  END IF;

  -- Noon Manila time, so any reader that slices the UTC date still gets the same day.
  v_paid_at := (p_date::timestamp + interval '12 hours') AT TIME ZONE 'Asia/Manila';

  UPDATE nurse_collections
     SET received_date = p_date,
         received_date_reason = btrim(p_reason)
   WHERE id = c.id;

  IF c.status = 'confirmed' THEN
    IF c.official_payment_id IS NOT NULL THEN
      UPDATE payments SET paid_at = v_paid_at WHERE id = c.official_payment_id;
    END IF;
    IF c.official_finance_txn_id IS NOT NULL THEN
      UPDATE finance_transactions SET date = p_date WHERE id = c.official_finance_txn_id;
    END IF;
  END IF;

  SELECT email, role INTO v_email, v_role FROM team_members WHERE user_id = v_uid;

  INSERT INTO nurse_collection_audit (
    collection_id, action, performed_by, performed_by_email, role,
    previous_status, new_status, previous_value, new_value, reason
  ) VALUES (
    c.id, 'received_date_changed', v_uid, v_email, v_role,
    c.status, c.status,
    jsonb_build_object('received_date', v_old),
    jsonb_build_object('received_date', p_date),
    btrim(p_reason)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.set_payment_received_date(uuid, date, text) FROM public;
GRANT EXECUTE ON FUNCTION public.set_payment_received_date(uuid, date, text) TO authenticated;

-- ─── 6. Review list for the manual correction pass ───────────────────────────

CREATE OR REPLACE VIEW public.collection_date_review
WITH (security_invoker = true) AS
SELECT
  c.id AS collection_id,
  c.collection_number,
  (c.collected_at AT TIME ZONE 'Asia/Manila')::date AS collected_date,
  c.received_date,
  (p.paid_at AT TIME ZONE 'Asia/Manila')::date AS paid_date
FROM nurse_collections c
JOIN payments p ON p.id = c.official_payment_id
WHERE c.status = 'confirmed'
  AND date_trunc('month', COALESCE(c.received_date, (c.collected_at AT TIME ZONE 'Asia/Manila')::date))
   <> date_trunc('month', (p.paid_at AT TIME ZONE 'Asia/Manila')::date);

REVOKE ALL ON public.collection_date_review FROM anon, public;
GRANT SELECT ON public.collection_date_review TO authenticated;
