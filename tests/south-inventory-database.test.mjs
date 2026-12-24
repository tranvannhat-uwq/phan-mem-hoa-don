import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test, {after, before, beforeEach} from 'node:test';
import {accountingId, adminId, asActor, buildRetentionDatabase, saleId, scalar} from './helpers/retention-db.mjs';
import {southCatalog, southPreview} from '../js/domain/south-statement.js';

let db;
const owner = () => db.exec("RESET ROLE; SELECT set_config('request.jwt.claim.sub','',false)");
const call = (name, data) => scalar(db, `SELECT public.${name}($1::jsonb) AS value`, [JSON.stringify(data)]);
const read = (filters = {}) => call('rpc_south_inventory_window', filters);
const post = input => call('rpc_south_inventory_post', input);
const product = (code, quantity, expectedQuantity) => ({
  code, name: 'Sơn miền Nam', unit: 'kg', quantity, expectedQuantity
});
const voucher = (kind, items, source = 'manual') => ({
  requestKey: randomUUID(), kind, source, note: 'Kiểm thử', items
});
const tables = ['south_inventory_products', 'south_inventory_variants', 'south_inventory_documents', 'south_inventory_movements'];
const variant = (code, factor, unit = 'Lon') => ({code, factor, name: 'Sơn mẫu ' + code, unit});
const postOpening = input => scalar(db, 'SELECT private.south_inventory_post_core($1::jsonb,$2::uuid,$3::text) AS value',
  [JSON.stringify(input), adminId, 'Synthetic opening']);

test('mixed names for a new kg group cannot be silently combined in a receipt', () => {
  const first = product('MN-NEW', 2, null);
  assert.throws(() => southPreview([first, {...first, name: 'Sơn khác'}], [], 'receipt'), /nhiều tên/);
  assert.equal(southPreview([first, first], [], 'receipt')[0].after, 4);
});

async function northernSnapshot() {
  await owner();
  const snapshot = {};
  for (const table of ['products', 'customers', 'orders', 'order_items', 'cashbook_transactions',
    'customer_debt_transactions', 'inventory_control', 'inventory_balances', 'inventory_documents',
    'inventory_movements', 'inventory_order_positions', 'inventory_product_sync', 'inventory_pending_orders']) {
    snapshot[table] = await scalar(db,
      `SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) AS value FROM public.${table} t`);
  }
  return snapshot;
}

before(async () => {
  db = await buildRetentionDatabase({maxVersion: 146});
  // A partially counted northern warehouse must not be activated or copied on upgrade.
  await db.exec("INSERT INTO inventory_balances(product_id,quantity) VALUES ('retention-sku', 7)");
  const old = await northernSnapshot();
  const migration = await readFile(new URL('../migrations/0147_south_inventory.sql', import.meta.url), 'utf8');
  await db.exec(migration);
  assert.deepEqual(await northernSnapshot(), old);
  for (const table of tables) assert.equal(await scalar(db, `SELECT count(*)::int AS value FROM ${table}`), 0);
});
after(async () => { await db?.close(); });
beforeEach(async () => {
  await owner();
  await db.exec(`TRUNCATE ${tables.join(', ')} RESTART IDENTITY`);
  await asActor(db);
});

test('south stock, preview, history and reports are restricted on the server, including during maintenance', async () => {
  const receipt = voucher('receipt', [product('MN-1', 2)]);
  receipt.items[0].variants = [variant('MN-LON', 2)];
  const filters = [{}, {mode: 'preview', codes: ['MN-1']}, {mode: 'history'}, {mode: 'report'}, {mode: 'catalog'}];
  await post(receipt);
  await asActor(db, accountingId);
  await db.exec('BEGIN READ ONLY');
  try {
    for (const filter of filters) assert.equal((await read(filter)).rows.length, 1);
  } finally {
    await db.exec('ROLLBACK');
  }
  for (const table of tables) {
    await assert.rejects(db.query(`SELECT * FROM ${table}`), {code: '42501'});
    await assert.rejects(db.query(`DELETE FROM ${table}`), {code: '42501'});
  }
  const denied = async () => {
    for (const filter of filters) await assert.rejects(read(filter), {code: '42501'});
    await assert.rejects(post(receipt), {code: '42501'});
  };
  await asActor(db, saleId);
  await denied();
  await owner();
  await db.exec('SET ROLE anon');
  await denied();
  await asActor(db);
  await db.query("SELECT rpc_set_maintenance_mode(true, 'Synthetic maintenance')");
  try {
    await asActor(db, accountingId);
    await denied();
  } finally {
    await asActor(db);
    await db.query("SELECT rpc_set_maintenance_mode(false, 'Synthetic maintenance ended')");
  }
  await owner();
  await db.exec('UPDATE retention_control SET epoch = 1 WHERE id');
  try {
    await asActor(db, adminId, 0);
    await assert.rejects(read(), /RETENTION_EPOCH_CHANGED/);
    await assert.rejects(post(receipt), /RETENTION_EPOCH_CHANGED/);
  } finally {
    await owner();
    await db.exec('UPDATE retention_control SET epoch = 0 WHERE id');
  }
});

