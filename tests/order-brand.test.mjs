import assert from 'node:assert/strict';
import test from 'node:test';
import {checkOrderBrands} from '../js/domain/order-brand.js';
const mb='NANO10 MB', mn='NANO10 MN', fe='FESTIVA NANO';
const check=(assigned,...brands)=>checkOrderBrands(brands.map(brand=>({brand})),assigned);
test('exact dealer label regardless of order or warehouse, plus FESTIVA',()=>{
  for(const brand of [mb,mn,'TĐKAW NANO','COVA NANO']) {
    assert.equal(check(brand,brand,fe,'Festiva'),null);
    assert.equal(check(brand,fe),null);
    assert.deepEqual(check(brand,brand,fe,brand===mb?mn:mb).errors.map(e=>e.index),[2]);
  }
  assert.ok(check(fe,mb));
  assert.ok(check(mn,''));
});
test('no assigned label, guest or all labels: allow multiple brands and both NANO10 regions',()=>{
  for(const label of ['Tất cả','Tat ca','all','',null,undefined]) {
    assert.equal(check(label,fe,mb,mb),null);
    assert.equal(check(label,'Festiva'),null);
    assert.equal(check(label,mb,fe,mn,'COVA NANO'),null);
    assert.equal(check(label,'COVA NANO','HATACCO NANO'),null);
    assert.deepEqual(check(label,mb,'',mn).errors.map(e=>e.index),[1]);
  }
});
test('changing the customer immediately reapplies or removes the exclusive brand',()=>{
  const lines=[mb,mn,fe,'COVA NANO'];
  assert.equal(check('',...lines),null);
  assert.deepEqual(check(mb,...lines).errors.map(e=>e.index),[1,3]);
  assert.equal(check('Tất cả',...lines),null);
});
test('lookup by exact ID and current product instead of an old revenue or sales snapshot',()=>{
  const brands=[{id:'north',name:mb},{id:'south',name:mn}];
  const item={brand:mb,revenueBrand:mb,product:{brandId:'south',brand:mb,code:'ABC'}};
  assert.equal(checkOrderBrands([item],'north',brands).errors[0].brand,mn);
  assert.equal(checkOrderBrands([item],'south',brands),null);
});
