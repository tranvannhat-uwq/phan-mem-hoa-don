import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { buildCustomerDebtDisplayHistory, effectiveInvoiceDebt } from '../js/domain/customer-debt.js';
import { openingDebtRow } from '../js/domain/data-retention.js';
import { asActor, buildRetentionDatabase, scalar, saleId, adminId, accountingId } from './helpers/retention-db.mjs';

const service = readFileSync(new URL('../js/services/supabase.js', import.meta.url), 'utf8');
const slice = (start, end) => service.slice(service.indexOf(start), service.indexOf(end, service.indexOf(start))).replace(/^export /gm, '');
function browser(db) {
  const context = vm.createContext({
    state: { currentUser: {role:'admin'}, customers: [{id: 'retention-customer', debt: 999, debtHistory: [{id: 'stale'}]}] },
    isCloudActive: true, invoiceSearchActorScope: () => 'admin', effectiveInvoiceDebt, openingDebtRow,
    console: { warn() {}, error() {} }, writeCustomerCache() {},
    supabaseClient: { async rpc(name, params) {
      if (name === 'rpc_get_order_debt_snapshot') {
        return {data:await scalar(db,'SELECT public.rpc_get_order_debt_snapshot($1,$2) AS value',
          [params.p_order_id,params.p_customer_id])};
      }
      assert.equal(name, 'rpc_customer_debt_statement');
      const data = await scalar(db, 'SELECT public.rpc_customer_debt_statement($1,$2) AS value',
        [params.p_customer_id, params.p_order_id]);
      return {data};
    } }
  });
  vm.runInContext([
    slice('function mapCustomerDebtTransaction(', 'export function applyCustomerDebtRealtimePayload'),
    slice('async function fetchCustomerDebtRows(', 'async function fetchCustomerDebtHistorySuppressions'),
    slice('function mapCustomerReturnDocument(', 'export async function dbDeleteCustomer('),
    slice('export async function dbFetchOrderDebtSnapshot(', '// Phase 5 summaries')
  ].join('\n'), context);
  return context;
}

