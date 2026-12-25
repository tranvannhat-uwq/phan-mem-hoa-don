import test from 'node:test';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = relativePath => fs.readFileSync(path.join(root, relativePath), 'utf8');
const history = read('js/components/history.js');
const service = read('js/services/supabase.js');
const html = read('index.html');

test('customer search loads matching orders from the selected date window', () => {
  assert.match(history, /dbSearchOrdersForHistory\(searchTerm, window\.startIso, window\.endExclusiveIso, 500, current\)/);
  assert.match(service, /export async function dbSearchOrdersForHistory/);
  assert.match(service, /createSearchQuery\('customer_name'\)/);
  assert.match(service, /requests\.push\(fetchCustomerOrderWindow/);
  assert.match(service, /customerIds: matchingCustomerIds, start: startIso, end: endExclusiveIso, limit: safeLimit/);
  assert.doesNotMatch(service, /\.in\('customer_id', matchingCustomerIds\)/);
  assert.match(service, /const applyDateWindow = request => applyHistoryOrderWindow\(request, startIso, endExclusiveIso\)/);
  assert.match(service, /function applyHistoryOrderWindow\(query, startIso = null, endExclusiveIso = null\)/);
  assert.match(service, /order_date\.gte\.\$\{startIso\}/);
  assert.match(service, /order_date\.lt\.\$\{endExclusiveIso\}/);
  assert.match(service, /return filter \? query\.or\(filter\) : query/);
  assert.match(service, /state\.savedOrders = \[\s*\.\.\.mapped,/);
});

test('search also matches the current linked customer identity', () => {
  assert.match(history, /const orderCustomer = getHistoryCustomer\(o, lookups\)/);
  assert.match(history, /orderCustomer\?\.name/);
  assert.match(history, /orderCustomer\?\.code/);
  assert.match(history, /orderCustomer\?\.phone/);
});

test('text search keeps the selected date filter', () => {
  assert.match(history, /if \(dateMode !== 'all'\)/);
  assert.doesNotMatch(html, /id="history-search-input"[^>]+toàn bộ lịch sử/);
});

test('typing filters locally, coalesces requests and invalidates old searches on date or user changes', () => {
  const input = { value: '5' }, state = { currentUser: {} };
  let pending, renders = 0;
  const calls = [];
  const context = vm.createContext({
    state, document: { getElementById: () => input },
    setTimeout(fn) { pending = fn; return fn; },
    clearTimeout(fn) { if (fn === pending) pending = null; },
    renderHistoryOrders() { renders++; },
    getHistoryDateWindow: () => ({startIso:'start',endExclusiveIso:'end'}),
    dbSearchOrdersForHistory: (...args) => calls.push(args)
  });
  vm.runInContext('let historySearchTimer,historySearchRequestId=0;\n' +
    history.slice(history.indexOf('function cancelHistorySearch('), history.indexOf('function createHistoryLookups(')), context);
  const tick = () => { const fn = pending; pending = null; fn(); };
  for (const value of ['5','57','570','5706']) {
    input.value = value;
    context.scheduleHistorySearch();
    tick();
  }
  assert.equal(renders,4);
  assert.equal(calls.length,0);
  tick();
  assert.deepEqual(calls[0].slice(0,4),['5706','start','end',500]);
  assert.equal(calls[0][4](),true);
  context.cancelHistorySearch();
  assert.equal(calls[0][4](),false);
  context.scheduleHistorySearch();
  tick();
  state.currentUser = {};
  tick();
  assert.equal(calls.length,1);
  input.value = '';
  context.scheduleHistorySearch();
  tick();
  assert.equal(pending,null);
});