test('Excel count sets only listed SKU balances, receipts add, stale previews fail, retries do not post twice', async () => {
  await asActor(db, accountingId);
  const opening = voucher('count', [product(' mn-A ', 10.25, null), product('mn-B', 0, null)], 'excel');
  const saved = await post(opening);
  assert.ok(saved.id);
  assert.equal(saved.lines, 2);
  assert.equal(saved.replayed, false);
  const initial = await read();
  assert.equal(initial.total, 2);
  assert.deepEqual(initial.summary, {products: 2, inStock: 1, outOfStock: 1, variants: 0, totalKg: 10.25});
  for (const mode of ['report', 'history', 'catalog']) {
    assert.deepEqual((await read({mode, search: 'absent'})).summary, initial.summary);
  }
  assert.deepEqual(initial.rows.map(row => [row.code, row.quantity]), [['MN-A', 10.25], ['MN-B', 0]]);
  const preview = await read({mode: 'preview', codes: ['MN-A', 'MN-C']});
  assert.equal(preview.rows.length, 1);
  const receipt = voucher('receipt', [
    {...product('mn-a', 0.0001, 10.25), name: ' SƠN MIỀN NAM ', unit: 'KG'},
    product('MN-C', 4, null)
  ], 'excel');
  const received = await post(receipt);
  assert.equal((await post(receipt)).id, received.id);
  assert.equal((await post(opening)).replayed, true);
  await assert.rejects(post({...receipt, items: [product('MN-A', 12)]}));
  await assert.rejects(post(voucher('receipt', [product('MN-C', 1, null)], 'excel')));
  await assert.rejects(post(voucher('issue', [product('MN-C', 1, 5)])));
  await assert.rejects(post(voucher('count', [product('MN-A', 1, preview.rows[0].quantity)], 'excel')));
  await assert.rejects(post(voucher('count', [product('MN-C', 5, null)], 'excel')));
  await post(voucher('count', [product('MN-A', 1, 10.2501)], 'excel'));
  assert.deepEqual((await read()).rows.map(row => [row.code, row.quantity]), [['MN-A', 1], ['MN-B', 0], ['MN-C', 4]]);
  assert.equal((await read({mode: 'history'})).total, 5);
  const [unchanged] = (await read({mode: 'history', search: 'mn-b'})).rows;
  assert.deepEqual([unchanged.documentId, unchanged.before, unchanged.delta, unchanged.after], [saved.id, 0, 0, 0]);
  assert.ok(unchanged.actor && unchanged.createdAt);
  assert.equal(unchanged.source, 'excel');
});