test('interleaved invoice corrections carry forward to the next sale without including later receipts', async t => {
  const db = await buildRetentionDatabase();
  const customerId = 'retention-customer';
  const app = browser(db);
  const print = id => app.dbFetchOrderDebtSnapshot(id, customerId);
  try {
    await db.query('UPDATE public.customers SET debt = 1470098 WHERE id = $1', [customerId]);
    const orderCommand = async price => {
      await db.exec('RESET ROLE');
      await db.query("UPDATE public.price_list_items SET price = $1 WHERE id = 'retention-price'", [price]);
      await asActor(db);
      return JSON.stringify({
        customerId, customerName: 'Synthetic customer', pricelistId: 'retention-prices',
        idempotencyKey: randomUUID(), items: [{ variantId: 'retention-sku', quantity: 1 }]
      });
    };
    const confirm = async price => (await scalar(db, 'SELECT public.rpc_confirm_order($1::jsonb) AS value',
      [await orderCommand(price)])).order.id;
    const amend = async (orderId, price) => scalar(db, 'SELECT public.rpc_amend_order($1, $2::jsonb, $3) AS value',
      [orderId, await orderCommand(price), 'Synthetic invoice correction']);
    const invoiceBalance = orderId => scalar(db,
      'SELECT public.rpc_get_order_debt_snapshot($1, $2) AS value', [orderId, customerId]);
    const getLedger = async () => {
      const { rows } = await db.query(`SELECT * FROM public.customer_debt_transactions
        WHERE customer_id = $1 ORDER BY created_at, id`, [customerId]);
      return rows.map(app.mapCustomerDebtTransaction);
    };
    const pair = entry => [entry.debtBefore, entry.debtAfter];

    const first = await confirm(26_054_611);
    const second = await confirm(6_585_235);
    assert.deepEqual(pair(await print(second)), [27_524_709, 34_109_944]);
    await amend(second, 6_783_311);
    await amend(first, 23_171_389);
    await amend(second, 5_690_738);
    await amend(second, 4_598_165);

    // Amending the second sale updates its amount but retains its original opening balance.
    // Both invoices must follow the effective statement without editing the raw postings.
    const assertBalances = async expectedDebt => {
      const snapshot = await invoiceBalance(second);
      assert.deepEqual(pair(snapshot), [24_641_487, 29_239_652]);
      const issued = await scalar(db,'SELECT jsonb_build_array(debt_before_snapshot,debt_after_snapshot) AS value FROM public.orders WHERE id=$1',[second]);
      assert.deepEqual(issued,[27_524_709,32_122_874]);
      assert.equal(snapshot.currentDebt, expectedDebt);
      const ledger = await getLedger();
      assert.deepEqual(ledger.filter(row => row.transactionType === 'order_amend')
        .map(row => [row.orderId, row.debtChange]), [
        [second, 198_076], [first, -2_883_222], [second, -1_092_573], [second, -1_092_573]
      ]);
      const history = buildCustomerDebtDisplayHistory(ledger, snapshot.currentDebt);
      assert.deepEqual(history.filter(row => row.orderId).map(row => row.orderId), [first, second]);
      assert.deepEqual(pair(history.find(row => row.orderId === first)), [1_470_098, 24_641_487]);
      assert.deepEqual(pair(history.find(row => row.orderId === second)), [24_641_487, 29_239_652]);
      assert.equal(history.at(-1).debtAfter, expectedDebt);
      const customer = await app.dbRefreshCustomerFinancialState(customerId);
      assert.equal(customer.debtHistory.length, ledger.length);
      assert.equal(customer.debt, expectedDebt);
      assert.deepEqual(pair(await print(first)), [1_470_098, 24_641_487]);
      assert.deepEqual(pair(await print(second)), [24_641_487, 29_239_652]);
    };
    await assertBalances(29_239_652);
    await t.test('Sale sees only assigned statements and accounting can verify the same order', async () => {
      await db.exec("RESET ROLE; INSERT INTO public.customers(id,code,name,managed_by) VALUES ('other','OTHER','Other','elsewhere')");
      await asActor(db,saleId);
      assert.deepEqual(pair(await print(second)), [24_641_487, 29_239_652]);
      assert.equal(await app.dbFetchOrderDebtSnapshot(second,'other'), null);
      await assert.rejects(app.fetchCustomerDebtRows('other'), /unavailable/);
      await assert.rejects(app.fetchCustomerDebtRows(customerId,'nonexistent'), /no rows/);
      await asActor(db,accountingId);
      assert.deepEqual(pair(await print(second)), [24_641_487, 29_239_652]);
      await assert.rejects(app.fetchCustomerDebtRows('other',second), /no rows/);
      await db.exec('RESET ROLE; SET ROLE anon');
      await assert.rejects(invoiceBalance(second), /permission denied/);
      await assert.rejects(app.fetchCustomerDebtRows(customerId), /permission denied/);
      await asActor(db,adminId);
    });
    await scalar(db, `SELECT public.rpc_record_customer_receipt(
      $1, 1000000, 'Synthetic later receipt', 'cash', $2, 'Thu tiền khách hàng', now()) AS value`,
      [customerId, randomUUID()]);
    await assertBalances(28_239_652);

    await t.test('cancelling the earlier amended invoice restores the opening balance for the next sale', async () => {
      await scalar(db, 'SELECT public.rpc_cancel_order($1, $2) AS value', [first, 'Synthetic cancellation']);
      const snapshot = await invoiceBalance(second);
      assert.equal(snapshot.currentDebt, 5_068_263);
      const ledger = await getLedger();
      const history = buildCustomerDebtDisplayHistory(ledger, snapshot.currentDebt);
      assert.deepEqual(history.map(row => row.transactionType), ['order', 'payment']);
      assert.equal(history[0].orderId, second);
      assert.deepEqual(pair(history[0]), [1_470_098, 6_068_263]);
      assert.deepEqual(pair(history[1]), [6_068_263, 5_068_263]);
      assert.deepEqual(pair(await print(second)), [1_470_098, 6_068_263]);
      assert.equal(await print(first), null);
    });
  } finally {
    await db.close();
  }
});

