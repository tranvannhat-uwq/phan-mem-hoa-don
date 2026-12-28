import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {asActor,buildRetentionDatabase,scalar} from './helpers/retention-db.mjs';

test('rank all in-scope codes after linked and independent returns, before the RPC limit', async t => {
  const db = await buildRetentionDatabase();
  t.after(() => db.close());
  await db.exec(`
    INSERT INTO products(id,code,variant_code,name,brand,brand_id,packaging_name,package_type,is_active,is_legacy)
    SELECT 'sku-'||i,'CODE-'||i,'CODE-'||i,'Same name','RETENTION','retention-brand','Pail','Pail',true,false
    FROM generate_series(1,13) i;
    INSERT INTO price_list_items(id,price_list_id,product_id,variant_id,price)
    SELECT 'price-'||i,'retention-prices','sku-'||i,'sku-'||i,100 FROM generate_series(1,13) i;`);
  await asActor(db);
  const call = (name,args) => scalar(db,`SELECT public.${name}($1) AS value`,[JSON.stringify(args)]);
  const filters = {start:new Date(Date.now()-86400000).toISOString(),end:new Date(Date.now()+86400000).toISOString()};
  const dash = options => call('rpc_get_phase5_dashboard',{...filters,...options});
  const rows = Array.from({length:12},(_,i)=>({variantId:'sku-'+(i+1),quantity:20-i,discountType:'percent',discountValue:0}));
  const {order} = await call('rpc_confirm_order',{customerId:'retention-customer',pricelistId:'retention-prices',
    date:new Date().toISOString(),idempotencyKey:randomUUID(),items:rows});
  const original = await dash();
  assert.equal(original.top_skus.length,10);
  assert.equal(original.top_skus[0].quantity,20);
  await db.exec('reset role');
  const saleItemId = await scalar(db,"select id as value from order_items where order_id=$1 and variant_id='sku-1'",[order.id]);
  await asActor(db);
  await call('rpc_record_sales_return_credit',{orderId:order.id,idempotencyKey:randomUUID(),reason:'Linked return',
    items:[{saleItemId,quantity:20,deductionPercent:0}]});
  assert.equal((await dash()).top_skus[0].code,'CODE-2');
  assert.equal((await dash({sales_mode:'gross'})).top_skus[0].quantity,20);
  const items = [2,3,4,5,6,7,8,13].map(i=>({productId:'sku-'+i,quantity:i===8 ? 1 : 20,unitPrice:100,deductionPercent:0}));
  await call('rpc_record_independent_return',{customerId:'retention-customer',companyId:'ABS_NORTH',sealConfirmed:true,
    reason:'Independent return',idempotencyKey:randomUUID(),items});
  const net = await dash();
  assert.deepEqual(net.top_skus.map(s=>s.code),['CODE-8','CODE-9','CODE-10','CODE-11','CODE-12']);
  assert.deepEqual(net.top_skus.map(s=>s.quantity),[12,12,11,10,9]);
  assert.equal(net.top_skus[0].amount,1200);
  assert.equal(net.summary.net_sales,original.summary.net_sales-2000-14100);
  assert.deepEqual((await dash({sales_mode:'gross'})).top_skus,original.top_skus);
  assert.deepEqual((await dash({brand_id:'other'})).top_skus,[]);
  assert.deepEqual((await dash({customer_id:'other'})).top_skus,[]);
});
