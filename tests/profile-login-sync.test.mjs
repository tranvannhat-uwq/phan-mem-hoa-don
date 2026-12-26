import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {accountingId, adminId, asActor, buildRetentionDatabase, scalar} from './helpers/retention-db.mjs';

test('renaming a linked login synchronizes the same profile atomically and rejects stale browser edits', async t => {
  const db = await buildRetentionDatabase();
  t.after(() => db.close());
  const read = () => scalar(db, `select jsonb_build_array(p.username,u.email,p.role,p.id,p.is_active) as value
    from public.profiles p join auth.users u on u.id=p.auth_user_id where u.id=$1`, [accountingId]);
  const rename = email => db.query('update auth.users set email=$1 where id=$2', [email,accountingId]);
  await rename('new@test.invalid');
  const after = ['new@test.invalid','new@test.invalid','accounting',accountingId,true];
  assert.deepEqual(await read(), after);
  await assert.rejects(rename('retention-admin@test.invalid'), {code:'23505'});
  assert.deepEqual(await read(), after);
  await asActor(db,adminId);
  await assert.rejects(db.query("update public.profiles set username='old@test.invalid' where auth_user_id=$1",[accountingId]), /Tên đăng nhập/);
  await db.query("update public.profiles set username='new@test.invalid',display_name='Renamed' where auth_user_id=$1",[accountingId]);
  await db.exec("insert into public.profiles(id,username,display_name,is_external) values ('ext','ext1','External',true); update public.profiles set username='ext2' where id='ext'");
  await db.exec('reset role');
  assert.deepEqual(await read(), after);
  assert.equal(await scalar(db,'select expected_trigger_hash=public.p107_trigger_fingerprint() as value from public.retention_control where id'), true);
});

test('email-only saves use Auth before the profile, omit password and fail closed on errors', async () => {
  const source = await readFile(new URL('../js/services/supabase.js',import.meta.url),'utf8');
  const methods = source.slice(source.indexOf('async function getEdgeFunctionError('),source.indexOf('export async function dbDeleteUser(')).replaceAll('export ','');
  const original = {id:'profile',authUserId:'linked',username:'old@test.invalid',role:'accounting'};
  const user = {...original,username:'abc@lendon.com'};
  let result = {data:{user:{id:'linked',email:user.username},profile:{id:original.id}}};
  const calls = [], rows = [], messages = [];
  const context = vm.createContext({state:{users:[original]},isCloudActive:true,tableUsersName:'profiles',
    console:{error(){}},showToast:msg=>messages.push(msg),supabaseClient:{
      functions:{invoke:async (name,{body})=>{calls.push(body);return result;}},
      from:()=>({upsert:async row=>{rows.push(row);return {};}})
    }});
  vm.runInContext(methods,context);
  assert.equal(await context.dbSaveUser({...user}),true);
  assert.equal(calls[0].operation,'rename_login');
  assert.equal(calls[0].previousEmail,original.username);
  assert.equal('password' in calls[0],false);
  assert.equal(rows[0].auth_user_id,'linked');
  assert.equal(rows[0].username,user.username);
  assert.equal(await context.dbSaveUser({...original,displayName:'New name'}),true);
  assert.equal(await context.dbSaveUser({...user,isExternal:true,authUserId:null}),true);
  assert.equal(calls.length,1);
  assert.equal(await context.dbSaveUser({...user},{initialPassword:'synthetic-only'}),true);
  assert.equal(calls[1].operation,'reset_password');
  assert.equal(calls[1].password,'synthetic-only');
  assert.equal(rows.some(row=>'password' in row),false);
  result = {error:{context:{json:async()=>({error:'Email đã được sử dụng.'})}}};
  assert.equal(await context.dbSaveUser({...user}),false);
  assert.match(messages.at(-1),/Email đã được sử dụng/);
  result = {data:{user:{id:'linked',email:original.username},profile:{id:original.id}}};
  assert.equal(await context.dbSaveUser({...user}),false);
  assert.equal(rows.length,4);
});
