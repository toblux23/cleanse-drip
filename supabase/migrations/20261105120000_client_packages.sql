/*
  # Prepaid session packages

  A client buys a package (e.g. 10 sessions for PHP 100,000). Later visits are
  recorded with the "Package" payment method: no new payment, no new sales entry,
  and a note such as "Package 2/10". Money owed on the package is paid in normal
  payments dated on the day they are received.

  Design
  1. client_packages        the package itself: sessions, price, validity, expiry.
  2. orders.client_package_id  each package has one order, so the unpaid balance
                            shows up in Billing and the Finance Center receivables.
  3. nurse_collections      gains purpose (service | package_purchase |
                            package_balance | package_session), client_package_id
                            and package_session_no. Method 'package' is only
                            valid for package_session rows (amount 0).
  4. guard_package_collection  BEFORE INSERT: locks the package row, checks the
                            client, active state, expiry, free session number,
                            and that payments do not exceed the balance. It assigns
                            the session number and writes the "Package n/total" note.
  5. RPCs                   create_client_package, admin_update_client_package,
                            sync_package_order, client_package_summary,
                            client_package_ledger.
  6. client_packages has no write policies: all changes go through the RPCs.

  Released sessions: a session whose collection is rejected or cancelled frees its
  number, so the lowest free number is reused and capacity is never exceeded.
*/

-- ─── 1. Tables ────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.client_packages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id       uuid NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  name            text NOT NULL CHECK (btrim(name) <> ''),
  total_sessions  integer NOT NULL CHECK (total_sessions BETWEEN 1 AND 200),
  price           numeric(12,2) NOT NULL CHECK (price > 0),
  validity_days   integer NOT NULL CHECK (validity_days BETWEEN 1 AND 3650),
  purchased_on    date NOT NULL,
  expires_on      date NOT NULL,
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'void')),
  order_id        uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  branch_id       uuid REFERENCES public.branches(id) ON DELETE SET NULL,
  notes           text,
  created_by      uuid DEFAULT auth.uid(),
  created_by_email text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_on >= purchased_on)
);

CREATE INDEX IF NOT EXISTS client_packages_client_idx ON public.client_packages (client_id);

