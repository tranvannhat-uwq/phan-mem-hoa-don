BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='20s';

-- Reprints use the same scoped, consistent read as customer history. Never
-- rewrite the at-issue balances on orders or any historical posting.
CREATE OR REPLACE FUNCTION public.rpc_get_order_debt_snapshot(p_order_id text,p_customer_id text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog,public
AS $fn$
DECLARE
  statement_data jsonb;
  invoice jsonb;
  current_balance numeric;
  invoice_total numeric;
  paid numeric;
  line record;
BEGIN
  IF nullif(btrim(p_order_id),'') IS NULL OR nullif(btrim(p_customer_id),'') IS NULL THEN
    RAISE EXCEPTION 'Order and customer are required';
  END IF;
  -- Enforces authenticated profile, retention epoch, customer scope, order
  -- ownership and posted status before exposing any amounts.
  statement_data:=public.rpc_customer_debt_statement(p_customer_id,p_order_id);
  invoice:=statement_data->'invoice';
  current_balance:=(statement_data#>>'{customer,debt}')::numeric;
  invoice_total:=round((invoice->>'total_payable')::numeric+(invoice->>'shipping_fee_amount')::numeric);
  paid:=round((invoice->>'paid_amount')::numeric);

  WITH raw AS MATERIALIZED (
    SELECT x->>'id' id,x->>'transaction_type' kind,x->>'order_id' sale,
      x->>'sales_return_id' ret,x->>'cashbook_transaction_id' voucher,
      (x->>'debt_change')::numeric delta,(x->>'created_at')::timestamptz stamp,
      (x->>'transaction_date')::timestamptz business_date,seq,
      x ? 'voided_by_amendment_id' OR x ? 'history_correction_key' hidden
    FROM jsonb_array_elements(statement_data->'ledger') WITH ORDINALITY AS rows(x,seq)
  ), classified AS (
    SELECT *,
      CASE WHEN kind IN ('order','order_amend','sale_payment_amend','order_cancel') THEN 'order'
           WHEN kind IN ('payment','payment_amend','payment_relink','payment_cancel') THEN 'payment'
           WHEN kind IN ('return','return_amend','return_cancel') THEN 'return'
           ELSE 'other' END family
    FROM raw WHERE NOT hidden AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(statement_data->'returns') AS r
      WHERE r->>'id'=raw.ret AND r->>'status' IN ('cancelled','canceled')
    )
  ), docs AS (
    -- A transfer back to a former customer starts another posting. Do
    -- not merge that posting into the original transferred-out sale.
    SELECT *,CASE family WHEN 'order' THEN sale WHEN 'payment' THEN voucher
                         WHEN 'return' THEN ret ELSE id END AS doc,
      CASE WHEN family='order' THEN count(*) FILTER (WHERE id LIKE 'DTX-OAM-IN-%')
        OVER (PARTITION BY sale ORDER BY seq) ELSE 0 END AS segment
    FROM classified
  ), effective AS (
    -- Order corrections, including edits to payment on the invoice, stay
    -- at the source sale. Standalone receipts/returns keep their own place.
    SELECT family,doc,sum(delta) AS change,
      (array_agg(id ORDER BY seq))[1] AS source_id,
      min(seq) AS position,
      CASE WHEN family='order' THEN
        (array_agg(CASE WHEN id LIKE 'DTX-OAM-IN-%' THEN coalesce(business_date,stamp)
                        ELSE stamp END ORDER BY seq))[1]
      ELSE coalesce(max(stamp) FILTER (WHERE delta<>0),min(stamp)) END AS posted,
      count(*) FILTER (WHERE kind='order' OR id LIKE 'DTX-OAM-IN-%') AS sources
    FROM docs GROUP BY family,doc,segment
    HAVING NOT bool_or(kind IN ('order_cancel','payment_cancel','return_cancel')
                       OR id LIKE 'DTX-OAM-OUT-%')
  ), balances AS (
    SELECT *,current_balance-coalesce(sum(change) OVER (
      ORDER BY posted DESC,position DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS after_amount
    FROM effective
  )
  SELECT *,coalesce((statement_data#>>'{opening,debt_opening}')::numeric,
                   (statement_data#>>'{ledger,0,balance_before}')::numeric)
           +(SELECT sum(delta) FROM raw) AS checked_balance
  INTO STRICT line FROM balances WHERE family='order' AND doc=p_order_id;

  IF line.checked_balance IS DISTINCT FROM current_balance OR current_balance IS NULL
    OR line.sources<>1 OR line.posted IS NULL OR invoice_total IS NULL OR paid IS NULL
    OR paid<0 OR paid>invoice_total OR line.change IS DISTINCT FROM invoice_total-paid THEN
    RAISE EXCEPTION 'Invoice debt does not reconcile';
  END IF;
  RETURN jsonb_build_object('basis','statement_v2','orderId',p_order_id,'customerId',p_customer_id,
    'ledgerId',line.source_id,'postedAt',line.posted,'currentDebt',current_balance,
    'amount',invoice_total,'paid',paid,'debtBefore',line.after_amount-line.change,'debtAfter',line.after_amount);
END $fn$;
REVOKE ALL ON FUNCTION public.rpc_get_order_debt_snapshot(text,text) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.rpc_get_order_debt_snapshot(text,text) TO authenticated;
INSERT INTO public.schema_migrations(version,description)
VALUES ('0161','Recompute reprint balances at the effective order posting after amendments');
NOTIFY pgrst,'reload schema';
COMMIT;
