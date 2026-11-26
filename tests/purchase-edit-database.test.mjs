import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { buildRetentionDatabase, asActor, scalar, accountingId, saleId } from './helpers/retention-db.mjs';

let db;
const one = (sql, args = []) => scalar(db, sql, args);
const rpc = (name, body) => one(`SELECT public.${name}($1::jsonb) AS value`, [JSON.stringify(body)]);
const supplier = async () => (await rpc('rpc_save_supplier', { code: randomUUID(), name: 'Test NCC', openingDebt: 0 })).supplier.id;
const item = (code, quantity, unitPrice) => ({ code, name: code, unit: 'kg', quantity, unitPrice });
const purchase = async (supplierId, overrides = {}) => (await rpc('rpc_create_purchase_tax_discount', {
  supplierId, purchaseDate: '2026-11-10T10:15:23.456789+07:00', idempotencyKey: randomUUID(),
  items: [item('A', 1, 100), item('B', 2, 200)], ...overrides
})).purchase;
const open = id => one('SELECT public.rpc_purchase_for_edit($1) AS value', [id]);
const edit = (p, overrides = {}) => one('SELECT public.rpc_edit_purchase($1,$2::jsonb) AS value', [p.id, JSON.stringify({
  supplierId: p.supplierId, originalSupplierId: p.supplierId, purchaseDate: p.purchaseDate,
  version: p.version, invoiceNumber: p.invoiceNumber, notes: p.notes, vatRate: p.vatRate,
  discountType: p.discountType, discountValue: p.discountValue, discountTiming: p.discountTiming,
  items: p.items.map(({ id, code, name, quantity, unitPrice, unit }) => ({ id, code, name, quantity, unitPrice, unit })),
  ...overrides
})]);
const supplierBalance = id => one('SELECT debt::float8 AS value FROM public.suppliers WHERE id=$1', [id]);
const cashRows = id => one('SELECT jsonb_agg(to_jsonb(c) ORDER BY id) AS value FROM public.cashbook_transactions c WHERE purchase_id=$1', [id]);
async function stockRows() {
  await db.exec('RESET ROLE');
  try { return await one('SELECT count(*)::int AS value FROM public.inventory_movements'); }
  finally { await asActor(db, accountingId); }
}
let legacy;
before(async () => {
  db = await buildRetentionDatabase({ maxVersion: 141 });
  await asActor(db, accountingId);
  legacy = await purchase(await supplier(), { paidAmount: 300 });
  const snapshot = () => one(`SELECT jsonb_build_array(
    (SELECT to_jsonb(p)-'last_edit_hash' FROM public.purchases p WHERE id=$1),
    (SELECT to_jsonb(s) FROM public.suppliers s WHERE id=$2),
    (SELECT jsonb_agg(to_jsonb(i) ORDER BY id) FROM public.purchase_items i WHERE purchase_id=$1),
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM public.supplier_debt_transactions t WHERE purchase_id=$1),
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM public.purchase_payments p WHERE purchase_id=$1),
    (SELECT jsonb_agg(to_jsonb(c) ORDER BY id) FROM public.cashbook_transactions c WHERE purchase_id=$1)
  ) AS value`, [legacy.id,legacy.supplierId]);
  const beforeMigration = await snapshot();
  await db.exec('RESET ROLE');
  await db.exec(await readFile(new URL('../migrations/0142_edit_purchase.sql',import.meta.url),'utf8'));
  await asActor(db, accountingId);
  assert.deepEqual(await snapshot(),beforeMigration);
});
after(async () => { await db?.close(); });

test('an existing paid purchase opens intact after migration and supports a note correction', async () => {
  const { version, ...detail } = await open(legacy.id);
  assert.deepEqual(detail, legacy);
  const result = await edit({ ...detail, version }, { notes: 'Ghi chú mới' });
  assert.equal(result.purchase.notes, 'Ghi chú mới');
  assert.deepEqual(result.purchase.items,legacy.items);
  assert.deepEqual(result.purchase.payments,legacy.payments);
  assert.equal(result.supplier.debt,200);
});

