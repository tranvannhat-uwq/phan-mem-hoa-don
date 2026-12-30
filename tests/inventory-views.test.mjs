import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {buildRetentionDatabase, asActor, scalar, accountingId, saleId} from './helpers/retention-db.mjs';
import {inventoryPreview,inventoryRange,inventoryReference} from '../js/domain/inventory.js';

test('history uses business codes and avoids UUIDs or repeated return references',()=>{
  const id=randomUUID(), code='TR-20261229-00000046';
  for(const [kind,note] of [['receipt','Nhận hàng trả'],['issue','Hủy nhận hàng trả']]){
    assert.deepEqual(inventoryReference({kind,document_id:id,document_code:code,note:note+' '+code}),{code,note});
  }
  assert.deepEqual(inventoryReference({order_id:'HD-20261224-00005953',document_id:id}),{code:'HD-20261224-00005953',note:''});
  assert.deepEqual(inventoryReference({document_id:id,document_code:'KK-000030',note:'Ghi chú'}),{code:'KK-000030',note:'Ghi chú'});
  assert.equal(inventoryReference({document_id:id,production_run_id:id}).code,'');
  assert.equal(inventoryReference({order_id:id}).code,'');
});

test('stock preview respects decimal units, counts overwrite, and the history range includes both days', () => {
  assert.deepEqual(inventoryPreview('receipt',0.1,0.2),{delta:0.2,after:0.3});
  assert.deepEqual(inventoryPreview('issue',1.25,'1.2501'),{delta:-1.2501,after:-0.0001});
  assert.deepEqual(inventoryPreview('count',2,'0'),{delta:-2,after:0});
  assert.equal(inventoryPreview('count',2,''),null);
  assert.deepEqual(inventoryRange('2026-01-01',31),{start:'2025-12-02',end:'2026-01-01'});
});

