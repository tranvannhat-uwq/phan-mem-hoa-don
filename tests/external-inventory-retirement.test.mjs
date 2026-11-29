import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import test, { before, after } from 'node:test';
import { buildRetentionDatabase, asActor, scalar } from './helpers/retention-db.mjs';

const migration = await readFile(new URL('../migrations/0143_retire_external_inventory_sync.sql', import.meta.url), 'utf8');
let db;
let oldOrder;
const owner = () => db.exec("RESET ROLE; SELECT set_config('request.jwt.claim.sub','',false)");
const call = (name, args = []) => scalar(db,
  `SELECT public.${name}(${args.map((_, i) => '$' + (i + 1)).join(',')}) AS value`, args);
async function confirm(date, quantity = 3) {
  await asActor(db);
  return (await call('rpc_confirm_order', [JSON.stringify({
    customerId: 'retention-customer', pricelistId: 'retention-prices', date,
    idempotencyKey: randomUUID(), items: [{ variantId: 'retention-sku', quantity }]
  })])).order.id;
}
const quantity = () => scalar(db, "SELECT quantity::float AS value FROM inventory_balances WHERE product_id='retention-sku'");
const queue = () => db.query('SELECT * FROM inventory_sync_outbox ORDER BY order_id').then(result => result.rows);

async function businessSnapshot() {
  const tables = ['orders', 'order_items', 'customers', 'products', 'suppliers', 'purchases',
    'payments', 'cashbook_transactions', 'customer_debt_transactions', 'supplier_debt_transactions',
    'inventory_balances', 'inventory_movements', 'inventory_documents', 'inventory_control',
    'inventory_order_positions', 'inventory_pending_orders', 'inventory_product_sync'];
  const rows = {};
  for (const table of tables) {
    rows[table] = await scalar(db,
      `SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]') AS value FROM public.${table} t`);
  }
  return rows;
}

