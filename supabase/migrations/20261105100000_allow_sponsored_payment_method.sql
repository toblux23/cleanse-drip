/*
# Allow 'sponsored' as a payments.method

## Problem
AdminRemittanceReview.confirmCollection inserts a payments row with
method = 'sponsored' when a Sponsored collection is confirmed. The CHECK
constraint payments_method_check only allowed
('cash', 'gcash', 'bank', 'card', 'other'), so that insert failed with
"Failed to create official payment record." and the collection stayed
unconfirmed. As of 2026-11-05 there were 22 sponsored collections and none
had ever reached 'confirmed'.

## Change
Widen payments_method_check to include 'sponsored'. No data is touched.

## Notes
- Idempotent: drops the constraint if it exists, then re-adds it.
- nurse_collections.payment_method already allowed 'sponsored'; only the
  official payments table was out of step.
*/

ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_method_check;

ALTER TABLE payments ADD CONSTRAINT payments_method_check
  CHECK (method = ANY (ARRAY['cash', 'gcash', 'bank', 'card', 'other', 'sponsored']));