test('Thai Nguyen stock separates unrecorded products, tracked zero, low and automatic across pages', async () => {
  const db = await buildRetentionDatabase();
  const call = (name,input) => scalar(db, 'SELECT public.'+name+'($1::jsonb) AS value',[JSON.stringify(input)]);
  const read = input => call('rpc_inventory_window',input);
  const context = id => scalar(db,'SELECT public.rpc_inventory_count_context($1) AS value',[id]);
  const count = async (id,quantity,minimumQuantity,activateProduct) => {
    const {token,quantity:expectedQuantity}=await context(id);
    return call('rpc_inventory_count_product',{kind:'count',requestKey:randomUUID(),countToken:token,activateProduct,
      items:[{productId:id,quantity,expectedQuantity,minimumQuantity}]});
  };
  const post = (kind,quantity) => call('rpc_inventory_post',{kind,requestKey:randomUUID(),note:'Phiếu thử hàng',
    items:[{productId:'aa',quantity}]});
  try {
    await db.exec(`INSERT INTO products(id,code,variant_code,name,brand,package_type) VALUES
      ('aa','A','TEST-01','Sơn chống thấm','Nhãn A','Lon'),
      ('bb','B','TEST-02','Sơn chống thấm','Nhãn B','Hộp'),
      ('cc','C','TEST-03','Sơn trắng','Nhãn B','Bộ');`);
    await asActor(db,saleId);
    await assert.rejects(read({scope:'recorded'}),/Chỉ Admin/);
    await asActor(db,accountingId);
    const initial = await read({scope:'recorded'});
    assert.equal(initial.rows.length,0);
    assert.equal(initial.summary.low,0);
    const receipt = await post('receipt',7.5);
    await post('issue',2);
    await count('bb',0,0,false);
    await count('cc',2,3,true);
    const first=await read({scope:'recorded',limit:2});
    assert.deepEqual(first.summary,{all:4,recorded:3,automatic:1,unrecorded:1,low:2});
    assert.deepEqual(first.rows.map(r=>[r.product_id,r.quantity,r.recorded,r.sync_active]),[['aa',5.5,true,false],['bb',0,true,false]]);
    const second=await read({scope:'recorded',limit:2,cursor:first.nextCursor});
    assert.equal(second.rows[0].product_id,'cc');
    assert.deepEqual(first.summary,second.summary);
    assert.equal(second.hasMore,false);
    assert.equal((await read({scope:'unrecorded'})).rows[0].product_id,'retention-sku');
    assert.deepEqual((await read({scope:'low'})).rows.map(r=>r.product_id),['bb','cc']);
    assert.deepEqual((await read({scope:'automatic'})).rows.map(r=>r.product_id),['cc']);
    assert.equal((await read({query:'son chong tham',brand:'Nhãn B'})).rows[0].product_id,'bb');
    assert.equal((await read({query:'TEST-01'})).rows.length,1);
    assert.equal((await read({productId:'aa'})).rows[0].unit,'Lon');
    const moves=await read({mode:'movements',productId:'aa',query:'phieu thu'});
    assert.equal(moves.end,first.today);
    assert.deepEqual(moves.rows.map(r=>[r.kind,r.delta,r.balance_after]),[['issue',-2,5.5],['receipt',7.5,7.5]]);
    assert.equal((await read({mode:'movements',query:receipt.id})).rows.length,1);
    assert.match(moves.rows[0].document_code,/^XK-\d{6}$/);
    assert.match(moves.rows[1].document_code,/^NK-\d{6}$/);
    assert.match((await read({mode:'movements',kind:'count'})).rows[0].document_code,/^KK-\d{6}$/);
    assert.equal((await read({mode:'movements',kind:'issue'})).rows.length,1);
    assert.equal((await read({mode:'movements',productId:'bb'})).rows.length,0);
    await assert.rejects(read({mode:'movements',kind:'bad'}),/Loại biến động/);
    await assert.rejects(read({scope:'bad'}),/Nhóm tồn kho/);
    await assert.rejects(read({mode:'movements',start:'2026-01-01',end:'2026-02-01'}),/31 ngày/);
    await assert.rejects(post('issue',6),/không đủ tồn/);
    assert.equal((await read({productId:'aa'})).rows[0].quantity,5.5);
    await db.exec(`RESET ROLE;
      INSERT INTO products(id,code,name,brand,package_type) VALUES ('south','S1','Southern','NANO10 MN','Lon');
      UPDATE inventory_control SET sync_mode='all' WHERE id;`);
    await asActor(db,accountingId);
    const south=await read({brand:'NANO10 MN'});
    assert.equal(south.rows[0].southern,true);
    assert.equal(south.rows[0].sync_active,false);
    const linked=await read({scope:'automatic'});
    assert.equal(linked.summary.automatic,4);
    assert.equal(linked.rows.some(r=>r.product_id==='south'),false);
    await assert.rejects(context('south'),/Kho Miền Nam/);
    const multi=await call('rpc_inventory_post',{kind:'receipt',requestKey:randomUUID(),note:'Phiếu hai dòng',
      items:[{productId:'aa',quantity:1},{productId:'bb',quantity:1}]});
    const group=await read({mode:'movements',query:multi.id});
    assert.equal(group.rows.length,2);
    const code=group.rows[0].document_code;
    assert.equal(code,group.rows[1].document_code);
    assert.notEqual(code,moves.rows[1].document_code);
    const hit=await read({mode:'movements',query:code.toLowerCase(),limit:1});
    assert.equal(hit.rows[0].document_id,multi.id);
    assert.equal(hit.hasMore,true);
    assert.equal((await read({mode:'movements',query:code,cursor:hit.nextCursor})).rows.length,1);
    assert.equal((await read({mode:'movements',productId:'bb'})).rows[0].document_code,code);
    const returned=await call('rpc_record_independent_return',{customerId:'retention-customer',companyId:'ABS_NORTH',
      reason:'Synthetic return',sealConfirmed:true,idempotencyKey:randomUUID(),
      items:[{productId:'retention-sku',quantity:1,unitPrice:100,deductionPercent:0}]});
    await scalar(db,'SELECT public.rpc_cancel_sales_return($1,$2) AS value',[returned.return_id,'Synthetic reversal']);
    const pair=await read({mode:'movements',query:returned.return_id});
    assert.deepEqual(pair.rows.map(inventoryReference),[
      {code:returned.return_id,note:'Hủy nhận hàng trả'},
      {code:returned.return_id,note:'Nhận hàng trả'}
    ]);
  } finally { await db.close(); }
});
