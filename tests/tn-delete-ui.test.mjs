import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source=readFileSync(new URL('../js/components/tn-delete.js',import.meta.url),'utf8');
const sku={product_id:'sku-id',sku:'B1',name:'Sơn',brand:'AB',quantity:0,recorded:false};
function fixture(role='accounting',failure=false){
  const state={currentUser:{role},invoiceItems:[]};
  const calls=[],cancel={focus(){}},submit={remove(){this.removed=true}},fields={};
  let active=null;
  const dialog={
    setAttribute(){},
    querySelectorAll:()=>[cancel,submit],querySelector:key=>fields[key]??={},
    showModal(){this.open=true;},close(){this.open=false;this.onclose();},remove(){active=null;}
  };
  const document={getElementById:()=>active,createElement:()=>dialog,body:{append(el){active=el;}}};
  const context=vm.createContext({state,document,showToast:()=>calls.push('toast'),dbDeleteThaiNguyenItem:async item=>{
    calls.push(item.id);
    dialog.input=item;
    if(failure)throw new Error('Mã có trong đơn nháp');
  }});
  vm.runInContext(source.replace(/^import .*$/gm,'').replaceAll('export function','function'),context);
  return {open:row=>context.confirmWarehouseDelete(row,()=>calls.push('refresh')),calls,state,dialog,cancel,submit,fields};
}

test('confirmation is required and repeated clicks commit once',async()=>{
  for(const row of [sku,{id:'material-id',code:'M1',kind:'packaging',name:'Lon',quantity:0}]){
    const f=fixture();
    f.open(row);
    assert.ok(f.dialog.open);
    assert.deepEqual(f.calls,[]);
    f.cancel.onclick();
    assert.equal(f.dialog.open,false);
    assert.deepEqual(f.calls,[]);
    f.open(row);
    await Promise.all([f.submit.onclick(),f.submit.onclick()]);
    assert.deepEqual(f.calls,[row.id||row.product_id,'refresh','toast']);
  }
});
test('stocked materials display the impact and submit the exact balance shown only after confirmation',async()=>{
  for(const role of ['accounting','admin']){
    const f=fixture(role);
    const row={id:'raw-id',kind:'raw',code:'Test',name:'Test1',quantity:1000,base_unit:'kg'};
    f.open(row);
    assert.match(f.fields['#tn-delete-info'].textContent,/1\.000 kg/);
    assert.match(f.fields['#tn-delete-effect'].textContent,/phiếu kiểm kê/);
    assert.equal(f.submit.textContent,'Đưa tồn về 0 và xóa');
    assert.deepEqual(f.calls,[]);
    row.quantity=500;
    await f.submit.onclick();
    assert.equal(f.dialog.input.expectedQuantity,1000);
    assert.equal(f.dialog.input.baseUnit,'kg');
    assert.deepEqual(f.calls,['raw-id','refresh','toast']);
  }
});
test('sale, MN, stocked SKU, open invoice and a changed session cannot submit',async()=>{
  const sale=fixture('sale');
  sale.open(sku);
  assert.ok(!sale.dialog.open);
  const south=fixture();
  south.open({...sku,southern:true});
  assert.ok(!south.dialog.open);
  for(const reason of ['stock','invoice','session']){
    const f=fixture('admin');
    if(reason==='invoice')f.state.invoiceItems=[{product:{id:sku.product_id}}];
    f.open({...sku,quantity:reason==='stock'?1:0});
    if(reason==='session')f.state.currentUser={role:'admin'};
    else assert.ok(f.submit.removed);
    await f.submit.onclick();
    assert.deepEqual(f.calls,[]);
  }
});
test('server refusal stays visible and does not remove the row',async()=>{
  const f=fixture('admin',true);
  f.open(sku);
  await f.submit.onclick();
  assert.deepEqual(f.calls,[sku.product_id]);
  assert.equal(f.fields['[role="alert"]'].textContent,'Mã có trong đơn nháp');
  assert.ok(f.dialog.open && f.submit.removed && !f.cancel.disabled);
});
