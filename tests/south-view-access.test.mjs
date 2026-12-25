import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { adminId, accountingId, saleId, asActor, buildRetentionDatabase, scalar } from './helpers/retention-db.mjs';
import { canManageSouth, canViewSouth, canReadSouthMode } from '../js/domain/south-access.js';

test('southern stock is opt-in for active sales logins, never a posting or financial reporting grant', () => {
  const viewer = {role:'sale', canViewSouthInventory:true};
  for (const user of [null, {}, {role:'sale'}, {...viewer, isActive:false}, {...viewer, isExternal:true},
      {...viewer, canViewSouthInventory:'true'}, {...viewer, role:'other'}]) {
    assert.equal(canViewSouth(user), false);
  }
  assert.equal(canViewSouth(viewer),true);
  assert.equal(canManageSouth(viewer),false);
  for (const mode of ['stock','catalog']) assert.equal(canReadSouthMode(viewer, mode),true);
  for (const mode of ['preview','history','report','anything']) assert.equal(canReadSouthMode(viewer, mode),false);
  for (const role of ['admin','accounting']) assert.ok(canManageSouth({role}) && canViewSouth({role}));
});

test('profile saves store explicit sales access and clear it for other account types', async () => {
  const src = await readFile(new URL('../js/services/supabase.js',import.meta.url),'utf8');
  const method = src.slice(src.indexOf('export async function dbSaveUser('),src.indexOf('export async function dbDeleteUser(')).replace('export ','');
  const state = {users:[]};
  let row;
  const context = vm.createContext({state, isCloudActive:true, tableUsersName:'profiles',
    authRegisterOrUpdateUser:async()=>true, supabaseClient:{from:()=>({upsert:async data=>{row=data;return {error:null};}})}});
  vm.runInContext(method,context);
  const user={role:'sale',id:'u',username:'u@test.invalid'};
  for (const [patch,expected] of [[{},false],[{canViewSouthInventory:true},true],[{canViewSouthInventory:false},false],
    [{canViewSouthInventory:true,isExternal:true},false],[{canViewSouthInventory:true,role:'accounting'},false]]) {
    assert.equal(await context.dbSaveUser({...user,...patch}),true);
    assert.equal(row.can_view_south_inventory,expected);
    state.users=[user];
  }
  context.isCloudActive = false;
  context.showToast = () => {};
  assert.equal(await context.dbSaveUser({...user,canViewSouthInventory:true}),false);
});

test('admin grant, access check, warehouse reads, write protection and revocation work on the upgraded database', async () => {
  const db=await buildRetentionDatabase({maxVersion:150});
  const check=()=>scalar(db,'SELECT public.rpc_get_maintenance_status() AS value');
  const read=(mode='stock')=>scalar(db,'SELECT public.rpc_south_inventory_window($1::jsonb) AS value',[JSON.stringify({mode,search:'NX-B2'})]);
  const post=(kind,source='manual')=>scalar(db,'SELECT public.rpc_south_inventory_post($1::jsonb) AS value',[JSON.stringify({
    kind,source,requestKey:randomUUID(),items:[{code:'MN-04',name:'Bây A',quantity:5,unit:'kg',expectedQuantity:kind === 'receipt' ? null : 5,
      ...(kind === 'receipt' ? {variants:[{code:'NX-B2 L (A)',name:'NX-B2',unit:'Lon',factor:5}]} : {})}]})]);
  const change=async (allow)=>db.query('UPDATE public.profiles SET can_view_south_inventory=$1 WHERE auth_user_id=$2',[allow,saleId]);
  const denied={code:'42501'};
  try {
    const before=await scalar(db,'SELECT public.p107_trigger_fingerprint() AS value');
    await db.exec(await readFile(new URL('../migrations/0151_south_inventory_view_access.sql',import.meta.url),'utf8'));
    assert.equal(await scalar(db,'SELECT public.p107_trigger_fingerprint() AS value'),before);
    await asActor(db,adminId);
    await post('receipt');
    await asActor(db,saleId);
    assert.equal((await check()).can_view_south_inventory,false);
    await assert.rejects(read(),denied);
    await change(true);
    await assert.rejects(read('catalog'),denied);
    await asActor(db,accountingId);
    await change(true);
    assert.equal((await check()).can_view_dashboard,true);
    assert.equal((await read('report')).rows.length,1);
    await asActor(db,saleId);
    await assert.rejects(read(),denied);
    await asActor(db,adminId);
    await change(true);
    await asActor(db,saleId);
    assert.equal((await check()).can_view_south_inventory,true);
    assert.equal((await read()).rows[0].quantity,5);
    assert.equal((await read('catalog')).rows[0].factor,5);
    for(const mode of ['history','report','preview','future']) await assert.rejects(read(mode),denied);
    for(const kind of ['receipt','issue','count','opening']) {
      for (const source of ['manual','excel']) await assert.rejects(post(kind,source),denied);
    }
    for (const table of ['products','variants','movements','documents']) {
      await assert.rejects(db.query('SELECT * FROM public.south_inventory_'+table),denied);
      await assert.rejects(db.query('DELETE FROM public.south_inventory_'+table),denied);
    }
    await asActor(db,adminId);
    await change(false);
    await asActor(db,saleId);
    assert.equal((await check()).can_view_south_inventory,false);
    await assert.rejects(read(),denied);
    await asActor(db,accountingId);
    assert.equal((await read()).rows[0].quantity,5);
    await post('issue');
    assert.equal((await read()).rows[0].quantity,0);
    await db.exec('RESET ROLE; SET ROLE anon');
    await assert.rejects(read(),denied);
  } finally { await db.close(); }
});