test('edits a paid purchase in place, preserves cash, line identity and excess, then cancels cleanly', async () => {
  const sid = await supplier(), p = await open((await purchase(sid, { paidAmount: 430 })).id);
  const cash = await cashRows(p.id), stock = await stockRows();
  const changes = { invoiceNumber: 'INV-NEW', notes: 'Đã sửa', vatRate: 8, discountType: 'percent',
    discountValue: 10, discountTiming: 'after_vat', items: [{ ...p.items[1], quantity: 1 }, item('C', 2.5, 40)] };
  const { purchase: updated, supplier: s } = await edit(p, changes);
  assert.equal(updated.code, p.code);
  assert.equal(updated.purchaseDate, p.purchaseDate);
  assert.deepEqual(updated.items.map(l => l.code), ['B','C']);
  assert.equal(updated.items[0].id, p.items[1].id);
  assert.equal(updated.paidAmount, 430);
  assert.deepEqual(updated.payments, p.payments);
  assert.equal(updated.subtotalAmount, 300);
  assert.equal(updated.vatAmount, 24);
  assert.equal(updated.discountAmount, 32);
  assert.equal(updated.totalAmount, 292);
  assert.equal(updated.balanceDue, 0);
  assert.equal(s.debt, -138);
  assert.equal((await edit(p, changes)).already_recorded, true);
  assert.equal((await open(p.id)).items.length, 2);
  assert.deepEqual(await cashRows(p.id), cash);
  assert.equal(await stockRows(), stock);
  await assert.rejects(edit(p, { notes: 'stale' }), /Phiếu đã thay đổi/);
  await assert.rejects(edit(await open(p.id), { supplierId: await supplier() }), /lịch sử thanh toán/);
  const cancelled = await one("SELECT public.rpc_cancel_purchase($1,'Test') AS value", [p.id]);
  assert.equal(cancelled.supplier.debt, 0);
  assert.equal(await one('SELECT sum(amount_change)::float8 AS value FROM public.supplier_debt_transactions WHERE purchase_id=$1',[p.id]), 0);
  await assert.rejects(open(p.id), /không thể sửa/);
  await assert.rejects(edit(p, changes), /không thể sửa/);
});

test('changing date, price and unpaid supplier corrects the affected periods and running balances', async () => {
  const a = await supplier(), b = await supplier();
  const p = await open((await purchase(a)).id);
  const later = await purchase(a, { purchaseDate: '2026-11-15T09:00:00+07:00', paidAmount: 100 });
  const other = await purchase(b, { purchaseDate: '2026-11-13T09:00:00+07:00' });
  const balances = id => one('SELECT jsonb_agg(balance_after ORDER BY payment_id IS NOT NULL) AS value FROM public.supplier_debt_transactions WHERE purchase_id=$1', [id]);
  const period = async (sid, from, to) => (await rpc('rpc_supplier_debt_report', { supplierId: sid, from, to, status: 'all' })).totals;
  const changes = { supplierId: b, purchaseDate: '2026-11-14T09:00:00+07:00', vatRate: 10, discountType: 'amount', discountValue: 50, discountTiming: 'before_vat' };
  const result = await edit(p, changes);
  assert.equal(result.previousSupplier.debt, 400);
  assert.equal(result.supplier.debt, 995);
  assert.equal((await edit(p, changes)).previousSupplier.id, a);
  assert.deepEqual(await balances(later.id), [500,400]);
  assert.deepEqual(await balances(other.id), [500]);
  assert.deepEqual(await balances(p.id), [995]);
  assert.equal((await period(a,'2026-11-10','2026-11-14')).debit, 0);
  assert.equal((await period(b,'2026-11-14','2026-11-14')).debit, 495);
  const updated = await open(p.id);
  await edit(updated, { purchaseDate: '2026-11-12T09:00:00+07:00' });
  assert.deepEqual(await balances(other.id), [995]);
  assert.deepEqual(await balances(p.id), [495]);
  assert.equal(await supplierBalance(b), 995);
});

