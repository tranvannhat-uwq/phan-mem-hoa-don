import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source=readFileSync(new URL('../js/components/bom.js',import.meta.url),'utf8')
  .replace(/^import .*$/gm,'').replaceAll('export function','function');

function panel(role,filter=''){
  const nodes=new Map();
  const find=key=>{
    if(!nodes.has(key))nodes.set(key,{elements:{},value:'',focus(){},addEventListener(name,fn){this[name]=fn;}});
    return nodes.get(key);
  };
  const field=name=>find('[name="'+name+'"]');
  const host={dataset:{},querySelector:find,querySelectorAll:()=>[]};
  const ctx=vm.createContext({
    state:{currentUser:{role}},mockHost:host,filter,safeCreateIcons(){},showToast(){},
    FormData:class {get(name){return field(name).value;}},
    bomGateway:{async saveItem(input){ctx.saved=input;return {id:'new'};}}
  });
  vm.runInContext(source+'\nhost=mockHost; itemKind=filter; draw();',ctx);
  ctx.openModal=(title,body,submit,options)=>{
    ctx.dialog={title,body,submit,options};
    for(const [,name,value] of body.matchAll(/<input [^>]*name="([^"]+)"[^>]*value="([^"]*)"/g))field(name).value=value;
    return host;
  };
  return {ctx,field,actions:find('#bom-create-actions').innerHTML};
}

test('empty materials panel exposes the appropriate add action for each role and tab',()=>{
  assert.match(panel('admin').actions,/Thêm nguyên liệu/);
  assert.match(panel('admin','packaging').actions,/Thêm bao bì/);
  assert.match(panel('admin','semi').actions,/Thêm bán thành phẩm/);
  assert.match(panel('accounting').actions,/Thêm nguyên liệu/);
  const sale=panel('sale');
  assert.equal(sale.actions,'');
  sale.ctx.itemEditor();
  assert.equal(sale.ctx.dialog,undefined);
});

test('accounting can add raw material from a filtered list and find it immediately',async()=>{
  const {ctx,field,actions}=panel('accounting','semi');
  assert.match(actions,/Thêm nguyên liệu/);
  await ctx.onClick({target:{closest:()=>({dataset:{bom:'new-item'},hasAttribute:()=>false})}});
  const {title,body,submit,options}=ctx.dialog;
  assert.equal(title,'Thêm nguyên liệu');
  assert.doesNotMatch(body,/<select|name="quantity"|name="isActive"/);
  assert.equal(field('kind').value,'raw');
  assert.equal(field('baseUnit').value,'kg');
  assert.equal(field('purchaseUnit').value,'kg');
  assert.equal(field('purchaseToBase').value,'1');
  field('baseUnit').value='g';
  field('baseUnit').input();
  assert.equal(field('purchaseUnit').value,'g');
  field('purchaseUnit').value='kg';
  field('purchaseUnit').input();
  assert.equal(field('purchaseToBase').value,1000);
  field('baseUnit').value='kg';
  field('baseUnit').input();
  field('purchaseUnit').value='bao';
  field('purchaseUnit').input();
  assert.equal(field('purchaseToBase').value,'');
  field('purchaseToBase').value='25';
  await assert.rejects(submit(),/nhập mã và tên/);
  field('code').value=' NL-TEST ';
  field('name').value=' Nguyên liệu A ';
  options.onSuccess(await submit());
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.saved)),{
    code:'NL-TEST',name:'Nguyên liệu A',kind:'raw',baseUnit:'kg',purchaseUnit:'bao',purchaseToBase:25
  });
  assert.equal(field('query').value,'NL-TEST');
  assert.equal(vm.runInContext('itemKind',ctx),'raw');
});
