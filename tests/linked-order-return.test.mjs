import assert from 'node:assert/strict';
import test from 'node:test';
import { buildLinkedReturnLines, previewLinkedReturn } from '../js/domain/linked-order-return.js';

const order = items => ({ id: 'HD-1', status: 'settled', items });
const paint = (overrides = {}) => ({
  id: 'item-1', variantId: 'v1', code: 'NT-B2-THUNG', brand: 'NANO10 MN', name: 'Sơn bóng',
  colorCode: '1201T', specification: 'Thùng 19 kg', quantity: 2, unitPrice: 100001, ...overrides
});
const receipt = (id, quantity, overrides = {}) => ({
  id, saleId: 'HD-1', status: 'completed', items: [{ saleItemId: 'item-1', quantity }], ...overrides
});
const select = (quantity, deductionPercent = 0, saleItemId = 'item-1') => ({ saleItemId, quantity, deductionPercent });
const pack = (code, groupCode, factor) => ({ code, groupCode, groupName: groupCode, factor });
const linesOf = items => {
  const { lines, error } = buildLinkedReturnLines(order(items));
  assert.equal(error, '');
  return lines;
};

test('a selected base overrides the colour, even on two lines selling the same SKU', () => {
  const original = order([
    paint({ southBase: 'D', packs: [pack('NT-B2 T (D)', 'MN-03', 18)] }),
    paint({ id: 'item-2', packs: [pack('NT-B2 T (T)', 'MN-02', '18.0000')] })
  ]);
  const copy = structuredClone(original);
  const { lines, error } = buildLinkedReturnLines(original, [receipt('RET-1', 1)]);
  assert.equal(error, '');
  assert.deepEqual(lines.map(l => [l.saleItemId, l.southBase, l.sold, l.returned, l.remaining]), [
    ['item-1', 'D', 2, 1, 1], ['item-2', 'T', 2, 0, 2]
  ]);
  const preview = previewLinkedReturn(lines, [select(2, 0, 'item-2'), select(1)]);
  assert.deepEqual(preview.items.map(item => [item.saleItemId, item.packs[0].groupCode, item.kg]), [
    ['item-2', 'MN-02', 36], ['item-1', 'MN-03', 18]
  ]);
  assert.equal(preview.totalKg, 54);
  assert.equal(preview.total, 300003);
  assert.equal(lines[0].specification, 'Thùng 19 kg');
  assert.deepEqual(original, copy);
});

test('remaining quantity uses only active linked return lines for this order and never counts prior credits twice', () => {
  const returns = [
    receipt('R1', '0.1'), receipt('R2', 0.2, { saleId: undefined, order_id: 'HD-1', items: [{ sale_item_id: 'item-1', quantity: 0.2 }] }),
    receipt('R3', 1, { status: 'cancelled' }), receipt('R4', 1, { status: 'canceled' }),
    receipt('R5', 1, { sourceKind: 'independent' }), receipt('R6', 1, { saleId: 'HD-2' })
  ];
  for (const returnedQuantity of [undefined, '0.3000']) {
    const { lines, error } = buildLinkedReturnLines(order([paint({ returnedQuantity, quantity: 1 })]), returns);
    assert.equal(error, '');
    assert.equal(lines[0].returned, 0.3);
    assert.equal(lines[0].remaining, 0.7);
    assert.equal(previewLinkedReturn(lines, [select('0,7')]).error, '');
    assert.match(previewLinkedReturn(lines, [select(0.700001)]).error, /NT-B2-THUNG.*0,7/);
  }
});

test('authoritative order items work without loaded history, including fully returned rows', () => {
  const original = {
    ...order([paint({ returnedQuantity: 2 }), paint({ id: 'item-2', returnedQuantity: 0 })]),
    status: 'partially_returned'
  };
  const { lines, error } = buildLinkedReturnLines(original);
  assert.equal(error, '');
  assert.deepEqual(lines.map(l => l.remaining), [0, 2]);
  assert.match(previewLinkedReturn(lines, [select(1)]).error, /chỉ còn/);
  const result = previewLinkedReturn(lines, [select(0), select('1', 0, 'item-2')]);
  assert.equal(result.error, '');
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].saleItemId, 'item-2');
});

test('rejects duplicate, unlinked, stale or excessive legacy quantities without falling back to SKU or index', () => {
  const sale = order([paint()]);
  for (const history of [
    [receipt('R', 1, { items: [] })], [receipt('R', 1, { items: [{ productId: 'v1', quantity: 1 }] })],
    [receipt('R', 1, { items: [{ saleItemId: 'item-2', quantity: 1 }] })],
    [receipt('R', 1), receipt('R', 1)], [receipt('R', -1)], [receipt('R', 3)]
  ]) assert.ok(buildLinkedReturnLines(sale, history).error);
  assert.ok(buildLinkedReturnLines(order([paint({ returnedQuantity: 0 })]), [receipt('R', 1)]).error);
  assert.ok(buildLinkedReturnLines({ ...sale, status: 'partially_returned' }).error);
  for (const original of [order([]), order([paint({ id: '' })]), order([paint(), paint()]),
    order([paint({ quantity: -1 })]), order([paint({ unitPrice: undefined, listPrice: 100 })]),
    order([paint({ packs: [pack('A', 'B', null)] })])]) {
    const result = buildLinkedReturnLines(original);
    assert.ok(result.error);
    assert.deepEqual(result.lines, []);
  }
});

