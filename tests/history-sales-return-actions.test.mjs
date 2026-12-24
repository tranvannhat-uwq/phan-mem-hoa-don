import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const history = fs.readFileSync(path.join(root, 'js/components/history.js'), 'utf8');
const lookupSource = history.slice(
  history.indexOf('function createHistoryLookups'),
  history.indexOf('function getHistoryCustomer')
);

test('historical returns still protect order edits and contribute to the correct financial period', () => {
  assert.match(lookupSource, /const activeReturnsByOrderId = new Map\(\)/);
  assert.match(lookupSource, /const periodActiveReturnsByOrderId = new Map\(\)/);

  const actionInsert = lookupSource.indexOf('activeReturnsByOrderId.get(orderId).push(item)');
  const dateFilter = lookupSource.indexOf("if (dateMode !== 'all'");
  const periodInsert = lookupSource.indexOf('periodActiveReturnsByOrderId.get(orderId).push(item)');
  assert.ok(actionInsert >= 0 && actionInsert < dateFilter, 'action lookup must be populated before date filtering');
  assert.ok(periodInsert > dateFilter, 'financial-period lookup must be populated after date filtering');

  assert.match(history, /lookups\.activeReturnsByOrderId\.get\(String\(order\.id\)\)/);
  assert.match(history, /Array\.from\(lookups\.periodActiveReturnsByOrderId\.values\(\)\)\.flat\(\)/);
});

test('both history views open the same order-linked return dialog for finance roles', () => {
  const source = history.slice(history.indexOf('function historyReturnButton'), history.indexOf('function getHistoryOrderActionContext'));
  const render = (role, status) => Function('state', 'escapeHistoryHtml', 'order', source + '; return historyReturnButton(order)')(
    { currentUser: { role } }, String, { id: 'HD1', status });
  for (const role of ['admin','accounting']) {
    assert.match(render(role,'settled'), /Trả hàng/);
    assert.match(render(role,'partially_returned'), /Trả hàng/);
    assert.match(render(role,'returned'), /Phiếu trả/);
    for (const status of ['draft','cancelled','canceled']) assert.equal(render(role, status), '');
  }
  assert.equal(render('sale','settled'), '');
  assert.match(history, /historyReturnButton\(order\)/);
  assert.match(history, /historyReturnButton\(order, true\)/);
  assert.match(history, /openLinkedOrderReturn\(btn.dataset.id/);
  assert.match(history, /export function printReturnSlip/);
});
