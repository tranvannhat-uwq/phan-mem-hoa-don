import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {buildRetentionDatabase,asActor,scalar,saleId,accountingId,adminId} from './helpers/retention-db.mjs';

test('Thai Nguyen deletes one unused item only, rechecking usage and role on the server',async t=>{
  const db=await buildRetentionDatabase();
  t.after(()=>db.close());
  const rpc=(name,input)=>scalar(db,'SELECT public.'+name+'($1::jsonb) AS value',[JSON.stringify(input)]);
  const remove=input=>rpc('rpc_tn_delete_item',input);
  const root=()=>db.exec("RESET ROLE; SELECT set_config('request.jwt.claim.sub','',false)");
  const sku={kind:'sku',id:'retention-sku',code:'RET-SKU',brand:'RETENTION',name:'Synthetic sealed product'};
  async function add(kind,code){
    const name='Mẫu '+code;
    const {id}=await rpc('rpc_bom_save_item',{code,name,kind,baseUnit:'kg',purchaseUnit:'bao',purchaseToBase:25});
    return {id,code,name,kind};
  }
  await asActor(db,adminId);
  const raw=await add('raw','R1'),pack=await add('packaging','B1'),semi=await add('semi','S1');
  const used=await add('raw','R2'),zero=await add('raw','R3');
  await t.test('sale and anon have no access',async()=>{
    await asActor(db,saleId);
    for(const item of [sku,raw])await assert.rejects(remove(item),/Chỉ Admin/);
    await db.exec('RESET ROLE; SET ROLE anon');
    await assert.rejects(remove(raw),/permission denied/);
  });
  await t.test('accounting and admin can remove unused materials, including packaging and semi',async()=>{
    await asActor(db,accountingId);
    await assert.rejects(remove({...pack,code:'B2'}),/thay đổi/);
    await assert.rejects(remove({...pack,kind:'raw'}),/thay đổi/);
    assert.equal((await remove(pack)).id,pack.id);
    await assert.rejects(remove(pack),/đã bị xóa/);
    await asActor(db,adminId);
    assert.equal((await remove(semi)).deleted,true);
    const list=await rpc('rpc_bom_window',{mode:'items'});
    assert.deepEqual(list.rows.map(r=>r.code),['R1','R2','R3']);
  });
  await t.test('materials still protected after issue back to zero, zero count and draft BOM',async()=>{
    const post=(item,kind,quantity)=>rpc('rpc_bom_post_item',{itemId:item.id,requestKey:randomUUID(),kind,quantity,unit:'base',expectedQuantity:0});
    await post(used,'receipt',2);
    await assert.rejects(remove(used),/còn tồn/);
    await post(used,'issue',2);
    await assert.rejects(remove(used),/phiếu kho/);
    await post(zero,'count',0);
    await assert.rejects(remove(zero),/phiếu kho/);
    const output=await add('semi','S2');
    await rpc('rpc_bom_save_draft',{outputKind:'semi',outputId:output.id,outputQuantity:10,lines:[{itemId:raw.id,quantity:2}]});
    for(const item of [raw,output])await assert.rejects(remove(item),/công thức/);
  });
  await t.test('SKU guards cover sales, drafts, count-only documents, receipts, returns to zero and production',async()=>{
    await root();
    await db.exec(`INSERT INTO products(id,code,variant_code,brand,name,package_type)
      SELECT x,x,x,'RETENTION','Mẫu','Lon' FROM unnest(ARRAY['draft','count','stock','sale','recipe','edited','old','purchase']) x;
      INSERT INTO products(id,code,variant_code,brand,name,package_type) VALUES
        ('other','RET-SKU','RET-SKU','OTHER','Autre','Lon'),('south','south','south','NANO10 MN','Mẫu','Lon');
      INSERT INTO price_list_items(id,price_list_id,product_id,variant_id,price)
        SELECT id,'retention-prices',id,id,100 FROM products WHERE id IN ('other','sale');
      INSERT INTO bom_versions(output_kind,output_id,version,output_quantity,created_by) VALUES ('sku','recipe',1,1,'${adminId}');
      INSERT INTO order_amendments(id,order_id,idempotency_key,reason,old_data,new_data,performed_by)
        VALUES ('a1','ord','id1','Test','{"items":[{"productId":"edited"}]}','{}','test');
      UPDATE products SET created_at=now()-interval '2 years' WHERE id='old';`);
    await asActor(db,accountingId);
    const mock=id=>({...sku,id,code:id,name:'Mẫu'});
    await assert.rejects(remove({...mock('south'),brand:'NANO10 MN'}),/Miền Nam/);
    await assert.rejects(remove({...sku,brand:'OTHER'}),/thay đổi/);
    await assert.rejects(remove(mock('recipe')),/công thức/);
    await assert.rejects(remove(mock('edited')),/lịch sử sửa đơn/);
    const supplierId=(await rpc('rpc_save_supplier',{code:randomUUID(),name:'Test NCC',openingDebt:0})).supplier.id;
    await asActor(db,adminId);
    const item=await add('raw','NL-MUA');
    await asActor(db,accountingId);
    const purchase=(await rpc('rpc_create_purchase_tax_discount',{supplierId,purchaseDate:new Date().toISOString(),
      idempotencyKey:randomUUID(),items:['purchase',item.code].map(code=>({code,name:code,unit:'kg',quantity:1,unitPrice:100}))})).purchase;
    await assert.rejects(remove(mock('purchase')),/phiếu mua/);
    await remove(item);
    const saved=await scalar(db,'SELECT rpc_purchase_for_edit($1) AS value',[purchase.id]);
    assert.equal(saved.items[1].code,item.code);
    assert.equal(saved.totalAmount,200);
    await db.query(`insert into draft_orders(id,customer_id,customer_name,created_by,pricelist_id,items,status)
      values ('d','retention-customer','Test',$1,'retention-prices','[{"variantId":"draft"}]','draft')`,[accountingId]);
    await assert.rejects(remove(mock('draft')),/đơn nháp/);
    const post=(productId,kind,quantity)=>rpc('rpc_inventory_post',{requestKey:randomUUID(),note:'Kiểm tra',kind,items:[{productId,quantity,expectedQuantity:0}]});
    await post('stock','receipt',1);
    await assert.rejects(remove(mock('stock')),/còn tồn/);
    await post('stock','issue',1);
    await assert.rejects(remove(mock('stock')),/lịch sử kho/);
    const ctx=await scalar(db,"SELECT rpc_inventory_count_context('count') AS value");
    await rpc('rpc_inventory_count_product',{kind:'count',requestKey:randomUUID(),countToken:ctx.token,activateProduct:false,
      items:[{productId:'count',quantity:0,expectedQuantity:0,minimumQuantity:0}]});
    await assert.rejects(remove(mock('count')),/lịch sử kho/);
    await rpc('rpc_confirm_order',{customerId:'retention-customer',pricelistId:'retention-prices',idempotencyKey:randomUUID(),
      items:[{variantId:'sale',quantity:1,discountType:'percent',discountValue:0}]});
    await assert.rejects(remove(mock('sale')),/đơn bán|lịch sử kho/);
    await root();
    await db.exec("UPDATE retention_control SET cutoff=now()-interval '30 days' WHERE id");
    await asActor(db,adminId);
    await assert.rejects(remove(mock('old')),/trước kỳ/);
  });
  await t.test('only the selected SKU and its own prices disappear, even when codes coincide',async()=>{
    await asActor(db,accountingId);
    await scalar(db,"SELECT rpc_inventory_count_context('retention-sku') AS value");
    assert.deepEqual(await remove(sku),{deleted:true,kind:'sku',id:sku.id,prices:1});
    await assert.rejects(remove(sku),/Không tìm thấy/);
    await root();
    assert.deepEqual((await db.query("SELECT id FROM products WHERE code='RET-SKU'")).rows,[{id:'other'}]);
    assert.deepEqual((await db.query('SELECT product_id FROM price_list_items ORDER BY 1')).rows,[{product_id:'other'},{product_id:'sale'}]);
  });
});
