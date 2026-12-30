import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import {
  validateSouthItems, parseSouthWorkbook, downloadSouthTemplate, exportSouthReport
} from '../js/domain/south-inventory.js';

// Exercise the app's actual browser bundle, including Excel serialization.
const browser = vm.createContext({ ArrayBuffer, Uint8Array });
vm.runInContext(readFileSync(new URL('../js/vendor/xlsx.js', import.meta.url), 'utf8'), browser);
const x = browser.XLSX;
const bytes = (book, bookType = 'xlsx') => x.write(book, { type: 'array', bookType, cellStyles: true });
const headers = ['Mã hàng', 'Tên sản phẩm', 'Đơn vị tính', 'Số lượng'];
const sample = {code:'001', name:'Sơn miền Nam', unit:'Thùng', quantity:12.75};
const row = Object.values(sample);
const group = {code:'G1', name:'Nhóm mẫu', unit:'kg', quantity:12.75};
const catalog = [
  { ...sample, factor:5.5, groupCode:group.code, groupName:group.name },
  { ...group, factor:1, groupCode:group.code, groupName:group.name }
];
function file(matrix, bookType, name = 'Sản phẩm') {
  const book = x.utils.book_new();
  x.utils.book_append_sheet(book, x.utils.aoa_to_sheet(matrix), name);
  return bytes(book, bookType);
}
function download(fn) {
  let result;
  fn({ ...x, writeFile(book, name) {
    const data = bytes(book);
    result = { data, name, book: x.read(data, { type: 'array', cellNF: true }) };
  } });
  assert.match(result.name, /\.xlsx$/);
  return result;
}

test('manual receipts use explicit independent SKU metadata and strict decimal quantities', () => {
  assert.deepEqual(validateSouthItems([{...sample, code:' mn-1 ', name:' Sơn miền Nam ', unit:' Thùng ', quantity:'12,75'}], 'receipt'),
    [{...sample, code:'MN-1'}]);
  assert.equal(validateSouthItems([{...group,quantity:0}], 'count')[0].quantity, 0);
  assert.equal(validateSouthItems([{...sample,quantity:0.0001}], 'issue')[0].quantity, 0.0001);
  assert.equal(validateSouthItems([{...sample,quantity:1e8}], 'receipt')[0].quantity, 1e8);
  for (const quantity of ['', null, undefined, -1, Infinity, NaN, 1e8 + 1, '1.000,25', '2e3', true, 0.00001]) {
    assert.throws(() => validateSouthItems([{...group,quantity}], 'count'), /Dòng 1.*Số lượng/);
  }
  for (const kind of ['receipt', 'issue']) assert.throws(() => validateSouthItems([{...sample,quantity:0}],kind), /lớn hơn 0/);
  for (const patch of [{code:' '},{code:'a'.repeat(65)},{name:'A\nB'},{name:'B'.repeat(161)},{unit:1},{unit:'X'.repeat(33)}]) {
    assert.throws(() => validateSouthItems([{...sample,...patch}], 'receipt'), /Dòng 1/);
  }
  assert.throws(() => validateSouthItems([sample], 'transfer'), /Loại phiếu/);
  assert.throws(() => validateSouthItems([], 'count'), /chưa có dòng/);
  assert.throws(() => validateSouthItems(Array(2001).fill(sample), 'count'), /2.000/);
});

test('both Excel formats accept reordered Vietnamese headers and preserve text codes with leading zeros', () => {
  for (const format of ['xlsx','xls']) {
    const data = file([['ĐVT', ' Mã SP ', 'SL', 'Tên hàng'], ['Thùng','001','12,75','Sơn miền Nam']], format);
    assert.deepEqual(parseSouthWorkbook(x,data,'receipt'), [sample]);
  }
  assert.deepEqual(parseSouthWorkbook(x,file([headers,['G1',group.name,'kg',0]]),'count'), [{...group,quantity:0}]);
});

