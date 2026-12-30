import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { buildRetentionDatabase, asActor, scalar, saleId } from './helpers/retention-db.mjs';
import { southPreview } from '../js/domain/south-statement.js';
import { checkOrderBrands } from '../js/domain/order-brand.js';
import { normalizeOrderItemForEditing } from '../js/domain/order-edit.js';

test('tint allows companion sales and preserves litres independently of kg',()=>{
  const tint={code:'1300-0101 KX',brand:'Tinh màu',name:'Trắng',unit:'lít',quantity:1.25};
  assert.equal(checkOrderBrands([tint],'NANO10 MN'),null);
  assert.equal(normalizeOrderItemForEditing({...tint,tintWarehouse:'TN'}).tintWarehouse,'TN');
  const catalog=[{...tint,groupCode:tint.code,groupName:tint.name,quantity:0,ready:false}];
  assert.throws(()=>southPreview([tint],catalog,'receipt'),/kiểm kê/);
  const [first]=southPreview([tint],catalog,'count');
  assert.equal(first.unit,'lít');
  assert.equal(first.after,1.25);
});

test('shared tint cutover, explicit routing, prices, edits, returns and reversals',async t=>{
  const db=await buildRetentionDatabase({maxVersion:169});
  t.after(()=>db.close());
  await db.exec(`
    INSERT INTO public.pricelists(id,name,type,price_list_type,is_active,is_available_for_sales)
      VALUES ('common','Bảng giá chung','general','general',true,true);
    INSERT INTO public.brands(name,id,company_id)
      SELECT CASE WHEN i=1 THEN 'NANO10 MB' ELSE 'paint-'||i END,'brand-'||i,'ABS_NORTH' FROM generate_series(1,6) i;
    INSERT INTO public.products(id,code,variant_code,name,brand,brand_id,package_type,is_active,is_legacy)
      SELECT b.id||'-'||i,'1300-'||i||' X','1300-'||i||' X','Màu '||i,b.name,b.id,'Lít',true,false
      FROM public.brands b CROSS JOIN generate_series(1001,1014) i WHERE b.id LIKE 'brand-%';
    INSERT INTO public.price_list_items(id,price_list_id,product_id,variant_id,price)
      SELECT 'common-'||id,'common',id,id,10000 FROM public.products WHERE code LIKE '1300-%';
    UPDATE customers SET assigned_brand='RETENTION' WHERE id='retention-customer';`);
  // The Windows SQL editor can submit CRLF even for an LF checkout.
  const migration=await readFile(new URL('../migrations/0170_shared_tint_catalog.sql',import.meta.url),'utf8');
  await db.exec(migration.replace(/\r?\n/g,'\r\n'));
  const run=(s,args=[])=>scalar(db,'select '+s+' as value',args);
  const rpc=(name,data)=>run('public.'+name+'($1::jsonb)',[JSON.stringify(data)]);
  const invoice=(...items)=>({customerId:'retention-customer',pricelistId:'retention-prices',idempotencyKey:randomUUID(),items});
  const tint=(tintWarehouse,quantity=2,variantId='tint-1001')=>({variantId,quantity,tintWarehouse});
  const sell=(...items)=>rpc('rpc_confirm_order',invoice(...items));
  const amend=(id,...items)=>run("public.rpc_amend_order($1,$2::jsonb,'Synthetic quantity change')",[id,JSON.stringify(invoice(...items))]);
  const cancel=id=>run("public.rpc_cancel_order($1,'Synthetic order cancellation')",[id]);
  const stock=()=>rpc('rpc_south_inventory_window',{mode:'stock',limit:200});
  const litres=async()=> (await stock()).summary.totalLitres;
  assert.equal(await run("(select count(*) from products where is_active and brand='Tinh màu')"),14);
  assert.equal(await run("(select count(*) from products where is_legacy and not is_active and code like '1300-%')"),84);
  await asActor(db);
  const suggestions=await rpc('rpc_purchase_catalog',{query:'1300'});
  assert.equal(suggestions.rows.length,14);
  const scoped=await run("public.rpc_egress_search_invoice_products('1300',40,null,null,'RETENTION')");
  assert.equal(scoped.data.length,14);
  await asActor(db,saleId);
  const draft=items=>db.query(`insert into draft_orders(id,customer_id,customer_name,created_by,pricelist_id,items,status)
      values ('tint-draft','retention-customer','Test',$1,'retention-prices',$2::jsonb,'draft')`,
      [saleId,JSON.stringify(items)]);
  await assert.rejects(draft([tint()]),/chọn kho/);
  await draft([tint('TN')]);
  await asActor(db);
  await assert.rejects(sell(tint()),/chọn kho/);
  const retail=await rpc('rpc_confirm_order',{...invoice({...tint('TN'),price:1}),pricelistId:'retail',manualPriceConfirmed:true});
  assert.equal(retail.order.items[0].unitPrice,10000);
  await cancel(retail.order.id);
  await assert.rejects(sell({...tint('TN'),discountValue:5}),/chiết khấu/);
  const {order:early}=await sell(tint('MN'));
  assert.equal(early.items[0].priceListId,'common');
  assert.equal(early.items[0].tintWarehouse,'MN');
  assert.equal((await stock()).summary.unopened,14);
  const tn=async()=>Number((await run("public.rpc_inventory_count_context('tint-1001')")).quantity);
  const c=await run("public.rpc_inventory_count_context('tint-1001')");
  await rpc('rpc_inventory_count_product',{kind:'count',requestKey:randomUUID(),note:'Synthetic count',
    countToken:c.token,activateProduct:true,items:[{productId:'tint-1001',quantity:30,expectedQuantity:Number(c.quantity),minimumQuantity:0}]});
  const post=kind=>rpc('rpc_south_inventory_post',{kind,source:'manual',requestKey:randomUUID(),
    items:[{code:'1300-1001 X',name:'Màu 1001',unit:'lít',quantity:20,expectedQuantity:0}]});
  await assert.rejects(post('receipt'),/Kiểm kê/);
  await post('count');
  await amend(early.id,tint('MN',4));
  await cancel(early.id);
  assert.equal(await litres(),20);
  await asActor(db,saleId);
  const {order}=await sell(tint('MN',1.25),tint('MN',3,'tint-1002'));
  await asActor(db);
  assert.equal(await litres(),18.75);
  assert.equal(await tn(),30);
  await amend(order.id,tint('TN',4));
  assert.equal(await tn(),26);
  assert.equal(await litres(),20);
  await amend(order.id,tint('MN',3));
  assert.equal(await litres(),17);
  assert.equal(await tn(),30);
  const context=await run('public.rpc_linked_return_context($1)',[order.id]);
  assert.equal(context.items[0].tintTracked,true);
  const data={orderId:order.id,idempotencyKey:randomUUID(),reason:'Synthetic return',paymentMethod:'cash',
    items:[{saleItemId:context.items[0].id,quantity:1,deductionPercent:0}]};
  const result=await rpc('rpc_submit_linked_return',{...data,expectedTotal:10000,revision:context.revision});
  assert.equal(result.debt_reduction,10000);
  assert.equal(await litres(),18);
  await db.exec('RESET ROLE');
  const rid=await run('(select id from sales_returns where order_id=$1)',[order.id]);
  await asActor(db);
  await run("public.rpc_cancel_sales_return($1,'Cancel synthetic return')",[rid]);
  assert.equal(await litres(),17);
  await cancel(order.id);
  assert.equal(await litres(),20);
  assert.equal((await stock()).summary.totalKg,0);
  assert.equal(await tn(),30);
  const mixed=await sell(tint('TN',2),tint('MN',3),{variantId:'retention-sku',quantity:1});
  assert.equal(await litres(),17);
  assert.equal(await tn(),28);
  await cancel(mixed.order.id);
  assert.equal(await litres(),20);
  assert.equal(await tn(),30);
});
