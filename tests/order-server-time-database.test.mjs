import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { buildRetentionDatabase, asActor, scalar, adminId, accountingId } from './helpers/retention-db.mjs';

let db;
before(async () => {
  db = await buildRetentionDatabase({ maxVersion: 142 });
  await db.exec(await readFile(new URL('../migrations/0145_order_server_time.sql', import.meta.url), 'utf8'));
});
after(async () => { await db?.close(); });

test('server clock is available to authenticated users and unavailable to anonymous callers', async () => {
  await asActor(db);
  const time = await scalar(db, 'SELECT public.rpc_order_server_time() AS value');
  assert.ok(Math.abs(new Date(time).getTime() - Date.now()) < 10000);
  await db.exec('RESET ROLE; SET ROLE anon');
  await assert.rejects(scalar(db, 'SELECT public.rpc_order_server_time() AS value'), /permission denied/);
  await db.exec('RESET ROLE');
});

test('automatic confirmation uses the precise database clock, stable retries and explicit historical dates', async () => {
  for (const actor of [adminId, accountingId]) {
    await asActor(db, actor);
    const command = { customerId: 'retention-customer', pricelistId: 'retention-prices', date: null,
      idempotencyKey: randomUUID(), items: [{ variantId: 'retention-sku', quantity: 1, discountType: 'percent', discountValue: 0 }] };
    const confirm = payload => scalar(db, 'SELECT public.rpc_confirm_order($1::jsonb) AS value', [JSON.stringify(payload)]);
    const result = await confirm(command);
    const retry = await confirm(command);
    assert.equal(retry.order.id, result.order.id);
    await db.exec('RESET ROLE');
    const timestamp = await scalar(db, 'SELECT order_date AS value FROM public.orders WHERE id=$1', [result.order.id]);
    assert.equal(await scalar(db, 'SELECT order_date = confirmed_at AND order_date = created_at AS value FROM public.orders WHERE id=$1', [result.order.id]), true);
    assert.ok(Math.abs(new Date(timestamp).getTime() - Date.now()) < 10000);
    await asActor(db, actor);
    const manualDate = await scalar(db, "SELECT date_trunc('minute',now()-interval '1 day') AS value");
    const manual = await confirm({ ...command, idempotencyKey: randomUUID(), date: manualDate });
    await db.exec('RESET ROLE');
    assert.equal(new Date(await scalar(db, 'SELECT order_date AS value FROM public.orders WHERE id=$1', [manual.order.id])).getTime(), new Date(manualDate).getTime());
  }
});