test('accounting reprints the untouched second invoice after reducing and increasing only the first', async () => {
  const db = await buildRetentionDatabase();
  try {
    await asActor(db,accountingId);
    const customerId = 'retention-customer';
    const command = quantity => JSON.stringify({customerId, pricelistId:'retention-prices',
      idempotencyKey:randomUUID(), items:[{variantId:'retention-sku',quantity}]});
    const confirm = async qty => (await scalar(db, 'SELECT rpc_confirm_order($1::jsonb) AS value', [command(qty)])).order.id;
    const first = await confirm(10);
    const second = await confirm(4);
    const app = browser(db);
    const check = async expected => {
      const row = await app.dbFetchOrderDebtSnapshot(second,customerId);
      assert.deepEqual([row.debtBefore,row.debtAfter,row.amount,row.currentDebt], [expected,expected+400,400,expected+400]);
    };
    await check(1000);
    for (const qty of [8,15]) {
      await scalar(db,'SELECT rpc_amend_order($1,$2::jsonb,$3) AS value',[first,command(qty),'Correct first order quantity']);
      await check(qty*100);
    }
    assert.equal(await scalar(db,'SELECT debt_after_snapshot::int AS value FROM orders WHERE id=$1',[second]),1400);
  } finally {
    await db.close();
  }
});

test('the print client rejects legacy snapshots, malformed amounts and stale responses', async () => {
  const snapshot = {basis:'statement_v2',customerId:'c',orderId:'o',ledgerId:'d',postedAt:'2026-12-21T01:00:00Z',
    amount:200,paid:50,debtBefore:-10,debtAfter:140,currentDebt:10};
  const print = (patch, onRequest = () => {}) => {
    const app = browser();
    app.supabaseClient.rpc = async () => {
      onRequest(app);
      return {data:{...snapshot,...patch}};
    };
    return app.dbFetchOrderDebtSnapshot('o','c');
  };
  assert.deepEqual(await print({}),snapshot);
  for (const patch of [{basis:'order_transaction_v1'},{customerId:'a'},{orderId:'b'},{ledgerId:null},
    {postedAt:'bad'},{amount:'200'},{debtAfter:139},{currentDebt:null},{paid:-1,debtAfter:191}]) {
    assert.equal(await print(patch),null);
  }
  assert.equal(await print({},app => { app.state.retentionEpoch = 5; }),null);
  assert.equal(await print({},app => { app.state.currentUser = null; }),null);
});

test('a later correction of payment on invoice one stays at the original invoice', () => {
  const first = {id:'a',orderId:'first',transactionType:'order',debtChange:100,postedAt:'2026-12-21T01:00:00Z'};
  const rows = buildCustomerDebtDisplayHistory([first,
    {...first,id:'b',orderId:'second',postedAt:'2026-12-21T02:00:00Z'},
    {...first,id:'a1',transactionType:'sale_payment_amend',debtChange:-20,postedAt:'2026-12-21T03:00:00Z'}
  ],180);
  assert.deepEqual(rows.map(r => [r.orderId,r.debtBefore,r.debtAfter]),[['first',0,80],['second',80,180]]);
});