test('private one-time opening is distinct from inventory received or adjusted that day', async () => {
  const initial = voucher('opening', [
    {...product('MN-A', 12.5), variants: [variant('A1', 0.25)]}, product('MN-Z', 0, null)
  ], 'excel');
  for (const user of [adminId, accountingId, saleId]) {
    await asActor(db, user);
    await assert.rejects(post(initial));
    await assert.rejects(postOpening(initial), {code: '42501'});
  }
  await owner();
  const old = await northernSnapshot();
  const {id} = await postOpening(initial);
  assert.equal((await postOpening(initial)).replayed, true);
  await assert.rejects(postOpening({...initial, requestKey: randomUUID()}));
  await db.query("UPDATE south_inventory_documents SET created_at='2026-11-30T17:00:00Z' WHERE id=$1", [id]);
  await asActor(db);
  const receipt = await post(voucher('receipt', [product('MN-A', 1, 12.5)]));
  await owner();
  await db.query("UPDATE south_inventory_documents SET created_at='2026-12-01T04:00:00Z' WHERE id=$1", [receipt.id]);
  assert.deepEqual(await northernSnapshot(), old);
  await asActor(db, accountingId);
  const report = async day => (await read({mode: 'report', from: day, to: day, search: 'MN-A'})).rows[0];
  const values = row => [row.opening, row.receipts, row.issues, row.adjustment, row.closing];
  assert.deepEqual(values(await report('2026-11-30')), [0, 0, 0, 0, 0]);
  assert.deepEqual(values(await report('2026-12-01')), [12.5, 1, 0, 0, 13.5]);
  assert.deepEqual(values(await report('2026-12-02')), [13.5, 0, 0, 0, 13.5]);
  assert.deepEqual(values((await read({mode: 'report', search: 'MN-A'})).rows[0]), [12.5, 1, 0, 0, 13.5]);
  assert.equal((await read({mode: 'history', search: 'MN-Z'})).rows[0].kind, 'opening');
  assert.equal((await read({mode: 'catalog'})).rows[0].code, 'A1');
});

test('several pack sizes and loose kilograms move one shared group balance without double counting', async () => {
  const sizes = [variant('CAN-25', 2.5), variant('PAIL-18', 18, 'Thùng')];
  const first = {...product('BASE', 41, null), variants: sizes, packs: [
    {code: ' can-25 ', quantity: 2}, {code: 'PAIL-18', quantity: 2}
  ]};
  await post(voucher('receipt', [first], 'excel'));
  await asActor(db, accountingId);
  const preview = southPreview([
    {code: 'CAN-25', quantity: 1}, {code: 'PAIL-18', quantity: 1}, {code: 'BASE', quantity: 2.125}
  ], await southCatalog(read), 'issue');
  assert.equal(preview.length, 1);
  assert.deepEqual([preview[0].expectedQuantity, preview[0].quantity, preview[0].after], [41, 22.625, 18.375]);
  await post(voucher('issue', preview));
  const result = await read({search: 'can-25'});
  assert.equal(result.total, 1);
  assert.equal(result.rows[0].code, 'BASE');
  assert.equal(result.rows[0].unit, 'kg');
  assert.deepEqual(result.summary, {products: 1, variants: 2, inStock: 1, outOfStock: 0, totalKg: 18.375});
  const catalog = await read({mode: 'catalog', search: 'base'});
  assert.equal(catalog.total, 2);
  assert.deepEqual(catalog.rows.map(r => [r.code, r.factor, r.groupCode, r.quantity]), [
    ['CAN-25', 2.5, 'BASE', 18.375], ['PAIL-18', 18, 'BASE', 18.375]
  ]);
  const report = await read({mode: 'report', search: 'pail-18'});
  const [row] = report.rows;
  assert.deepEqual([row.receipts, row.issues, row.closing], [41, 22.625, 18.375]);
  const history = await read({mode: 'history', search: 'can-25'});
  assert.equal(history.total, 2);
  const [issue, receipt] = history.rows;
  assert.equal(issue.delta, -22.625);
  assert.equal(issue.packs.length, 3);
  assert.ok(issue.packs.some(p => p.code === 'BASE' && p.factor === 1 && p.unit === 'kg' && p.quantity === 2.125));
  assert.deepEqual(receipt.packs.find(p => p.code === 'CAN-25'), {...sizes[0], quantity: 2});
  await post(voucher('count', [{...product('BASE', 12, 18.375), variants: sizes}]));
  assert.equal((await read({mode: 'catalog', search: 'PAIL-18'})).rows[0].quantity, 12);
});

