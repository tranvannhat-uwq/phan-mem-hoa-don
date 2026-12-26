import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {buildRetentionDatabase, asActor, accountingId, saleId, adminId, scalar} from './helpers/retention-db.mjs';
import {parseSouthMinimum, southStockStatus} from '../js/domain/south-statement.js';

test('stock status includes the boundary and separates low, empty, negative and unconfigured',()=>{
  assert.deepEqual([-1,0,0.0001,99,100,100.0001].map(quantity=>southStockStatus({quantity,minimum:100})),
    ['negative','empty','low','low','low','ok']);
  assert.equal(southStockStatus({quantity:1,minimum:0}),'unset');
  assert.equal(parseSouthMinimum(' 1,0001 '),1.0001);
  assert.equal(parseSouthMinimum('0'),0);
  for(const s of ['','-1','1e9','1.00001',Infinity,'NaN','100000001','1,2,3']) assert.throws(()=>parseSouthMinimum(s));
});

test('south minimums are persisted by group without changing inventory or history',async t=>{
  const db=await buildRetentionDatabase({maxVersion:157});
  t.after(()=>db.close());
  await db.exec(`INSERT INTO south_inventory_products(code,name,quantity,unit,updated_at)
    SELECT code,code,qty,'kg',now() FROM (VALUES ('A',100),('B',-1),('C',0),('D',100.0001),('E',1)) x(code,qty);
    INSERT INTO south_inventory_variants(code,name,unit,factor,group_code) VALUES('SKU-1','Test','Lon',2,'A');`);
  const snapshot=()=>scalar(db,`select jsonb_build_array((select jsonb_agg(jsonb_build_array(code,quantity,updated_at) order by code) from south_inventory_products),
    (select count(*) from south_inventory_movements), (select count(*) from south_inventory_documents),
    (select expected_trigger_hash=public.p107_trigger_fingerprint() from retention_control where id)) as value`);
  const before=await snapshot();
  await db.exec(await readFile(new URL('../migrations/0158_south_stock_minimum.sql',import.meta.url),'utf8'));
  assert.deepEqual(await snapshot(),before);
  const rpc=(name,input)=>scalar(db,'select public.rpc_south_'+name+'($1::jsonb) as value',[JSON.stringify(input)]);
  const read=(stockStatus='all',opts={})=>rpc('inventory_window',{mode:'stock',stockStatus,...opts});
  const set=(...items)=>rpc('set_minimums',items);
  const row=(code,minimum,expected=100)=>({code,minimum,expected});
  await asActor(db,accountingId);
  const all=await read();
  assert.equal(all.summary.lowStock,2);
  assert.equal(all.summary.configured,5);
  assert.equal(all.summary.outOfStock,1);
  assert.equal(all.summary.negativeGroups,1);
  assert.equal((await read('attention')).total,4);
  assert.equal((await read('negative')).rows[0].code,'B');
  assert.equal((await read('empty')).rows[0].code,'C');
  assert.deepEqual((await read('low',{limit:1,offset:1})).rows.map(r=>r.code),['E']);
  const searched=await read('low',{search:'SKU-1'});
  assert.equal(searched.total,1);
  assert.equal(searched.rows[0].minimum,100);
  assert.equal(searched.summary.lowStock,2);
  assert.equal((await set(row('E',0),row('D',101.1234))).saved,2);
  assert.equal((await read()).summary.configured,4);
  for(const bad of [[],[row('D',5)], [row('A',50),row('D',10)], [row('A',5),row('A',5)],
    [row('SKU-1',22)], [row('A',-1)], [row('A',0.00001)], [row('A',null)], [row('A',100000001)]]) {
    await assert.rejects(set(...bad));
  }
  assert.equal((await read()).rows[0].minimum,100);
  await asActor(db,adminId);
  await set(row('A',99));
  await db.exec('reset role');
  assert.deepEqual(await snapshot(),before);
  await db.query('UPDATE profiles SET can_view_south_inventory=true WHERE auth_user_id=$1',[saleId]);
  await asActor(db,saleId);
  assert.deepEqual((await read('low')).rows.map(r=>r.code),['D']);
  await assert.rejects(set(row('A',10,99)),{code:'42501'});
  await assert.rejects(db.exec('UPDATE south_inventory_products SET minimum_quantity=1'),{code:'42501'});
  await asActor(db,accountingId);
  const post=(kind,qty,expected)=>rpc('inventory_post',{kind,source:'manual',requestKey:randomUUID(),
    items:[{code:'A',name:'A',unit:'kg',quantity:qty,expectedQuantity:expected}]});
  await post('issue',1,100);
  assert.equal((await read('low')).rows[0].code,'A');
  await post('receipt',1,99);
  assert.equal((await read('low')).total,1);
  assert.equal((await read()).rows[0].minimum,99);
  await db.exec('reset role; set role anon');
  await assert.rejects(set(row('A',10,99)),{code:'42501'});
});
