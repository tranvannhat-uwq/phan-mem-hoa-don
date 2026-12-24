import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test, { after, before } from 'node:test';
import { accountingId, adminId, asActor, buildRetentionDatabase, saleId, scalar } from './helpers/retention-db.mjs';

let db, historicalId;
const owner = () => db.exec("RESET ROLE; SELECT set_config('request.jwt.claim.sub','',false)");
const run = (sql, args = []) => scalar(db, 'SELECT ' + sql + ' AS value', args);
const rpc = (name, data) => run('public.' + name + '($1::jsonb)', [JSON.stringify(data)]);
const context = id => run('public.rpc_linked_return_context($1)', [id]);
const submit = data => rpc('rpc_submit_linked_return', data);
const cancel = id => run("public.rpc_cancel_sales_return($1, 'Hủy phiếu thử nghiệm')", [id]);
const sell = async (...items) => (await rpc('rpc_confirm_order', {
  idempotencyKey: randomUUID(), customerId: 'retention-customer', pricelistId: 'retention-prices', items
})).order;
const line = (quantity, colorCode, southBase, variantId = 'paint') => ({
  variantId, quantity, colorCode, southBase, discountType: 'percent', discountValue: 0
});
const returned = (item, quantity, deductionPercent = 0) => ({ saleItemId: item.id, quantity, deductionPercent });
const request = (sale, expectedTotal, ...items) => ({
  orderId: sale.id, revision: sale.revision, expectedTotal, idempotencyKey: randomUUID(),
  reason: 'Khách trả lại hàng chưa sử dụng', items
});
const factors = { P: 18.5, T: 18, D: 16.5, A: 15.25, CAN: 4.2, BAG: 10 };
const packCode = base => ({ CAN: 'SIKA-01 A+B L', BAG: 'SIKA-01 A+B B' }[base] || 'NT-B2 T (' + base + ')');

// Inspect committed movements independently of the preview and the RPC response.
async function snapshot(id) {
  await owner();
  const data = await run(`jsonb_build_object(
    'debt', (SELECT debt FROM public.customers WHERE id='retention-customer'),
    'stock', (SELECT jsonb_object_agg(code,quantity) FROM public.south_inventory_products),
    'docs', (SELECT count(*) FROM public.south_inventory_documents WHERE order_id=$1),
    'receipts', (SELECT count(*) FROM public.sales_returns WHERE sale_id=$1),
    'ledger', (SELECT coalesce(jsonb_agg(debt_change ORDER BY transaction_date),'[]')
      FROM public.customer_debt_transactions WHERE order_id=$1 AND sales_return_id IS NOT NULL),
    'cash', (SELECT count(*) FROM public.cashbook_transactions WHERE order_id=$1 AND sales_return_id IS NOT NULL)
  )`, [id]);
  await asActor(db, accountingId);
  return data;
}

before(async () => {
  db = await buildRetentionDatabase({ maxVersion: 148 });
  await db.exec(`INSERT INTO public.brands(name,id,company_id) VALUES ('NANO10 MN','mn-brand','ABS_NORTH');
    INSERT INTO public.products(id,code,variant_code,name,brand,brand_id,packaging_name,package_type,is_active,
      is_legacy,package_weight,weight_or_volume,unit_name,package_weight_unit,display_specification)
    SELECT id,code,code,'Test '||id,'NANO10 MN','mn-brand','Thùng','Thùng',true,false,w,w,'kg','kg','Thùng '||w||' kg'
    FROM (VALUES ('paint','NT-B2-THUNG',19), ('kit','SIKA-01 A+B-BO',15)) p(id,code,w);
    INSERT INTO public.price_list_items(id,price_list_id,product_id,variant_id,price)
    SELECT 'mn-price-'||id,'retention-prices',id,id,100000 FROM public.products WHERE brand_id='mn-brand';`);
  await asActor(db);
  historicalId = (await sell(line(3, '1288D'))).id;
  await owner();
  const opening = {
    kind: 'opening', source: 'excel', requestKey: randomUUID(),
    items: Object.entries(factors).map(([code, factor]) => ({
      code, name: code, unit: 'kg', quantity: 100, expectedQuantity: null,
      variants: [{ code: packCode(code), name: 'Test ' + code, unit: 'Thùng', factor }]
    }))
  };
  await run("private.south_inventory_post_core($1::jsonb,$2::uuid,'Opening')", [JSON.stringify(opening), adminId]);
  for (const file of ['0149_south_inventory_orders', '0150_linked_order_returns']) {
    await db.exec(await readFile(new URL('../migrations/' + file + '.sql', import.meta.url), 'utf8'));
  }
});
after(async () => db?.close());