CREATE TABLE IF NOT EXISTS public.client_package_audit (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  package_id         uuid NOT NULL REFERENCES public.client_packages(id) ON DELETE CASCADE,
  action             text NOT NULL,
  performed_by       uuid,
  performed_by_email text,
  previous_value     jsonb,
  new_value          jsonb,
  reason             text,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS client_package_audit_pkg_idx ON public.client_package_audit (package_id);

ALTER TABLE public.client_packages      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.client_package_audit ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS client_packages_select ON public.client_packages;
CREATE POLICY client_packages_select ON public.client_packages
  FOR SELECT TO authenticated USING (is_approved_member());

DROP POLICY IF EXISTS client_package_audit_select ON public.client_package_audit;
CREATE POLICY client_package_audit_select ON public.client_package_audit
  FOR SELECT TO authenticated USING (is_approved_member());

REVOKE ALL ON public.client_packages      FROM anon, public;
REVOKE ALL ON public.client_package_audit FROM anon, public;
REVOKE INSERT, UPDATE, DELETE ON public.client_packages      FROM authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.client_package_audit FROM authenticated;
GRANT SELECT ON public.client_packages      TO authenticated;
GRANT SELECT ON public.client_package_audit TO authenticated;

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS client_package_id uuid REFERENCES public.client_packages(id) ON DELETE SET NULL;

-- ─── 2. nurse_collections: purpose, package link, session number ──────────────

ALTER TABLE public.nurse_collections
  ADD COLUMN IF NOT EXISTS purpose text NOT NULL DEFAULT 'service',
  ADD COLUMN IF NOT EXISTS client_package_id uuid REFERENCES public.client_packages(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS package_session_no integer;

ALTER TABLE public.nurse_collections DROP CONSTRAINT IF EXISTS nurse_collections_purpose_check;
ALTER TABLE public.nurse_collections ADD CONSTRAINT nurse_collections_purpose_check
  CHECK (purpose IN ('service', 'package_purchase', 'package_balance', 'package_session'));

ALTER TABLE public.nurse_collections DROP CONSTRAINT IF EXISTS nurse_collections_payment_method_check;
ALTER TABLE public.nurse_collections ADD CONSTRAINT nurse_collections_payment_method_check
  CHECK (payment_method = ANY (ARRAY['cash', 'check', 'wire', 'sponsored', 'package']));

ALTER TABLE public.nurse_collections DROP CONSTRAINT IF EXISTS nurse_collections_package_shape;
ALTER TABLE public.nurse_collections ADD CONSTRAINT nurse_collections_package_shape CHECK (
  (purpose = 'service'
     AND client_package_id IS NULL AND package_session_no IS NULL
     AND payment_method <> 'package')
  OR (purpose = 'package_session'
     AND client_package_id IS NOT NULL AND package_session_no IS NOT NULL
     AND payment_method = 'package' AND amount_received = 0)
  OR (purpose IN ('package_purchase', 'package_balance')
     AND client_package_id IS NOT NULL AND package_session_no IS NULL
     AND payment_method IN ('cash', 'check', 'wire') AND amount_received > 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS nurse_collections_package_session_unique
  ON public.nurse_collections (client_package_id, package_session_no)
  WHERE purpose = 'package_session' AND status NOT IN ('rejected', 'cancelled');

CREATE INDEX IF NOT EXISTS nurse_collections_package_idx
  ON public.nurse_collections (client_package_id) WHERE client_package_id IS NOT NULL;

-- ─── 3. Insert guard ──────────────────────────────────────────────────────────
-- SECURITY DEFINER because the checks must see every nurse's rows, not only the
-- caller's. The package row lock serialises concurrent inserts for one package.

CREATE OR REPLACE FUNCTION public.guard_package_collection()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  pk        client_packages%ROWTYPE;
  v_date    date;
  v_n       integer;
  v_paid    numeric;
  v_pending numeric;
  v_prior   integer;
  v_label   text;
BEGIN
  IF NEW.purpose = 'service' THEN
    RETURN NEW;  -- shape CHECK keeps 'package' out of service rows
  END IF;

  IF NEW.client_package_id IS NULL THEN
    RAISE EXCEPTION 'A package is required for this payment type' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO pk FROM client_packages WHERE id = NEW.client_package_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Package not found' USING ERRCODE = 'P0002';
  END IF;
  IF pk.status <> 'active' THEN
    RAISE EXCEPTION 'This package is void' USING ERRCODE = '22023';
  END IF;
  IF NEW.client_id IS DISTINCT FROM pk.client_id THEN
    RAISE EXCEPTION 'This package belongs to a different client' USING ERRCODE = '22023';
  END IF;

  v_date := COALESCE(NEW.received_date, (NEW.collected_at AT TIME ZONE 'Asia/Manila')::date);

  IF NEW.purpose = 'package_session' THEN
    IF v_date > pk.expires_on THEN
      RAISE EXCEPTION 'This package expired on %', pk.expires_on USING ERRCODE = '22023';
    END IF;
    IF v_date < pk.purchased_on THEN
      RAISE EXCEPTION 'The session date is before the package purchase date (%)', pk.purchased_on USING ERRCODE = '22023';
    END IF;

    SELECT min(n) INTO v_n
      FROM generate_series(1, pk.total_sessions) AS n
     WHERE NOT EXISTS (
       SELECT 1 FROM nurse_collections c
        WHERE c.client_package_id = pk.id
          AND c.purpose = 'package_session'
          AND c.package_session_no = n
          AND c.status NOT IN ('rejected', 'cancelled')
     );
    IF v_n IS NULL THEN
      RAISE EXCEPTION 'This package has no remaining sessions' USING ERRCODE = '22023';
    END IF;

    NEW.package_session_no := v_n;
    NEW.amount_received := 0;
    NEW.amount_due := 0;
    v_label := 'Package ' || v_n || '/' || pk.total_sessions;
  ELSE
    SELECT
      COALESCE(sum(CASE WHEN status = 'confirmed' THEN COALESCE(confirmed_amount, amount_received) ELSE 0 END), 0),
      COALESCE(sum(CASE WHEN status NOT IN ('confirmed', 'rejected', 'cancelled') THEN amount_received ELSE 0 END), 0),
      count(*) FILTER (WHERE status NOT IN ('rejected', 'cancelled'))
      INTO v_paid, v_pending, v_prior
      FROM nurse_collections
     WHERE client_package_id = pk.id
       AND purpose IN ('package_purchase', 'package_balance');

    IF NEW.amount_received > pk.price - v_paid - v_pending THEN
      RAISE EXCEPTION 'Amount exceeds the unpaid package balance of %', (pk.price - v_paid - v_pending)
        USING ERRCODE = '22023';
    END IF;
    IF NEW.purpose = 'package_purchase' AND v_prior > 0 THEN
      RAISE EXCEPTION 'This package already has a payment. Record it as a package balance payment.'
        USING ERRCODE = '22023';
    END IF;

    v_label := CASE NEW.purpose
      WHEN 'package_purchase' THEN 'Package purchase - ' || pk.name
      ELSE 'Payment toward package balance - ' || pk.name
    END;
  END IF;

  NEW.notes := v_label || CASE WHEN btrim(COALESCE(NEW.notes, '')) <> '' THEN ' - ' || btrim(NEW.notes) ELSE '' END;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_package_collection ON public.nurse_collections;
CREATE TRIGGER guard_package_collection
  BEFORE INSERT ON public.nurse_collections
  FOR EACH ROW EXECUTE FUNCTION public.guard_package_collection();

-- Package fields and package payment amounts are fixed after insert.
CREATE OR REPLACE FUNCTION public.guard_package_collection_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.purpose IS DISTINCT FROM OLD.purpose
     OR NEW.client_package_id IS DISTINCT FROM OLD.client_package_id
     OR NEW.package_session_no IS DISTINCT FROM OLD.package_session_no THEN
    RAISE EXCEPTION 'Package details of a collection cannot be changed' USING ERRCODE = '22023';
  END IF;
  IF OLD.purpose <> 'service' AND NEW.client_id IS DISTINCT FROM OLD.client_id THEN
    RAISE EXCEPTION 'The client of a package collection cannot be changed' USING ERRCODE = '22023';
  END IF;
  IF OLD.purpose <> 'service' AND NEW.amount_received IS DISTINCT FROM OLD.amount_received THEN
    RAISE EXCEPTION 'The amount of a package collection cannot be changed' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_package_collection_update ON public.nurse_collections;
CREATE TRIGGER guard_package_collection_update
  BEFORE UPDATE ON public.nurse_collections
  FOR EACH ROW EXECUTE FUNCTION public.guard_package_collection_update();

-- ─── 4. RPCs ──────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.create_client_package(
  p_client_id      uuid,
  p_name           text,
  p_total_sessions integer,
  p_price          numeric,
  p_validity_days  integer,
  p_purchased_on   date DEFAULT NULL,
  p_branch_id      uuid DEFAULT NULL,
  p_notes          text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid   uuid := auth.uid();
  v_email text;
  v_name  text;
  v_date  date;
  v_pkg   uuid;
  v_order uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in' USING ERRCODE = '42501';
  END IF;
  IF NOT (has_permission('payments.record_collection')
       OR has_permission('payments.confirm_remittance')
       OR has_permission('clients.manage')) THEN
    RAISE EXCEPTION 'Permission denied: cannot create packages' USING ERRCODE = '42501';
  END IF;
  IF COALESCE(btrim(p_name), '') = '' THEN
    RAISE EXCEPTION 'A package name is required' USING ERRCODE = '22023';
  END IF;
  IF p_total_sessions IS NULL OR p_total_sessions < 1 OR p_total_sessions > 200 THEN
    RAISE EXCEPTION 'Total sessions must be between 1 and 200' USING ERRCODE = '22023';
  END IF;
  IF p_price IS NULL OR p_price <= 0 THEN
    RAISE EXCEPTION 'The package price must be greater than zero' USING ERRCODE = '22023';
  END IF;
  IF p_validity_days IS NULL OR p_validity_days < 1 OR p_validity_days > 3650 THEN
    RAISE EXCEPTION 'Validity must be between 1 and 3650 days' USING ERRCODE = '22023';
  END IF;

  SELECT full_name INTO v_name FROM clients WHERE id = p_client_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Client not found' USING ERRCODE = 'P0002';
  END IF;

  v_date := COALESCE(p_purchased_on, manila_today());
  IF v_date > manila_today() THEN
    RAISE EXCEPTION 'The purchase date cannot be in the future' USING ERRCODE = '22023';
  END IF;
  IF v_date < manila_today() AND NOT (has_permission('payments.backdate')
       OR has_permission('payments.edit_received_date')
       OR has_permission('payments.confirm_remittance')) THEN
    RAISE EXCEPTION 'Permission denied: backdating a package requires payments.backdate' USING ERRCODE = '42501';
  END IF;

  SELECT email INTO v_email FROM team_members WHERE user_id = v_uid;

  INSERT INTO client_packages (
    client_id, name, total_sessions, price, validity_days,
    purchased_on, expires_on, branch_id, notes, created_by, created_by_email
  ) VALUES (
    p_client_id, btrim(p_name), p_total_sessions, p_price, p_validity_days,
    v_date, v_date + p_validity_days, p_branch_id, NULLIF(btrim(COALESCE(p_notes, '')), ''), v_uid, v_email
  ) RETURNING id INTO v_pkg;

  INSERT INTO orders (client_id, description, total_amount, status, client_package_id, created_by)
  VALUES (p_client_id, 'Package: ' || btrim(p_name) || ' (' || p_total_sessions || ' sessions)', p_price, 'unpaid', v_pkg, v_uid)
  RETURNING id INTO v_order;

  UPDATE client_packages SET order_id = v_order WHERE id = v_pkg;

  INSERT INTO client_package_audit (package_id, action, performed_by, performed_by_email, new_value)
  VALUES (v_pkg, 'created', v_uid, v_email, jsonb_build_object(
    'name', btrim(p_name), 'total_sessions', p_total_sessions, 'price', p_price,
    'validity_days', p_validity_days, 'purchased_on', v_date, 'expires_on', v_date + p_validity_days));

  RETURN v_pkg;
END;
$$;

-- Recompute the package order status from payments recorded against it.
CREATE OR REPLACE FUNCTION public.sync_package_order(p_package_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  pk     client_packages%ROWTYPE;
  v_paid numeric;
BEGIN
  IF auth.uid() IS NULL OR NOT has_permission('payments.confirm_remittance') THEN
    RAISE EXCEPTION 'Permission denied: payments.confirm_remittance required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO pk FROM client_packages WHERE id = p_package_id;
  IF NOT FOUND OR pk.order_id IS NULL THEN
    RAISE EXCEPTION 'Package or package order not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT COALESCE(sum(amount), 0) INTO v_paid FROM payments WHERE order_id = pk.order_id;

  UPDATE orders
     SET status = CASE
       WHEN pk.status = 'void' AND v_paid = 0 THEN 'void'
       WHEN v_paid >= pk.price THEN 'paid'
       WHEN v_paid > 0 THEN 'partial'
       ELSE 'unpaid' END
   WHERE id = pk.order_id;
END;
$$;

-- Admin edits: extend expiry, change price, void or reactivate. Always needs a reason.
CREATE OR REPLACE FUNCTION public.admin_update_client_package(
  p_package_id uuid,
  p_expires_on date DEFAULT NULL,
  p_price      numeric DEFAULT NULL,
  p_status     text DEFAULT NULL,
  p_reason     text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid   uuid := auth.uid();
  v_email text;
  pk      client_packages%ROWTYPE;
  v_paid  numeric;
  v_prev  jsonb;
  v_new   jsonb := '{}'::jsonb;
BEGIN
  IF v_uid IS NULL OR NOT has_permission('payments.confirm_remittance') THEN
    RAISE EXCEPTION 'Permission denied: payments.confirm_remittance required' USING ERRCODE = '42501';
  END IF;
  IF COALESCE(btrim(p_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required' USING ERRCODE = '22023';
  END IF;
  IF p_status IS NOT NULL AND p_status NOT IN ('active', 'void') THEN
    RAISE EXCEPTION 'Invalid package status' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO pk FROM client_packages WHERE id = p_package_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Package not found' USING ERRCODE = 'P0002';
  END IF;

  v_prev := jsonb_build_object('expires_on', pk.expires_on, 'price', pk.price, 'status', pk.status);

  IF p_expires_on IS NOT NULL THEN
    IF p_expires_on < pk.purchased_on THEN
      RAISE EXCEPTION 'The expiry date cannot be before the purchase date' USING ERRCODE = '22023';
    END IF;
    pk.expires_on := p_expires_on;
    v_new := v_new || jsonb_build_object('expires_on', p_expires_on);
  END IF;

  IF p_price IS NOT NULL THEN
    IF p_price <= 0 THEN
      RAISE EXCEPTION 'The package price must be greater than zero' USING ERRCODE = '22023';
    END IF;
    SELECT COALESCE(sum(amount), 0) INTO v_paid FROM payments WHERE order_id = pk.order_id;
    IF p_price < v_paid THEN
      RAISE EXCEPTION 'The price cannot be lower than the % already paid', v_paid USING ERRCODE = '22023';
    END IF;
    pk.price := p_price;
    v_new := v_new || jsonb_build_object('price', p_price);
  END IF;

  IF p_status IS NOT NULL THEN
    pk.status := p_status;
    v_new := v_new || jsonb_build_object('status', p_status);
  END IF;

  IF v_new = '{}'::jsonb THEN
    RAISE EXCEPTION 'Nothing to change' USING ERRCODE = '22023';
  END IF;

  UPDATE client_packages
     SET expires_on = pk.expires_on, price = pk.price, status = pk.status, updated_at = now()
   WHERE id = pk.id;

  IF pk.order_id IS NOT NULL THEN
    UPDATE orders SET total_amount = pk.price WHERE id = pk.order_id;
  END IF;
  PERFORM sync_package_order(pk.id);

  SELECT email INTO v_email FROM team_members WHERE user_id = v_uid;
  INSERT INTO client_package_audit (package_id, action, performed_by, performed_by_email, previous_value, new_value, reason)
  VALUES (pk.id, 'updated', v_uid, v_email, v_prev, v_new, btrim(p_reason));
END;
$$;

-- Package list with live counts. SECURITY DEFINER so a nurse sees sessions used by
-- other nurses too; access is limited to approved team members.
CREATE OR REPLACE FUNCTION public.client_package_summary(p_client_id uuid DEFAULT NULL)
RETURNS TABLE (
  id uuid, client_id uuid, client_name text, name text,
  total_sessions integer, price numeric, validity_days integer,
  purchased_on date, expires_on date, status text, notes text, order_id uuid,
  used_sessions integer, remaining_sessions integer,
  paid_amount numeric, pending_amount numeric, balance numeric,
  state text, created_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    p.id, p.client_id, c.full_name, p.name,
    p.total_sessions, p.price, p.validity_days,
    p.purchased_on, p.expires_on, p.status, p.notes, p.order_id,
    u.used::integer,
    GREATEST(p.total_sessions - u.used, 0)::integer,
    u.paid, u.pending,
    GREATEST(p.price - u.paid, 0),
    CASE
      WHEN p.status = 'void' THEN 'void'
      WHEN u.used >= p.total_sessions THEN 'completed'
      WHEN p.expires_on < manila_today() THEN 'expired'
      ELSE 'active'
    END,
    p.created_at
  FROM client_packages p
  JOIN clients c ON c.id = p.client_id
  CROSS JOIN LATERAL (
    SELECT
      count(*) FILTER (WHERE n.purpose = 'package_session' AND n.status NOT IN ('rejected', 'cancelled')) AS used,
      COALESCE(sum(CASE WHEN n.purpose IN ('package_purchase', 'package_balance') AND n.status = 'confirmed'
                        THEN COALESCE(n.confirmed_amount, n.amount_received) END), 0) AS paid,
      COALESCE(sum(CASE WHEN n.purpose IN ('package_purchase', 'package_balance')
                         AND n.status NOT IN ('confirmed', 'rejected', 'cancelled')
                        THEN n.amount_received END), 0) AS pending
    FROM nurse_collections n
    WHERE n.client_package_id = p.id
  ) u
  WHERE is_approved_member()
    AND (p_client_id IS NULL OR p.client_id = p_client_id)
  ORDER BY p.created_at DESC;
$$;

-- Everything recorded against one package: purchase, balance payments and sessions.
CREATE OR REPLACE FUNCTION public.client_package_ledger(p_package_id uuid)
RETURNS TABLE (
  collection_id uuid, collection_number text, purpose text, package_session_no integer,
  received_date date, amount_received numeric, confirmed_amount numeric, status text,
  appointment_id uuid, service text, notes text, collected_by_email text, collected_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    n.id, n.collection_number, n.purpose, n.package_session_no,
    COALESCE(n.received_date, (n.collected_at AT TIME ZONE 'Asia/Manila')::date),
    n.amount_received, n.confirmed_amount, n.status,
    n.appointment_id, n.service, n.notes, n.collected_by_email, n.collected_at
  FROM nurse_collections n
  WHERE n.client_package_id = p_package_id
    AND is_approved_member()
  ORDER BY COALESCE(n.received_date, (n.collected_at AT TIME ZONE 'Asia/Manila')::date), n.collected_at;
$$;

REVOKE ALL ON FUNCTION public.create_client_package(uuid, text, integer, numeric, integer, date, uuid, text) FROM public;
REVOKE ALL ON FUNCTION public.sync_package_order(uuid) FROM public;
REVOKE ALL ON FUNCTION public.admin_update_client_package(uuid, date, numeric, text, text) FROM public;
REVOKE ALL ON FUNCTION public.client_package_summary(uuid) FROM public;
REVOKE ALL ON FUNCTION public.client_package_ledger(uuid) FROM public;
GRANT EXECUTE ON FUNCTION public.create_client_package(uuid, text, integer, numeric, integer, date, uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_package_order(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_update_client_package(uuid, date, numeric, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.client_package_summary(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.client_package_ledger(uuid) TO authenticated;
