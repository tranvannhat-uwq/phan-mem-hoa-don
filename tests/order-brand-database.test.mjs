import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {buildRetentionDatabase,asActor,scalar,saleId,accountingId,adminId} from './helpers/retention-db.mjs';

test('dealer brand guard on live draft writes and canonical confirmation/amendment', async t=>{
  const db=await buildRetentionDatabase();
  t.after(()=>db.close());
  await db.exec(`
    INSERT INTO brands(id,name,company_id) VALUES ('mb','NANO10 MB','ABS_NORTH'),('mn','NANO10 MN','ABS_NORTH'),('fe','FESTIVA NANO','ABS_NORTH');
    INSERT INTO products(id,code,variant_code,name,brand,brand_id,packaging_name,package_type,is_active,is_legacy)
      SELECT id,id,id,'Test '||id,name,id,'Lon','Lon',true,false FROM brands WHERE id IN ('mb','mn','fe');
    INSERT INTO price_list_items(id,price_list_id,product_id,variant_id,price)
      SELECT id,'retention-prices',id,id,100 FROM products WHERE id IN ('mb','mn','fe');
    UPDATE products SET code='NT-B2-THUNG',variant_code='NT-B2-THUNG' WHERE id='mn';`);
  const opening={kind:'opening',source:'excel',requestKey:randomUUID(),items:[
    {code:'P',name:'White',unit:'kg',quantity:100,expectedQuantity:null,
      variants:[{code:'NT-B2 T (P)',name:'White',unit:'Thùng',factor:18}]}
  ]};
  await db.query("select private.south_inventory_post_core($1::jsonb,$2::uuid,'Test')",[JSON.stringify(opening),adminId]);
  const items=ids=>ids.map(variantId=>({variantId,brand:'NANO10 MB',quantity:1,discountType:'percent',discountValue:0}));
  const cmd=ids=>JSON.stringify({customerId:'retention-customer',pricelistId:'retention-prices',idempotencyKey:randomUUID(),items:items(ids)});
  const confirm=ids=>scalar(db,'select rpc_confirm_order($1::jsonb) as value',[cmd(ids)]);
  const draft=(id,ids)=>db.query(`insert into draft_orders(id,customer_id,customer_name,created_by,pricelist_id,items,status)
      values ($1,'retention-customer','Test',$2,'retention-prices',$3::jsonb,'draft')
      on conflict(id) do update set items=excluded.items`,[id,saleId,JSON.stringify(items(ids))]);
  const assign=async brand=>{
    await db.exec("reset role; select set_config('request.jwt.claim.sub','',false)");
    await db.query("update customers set assigned_brand=$1 where id='retention-customer'",[brand]);
    await asActor(db,saleId);
  };
  const blocked=promise=>assert.rejects(promise,/Nhãn đơn hàng/);
  await t.test('sales drafts, changed customer and forged labels',async()=>{
    await assign('NANO10 MB');
    await draft('good',['mb','fe']);
    await blocked(draft('good',['mn']));
    await blocked(draft('bad',['mb','mn']));
    await blocked(draft('bad',['missing']));
    await blocked(db.query('update draft_orders set items=$1 where id=$2',[JSON.stringify(items(['mn'])),'good']));
    await assign('NANO10 MN');
    await blocked(draft('good',['mb']));
    await draft('south',['mn','fe']);
  });
  await t.test('unassigned and all-brand dealers can save, confirm, amend and cancel mixed orders',async()=>{
    const stock=async()=>scalar(db,`select (rpc_south_inventory_window('{"mode":"stock"}'::jsonb)#>>'{rows,0,quantity}')::float8 as value`);
    for(const brand of ['Tất cả','','Tat ca','all',null]){
      await assign(brand);
      await draft('any',['fe','mb','mb']);
      await draft('any',['fe']);
      await draft('any',['fe','mn','mb','retention-sku']);
      await blocked(draft('any',['missing','mn']));
      await asActor(db,accountingId);
      const {order}=await confirm(['mb','retention-sku','mn','fe']);
      assert.equal(await stock(),82);
      await scalar(db,"select rpc_amend_order($1,$2::jsonb,'Remove southern line') as value",[order.id,cmd(['mb','retention-sku'])]);
      assert.equal(await stock(),100);
      await scalar(db,"select rpc_cancel_order($1,'Test cancellation') as value",[order.id]);
      assert.equal(await stock(),100);
    }
  });
  await t.test('blocked confirmation and amendment have no debt or inventory effect, cancellation remains possible',async()=>{
    await assign('NANO10 MB');
    await asActor(db,accountingId);
    const facts=async()=>scalar(db,`select jsonb_build_array((select count(*) from orders),(select debt from customers where id='retention-customer'),rpc_south_inventory_window('{"mode":"history"}'::jsonb)->'total') as value`);
    const initial=await facts();
    await blocked(confirm(['mn']));
    await blocked(confirm(['retention-sku','fe']));
    assert.deepEqual(await facts(),initial);
    const {order}=await confirm(['mb','fe']);
    const before=await facts();
    assert.equal(before[1],200);
    const amend=ids=>scalar(db,"select rpc_amend_order($1,$2::jsonb,'Test brand check') as value",[order.id,cmd(ids)]);
    await blocked(amend(['mn']));
    assert.deepEqual(await facts(),before);
    await amend(['mb']);
    await assign('NANO10 MN');
    await asActor(db);
    await scalar(db,"select rpc_cancel_order($1,'Test cancellation') as value",[order.id]);
    assert.equal((await facts())[1],initial[1]);
    await db.exec('reset role');
    assert.ok(await scalar(db,'select expected_trigger_hash=public.p107_trigger_fingerprint() as value from retention_control where id'));
  });
  await t.test('valid MN with FESTIVA deducts only MN and a later assignment change does not block cancellation',async()=>{
    await assign('NANO10 MN');
    await asActor(db,accountingId);
    const stock=async()=>scalar(db,`select (rpc_south_inventory_window('{"mode":"stock"}'::jsonb)#>>'{rows,0,quantity}')::float8 as value`);
    assert.equal(await stock(),100);
    const {order}=await confirm(['mn','fe']);
    assert.equal(await stock(),82);
    await assign('NANO10 MB');
    await asActor(db);
    await scalar(db,"select rpc_cancel_order($1,'Test cancellation') as value",[order.id]);
    assert.equal(await stock(),100);
  });
});