test('existing codes allow omitted labels, quantities accumulate on receipts and issues, counts are unique and in kg', () => {
  const compact = ['Mã hàng', 'Số lượng'];
  const item = { code:'G1', quantity:1, name:'', unit:'' };
  for (const kind of ['count','receipt','issue']) {
    assert.deepEqual(parseSouthWorkbook(x,file([compact,['g1',1]]),kind),[item]);
    assert.deepEqual(parseSouthWorkbook(x,file([headers,['g1','','',1]]),kind),[item]);
    assert.deepEqual(validateSouthItems([{code:' g1 ',quantity:1}],kind),[item]);
  }
  for (const kind of ['receipt','issue']) {
    assert.deepEqual(parseSouthWorkbook(x,file([compact,['g1',1],['G1',1]]),kind), [item,item]);
    assert.deepEqual(validateSouthItems([sample,sample],kind),[sample,sample]);
  }
  assert.throws(() => parseSouthWorkbook(x,file([compact,['g1',1],[],['G1',2]]),'count'), /Dòng 4.*trùng.*dòng 2/);
  assert.throws(() => validateSouthItems([group,group],'count'), /trùng/);
  assert.throws(() => validateSouthItems([sample],'count'), /mã nhóm.*kg/);
  assert.throws(() => parseSouthWorkbook(x,file([headers,row]),'count'), /mã nhóm.*kg/);
});

test('Excel rejects malformed headers, formulas, errors, ambiguous quantity strings and lossy numeric codes', () => {
  const parse = matrix => parseSouthWorkbook(x,file(matrix),'receipt');
  assert.throws(() => parse([headers.slice(0,3),row]), /thiếu cột Số lượng/);
  assert.throws(() => parse([[...headers,'Mã SP'],row]), /lặp/);
  assert.throws(() => parse([headers,[123,...row.slice(1)]]), /Text/);
  for (const cell of [{t:'n',f:'2+3',v:5},{t:'n',f:'2+3'},{t:'e',v:15},{t:'n',v:46000,z:'dd\/mm\/yyyy'},'1.234','1,234','']) {
    assert.throws(() => parse([headers,[], [...row.slice(0,3),cell]]), /Dòng 3/);
  }
  assert.throws(() => parseSouthWorkbook(x,new Uint8Array(5),'receipt'), /Excel/);
  assert.throws(() => parseSouthWorkbook(x,new Uint8Array(5 * 1024 * 1024 + 1),'receipt'), /5 MB/);
  assert.throws(() => parseSouthWorkbook(null, null, 'receipt'), /Thư viện/);
});

test('a large receipt imports all 2,000 rows or fails, never silently truncates later rows', () => {
  const lines = Array.from({length:2000}, (_,i) => ['MN-' + i,...row.slice(1)]);
  const result = parseSouthWorkbook(x,file([headers,...lines]),'receipt');
  assert.equal(result.length, 2000);
  assert.equal(result.at(-1).code, 'MN-1999');
  assert.throws(() => parseSouthWorkbook(x,file([headers,...lines,row]),'receipt'), /2.000/);
});

test('empty templates contain no sample inventory, include instructions, preserve text codes and signal wrong operation', () => {
  for (const kind of ['receipt','issue','count']) {
    const {book, data} = download(lib => downloadSouthTemplate(lib,kind,catalog));
    const sheet = book.Sheets[book.SheetNames[0]];
    assert.deepEqual(['A1','B1','C1','D1'].map(key => sheet[key].v), headers);
    assert.equal(sheet.A2.z,'@');
    assert.equal(sheet.A2001.z,'@');
    assert.match(book.Sheets['Hướng dẫn'].A2.v, /Cộng số lượng|Trừ số lượng|khối lượng thực tế/);
    const reference = book.Sheets['Danh mục'];
    assert.equal(reference.A2.v, '001');
    assert.equal(reference.D2.v, 5.5);
    assert.equal(reference.E2.v, group.code);
    assert.equal(reference.G3.v, 'Có');
    assert.equal(reference.D3.v, 1);
    assert.throws(() => parseSouthWorkbook(x,data,kind), /chưa có dòng/);
    assert.throws(() => parseSouthWorkbook(x,data,kind === 'issue' ? 'count' : 'issue'), /đúng mẫu/);
    const item = kind === 'count' ? group : sample;
    x.utils.sheet_add_aoa(sheet,[Object.values(item)],{origin:'A2'});
    assert.deepEqual(parseSouthWorkbook(x,bytes(book),kind),[item]);
  }
  assert.equal(download(lib => downloadSouthTemplate(lib,'issue')).book.Sheets['Danh mục'], undefined);
});