test('reject forged conversions, cross-group packs, changes to existing factors and ambiguous SKU codes', async () => {
  const size = variant('CAN', 2.5);
  const a = {...product('A', 20), variants: [size, variant('TINY', 0.0001)]};
  const b = {...product('B', 30), variants: [variant('BOX', 3)]};
  await post(voucher('receipt', [a, b]));
  const invalid = [
    voucher('receipt', [product('can', 1)]),
    voucher('receipt', [{...a, variants: [variant('B', 2)]}]),
    voucher('receipt', [{...a, variants: [variant('box', 3)]}]),
    voucher('receipt', [{...a, variants: [size, size]}]),
    voucher('receipt', [{...a, variants: [{...size, factor: 2.8}]}]),
    voucher('receipt', [{...a, variants: [{...size, unit: 'Hộp'}]}]),
    voucher('receipt', [{...a, variants: [variant('CLAIMED', 2)]}, product('claimed', 5)]),
    voucher('issue', [a]),
    voucher('count', [{...product('A', 10, 20), packs: [{code: 'CAN', quantity: 4}]}]),
    ...[0, -1, 1.00001, 100000001].map(factor =>
      voucher('receipt', [{...a, variants: [variant('NEW', factor)]}])),
    ...[
      [{code: 'CAN', quantity: 1}],
      [{code: 'UNKNOWN', quantity: 6}],
      [{code: 'BOX', quantity: 5}],
      [{code: 'CAN', quantity: 3}, {code: 'can', quantity: 3}],
      [{code: 'TINY', quantity: 0.0001}, {code: 'CAN', quantity: 6}],
      [{code: 'CAN', quantity: 6}, {code: 'TINY', quantity: 0}]
    ].map(packs => voucher('issue', [{...product('A', 15), packs}]))
  ];
  for (const input of invalid) await assert.rejects(post(input), JSON.stringify(input));
  assert.equal((await read({mode: 'catalog'})).total, 3);
  assert.equal((await read({mode: 'history'})).total, 2);
  assert.deepEqual((await read()).rows.map(row => [row.code, row.quantity]), [['A', 20], ['B', 30]]);
});

test('invalid lines, overdraws and mixed duplicate codes reject the whole document', async () => {
  const original = product('A', 3);
  await post(voucher('receipt', [original, product('B', 1)]));
  const invalid = [
    voucher('issue', [product('A', 2), product('B', 2)]),
    voucher('issue', [product('C', 1)]),
    voucher('transfer', [original]),
    {...voucher('receipt', [original]), requestKey: ''},
    {...voucher('receipt', [original]), note: 'X'.repeat(241)},
    voucher('count', [product('C', 3)]),
    voucher('receipt', [{...product('C', 3), unit: 'Thùng'}]),
    voucher('count', [product('C', 2, null), product('B', 5, 0)], 'excel'),
    voucher('receipt', [product('C', 2), product(' c ', 1)], 'excel'),
    voucher('receipt', [product('C', 2), {...original, unit: 'Hộp'}], 'excel'),
    voucher('receipt', [{...original, name: 'Sản phẩm khác'}]),
    voucher('receipt', [original], 'sale'),
    voucher('receipt', []),
    ...[0, -1, null, 1.00001, 100000001].map(q => voucher('receipt', [product('C', q)])),
    ...['name', 'unit', 'code'].map(k => voucher('receipt', [{...original, [k]: ' '}]))
  ];
  for (const input of invalid) await assert.rejects(post(input), JSON.stringify(input));
  assert.deepEqual((await read()).rows.map(row => [row.code, row.quantity]), [['A', 3], ['B', 1]]);
  assert.equal((await read({mode: 'history'})).total, 2);
  await owner();
  assert.equal(await scalar(db, 'SELECT count(*)::int AS value FROM south_inventory_documents'), 1);
});

test('period report and history use the same inclusive Vietnam day and show signed count variance', async () => {
  const movements = [
    ['receipt', 9, null, '2026-12-20T16:59:59.999Z'],
    ['receipt', 6, null, '2026-12-20T17:00:00Z'],
    ['issue', 4, null, '2026-12-21T06:00:00Z'],
    ['count', 8, 11, '2026-12-21T16:59:59.999Z'],
    ['issue', 2, null, '2026-12-21T17:00:00Z']
  ];
  for (const [kind, quantity, expected, timestamp] of movements) {
    const {id} = await post(voucher(kind, [product('MN-01', quantity, expected ?? undefined)]));
    await owner();
    await db.query('UPDATE south_inventory_documents SET created_at=$1 WHERE id=$2', [timestamp, id]);
    await asActor(db);
  }
  await asActor(db, accountingId);
  const day = {from: '2026-12-21', to: '2026-12-21'};
  const history = await read({...day, mode: 'history'});
  assert.equal(history.total, 3);
  assert.deepEqual(history.rows.map(r => [r.kind, r.before, r.delta, r.after]), [
    ['count', 11, -3, 8], ['issue', 15, -4, 11], ['receipt', 9, 6, 15]
  ]);
  const [row] = (await read({...day, mode: 'report', search: 'miền nam'})).rows;
  assert.deepEqual([row.opening, row.receipts, row.issues, row.adjustment, row.closing], [9, 6, 4, -3, 8]);
  assert.equal((await read({mode: 'report'})).rows[0].closing, 6);
  assert.equal((await read()).rows[0].quantity, 6);
  await assert.rejects(read({mode: 'report', from: '2026-12-22', to: '2026-12-21'}));
  await assert.rejects(read({mode: 'history', from: '2026-02-30'}));
  await assert.rejects(read({mode: 'history', limit: 201}));
  await assert.rejects(read({mode: 'stock', offset: -1}));
  await assert.rejects(read({mode: 'preview', codes: [null]}));
  await assert.rejects(read({mode: 'transfer'}));
});