test('a pre-cutover invoice receives only the returned packs, with no retroactive issue', async () => {
  const before = await snapshot(historicalId);
  assert.equal(before.docs, 0);
  const initial = await context(historicalId);
  assert.equal(initial.southLinked, false);
  assert.equal(initial.items[0].packs[0].groupCode, 'D');
  const response = await submit(request(initial, 120000, returned(initial.items[0], 1)));
  assert.deepEqual(await snapshot(historicalId), {
    ...before, debt: before.debt - 120000, stock: { ...before.stock, D: 116.5 },
    docs: 1, receipts: 1, ledger: [-120000]
  });
  await cancel(response.return.id);
  assert.deepEqual(await snapshot(historicalId), {
    ...before, docs: 2, receipts: 1, ledger: [-120000, 120000]
  });
});

test('accounting credits selected lines once, restores the actual T/D/A packs, and reverses the same return once', async () => {
  await asActor(db, saleId);
  const order = await sell(line(3, '1100T'), line(3, '1212D'), line(3, '1212D', 'A'));
  await assert.rejects(context(order.id), { code: '42501' });
  const before = await snapshot(order.id);
  const initial = await context(order.id);
  assert.equal(initial.southLinked, true);
  assert.equal(initial.debt, before.debt);
  assert.equal(initial.customerId, 'retention-customer');
  assert.ok(initial.revision);
  assert.deepEqual(initial.returns, []);
  const items = order.items.map(line => initial.items.find(i => i.id === line.id));
  for (const [index, base] of ['T','D','A'].entries()) {
    const item = items[index];
    assert.equal(item.brand, 'NANO10 MN');
    // Price follows the colour surcharge even when the warehouse base is overridden.
    assert.equal(item.unitPrice, [115000,120000,120000][index]);
    assert.equal(item.specification, 'Thùng 19 kg');
    assert.equal(item.returnedQuantity, 0);
    assert.equal(item.packs.length, 1);
    assert.equal(item.packs[0].groupCode, base);
    assert.equal(item.packs[0].code, packCode(base));
    assert.equal(item.packs[0].factor, factors[base]);
  }
  const data = request(initial, 445000, returned(items[0], 1), returned(items[1], 2), returned(items[2], 1, 25));
  await asActor(db, saleId);
  await assert.rejects(submit(data), { code: '42501' });
  await asActor(db, accountingId);
  await assert.rejects(submit({ ...data, expectedTotal: 400000 }));
  await assert.rejects(submit(request(initial, 400000, returned(items[0], 4))));
  await assert.rejects(submit(request(initial, 200000, returned(items[0], 1), returned(items[0], 1))));
  assert.deepEqual(await snapshot(order.id), before);

  const response = await submit(data);
  assert.equal(response.return.sealConfirmed, true);
  assert.equal(response.return.sourceKind, 'order');
  assert.equal(response.debt_reduction, 445000);
  assert.equal(response.cash_refund, 0);
  const retry = await submit(data);
  assert.equal(retry.already_recorded, true);
  assert.equal(retry.return.id, response.return.id);
  await assert.rejects(submit({ ...data, reason: 'Thay nội dung' }));
  await assert.rejects(submit(request(initial, 100000, returned(items[0], 1))));
  const current = await context(order.id);
  assert.notEqual(current.revision, initial.revision);
  assert.equal(current.status, 'partially_returned');
  assert.equal(current.returnedAmount, 445000);
  assert.equal(current.returns.length, 1);
  assert.equal(current.returns[0].id, response.return.id);
  assert.deepEqual(items.map(item => current.items.find(i => i.id === item.id).returnedQuantity), [1,2,1]);
  await assert.rejects(submit(request(current, 200000, returned(items[1], 2))));
  assert.deepEqual(await snapshot(order.id), {
    ...before, debt: before.debt - 445000, docs: 2, receipts: 1, ledger: [-445000], cash: 0,
    stock: { ...before.stock, T: before.stock.T + 18, D: before.stock.D + 33, A: before.stock.A + 15.25 }
  });
  await cancel(response.return.id);
  assert.equal((await cancel(response.return.id)).already_cancelled, true);
  assert.deepEqual(await snapshot(order.id), {
    ...before, docs: 3, receipts: 1, ledger: [-445000, 445000]
  });
  const restored = await context(order.id);
  assert.equal(restored.status, 'settled');
  assert.equal(restored.returnedAmount, 0);
  assert.ok(restored.items.every(item => item.returnedQuantity === 0));
});