test('customer statement rejects incomplete, duplicate and incorrectly scoped ledger responses', async () => {
  const app = browser();
  const cid = 'retention-customer';
  const invoice = { id: 'sale', customer_id: cid, status: 'settled', total_payable: 100, shipping_fee_amount: 30, paid_amount: 10 };
  const row = { id: 'entry', customer_id: cid, order_id: invoice.id, transaction_type: 'order',
    debt_change: 120, balance_before: -50, balance_after: 70, created_at: '2026-12-21T01:00:00Z' };
  const data = { customer: { id: cid, debt: 70 }, invoice, ledger: [row], returns: [] };
  const print = async (patch = {}, afterRequest = () => {}) => {
    app.supabaseClient.rpc = async () => {
      afterRequest();
      return {data: {...data, ...patch}};
    };
    try {
      const {invoice:order,ledgerRows,returnDocuments,customerRow} = await app.fetchCustomerDebtRows(cid,invoice.id);
      return effectiveInvoiceDebt(order,ledgerRows.map(app.mapCustomerDebtTransaction),returnDocuments,customerRow.debt);
    } catch { return null; }
  };
  const valid = await print();
  assert.deepEqual([valid.debtBefore, valid.debtAfter, valid.amount, valid.paid], [-50, 70, 130, 10]);
  for (const patch of [
    { ledger: [] }, { ledger: [{...row, balance_before: null}] },
    { ledger: [row, {...row, debt_change: 0}] },
    { ledger: [{...row, customer_id: 'other'}] }, { returns: [{customer_id: 'other'}] },
    { invoice: {...invoice, id: 'other'} }, { invoice: {...invoice, customer_id: 'other'} },
    { invoice: {...invoice, status: 'draft'} }, { invoice: {...invoice, status: 'cancelled'} },
    { invoice: {...invoice, total_payable: 140} }, { invoice: {...invoice, paid_amount: null} },
    { opening: {customer_id: cid, debt_opening: 500} }, { customer: {id: cid, debt: 80} }
  ]) assert.equal(await print(patch), null, JSON.stringify(patch));
  assert.equal(await print({}, () => { app.state.retentionEpoch = 2; }), null);
  assert.equal(await print({}, () => { app.state.currentUser = {role:'sale'}; }), null);
});

test('linked returns and refunds remain separate events and cannot replace a sale on reprint', () => {
  const invoice = { id: 'sale', customer_id: 'c', total_payable: 100, shipping_fee_amount: 0, paid_amount: 0 };
  const order = { id: 'orig', orderId: 'sale', customerId: 'c', transactionType: 'order',
    debtChange: 100, postedAt: '2026-12-21T01:00:00Z' };
  const later = { ...order, id: 'return', transactionType: 'return', salesReturnId: 'ret', postedAt: '2026-12-21T02:00:00Z' };
  for (const [status, reduction] of [['partially_returned', 30], ['returned', 100], ['returned', 0]]) {
    const returns = [{ id: 'ret', saleId: 'sale', customerId: 'c', totalRefund: 100, debtReductionAmount: reduction,
      refundAmount: 100 - reduction, createdAt: later.postedAt, status: 'completed' }];
    const ledger = reduction ? [order, {...later, debtChange: -reduction}] : [order];
    const result = effectiveInvoiceDebt({...invoice, status}, ledger, returns, 120 - reduction);
    assert.deepEqual([result.debtBefore, result.debtAfter, result.ledgerId], [20, 120, 'orig']);
  }
});

test('zero-value corrections, reversals and customer transfers keep a single effective posting per invoice', () => {
  const invoice = { id: 'sale', customer_id: 'c', status: 'settled', shipping_fee_amount: 0, paid_amount: 0 };
  const order = { id: 'orig', orderId: 'sale', customerId: 'c', transactionType: 'order',
    debtChange: 100, postedAt: '2026-12-21T01:00:00Z' };
  const edit = { ...order, id: 'edit', transactionType: 'order_amend', amendsLedgerId: 'orig',
    debtChange: -100, postedAt: '2026-12-21T02:00:00Z' };
  const next = { ...edit, id: 'next', amendsLedgerId: 'edit', debtChange: 20, postedAt: '2026-12-21T03:00:00Z' };
  const verify = (ledger, total) => {
    const result = effectiveInvoiceDebt({...invoice, total_payable: total}, ledger, [], 10 + total);
    assert.deepEqual([result.debtBefore, result.debtAfter], [10, 10 + total]);
  };
  verify([order, edit], 0);
  verify([order, edit, next], 20);
  verify([order, {...edit, voidedByAmendmentId: 'undo'},
    {...next, voidedByAmendmentId: 'undo', debtChange: 100},
    {...next, id: 'new', amendsLedgerId: 'next'}], 120);
  assert.deepEqual(buildCustomerDebtDisplayHistory([order, {...edit, id: 'DTX-OAM-OUT-sale-001'}], 10), []);
  verify([{...edit, id: 'DTX-OAM-IN-sale-001', debtChange: 100, amendsLedgerId: 'previous-customer'}], 100);
  assert.equal(effectiveInvoiceDebt({...invoice, total_payable: 100}, [order, {...order, id: 'extra'}], [], 210), null);
});
