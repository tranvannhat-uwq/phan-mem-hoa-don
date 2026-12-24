import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test, {before,after} from 'node:test';
import {asActor,buildRetentionDatabase,adminId,accountingId,saleId,scalar} from './helpers/retention-db.mjs';
import {southOrderBase, inferSouthBase} from '../js/domain/south-order-base.js';
import {normalizeOrderItemForEditing} from '../js/domain/order-edit.js';
import {southPreview} from '../js/domain/south-statement.js';

let db, oldId;
const owner=()=>db.exec("RESET ROLE; SELECT set_config('request.jwt.claim.sub','',false)");
const run=(sql,args=[])=>scalar(db,'select '+sql+' as value',args);
const rpc=(name,input)=>run('public.'+name+'($1::jsonb)',[JSON.stringify(input)]);
const invoice=(...items)=>({customerId:'retention-customer',pricelistId:'retention-prices',idempotencyKey:randomUUID(),items});
const line=(qty,colour='',base,sku='paint')=>({variantId:sku,quantity:qty,discountType:'percent',discountValue:0,colorCode:colour,southBase:base});
const confirm=cmd=>rpc('rpc_confirm_order',cmd);
const amend=(id,...items)=>run("public.rpc_amend_order($1,$2::jsonb,'Synthetic quantity change')",[id,JSON.stringify(invoice(...items))]);
const cancel=id=>run("public.rpc_cancel_order($1,'Synthetic order cancellation')",[id]);
const report=async(mode='stock',search='')=>{
  await asActor(db,accountingId);
  return rpc('rpc_south_inventory_window',{mode,search,limit:200});
};
const balances=async()=>Object.fromEntries((await report()).rows.map(r=>[r.code,r.quantity]));
const pack=(code,factor)=>({code,factor,name:'Synthetic '+code,unit:'Thùng'});
const item=(code,qty,...variants)=>({code,quantity:qty,name:code,unit:'kg',variants,expectedQuantity:null});
const start={P:40,T:10,D:12,A:30,CAN:12,BAG:30};

before(async()=>{
  db=await buildRetentionDatabase({maxVersion:147});
  await db.exec(`INSERT INTO public.brands(name,id,company_id) VALUES ('NANO10 MN','mn-brand','ABS_NORTH');
    INSERT INTO public.products(id,code,variant_code,name,brand,brand_id,packaging_name,package_type,is_active,is_legacy,package_weight,weight_or_volume,unit_name,package_weight_unit,display_specification)
    SELECT id,code,code,'Synthetic '||id,'NANO10 MN','mn-brand','Thùng','Thùng',true,false,w,w,'kg','kg','Thùng '||w||' kg'
    FROM (VALUES ('paint','NT-B2-THUNG',19),('set','SIKA-01 A+B-BO',15),('gift','VỎ HỘP-UV-11',1),('missing','NX-B2-HOP',1.2)) p(id,code,w);
    INSERT INTO public.price_list_items(id,price_list_id,product_id,variant_id,price)
    SELECT 'mn-price-'||id,'retention-prices',id,id,100000 FROM public.products WHERE brand_id='mn-brand';`);
  await asActor(db);
  oldId=(await confirm(invoice(line(2)))).order.id;
  await owner();
  const opening={kind:'opening',source:'excel',requestKey:randomUUID(),items:[
    ...['P','T','D','A'].map(b=>item(b,start[b],pack('NT-B2 T ('+b+')',18))),
    item('CAN',12,pack('SIKA-01 A+B L',4.2)),item('BAG',30,pack('SIKA-01 A+B B',10))
  ]};
  await run("private.south_inventory_post_core($1::jsonb,$2::uuid,'Synthetic opening')",[JSON.stringify(opening),adminId]);
  for(const name of ['0148_nano10_south_routing','0149_south_inventory_orders']){
    await db.exec(await readFile(new URL('../migrations/'+name+'.sql',import.meta.url),'utf8'));
  }
});
after(async()=>db?.close());

test('cutover ignores prior confirmed orders and drafts, including historical cancellations',async()=>{
  assert.deepEqual(await balances(),start);
  await asActor(db);
  await amend(oldId,line(4));
  await cancel(oldId);
  await owner();
  await db.exec("insert into orders(id,customer_name,status) values('mn-draft','Synthetic','draft')");
  assert.deepEqual(await balances(),start);
  assert.equal((await report('history')).total,6);
  await owner();
  assert.ok(await run('(select expected_trigger_hash=public.p107_trigger_fingerprint() from retention_control where id)'));
});

test('automatic checkout, retries, explicit base, edits and cancellation never change invoiced weight',async()=>{
  await asActor(db,saleId);
  const cmd=invoice(line(2,'1255D','A'),line(1,'TRẮNG SỨ'));
  const {order}=await confirm(cmd);
  assert.equal((await confirm(cmd)).order.id,order.id);
  await assert.rejects(confirm({...cmd,items:[line(2,'1255D','T'),line(1,'TRẮNG SỨ')]}));
  assert.equal(order.items[0].southBase,'A');
  assert.equal(Number(order.items[0].weightOrVolume),19);
  assert.equal(order.items[0].specificationSnapshot,'Thùng 19 kg');
  await assert.rejects(rpc('rpc_south_inventory_window',{}));
  assert.deepEqual(await balances(),{...start,P:22,A:-6});
  assert.equal((await report('history',order.id)).total,2);
  await owner();
  assert.equal(await run('(select count(*)::int from order_items where order_id=$1 and weight_or_volume_snapshot like \'19%kg\')',[order.id]),2);
  await asActor(db);
  await amend(order.id,line(1,'1222T'),line(1,'1234D'));
  assert.deepEqual(await balances(),{...start,T:-8,D:-6});
  assert.equal((await report()).summary.negativeGroups,2);
  await asActor(db);
  await cancel(order.id);
  assert.deepEqual(await balances(),start);
});