test('a kit restores both packs, permits customer credit and cancels only the selected receipt', async () => {
  await asActor(db);
  const order = await sell(line(2, '', undefined, 'kit'));
  await run("public.rpc_adjust_customer_debt('retention-customer',0,'Test retained credit')");
  const before = await snapshot(order.id);
  const sale = await context(order.id);
  assert.equal(sale.debt, 0);
  assert.equal(sale.items[0].packs.length, 2);
  const first = await submit(request(sale, 100000, returned(sale.items[0], 1)));
  const partial = await context(order.id);
  const second = await submit(request(partial, 90000, returned(partial.items[0], 1, 10)));
  assert.equal((await context(order.id)).status, 'returned');
  assert.deepEqual(await snapshot(order.id), {
    ...before, debt: -190000, docs: 3, receipts: 2, ledger: [-100000, -90000], cash: 0,
    stock: { ...before.stock, CAN: 100, BAG: 100 }
  });
  await cancel(first.return.id);
  assert.equal((await context(order.id)).status, 'partially_returned');
  assert.deepEqual(await snapshot(order.id), {
    ...before, debt: -90000, docs: 4, receipts: 2, ledger: [-100000, -90000, 100000], cash: 0,
    stock: { ...before.stock, CAN: 95.8, BAG: 90 }
  });
  await cancel(second.return.id);
  assert.deepEqual(await snapshot(order.id), {
    ...before, docs: 5, receipts: 2, ledger: [-100000, -90000, 100000, 90000]
  });
});

test('mixed invoices restore only the selected southern stock and reject a stale debt preview', async () => {
  await asActor(db);
  const order = await sell(line(2,''), line(1,'',undefined,'retention-sku'));
  const stale = await context(order.id);
  await run("public.rpc_adjust_customer_debt('retention-customer',750000,'Synthetic change since preview')");
  const before = await snapshot(order.id);
  await assert.rejects(submit(request(stale,100000,returned(stale.items[0],1))), /đã thay đổi/);
  assert.deepEqual(await snapshot(order.id),before);
  const sale = await context(order.id);
  assert.equal(sale.items[0].packs[0].groupCode,'P');
  assert.deepEqual(sale.items[1].packs,[]);
  const receipt = await submit(request(sale,100100,returned(sale.items[0],1),returned(sale.items[1],1)));
  assert.deepEqual(await snapshot(order.id), {
    ...before,debt:649900,docs:2,receipts:1,ledger:[-100100],stock:{ ...before.stock,P:before.stock.P+18.5 }
  });
  await cancel(receipt.return_id);
  assert.deepEqual(await snapshot(order.id), {
    ...before,docs:3,receipts:1,ledger:[-100100,100100]
  });
});

test('guest invoices permit stock-only returns and cannot create an unaudited refund', async () => {
  await asActor(db);
  const {order} = await rpc('rpc_confirm_order', {
    idempotencyKey:randomUUID(), customerName:'Synthetic guest', pricelistId:'retention-prices', items:[line(2,'')]
  });
  const before=await snapshot(order.id);
  const sale=await context(order.id);
  assert.equal(sale.customerId,null);
  await assert.rejects(submit(request(sale,100000,returned(sale.items[0],1))), /Guest order/);
  const receipt=await submit(request(sale,0,returned(sale.items[0],1,100)));
  assert.deepEqual(await snapshot(order.id), {
    ...before,docs:2,receipts:1,stock:{...before.stock,P:before.stock.P+18.5}
  });
  await cancel(receipt.return_id);
  assert.deepEqual(await snapshot(order.id),{...before,docs:3,receipts:1});
});
