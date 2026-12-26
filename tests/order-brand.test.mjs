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
test('no assigned label, guest or all labels: highlight all conflicting lines, ignore FESTIVA',()=>{
  for(const label of ['Tất cả','Tat ca','all','',null,undefined]) {
    assert.equal(check(label,fe,mb,mb),null);
    assert.equal(check(label,'Festiva'),null);
    assert.deepEqual(check(label,mb,fe,mn,mb).errors.map(e=>e.index),[0,2,3]);
  }
});
test('lookup by exact ID and current product instead of an old revenue or sales snapshot',()=>{
  const brands=[{id:'north',name:mb},{id:'south',name:mn}];
  const item={brand:mb,revenueBrand:mb,product:{brandId:'south',brand:mb,code:'ABC'}};
  assert.equal(checkOrderBrands([item],'north',brands).errors[0].brand,mn);
  assert.equal(checkOrderBrands([item],'south',brands),null);
});