test('full 2,000-SKU spreadsheet previews completely, while list pages remain bounded and stable', async () => {
  const lines = Array.from({length: 2000}, (_, i) => product('MN-' + String(i).padStart(4, '0'), 1));
  const before = await read({mode: 'report'});
  await assert.rejects(post(voucher('receipt', [...lines, product('extra', 1)], 'excel')));
  await assert.rejects(read({mode: 'preview', codes: [...lines.map(line => line.code), 'extra']}));
  await post(voucher('receipt', lines, 'excel'));
  const preview = await read({mode: 'preview', codes: lines.map(line => line.code)});
  assert.equal(preview.rows.length, 2000);
  assert.equal(new Set(preview.rows.map(r => r.code)).size, 2000);
  for (const mode of ['stock', 'history', 'report']) {
    const first = await read({mode, limit: 200});
    const last = await read({mode, offset: 1999, limit: 200});
    assert.equal(first.total, 2000);
    assert.notEqual(before.revision, first.revision);
    assert.equal(first.revision, last.revision);
    assert.equal(first.rows.length, 200);
    assert.equal(last.rows.length, 1);
    assert.ok(!first.rows.some(r => r.code === last.rows[0].code));
    assert.equal((await read({mode, search: 'mn-001'})).total, 10);
  }
});

test('same code in both catalogs stays independent through a South receipt and a normal sale and return', async () => {
  const initial = await northernSnapshot();
  await asActor(db);
  assert.equal((await read()).total, 0);
  await post(voucher('receipt', [product('RET-SKU', 50), product('ONLY-SOUTH', 4)]));
  await post(voucher('issue', [product('RET-SKU', 12)]));
  assert.deepEqual(await northernSnapshot(), initial);
  await asActor(db);
  const {token} = await scalar(db, "SELECT rpc_inventory_count_context('retention-sku') AS value");
  await call('rpc_inventory_count_product', {
    kind: 'count', requestKey: randomUUID(), activateProduct: true, countToken: token,
    items: [{productId: 'retention-sku', quantity: 100, expectedQuantity: 7}]
  });
  const {order} = await call('rpc_confirm_order', {
    customerId: 'retention-customer', pricelistId: 'retention-prices', idempotencyKey: randomUUID(),
    items: [{variantId: 'retention-sku', quantity: 3}]
  });
  await owner();
  const saleItemId = await scalar(db, 'SELECT id AS value FROM order_items WHERE order_id=$1', [order.id]);
  await asActor(db);
  await call('rpc_record_sales_return_credit', {
    orderId: order.id, idempotencyKey: randomUUID(), reason: 'Synthetic return',
    items: [{saleItemId, quantity: 1, deductionPercent: 0}]
  });
  const south = await read({search: 'RET-SKU'});
  assert.deepEqual([south.rows[0].name, south.rows[0].quantity], ['Sơn miền Nam', 38]);
  assert.equal((await read({mode: 'history'})).total, 3);
  await owner();
  assert.equal(Number(await scalar(db, "SELECT quantity AS value FROM inventory_balances WHERE product_id='retention-sku'")), 98);
  assert.ok(await scalar(db, 'SELECT expected_trigger_hash = p107_trigger_fingerprint() AS value FROM retention_control WHERE id'));
  const backedUp = await scalar(db, 'SELECT p107_snapshot_tables(true) AS value');
  for (const table of tables) assert.ok(backedUp.includes(table));
});