test('kit consumes can and bag, partial linked return and its reversal reconcile both',async()=>{
  await asActor(db);
  const {order}=await confirm(invoice(line(2,'',undefined,'set'),line(1,'',undefined,'gift')));
  assert.deepEqual(await balances(),{...start,CAN:3.6,BAG:10});
  await asActor(db);
  const data={orderId:order.id,idempotencyKey:randomUUID(),reason:'Synthetic return',paymentMethod:'cash',
    items:[{saleItemId:order.items[0].id,quantity:1,deductionPercent:0}]};
  await rpc('rpc_record_sales_return',data);
  assert.deepEqual(await balances(),{...start,CAN:7.8,BAG:20});
  await owner();
  const rid=await run('(select id from sales_returns where order_id=$1)',[order.id]);
  await asActor(db);
  await run("public.rpc_cancel_sales_return($1,'Cancel synthetic return')",[rid]);
  assert.deepEqual(await balances(),{...start,CAN:3.6,BAG:10});
  await asActor(db);
  await cancel(order.id);
  assert.deepEqual(await balances(),start);
});

test('sales can overdraw while normal receipts can refill in parts and manual issues cannot overdraw',async()=>{
  await asActor(db);
  const {order}=await confirm(invoice(line(4)));
  assert.equal((await balances()).P,-32);
  const doc={kind:'issue',source:'manual',requestKey:randomUUID(),items:[{code:'P',name:'P',unit:'kg',quantity:2,expectedQuantity:-32}]};
  await assert.rejects(rpc('rpc_south_inventory_post',{...doc,source:'order',orderId:order.id}),{code:'42501'});
  await assert.rejects(rpc('rpc_south_inventory_post',doc),/không đủ tồn/);
  const preview=southPreview([{code:'P',quantity:2}],[{code:'P',name:'P',groupCode:'P',groupName:'P',unit:'kg',factor:1,quantity:-32}],'receipt');
  assert.equal(preview[0].after,-30);
  await rpc('rpc_south_inventory_post',{...doc,kind:'receipt'});
  assert.equal((await balances()).P,-30);
  await asActor(db);
  await cancel(order.id);
  assert.equal((await balances()).P,42);
  await rpc('rpc_south_inventory_post',{...doc,requestKey:randomUUID(),items:[{...doc.items[0],expectedQuantity:42}]});
  assert.deepEqual(await balances(),start);
});

test('a missing factor rolls back the order, never silently substitutes invoice weight',async()=>{
  await asActor(db);
  const cmd=invoice(line(1,'',undefined,'missing'));
  await assert.rejects(confirm(cmd),/Kho Miền Nam.*NX-B2 H/);
  await owner();
  assert.equal(await run('(select count(*)::int from orders where idempotency_key=$1)',[cmd.idempotencyKey]),0);
  assert.deepEqual(await balances(),start);
});

test('north all-SKU mode handles mixed brand lines without ever issuing the southern product',async()=>{
  await owner();
  await db.exec("insert into inventory_balances(product_id,quantity) values ('retention-sku',30),('paint',10); update inventory_control set sync_mode='all',sync_enabled=true,activated_at=now() where id");
  await asActor(db);
  await assert.rejects(run("public.rpc_inventory_count_context('paint')"),/Kho Miền Nam/);
  const {order}=await confirm(invoice(line(1),line(2,'',undefined,'retention-sku')));
  assert.equal((await balances()).P,22);
  await owner();
  const northern=()=>run("(select jsonb_object_agg(product_id,quantity) from inventory_balances)");
  assert.deepEqual(await northern(),{'retention-sku':28,paint:10});
  await asActor(db);
  await cancel(order.id);
  await owner();
  assert.deepEqual(await northern(),{'retention-sku':30,paint:10});
  await db.exec("update inventory_control set sync_enabled=false where id");
  await asActor(db);
  const paused=await confirm(invoice(line(1,'1255T')));
  assert.equal((await balances()).T,-8);
  await owner();
  assert.equal(await run('(select count(*)::int from inventory_pending_orders)'),0);
  await asActor(db);
  await cancel(paused.order.id);
  assert.deepEqual(await balances(),start);
});

test('UI and database agree on P/T/D/A, white, blank, custom base and shared variants',async()=>{
  await owner();
  for(const [color,base] of [['','P'],['Trắng sứ','P'],['1100','P'],['TRẮNG ĐỤC','P'],['3334d','D'],['12T','T'],['4433A','A'],['T,','T'],['3533P (MÀU THIẾU)','P']]){
    assert.equal(inferSouthBase(color),base);
    assert.deepEqual(await run("private.south_order_packs('NT-B2-THUNG',$1,null)",[color]),['NT-B2 T ('+base+')']);
  }
  assert.deepEqual(await run("private.south_order_packs('NX-KT2-LONĐEN','ĐEN',null)"),['NX-KT2 L (P)']);
  assert.deepEqual(await run("private.south_order_packs('NT-Đ2-LON','',null)"),['NT-Đ2 L']);
  const item={variantCode:'NT-B2-THUNG',brand:'NANO10 MN',colorCode:'1234D',southBase:'A'};
  assert.equal(southOrderBase(item),'A');
  assert.equal(southOrderBase(normalizeOrderItemForEditing(item)),'A');
  assert.equal(southOrderBase({...item,brand:'NANO10 MB'}),'');
  assert.equal(southOrderBase({...item,variantCode:'NT-Đ2-LON'}),'');
});