test('preview follows gross stored unit price and the explicit deduction, separate from invoice discounts', () => {
  const lines = linesOf([paint({ unitPrice: '100001', finalUnitPrice: 60000, discountPercent: 40 })]);
  const result = previewLinkedReturn(lines, [select(1, '12,5')]);
  assert.equal(result.error, '');
  assert.equal(result.total, 87501);
  assert.equal(result.items[0].amount, result.total);
  assert.equal(result.items[0].deductionPercent, 12.5);
  assert.equal(previewLinkedReturn(lines, [select(1, 50)]).total, 50001);
  assert.equal(previewLinkedReturn(lines, [select(1, 100)]).total, 0);
  assert.equal(previewLinkedReturn(linesOf([paint({ unitPrice: 0 })]), [select(1)]).error, '');
});

test('round cumulative value before subtracting prior quantity, and deduct only on the current return', () => {
  const sale = order([paint({ quantity: 3, unitPrice: 10.4 })]);
  // cap = 31. Cumulative values 10, 21, 31 leave the middle unit worth 11.
  const { lines } = buildLinkedReturnLines(sale, [receipt('R', 1, { totalRefund: 2 })]);
  assert.equal(previewLinkedReturn(lines, [select(1)]).total, 11);
  assert.equal(previewLinkedReturn(lines, [select(1, 50)]).total, 6);
  assert.equal(previewLinkedReturn(lines, [select(2)]).total, 21);
  const half = linesOf([paint({ quantity: 1.005, unitPrice: 100 })]);
  assert.equal(previewLinkedReturn(half, [select('1.005')]).total, 101);
});

test('preview returns T/D/A amounts in kg from warehouse factors while the invoice keeps its own weights', () => {
  const lines = linesOf([
    paint({ packs: [pack('NT-B2 T (T)', 'MN-02', 18)] }),
    paint({ id: 'lon', code: 'NT-B2-LON', quantity: 3, colorCode: '1202D', specification: 'Lon 5,3 kg', packs: [pack('NT-B2 L (D)', 'MN-03', 5)] }),
    paint({ id: 'hop', code: 'NX-B2-HOP', quantity: 5, colorCode: '1203A', specification: 'Hộp 1,2 kg', packs: [pack('NX-B2 H (A)', 'MN-04', 1.1)] })
  ]);
  const result = previewLinkedReturn(lines, [select(1), select(2, 25, 'lon'), select(3, 100, 'hop')]);
  assert.deepEqual(lines.map(l => l.southBase), ['T', 'D', 'A']);
  assert.deepEqual(result.items.map(i => i.kg), [18, 10, 3.3]);
  assert.equal(result.totalKg, 31.3);
  assert.equal(result.total, 250003);
});

test('SIKA kit restores both packs, other brands and unmapped variants restore no southern packs', () => {
  const lines = linesOf([
    paint({ code: 'SIKA-01 A+B-BO', packs: [pack('SIKA-01 A+B L', 'MN-22', '4.2'), pack('SIKA-01 A+B B', 'MN-23', '10')] }),
    paint({ id: 'mb', brand: 'NANO10 MB' }), paint({ id: 'gift', code: 'VỎ HỘP-UV-11' })
  ]);
  const result = previewLinkedReturn(lines, [select(1), select(1, 0, 'mb'), select(1, 0, 'gift')]);
  assert.deepEqual(lines.map(l => l.southBase), ['', '', '']);
  assert.deepEqual(result.items.map(i => i.packs.map(p => p.kg)), [[4.2, 10], [], []]);
  assert.equal(result.totalKg, 14.2);
  assert.equal(result.total, 300003);
});

test('invalid quantities, duplicate or unknown lines, invalid percentages and excessive precision block the whole receipt', () => {
  const lines = linesOf([paint(), paint({ id: 'item-2' })]);
  for (const selections of [
    [], [select('')], [select(0)], [select(1), select(1)], [select(1, 0, 'unknown')],
    ...[-1, 3, '1.1.2', '0.0000001', '1e0', Number.NaN, Infinity, false, null].map(q => [select(q)]),
    ...[-1, 101, '5.00001', 'abc', Number.NaN].map(p => [select(1), select(1, p, 'item-2')])
  ]) {
    const result = previewLinkedReturn(lines, selections);
    assert.ok(result.error);
    assert.deepEqual(result.items, []);
    assert.equal(result.total, 0);
  }
  const mapped = linesOf([paint({ code: 'NX-B2-HOP', packs: [pack('NX-B2 H (P)', 'MN-01', 1.1)] })]);
  assert.match(previewLinkedReturn(mapped, [select(0.0001)]).error, /NX-B2-HOP.*4 chữ số/);
  assert.equal(previewLinkedReturn(mapped, [select(0.001)]).totalKg, 0.0011);
});
