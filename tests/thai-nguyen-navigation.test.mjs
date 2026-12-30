import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = filename => fs.readFileSync(new URL('../'+filename, import.meta.url),'utf8');
const html = read('index.html');
const subpages = ['inventory-panel','materials-panel','production-panel'];

test('Thai Nguyen contains exactly the three existing pages, separate from southern stock and purchasing',()=>{
  const group = html.match(/<li class="nav-item inventory-nav-item"[^>]*>[\s\S]*?<\/li>/)?.[0];
  assert.match(group,/aria-expanded="false" aria-controls="thai-nguyen-submenu"[\s\S]*Kho Thái Nguyên/);
  assert.match(group,/id="thai-nguyen-submenu"/);
  assert.deepEqual([...group.matchAll(/data-target="([^"]+)"/g)].map(match=>match[1]), subpages);
  for(const target of subpages)assert.equal(html.split('data-target="'+target+'"').length,2);
});

test('changing role hides the entire northern group while respecting independent southern access',()=>{
  const source=read('js/components/users.js');
  const code=source.slice(source.indexOf('export function applyUserPermissions'),source.indexOf('export function setupUserManagement')).replace('export ','');
  const holder=()=>({hidden:true,style:{removeProperty(){}},dataset:{}});
  const north=holder(), sub=holder(), south=holder(), purchases=holder();
  const stock={dataset:{navSection:'stock'}};
  const links=[...subpages,'south-inventory-panel'].map(target=>({
    getAttribute:()=>target,parentElement:target==='south-inventory-panel'?south:sub
  }));
  const document={
    getElementById:()=>null,
    querySelector:selector=>({'.inventory-nav-item':north,'.purchase-nav-item':purchases})[selector],
    querySelectorAll:selector=>({
      '.nav-link':links,'.nav-section[data-nav-section]':[stock],
      '.nav-item[data-nav-group="stock"]':[north,south,purchases]
    })[selector]||[]
  };
  const state={currentTab:'invoice-panel'};
  const apply=vm.runInNewContext(code+'\napplyUserPermissions',{document,state,canViewSouth:user=>user.south,
    resetSouthInventory(){},resetSystemStatus(){},switchTab:id=>{state.currentTab=id;}});
  for(const role of ['admin','accounting']){
    apply({role,south:true},{refreshOnly:true});
    assert.equal(north.hidden||sub.hidden||stock.hidden,false);
  }
  state.currentTab='materials-panel';
  apply({role:'sale',south:true},{refreshOnly:true});
  assert.equal(state.currentTab,'invoice-panel');
  assert.ok(north.hidden&&sub.hidden&&!south.hidden&&!stock.hidden);
  apply({role:'sale',south:false},{refreshOnly:true});
  assert.ok(stock.hidden);
});
