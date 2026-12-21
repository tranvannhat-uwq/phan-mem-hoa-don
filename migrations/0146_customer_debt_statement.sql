BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '20s';

-- The customer statement and a reprinted invoice must see the same ledger,
-- including revisions made after the original invoice snapshot. A single
-- stable call prevents a concurrent posting from splitting these reads.
-- The original order snapshots and all financial rows remain untouched.
CREATE OR REPLACE FUNCTION public.rpc_customer_debt_statement(
  p_customer_id text, p_order_id text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, public
AS $fn$
DECLARE
  actor public.profiles%ROWTYPE;
  profile jsonb;
  invoice jsonb;
  opening jsonb;
  ledger jsonb;
  docs jsonb;
BEGIN
  actor := public.require_authenticated_profile();
  IF actor.role NOT IN ('admin','accounting','sale')
     OR NOT public.can_access_customer(p_customer_id) THEN
    RAISE EXCEPTION 'Customer statement unavailable' USING ERRCODE = '42501';
  END IF;

  SELECT to_jsonb(c) INTO STRICT profile FROM (
    SELECT id, debt, total_transaction, total_return, net_revenue,
           last_order_at, last_payment_at, updated_at
    FROM public.customers WHERE id = p_customer_id
  ) c;

  IF p_order_id IS NOT NULL THEN
    SELECT to_jsonb(o) INTO STRICT invoice FROM (
      SELECT id, customer_id, status, total_payable, shipping_fee_amount, paid_amount
      FROM public.orders
      WHERE id = p_order_id AND customer_id = p_customer_id
        AND status IN ('settled','partially_returned','returned')
    ) o;
  END IF;

  SELECT to_jsonb(b) INTO opening FROM (
    SELECT customer_id, cutoff, debt_opening, payment_carry
    FROM public.retention_customer_balances WHERE customer_id = p_customer_id
  ) b;

  SELECT jsonb_agg(jsonb_strip_nulls(to_jsonb(t)) ORDER BY t.created_at, t.id)
  INTO ledger FROM (
    SELECT d.id, d.customer_id, d.transaction_type, d.debt_change, d.amount,
           d.balance_before, d.balance_after, d.order_id, d.sales_return_id,
           d.cashbook_transaction_id, d.reversal_of_id, d.amends_ledger_id,
           d.created_at, d.transaction_date,
           CASE WHEN p_order_id IS NULL THEN d.description END AS description,
           v.reversal_amendment_id AS voided_by_amendment_id,
           s.correction_key AS history_correction_key
    FROM public.customer_debt_transactions d
    LEFT JOIN public.customer_debt_amendment_voids v
      ON v.ledger_id = d.id AND v.customer_id = d.customer_id
    LEFT JOIN public.customer_debt_history_suppressions s
      ON s.ledger_id = d.id AND s.customer_id = d.customer_id
    WHERE d.customer_id = p_customer_id
  ) t;

  SELECT jsonb_agg(to_jsonb(r) ORDER BY r.created_at, r.id)
  INTO docs FROM (
    SELECT id, customer_id, sale_id, order_id, total_refund, total_return_amount,
           debt_reduction_amount, refund_amount, refund_cashbook_transaction_id,
           status, created_at, return_date,
           CASE WHEN p_order_id IS NULL THEN reason END AS reason
    FROM public.sales_returns WHERE customer_id = p_customer_id
  ) r;

  RETURN jsonb_build_object('customer', profile, 'invoice', invoice, 'opening', opening,
    'ledger', COALESCE(ledger, '[]'::jsonb), 'returns', COALESCE(docs, '[]'::jsonb));
END
$fn$;

REVOKE ALL ON FUNCTION public.rpc_customer_debt_statement(text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_customer_debt_statement(text,text) TO authenticated;

INSERT INTO public.schema_migrations(version, description)
VALUES ('0146','Read customer statement and invoice debt from one consistent ledger')
ON CONFLICT (version) DO NOTHING;
NOTIFY pgrst, 'reload schema';
COMMIT;
