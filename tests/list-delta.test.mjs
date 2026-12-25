import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { readFile } from 'node:fs/promises';
import { buildRetentionDatabase, asActor, scalar, adminId, saleId, accountingId } from './helpers/retention-db.mjs';
import { createListReader, decodeListDelta } from '../js/services/list-delta.js';

const run=(db,kind,{p_known=[],p_start=null,p_end=null,p_search=null,p_ids=[],p_limit=500}={})=>
  scalar(db,'SELECT public.rpc_list_delta($1,$2,$3,$4,$5,$6,$7) AS value',
    [kind,p_known,p_start,p_end,p_search,p_ids,p_limit]);
const fail=()=>assert.fail('unexpected fallback');
const size=x=>gzipSync(JSON.stringify(x)).length;
test('list validation checks permissions, complete membership, updates and overlapping history searches',async()=>{
  const db=await buildRetentionDatabase();
  try {
    const service=await readFile(new URL('../js/services/supabase.js',import.meta.url),'utf8');
    const cols=service.split('const CUSTOMER_LIST_COLUMNS = [')[1].split('].join')[0].replaceAll("'","");
    await db.exec(`INSERT INTO public.customers(id,code,name,managed_by,status) VALUES
      ('unrelated','SECOND','Private','other','active');
      INSERT INTO public.products(id,code,variant_code,name,brand,brand_id,packaging_name,package_type,is_active,is_legacy)
        SELECT 'p'||i,'X-'||i,'V-'||i,'Sơn màu '||i,'RETENTION','retention-brand','Thùng','Thùng',true,false
        FROM generate_series(1,1080) i;`);
    await db.exec(`SET session_replication_role=replica;
      INSERT INTO public.orders(id,customer_id,customer_name,created_at,order_date,items,total_payable,status)
        SELECT 'HD-'||i,'retention-customer','Đại lý '||i,'2026-12-23 03:00+00',
         CASE WHEN i=1 THEN NULL ELSE '2026-12-23 03:00+00'::timestamptz END,
         jsonb_build_array(jsonb_build_object('productId','p'||i,'qty',i,'notes',repeat('màu',10))),i*1000,'settled'
        FROM generate_series(1,315) i;
      SET session_replication_role=origin;`);
    await asActor(db);
    const reader=createListReader();
    let last;
    const call=async(kind,args={})=>reader({rpc:async(name,params)=>{
      assert.equal(name,'rpc_list_delta');
      last=await run(db,kind,params);return {data:last};
    }},kind,args,fail,()=>true);
    for(const kind of ['products','customers','orders','draft_orders','sales_returns','sales_return_items']){
      const order=kind==='products'?'code,id':kind==='orders'?'order_date desc,created_at desc,id':'id';
      const old=await scalar(db,`select coalesce(jsonb_agg(to_jsonb(t)),'[]') as value from
        (select ${kind==='customers'?cols:'*'} from public.${kind} order by ${order}) t`);
      const fresh=await call(kind);
      assert.deepEqual(fresh,old);
      const cold=size(last);
      if(fresh.length)fresh[0].name='local edit';
      if(kind==='orders')fresh[0].items[0].qty=0;
      assert.deepEqual(await call(kind),old);
      assert.ok(last.rows.every(Number.isInteger));
      if(old.length>100){
        console.log(kind,old.length,'gzip bytes',size(old),'cold',cold,'warm',size(last));
        assert.ok(size(last)<size(old)/3);
      }
    }
    await db.exec('RESET ROLE');
    await db.exec("UPDATE products SET name='New' WHERE id='p12';DELETE FROM products WHERE id='p13'");
    await asActor(db,accountingId);
    const next=await call('products');
    assert.equal(next.length,1080);
    assert.equal(next.find(x=>x.id==='p12').name,'New');
    assert.equal(last.rows.filter(r=>typeof r==='string').length,1);
    assert.ok(!next.some(x=>x.id==='p13'));
    const start='2026-12-23T03:00:00Z';
    assert.equal((await call('orders',{p_end:start})).length,0);
    assert.equal((await call('orders',{p_start:start})).length,315);
    const after='2026-12-23T03:00:01Z';
    assert.equal((await call('orders',{p_start:after})).length,0);
    assert.equal((await call('orders',{p_search:'HD-',p_start:start,p_end:after})).length,315);
    assert.equal((await call('orders',{p_search:'HD-',p_end:start})).length,0);
    assert.equal((await call('orders',{p_search:'HD-',p_start:after})).length,0);
    assert.equal((await call('orders',{p_search:'HD-1',p_ids:['retention-customer']})).length,315);
    assert.equal((await call('orders',{p_search:'đại lý 12',p_limit:3})).length,3);
    assert.deepEqual((await call('orders',{p_search:'HD-202'})).map(r=>r.id),['HD-202']);
    await asActor(db,saleId);
    assert.deepEqual((await call('customers')).map(r=>r.id),['retention-customer']);
    assert.equal((await call('orders')).length,315);
    await db.exec("RESET ROLE; UPDATE customers SET managed_by='other' WHERE id='retention-customer'");
    await asActor(db,saleId);
    assert.equal((await call('customers')).length,0);
    assert.equal((await call('orders')).length,0);
    await assert.rejects(run(db,'profiles'),{code:'22023'});
    await assert.rejects(run(db,'orders',{p_limit:501}),{code:'22023'});
    await db.exec('RESET ROLE;SET ROLE anon');
    await assert.rejects(run(db,'customers'),{code:'42501'});
  } finally {await db.close();}
});
test('incomplete results fail, permissions and connection failures do not fall back to old data',async()=>{
  const base={version:1,count:1,cols:'["id"]',rows:[1]};
  for(const bad of [null,base,{...base,count:0},{...base,rows:[0]},{...base,rows:[['fake',['u']]]}])
    await assert.rejects(decodeListDelta(bad,[]));
  for(const code of ['42501','08006']) await assert.rejects(createListReader()({rpc:async()=>({error:{code}})},'orders',{},fail,()=>true),{code});
  for(const result of [{data:{paged:true}},{error:{code:'PGRST202'}}])
    assert.deepEqual(await createListReader()({rpc:async()=>result},'orders',{},()=>['legacy'],()=>true),['legacy']);
  let live=true;
  await assert.rejects(createListReader()({rpc:async()=>{live=false;return {data:{paged:true}}}},'customers',{},fail,()=>live));
});