before(async () => {
  db = await buildRetentionDatabase({ maxVersion: 142 });
  for (const name of ['0085_warehouse_inventory_outbox.sql', '0086_inventory_sync_fail_open_pause.sql']) {
    const source = (await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8'))
      .replace(/create extension if not exists pg_net;/i, '');
    await db.exec(source);
  }
  await db.exec('UPDATE retention_control SET expected_trigger_hash=public.p107_trigger_fingerprint() WHERE id');
  await asActor(db);
  const cutoff = (await call('rpc_retention_status')).next_cutoff;
  oldOrder = await confirm(new Date(Date.parse(cutoff) - 86400000).toISOString());
  await confirm(new Date().toISOString(), 1);
  await owner();
  await db.query("UPDATE inventory_sync_outbox SET last_error='Synthetic previous delivery error' WHERE order_id=$1", [oldOrder]);
  await asActor(db);
  const context = await call('rpc_inventory_count_context', ['retention-sku']);
  await call('rpc_inventory_count_product', [JSON.stringify({
    kind: 'count', requestKey: randomUUID(), note: 'Synthetic opening count',
    countToken: context.token, activateProduct: true,
    items: [{ productId: 'retention-sku', quantity: 20, expectedQuantity: Number(context.quantity) }]
  })]);
  await owner();
});
after(async () => db?.close());

test('retirement rejects an active external warehouse and preserves every pending request', async () => {
  await db.exec("INSERT INTO private.inventory_sync_settings(id,endpoint,signing_secret,enabled) VALUES(true,'https://warehouse.test.invalid','synthetic-secret-at-least-32-characters',true)");
  const before = await queue();
  await assert.rejects(db.exec(migration), /external warehouse integration is active/);
  await db.exec('ROLLBACK');
  assert.deepEqual(await queue(), before);
  await db.exec('DELETE FROM private.inventory_sync_settings');
});

test('retirement refuses to approve unrelated trigger drift', async () => {
  await db.exec("UPDATE retention_control SET expected_trigger_hash='unreviewed'");
  await assert.rejects(db.exec(migration), /unreviewed retention trigger changes/);
  await db.exec('ROLLBACK');
  assert.equal((await queue()).filter(row => row.pending).length, 2);
  await db.exec('UPDATE retention_control SET expected_trigger_hash=public.p107_trigger_fingerprint() WHERE id');
});

test('retirement closes old and future-period requests with all business and stock rows preserved', async () => {
  const before = await businessSnapshot();
  const requests = await queue();
  await db.exec(migration);
  assert.deepEqual(await businessSnapshot(), before);
  for (const row of await queue()) {
    const original = requests.find(request => request.order_id === row.order_id);
    assert.equal(row.pending, false);
    assert.match(row.last_error, /EXTERNAL_WAREHOUSE_RETIRED_0143/);
    if (original.last_error) assert.ok(row.last_error.includes(original.last_error));
    for (const key of Object.keys(original).filter(key => !['pending', 'last_error'].includes(key))) {
      assert.deepEqual(row[key], original[key], key);
    }
  }
  assert.equal(await scalar(db, "SELECT count(*)::int AS value FROM pg_trigger WHERE tgname IN('queue_order_for_inventory_sync','queue_returned_item_for_inventory_sync')"), 0);
  assert.equal(await scalar(db, 'SELECT expected_trigger_hash=public.p107_trigger_fingerprint() AS value FROM retention_control WHERE id'), true);
  const preview = await scalar(db, 'SELECT p107_preview(false) AS value');
  assert.equal(preview.can_prepare, true, JSON.stringify(preview.blockers));
  const closed = await queue();
  await db.exec(migration);
  assert.deepEqual(await queue(), closed);
});

test('normal confirmation, returns and cancellation still reconcile integrated inventory', async () => {
  const sale = await confirm(new Date().toISOString());
  await owner();
  assert.equal(await quantity(), 17);
  const itemId = await scalar(db, 'SELECT id AS value FROM order_items WHERE order_id=$1', [sale]);
  await asActor(db);
  await call('rpc_record_sales_return_credit', [JSON.stringify({
    orderId: sale, idempotencyKey: randomUUID(), reason: 'Synthetic return',
    items: [{ saleItemId: itemId, quantity: 1, deductionPercent: 0 }]
  })]);
  await owner();
  assert.equal(await quantity(), 18);
  const cancelled = await confirm(new Date().toISOString(), 2);
  await owner();
  assert.equal(await quantity(), 16);
  await asActor(db);
  await call('rpc_cancel_order', [cancelled, 'Synthetic cancellation']);
  await owner();
  assert.equal(await quantity(), 18);
  assert.equal((await queue()).length, 2);
  assert.equal((await queue()).filter(row => row.pending).length, 0);
  const historicalItem = await scalar(db, 'SELECT id AS value FROM order_items WHERE order_id=$1', [oldOrder]);
  await asActor(db);
  await call('rpc_record_sales_return_credit', [JSON.stringify({
    orderId: oldOrder, idempotencyKey: randomUUID(), reason: 'Synthetic historic return',
    items: [{ saleItemId: historicalItem, quantity: 1, deductionPercent: 0 }]
  })]);
  await owner();
  assert.equal(await quantity(), 19);
  assert.equal((await queue()).filter(row => row.pending).length, 0);
});

test('a later monthly deletion removes retired queue entries and preserves stock and customer debt', async () => {
  await owner();
  const stock = await quantity();
  const debt = await scalar(db, "SELECT debt AS value FROM customers WHERE id='retention-customer'");
  await db.exec(`BEGIN; CREATE OR REPLACE FUNCTION public.p107_cutoff() RETURNS timestamptz
    LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $future$
      SELECT date_trunc('month',now())+interval '2 months'
    $future$;`);
  try {
    await asActor(db);
    const preview = await call('rpc_preview_monthly_retention', [false]);
    assert.equal(preview.can_prepare, true, JSON.stringify(preview.blockers));
    assert.ok(preview.counts.orders >= 4);
    await call('rpc_set_maintenance_mode', [true, 'Synthetic future monthly deletion']);
    const prepared = await call('rpc_prepare_monthly_retention', [randomUUID(), false]);
    const confirmation = 'XOA TRUOC ' + new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Bangkok' }).format(new Date(prepared.preview.cutoff));
    await call('rpc_execute_monthly_retention', [prepared.job_id, prepared.backup_sha256, confirmation]);
    await owner();
    assert.equal(await quantity(), stock);
    assert.equal(await scalar(db, "SELECT debt AS value FROM customers WHERE id='retention-customer'"), debt);
    assert.equal((await queue()).length, 0);
  } finally {
    await db.exec('ROLLBACK; RESET ROLE');
  }
});
