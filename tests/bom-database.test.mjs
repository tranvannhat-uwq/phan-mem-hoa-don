import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';

let db, rawId, semiId, packId, semiVersion, skuVersion;
const admin='92000000-0000-4000-8000-000000000001';
const accounting='92000000-0000-4000-8000-000000000002';
const sale='92000000-0000-4000-8000-000000000003';
const read=name=>readFile(new URL(`../migrations/${name}`,import.meta.url),'utf8');
async function value(sql,args=[]){return (await db.query(sql,args)).rows[0]?.value;}
async function role(id,dbRole='authenticated'){
  await db.exec('RESET ROLE');
  await db.query("SELECT set_config('request.jwt.claim.sub',$1,false)",[id]);
  await db.exec(`SET ROLE ${dbRole}`);
}
async function rpc(name,input){return value(`SELECT public.${name}($1::jsonb) AS value`,[JSON.stringify(input)]);}
async function balance(table,column,id){await db.exec('RESET ROLE');return Number(await value(`SELECT quantity AS value FROM public.${table} WHERE ${column}=$1`,[id]));}

before(async()=>{
  db=new PGlite();
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    GRANT USAGE ON SCHEMA auth TO authenticated,anon;
    GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated,anon;`);
  await db.exec((await read('0001_core_schema_and_migration_registry.sql')).replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;',''));
  const auth=await read('0002_auth_profiles_and_rls.sql');
  await db.exec(auth.match(/CREATE TABLE IF NOT EXISTS public\.profiles[\s\S]*?\n\);/)[0]);
  await db.exec(auth.match(/CREATE OR REPLACE FUNCTION public\.require_authenticated_profile\(\)[\s\S]*?\$\$;/)[0]);
  await db.exec(`INSERT INTO public.profiles(id,auth_user_id,username,display_name,role) VALUES
    ('admin','${admin}','admin','Admin','admin'),
    ('accounting','${accounting}','accounting','Accounting','accounting'),
    ('sale','${sale}','sale','Sale','sale');
    INSERT INTO public.products(id,code,brand,name,package_type) VALUES('sku-a','A-LON','TEST','Sơn A','Lon');`);
  for(const name of ['0088_integrated_inventory_free_budget.sql','0089_inventory_sync_toggle.sql','0091_inventory_page_limit.sql','0092_bom_two_stage.sql','0093_bom_item_unit_edit.sql','0094_repair_bom_item_unit_edit.sql','0101_product_packaging_items.sql','0163_bom_accounting_edit.sql','0164_production_search.sql','0167_thai_nguyen_create_material.sql'])
    try{await db.exec(await read(name));}catch(error){throw new Error(`${name}: ${error.message}\n${error.where||''}`);}
});
after(async()=>{if(db)await db.close();});

test('BOM tables and RPCs enforce roles',async()=>{
  assert.equal(await value("SELECT to_regprocedure('public.rpc_bom_save_iteam(jsonb)') IS NULL AS value"),true);
  await role('', 'anon');
  await assert.rejects(value('SELECT public.rpc_bom_window() AS value'),/permission denied/);
  await assert.rejects(value('SELECT public.rpc_bom_add_product_packaging() AS value'),/permission denied/);
  await role(sale);
  await assert.rejects(value('SELECT public.rpc_bom_window() AS value'),/Chỉ Admin/);
  await assert.rejects(value('SELECT public.rpc_bom_add_product_packaging() AS value'),/Chỉ Admin/);
  await role(accounting);
  await assert.rejects(value('SELECT public.rpc_bom_add_product_packaging() AS value'),/Chỉ Admin/);
  await assert.rejects(rpc('rpc_bom_save_item',{code:'X',name:'X',kind:'packaging',baseUnit:'kg',purchaseUnit:'kg',purchaseToBase:1}),/Kế toán chỉ được thêm/);
  await assert.rejects(db.query('SELECT * FROM public.bom_items'),/permission denied/);
});

test('configure two stages, receive units and publish immutable versions',async()=>{
  await role(admin);
  rawId=(await rpc('rpc_bom_save_item',{code:'RAW',name:'Nguyên liệu',kind:'raw',baseUnit:'kg',purchaseUnit:'bao',purchaseToBase:25})).id;
  await rpc('rpc_bom_save_item',{id:rawId,code:'RAW',name:'Nguyên liệu',kind:'raw',baseUnit:'gam',purchaseUnit:'bao',purchaseToBase:25000,isActive:true});
  const convertedItem=await rpc('rpc_bom_window',{mode:'items',query:'RAW',limit:1});
  assert.equal(convertedItem.rows[0].base_unit,'gam');
  assert.equal(Number(convertedItem.rows[0].purchase_to_base),25000);
  await rpc('rpc_bom_save_item',{id:rawId,code:'RAW',name:'Nguyên liệu',kind:'raw',baseUnit:'kg',purchaseUnit:'bao',purchaseToBase:25,isActive:true});
  semiId=(await rpc('rpc_bom_save_item',{code:'SEMI',name:'Bán thành phẩm',kind:'semi',baseUnit:'kg',purchaseUnit:'kg',purchaseToBase:1})).id;
  packId=(await rpc('rpc_bom_save_item',{code:'PACK',name:'Bao bì',kind:'packaging',baseUnit:'cái',purchaseUnit:'thùng',purchaseToBase:100})).id;
  const first=await rpc('rpc_bom_save_draft',{outputKind:'semi',outputId:semiId,outputQuantity:10,lines:[{itemId:rawId,quantity:12}]});
  semiVersion=first.id;
  await value('SELECT public.rpc_bom_publish($1::uuid) AS value',[semiVersion]);
  await assert.rejects(value('SELECT public.rpc_bom_publish($1::uuid) AS value',[semiVersion]),/phiên bản nháp/);
  const second=await rpc('rpc_bom_save_draft',{outputKind:'sku',outputId:'sku-a',outputQuantity:5,lines:[{itemId:semiId,quantity:5},{itemId:packId,quantity:5}]});
  skuVersion=second.id;
  await value('SELECT public.rpc_bom_publish($1::uuid) AS value',[skuVersion]);
  const detail=await value('SELECT public.rpc_bom_window($1::jsonb) AS value',[JSON.stringify({mode:'detail',id:skuVersion})]);
  assert.equal(detail.rows[0].lines.length,2);
  await role(accounting);
  await rpc('rpc_bom_post_item',{requestKey:randomUUID(),kind:'receipt',itemId:rawId,quantity:2,unit:'purchase'});
  await rpc('rpc_bom_post_item',{requestKey:randomUUID(),kind:'receipt',itemId:packId,quantity:1,unit:'purchase'});
  assert.equal(await balance('bom_item_balances','item_id',rawId),50);
  assert.equal(await balance('bom_item_balances','item_id',packId),100);
  await role(admin);
  await assert.rejects(rpc('rpc_bom_save_item',{id:rawId,code:'RAW',name:'Nguyên liệu',kind:'raw',baseUnit:'gam',purchaseUnit:'bao',purchaseToBase:25000,isActive:true}),/Vật tư đã phát sinh/);
  assert.equal(await balance('bom_item_balances','item_id',rawId),50);
});

test('production is atomic, idempotent and conserves stock',async()=>{
  await role(accounting);
  const key=randomUUID();
  const first=await rpc('rpc_bom_run',{requestKey:key,versionId:semiVersion,quantity:10});
  assert.equal(first.replayed,false);
  const repeat=await rpc('rpc_bom_run',{requestKey:key,versionId:semiVersion,quantity:10});
  assert.equal(repeat.replayed,true);assert.equal(repeat.id,first.id);
  const runDetail=await value('SELECT public.rpc_bom_window($1::jsonb) AS value',
    [JSON.stringify({mode:'runDetail',id:first.id,limit:1})]);
  assert.equal(Number(runDetail.rows[0].snapshot.lines[0].quantity),12);
  assert.equal(await balance('bom_item_balances','item_id',rawId),38);
  assert.equal(await balance('bom_item_balances','item_id',semiId),10);
  await role(accounting);
  await assert.rejects(rpc('rpc_bom_run',{requestKey:randomUUID(),versionId:skuVersion,quantity:15}),/không đủ tồn/);
  assert.equal(await balance('bom_item_balances','item_id',semiId),10);
  assert.equal(Number(await value('SELECT count(*) AS value FROM public.bom_runs')),1);
  await role(accounting);
  await rpc('rpc_bom_run',{requestKey:randomUUID(),versionId:skuVersion,quantity:5});
  assert.equal(await balance('bom_item_balances','item_id',semiId),5);
  assert.equal(await balance('bom_item_balances','item_id',packId),95);
  assert.equal(await balance('inventory_balances','product_id','sku-a'),5);
  assert.equal(Number(await value("SELECT count(*) AS value FROM public.inventory_movements WHERE kind='production' AND production_run_id IS NOT NULL")),1);
});

test('production screens search the full list with the right output labels and status',async()=>{
  await db.exec("RESET ROLE; UPDATE public.products SET variant_code='A-TEST-LON' WHERE id='sku-a'");
  await role(accounting);
  const list=(mode,filters={})=>rpc('rpc_bom_window',{mode,limit:15,...filters});
  const raw=await list('items',{kind:'raw',query:'raw'});
  assert.deepEqual(raw.rows.map(row=>row.id),[rawId]);
  assert.equal((await list('items',{kind:'packaging',query:'raw'})).rows.length,0);
  assert.equal((await list('skus',{query:'a-test-lon'})).rows[0].code,'A-TEST-LON');
  assert.equal((await list('recipes',{status:'draft'})).rows.length,0);
  const recipes=await list('recipes',{status:'released',query:'a-test-lon'});
  assert.equal(recipes.rows[0].output_name,'Sơn A');
  assert.equal(recipes.rows[0].unit,'Lon');
  assert.equal(recipes.rows[0].brand,'TEST');
  assert.equal((await list('runs',{query:'không tồn tại'})).rows.length,0);
  const runs=await list('runs',{query:'semi'});
  assert.equal(runs.rows.length,1);
  assert.equal(runs.rows[0].output_code,'SEMI');
  assert.equal(runs.rows[0].unit,'kg');
  const first=await list('runs',{limit:1});
  const second=await list('runs',{limit:1,cursor:first.nextCursor});
  assert.notEqual(first.rows[0].id,second.rows[0].id);
  assert.equal(second.hasMore,false);
  assert.equal((await list('runs',{query:'A-TEST-LON'})).rows[0].output_code,'A-TEST-LON');
  await db.exec("RESET ROLE; UPDATE public.products SET variant_code=NULL WHERE id='sku-a'");
});

test('sale and return move only the finished SKU after production',async()=>{
  await role(admin);
  await rpc('rpc_inventory_post',{requestKey:randomUUID(),kind:'count',note:'Opening synthetic SKU',
    items:[{productId:'sku-a',quantity:5,expectedQuantity:5}]});
  await value('SELECT public.rpc_inventory_activate(true) AS value');
  await db.exec('RESET ROLE');
  await db.exec(`BEGIN;
    INSERT INTO public.orders(id,customer_name,status,confirmed_at) VALUES('bom-sale','Synthetic','settled',now());
    INSERT INTO public.order_items(id,order_id,product_id,variant_id,quantity)
      VALUES('bom-sale-line','bom-sale','sku-a','sku-a',2);
    COMMIT;`);
  assert.equal(await balance('inventory_balances','product_id','sku-a'),3);
  assert.equal(await balance('bom_item_balances','item_id',rawId),38);
  await db.exec("UPDATE public.order_items SET returned_quantity=1 WHERE id='bom-sale-line'");
  assert.equal(await balance('inventory_balances','product_id','sku-a'),4);
  await db.exec("UPDATE public.orders SET status='cancelled' WHERE id='bom-sale'");
  assert.equal(await balance('inventory_balances','product_id','sku-a'),5);
  assert.equal(await balance('bom_item_balances','item_id',semiId),5);
});

test('a new published recipe leaves prior production snapshots unchanged',async()=>{
  await role(admin);
  const next=await rpc('rpc_bom_save_draft',{outputKind:'semi',outputId:semiId,outputQuantity:10,lines:[{itemId:rawId,quantity:13}]});
  await value('SELECT public.rpc_bom_publish($1::uuid) AS value',[next.id]);
  await assert.rejects(rpc('rpc_bom_run',{requestKey:randomUUID(),versionId:semiVersion,quantity:10}),/thay thế/);
  await db.exec('RESET ROLE');
  const original=await value('SELECT snapshot AS value FROM public.bom_runs WHERE version_id=$1::uuid',[semiVersion]);
  assert.equal(Number(original.lines[0].quantity),12);
  assert.equal(Number(await value('SELECT quantity AS value FROM public.bom_lines WHERE version_id=$1::uuid',[semiVersion])),12);
});

test('product packaging is seeded per SKU and can be replenished without changing stock or existing materials',async()=>{
  await db.exec('RESET ROLE');
  const seeded=(await db.query("SELECT * FROM public.bom_items WHERE source_product_id='sku-a'")).rows[0];
  assert.ok(seeded.name.startsWith('VỎ LON A-LON'));
  assert.equal(seeded.base_unit,'cái');
  assert.equal(seeded.purchase_unit,'cái');
  assert.equal(Number(seeded.purchase_to_base),1);
  const before=(await db.query('SELECT item_id, quantity FROM public.bom_item_balances ORDER BY item_id')).rows;
  await db.exec(`INSERT INTO public.products(id,code,variant_code,brand,name,packaging_name,package_type,is_active,is_legacy) VALUES
    ('pack-a','SHARED','SKU-A','Brand A','Sơn thùng A',NULL,'Thùng',true,false),
    ('pack-b','SHARED','SKU-B','Brand B','Sơn lon B','Lon',NULL,true,false),
    ('pack-c','SHARED','SKU-A','Brand C','Sơn cùng mã khác hãng',NULL,'Thùng',true,false),
    ('pack-fallback','FALLBACK',NULL,'Brand A','Sơn thùng C','   ','Thùng',true,false),
    ('pack-off','OFF',NULL,'Brand A','Đã ngừng',NULL,'Thùng',false,false),
    ('pack-legacy','LEGACY',NULL,'Brand A','Mã cũ',NULL,'Thùng',true,true),
    ('pack-parent','PARENT',NULL,'Brand A','Sản phẩm gốc',NULL,NULL,true,false);
    INSERT INTO public.products(id,code,variant_code,brand,name,packaging_name)
      VALUES('pack-long',repeat('X',80),repeat('Y',80),'Brand A',repeat('Tên rất dài ',30),'Thùng');`);
  await role(admin);
  assert.equal((await value('SELECT public.rpc_bom_add_product_packaging() AS value')).created,5);
  assert.equal((await value('SELECT public.rpc_bom_add_product_packaging() AS value')).created,0);
  const found=await rpc('rpc_bom_window',{mode:'items',query:'SKU-A',limit:15});
  assert.equal(found.rows.length,2);
  assert.ok(found.rows.every(item=>item.name.startsWith('VỎ THÙNG SKU-A')));
  assert.ok(found.rows.some(item=>item.name.includes('Brand A')));
  assert.ok(found.rows.some(item=>item.name.includes('Brand C')));
  await role(accounting);
  assert.equal((await rpc('rpc_bom_window',{mode:'items',query:'SKU-B',limit:15})).rows.length,1);
  await db.exec('RESET ROLE');
  const shells=(await db.query('SELECT * FROM public.bom_items WHERE source_product_id IS NOT NULL')).rows;
  assert.equal(shells.length,6);
  assert.equal(new Set(shells.map(item=>item.code)).size,6);
  assert.ok(shells.every(item=>item.code.length<=60&&item.name.length<=120));
  assert.deepEqual((await db.query('SELECT item_id, quantity FROM public.bom_item_balances ORDER BY item_id')).rows,before);
  assert.equal((await db.query('SELECT * FROM public.bom_items WHERE id=$1',[packId])).rows[0].code,'PACK');
  // Editing a linked material is preserved on retry, including its purchase unit.
  await db.query("UPDATE public.bom_items SET name='Vỏ đã hiệu chỉnh',purchase_unit='kiện',purchase_to_base=12 WHERE id=$1",[seeded.id]);
  await role(admin);
  await value('SELECT public.rpc_bom_add_product_packaging() AS value');
  await db.exec('RESET ROLE');
  const retained=(await db.query('SELECT * FROM public.bom_items WHERE id=$1',[seeded.id])).rows[0];
  assert.equal(retained.name,'Vỏ đã hiệu chỉnh');
  assert.equal(retained.purchase_unit,'kiện');
  assert.equal(Number(retained.purchase_to_base),12);
});

test('accounting edits existing materials and reconciles stock through guarded count documents',async()=>{
  const input={code:'DEMO-RAW',name:'Vật tư thử',kind:'raw',baseUnit:'kg',purchaseUnit:'bao',purchaseToBase:25};
  await role(admin);
  const {id}=await rpc('rpc_bom_save_item',input);
  const edit={...input,id,code:'DEMO-2196',name:'Vật tư đã sửa',baseUnit:'g',purchaseToBase:25000};
  const readItem=async()=>(await rpc('rpc_bom_window',{mode:'items',query:'demo-2196'})).rows[0];
  await role(sale);
  await assert.rejects(rpc('rpc_bom_save_item',edit),/Chỉ Admin/);
  await role(accounting);
  await assert.rejects(rpc('rpc_bom_save_item',{...edit,id:'',kind:'semi'}),/Kế toán chỉ được thêm/);
  await assert.rejects(rpc('rpc_bom_save_item',{...edit,isActive:false}),/Chỉ Admin/);
  await assert.rejects(rpc('rpc_bom_save_draft',{}),/Chỉ Admin/);
  assert.equal((await rpc('rpc_bom_save_item',edit)).id,id);
  const item=await readItem();
  assert.equal(item.name,edit.name);
  assert.equal(item.base_unit,'g');
  assert.equal(Number(item.quantity),0);
  const count=(expectedQuantity,quantity)=>rpc('rpc_bom_post_item',{itemId:id,kind:'count',unit:'base',requestKey:randomUUID(),expectedQuantity,quantity});
  await count(0,12.5);
  await assert.rejects(count(0,1),/Tồn vật tư đã thay đổi/);
  await assert.rejects(rpc('rpc_bom_save_item',{...edit,baseUnit:'kg',purchaseToBase:25}),/đã phát sinh/);
  await rpc('rpc_bom_save_item',{...edit,name:'Tên cập nhật',quantity:99});
  assert.equal(Number((await readItem()).quantity),12.5);
  await count(12.5,0);
  assert.equal(Number((await readItem()).quantity),0);
  await role(admin);
  await rpc('rpc_bom_save_item',{...edit,isActive:false});
  await role(accounting);
  await rpc('rpc_bom_save_item',edit);
  assert.equal((await readItem()).is_active,false);
  await assert.rejects(rpc('rpc_bom_save_item',{...edit,isActive:true}),/Chỉ Admin/);
});

test('accounting creates a unique raw material at zero, then receives in purchase units',async()=>{
  const input={code:'NL-TEST',name:'Nguyên liệu A',kind:'raw',baseUnit:'kg',purchaseUnit:'bao',purchaseToBase:25,quantity:99};
  const save=changes=>rpc('rpc_bom_save_item',{...input,...changes});
  await role('', 'anon');
  await assert.rejects(save(),/permission denied/);
  await role(sale);
  await assert.rejects(save(),/Chỉ Admin/);
  await role(accounting);
  await assert.rejects(save({isActive:false}),/Kế toán chỉ được thêm/);
  for(const purchaseToBase of [0,-1,0.00001,'bao',null]){
    await assert.rejects(save({purchaseToBase}),/không hợp lệ/);
  }
  const {id}=await save();
  await assert.rejects(save({code:' nl-test '}),/Mã vật tư đã tồn tại/);
  const {rows}=await rpc('rpc_bom_window',{mode:'items',kind:'raw',query:input.code});
  assert.equal(rows.length,1);
  assert.equal(rows[0].id,id);
  assert.equal(Number(rows[0].quantity),0);
  assert.equal(rows[0].is_active,true);
  await rpc('rpc_bom_post_item',{itemId:id,kind:'receipt',quantity:2,unit:'purchase',requestKey:randomUUID()});
  assert.equal(await balance('bom_item_balances','item_id',id),50);
});