test('payment on an open form invalidates its version and survives retry; invalid lines roll back as a unit', async () => {
  const sid = await supplier(), p = await open((await purchase(sid)).id);
  await rpc('rpc_record_purchase_payment_advance', { supplierId: sid, purchaseId: p.id, amount: 60, idempotencyKey: randomUUID() });
  await assert.rejects(edit(p, { notes: 'stale' }), /Phiếu đã thay đổi/);
  const current = await open(p.id), other = await purchase(sid);
  const badInputs = [{ paidAmount: 1 }, { items: [other.items[0]] }, { items: [p.items[0],p.items[0]] },
    { items: [] }, { items: [item('A', 0, 10)] }, { discountType: 'amount', discountValue: 99999 }];
  for (const invalid of badInputs) await assert.rejects(edit(current, invalid));
  assert.deepEqual(await open(p.id), current);
  assert.equal((await edit(current, { notes: 'Updated' })).purchase.paidAmount, 60);
});

test('backdated edits include supplier carry and use the business date for later balances', async () => {
  const sid = await supplier();
  await db.exec('RESET ROLE');
  await db.query(`INSERT INTO public.retention_supplier_balances(supplier_id,purchase_carry,paid_carry,cutoff)
    VALUES ($1,1000,300,'2026-10-01')`, [sid]);
  await db.query('SELECT public.p4_recompute_supplier($1)', [sid]);
  await asActor(db, accountingId);
  const later = await purchase(sid, { purchaseDate: '2026-11-20', paidAmount: 50 });
  const p = await open((await purchase(sid, { purchaseDate: '2026-11-10' })).id);
  const result = await edit(p, { items: [{ ...p.items[0], quantity: 2 }] });
  assert.equal(result.supplier.debt, 1350);
  assert.equal(await one('SELECT balance_after::float8 AS value FROM public.supplier_debt_transactions WHERE purchase_id=$1',[p.id]), 900);
  assert.deepEqual(await one('SELECT jsonb_agg(balance_after ORDER BY payment_id IS NOT NULL) AS value FROM public.supplier_debt_transactions WHERE purchase_id=$1',[later.id]), [1400,1350]);
});

test('permissions and imports are enforced in both endpoints, and closed periods roll back changes', async () => {
  const sid = await supplier(), p = await open((await purchase(sid)).id);
  await asActor(db, saleId);
  await assert.rejects(open(p.id), /Chỉ quản trị/);
  await assert.rejects(edit(p), /Chỉ quản trị/);
  await db.exec('RESET ROLE; SET ROLE anon');
  await assert.rejects(open(p.id), /permission denied/);
  await assert.rejects(edit(p), /permission denied/);
  await db.exec('RESET ROLE');
  await db.query("UPDATE public.purchases SET source_report='{}' WHERE id=$1", [p.id]);
  await db.query("UPDATE public.supplier_debt_transactions SET source_report='{}' WHERE purchase_id=$1", [p.id]);
  await asActor(db, accountingId);
  await assert.rejects(open(p.id), /không thể sửa/);
  await assert.rejects(edit(p), /không thể sửa/);
  const q = await open((await purchase(sid, { purchaseDate: '2026-11-15' })).id);
  await assert.rejects(edit(q, { purchaseDate: '2026-11-09' }), /báo cáo NCC đã nhập/);
  assert.deepEqual(await open(q.id), q);
  await db.exec("RESET ROLE; UPDATE public.retention_control SET cutoff='2026-11-01' WHERE id");
  await asActor(db, accountingId);
  await assert.rejects(edit(q, { purchaseDate: '2026-10-17', items: [item('Z', 10, 10)] }), /đã đóng/);
  assert.deepEqual(await open(q.id), q);
});