test('report retains grouped kg, signed count corrections, textual codes and decimal-safe totals', () => {
  const item = { ...group, code:'001', opening:10, receipts:12, issues:2, adjustment:-1.1, closing:18.9 };
  const rows = [item, {...item,code:'=5+1',name:'=4+1'}];
  const report = (lib, items) => exportSouthReport(lib,items,'2026-12-01','2026-12-31');
  const {book} = download(lib => report(lib,rows));
  const data = book.Sheets['Nhập xuất tồn'];
  assert.equal(data.A2.v,'001');
  assert.equal(data.A3.t,'s');
  assert.equal(data.B3.f,undefined);
  assert.equal(data.G2.v,-1.1);
  assert.equal(data.E2.w,'12');
  assert.equal(data.A1.v,'Mã nhóm');
  assert.equal(data.H1.v,'Tồn cuối (kg)');
  assert.equal(data.A4.v,'TỔNG CỘNG');
  assert.equal(data.H4.v,37.8);
  const mixed = download(lib=>report(lib,[item,{...item,code:'1300-1001 X',unit:'lít',closing:0.25}])).book.Sheets['Nhập xuất tồn'];
  assert.equal(mixed.H1.v,'Tồn cuối');
  assert.equal(mixed.C4.v,'kg');
  assert.equal(mixed.H4.v,18.9);
  assert.equal(mixed.C5.v,'lít');
  assert.equal(mixed.H5.v,0.25);
  assert.equal(data.G4.v,-2.2);
  assert.equal(data['!autofilter'].ref,'A1:H3');
  assert.equal(book.Sheets['Kỳ báo cáo'].B3.v,'31/12/2026');
  assert.throws(() => report(x,[{...item,adjustment:null}]), /chưa đầy đủ/);
  assert.throws(() => report(x,[{...item,unit:'Hộp'}]), /kg/);
});

test('legacy balances come from validated group totals, never the first sheet or pack counts', () => {
  const lookup = [...catalog, { ...catalog[0], code:'B', factor:2.25 }];
  const read = (patch = {}, kind = 'count', list = lookup) => {
    const book = x.utils.book_new();
    x.utils.book_append_sheet(book, x.utils.aoa_to_sheet([
      [], ['Mã sản phẩm', 'Tên sản phẩm', 'Đơn vị tính', 'Số lượng tồn đầu', 'Số lượng nhập', 'Số lượng xuất', 'Tồn cuối'],
      ['001', 'Thùng mẫu', 'thùng', 1000, 500, 5, 1495]
    ]), 'XNT');
    const legacy = x.utils.aoa_to_sheet([
      [], ['Tên sản phẩm','NHẬP HÀNG : SỐ KG','NHẬP KHO: SỐ KG','MÃ SẢN PHẨM','Xuất hàng : số thùng / lon / kg','QĐ','Tổng số kg xuất','Tồn cuối'],
      ['Nhóm mẫu', 50, 10, '001', 2, 5.5, 11, {t:'n', v:32.25, f:'B3-SUM(G3:G4)'}],
      [null,null,0,'b ',3,2.25,6.75]
    ]);
    Object.assign(legacy, patch);
    x.utils.book_append_sheet(book, legacy, 'TỒN');
    return parseSouthWorkbook(x,bytes(book),kind,list);
  };
  assert.deepEqual(read(),[{...group, quantity:32.25}]);
  for (const kind of ['receipt','issue']) assert.throws(() => read({},kind), /Kiểm kê/);
  assert.throws(() => read({},'count',[]), /danh mục/);
  assert.throws(() => read({},'count',[...lookup,{...lookup[0],code:'MISSING'}]), /thiếu mã/);
  for (const patch of [
    {H2:{t:'s',v:'Tồn đầu'}}, {H3:{t:'n',v:35}}, {H3:{t:'n', f:'B3-SUM(G3:G4)'}},
    {D3:{t:'s',v:'KHONG-TON-TAI'}}, {D4:{t:'s',v:'001'}}, {A3:{t:'s',v:'Nhóm khác'}},
    {E4:{t:'e',v:15}}, {F3:{t:'n',v:55}}, {G4:{t:'n',v:0}}, {B3:{t:'n',v:0}},
    {C3:undefined}, {A3:undefined}, {D4:undefined}, {E4:undefined}
  ]) assert.throws(() => read(patch), /TỒN/);
});
