import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../js/services/supabase.js', import.meta.url), 'utf8');
const methods = [
  source.slice(source.indexOf('export async function dbRefreshOrderById('), source.indexOf('export async function dbRefreshSalesReturnById(')),
  source.slice(source.indexOf('function linkedReturnSession('), source.indexOf('export async function dbRecordSalesReturn('))
].join('\n').replace(/^export /gm, '');
const input = {
  orderId: 'HD-01', revision: 'rev-1', expectedTotal: 300, idempotencyKey: 'stable-key', reason: 'Hàng dư',
  items: [{ saleItemId: 'line-T', quantity: 2, deductionPercent: 0 }, { saleItemId: 'line-D', quantity: 1, deductionPercent: 5 }]
};
const context = {
  id: 'HD-01', revision: 'rev-1', customerId: 'C1', status: 'partially_returned', returnedAmount: 300,
  items: [{ id: 'line-T' }, { id: 'line-D' }],
  returns: [{ id: 'TRA-01', saleId: 'HD-01', createdBy: 'u1', status: 'completed', items: input.items }]
};
const completed = { success: true, order_id: 'HD-01', return_id: 'TRA-01', status: 'completed' };

function setup(rpc, role = 'accounting') {
  const calls = [];
  const state = {
    currentUser: { id: 'u1', role }, users: [{ id: 'u1', displayName: 'Kế toán' }], retentionEpoch: 1,
    savedOrders: [{ id: 'HD-02' }, { id: 'HD-01', status: 'settled' }],
    salesReturns: [{ id: 'TRA-01', orderId: 'HD-01' }, { id: 'other', saleId: 'HD-02' }, { id: 'independent', saleId: null }]
  };
  const client = {
    rpc: async (name, args) => {
      calls.push([name, JSON.parse(JSON.stringify(args))]);
      return rpc(name, args);
    },
    from(table) { assert.equal(table, 'orders'); return this; },
    select() { return this; },
    eq(key, id) { assert.deepEqual([key, id], ['id', 'HD-01']); return this; },
    maybeSingle: async () => ({ data: { id: 'HD-01', status: 'partially_returned', returnedAmount: 300, customerId: 'C1' } })
  };
  const api = vm.createContext({
    isCloudActive: true, supabaseClient: client, state, tableOrdersName: 'orders',
    cacheOrdersLocally: orders => { state.cachedOrders = orders; },
    saveSalesReturns: returns => { state.cachedReturns = returns; },
    mapOrderRowForState: row => row,
    dbRefreshCustomerFinancialState: async (id, options) => {
      assert.equal(id, 'C1');
      assert.equal(options.includeHistory, true);
      return { id, debt: 200 };
    }
  });
  vm.runInContext(methods, api);
  return { api, state, calls };
}

test('fresh order context, credit-only submission and cancellation use their exact RPC contracts', async () => {
  const cancelled = { ...completed, status: 'cancelled' };
  const responses = [context, completed, cancelled];
  const { api, calls } = setup(() => ({ data: responses.shift() }));
  assert.equal(await api.dbGetLinkedReturnContext('HD-01'), context);
  const unsafe = { ...input, customerId: 'C2', paymentMethod: 'bank',
    items: input.items.map(item => ({ ...item, quantity: String(item.quantity), refundPrice: 1, southBase: 'A' })) };
  assert.equal(await api.dbSubmitLinkedReturn(unsafe), completed);
  assert.equal(await api.dbVoidLinkedReturn('TRA-01', ' Lập nhầm '), cancelled);
  assert.deepEqual(calls, [
    ['rpc_linked_return_context', { p_order_id: 'HD-01' }],
    ['rpc_submit_linked_return', { p_input: { ...input, paymentMethod: 'cash' } }],
    ['rpc_cancel_sales_return', { p_return_id: 'TRA-01', p_reason: 'Lập nhầm' }]
  ]);
});

test('rejects wrong roles, offline writes and mismatched server data without a fallback', async () => {
  const { api, state, calls } = setup(() => ({ data: context }), 'sale');
  await assert.rejects(api.dbSubmitLinkedReturn(input), /kế toán/);
  state.currentUser.role = 'admin';
  api.isCloudActive = false;
  await assert.rejects(api.dbVoidLinkedReturn('TRA-01', 'Lập nhầm'), /kết nối/);
  assert.equal(calls.length, 0);
  api.isCloudActive = true;
  await assert.rejects(api.dbGetLinkedReturnContext('HD-02'), /không khớp/);
  assert.equal(calls.length, 1);
});

test('localized rejections and uncertain responses have distinct retry semantics', async () => {
  const errors = [
    { error: { code: 'P0001', message: 'Trả hàng. Đơn đã thay đổi.' } },
    { error: { code: 'P0001', message: 'Returned quantity exceeds remaining sold quantity for item 42' } },
    { error: { code: 'PGRST202' } },
    { error: { message: 'Failed to fetch' } },
    { data: { ...completed, order_id: 'HD-02' } },
    { data: null }
  ];
  const { api, calls } = setup(() => errors.shift());
  for (const [message, rejected] of [
    [/^Trả hàng\. Đơn đã thay đổi\.$/, true], [/Số lượng trả vượt/, true], [/chưa cập nhật/, true],
    [/Chưa xác nhận/, false], [/Chưa xác nhận/, false], [/Chưa xác nhận/, false]
  ]) {
    await assert.rejects(api.dbSubmitLinkedReturn(input), error => error.rejected === rejected && message.test(error.message));
  }
  assert.ok(calls.every(([name, args]) => name === 'rpc_submit_linked_return' && args.p_input.idempotencyKey === input.idempotencyKey));
});

test('refresh replaces only the selected order’s returns, retaining voids and the current customer ledger', async () => {
  const { api, state } = setup(() => ({ data: context }));
  const result = await api.dbRefreshLinkedReturnState('HD-01', 'C1');
  assert.equal(result.customer.debt, 200);
  assert.equal(result.order.returnedAmount, 300);
  assert.equal(result.returns[0].creatorName, 'Kế toán');
  assert.equal(state.cachedOrders.length, 2);
  assert.equal(state.cachedOrders.find(row => row.id === 'HD-01').status, 'partially_returned');
  assert.deepEqual(state.cachedReturns.map(row => row.id).sort(), ['TRA-01', 'independent', 'other']);
  api.supabaseClient.maybeSingle = async () => ({ data: { ...result.order, status: 'settled', returnedAmount: 0 } });
  api.supabaseClient.rpc = async () => ({ data: { ...context, status: 'settled', returnedAmount: 0,
    returns: [{ ...context.returns[0], status: 'cancelled' }] } });
  await api.dbRefreshLinkedReturnState('HD-01', 'C1');
  assert.equal(state.cachedReturns.length, 3);
  assert.equal(state.cachedReturns.find(row => row.id === 'TRA-01').status, 'cancelled');
});

test('session changes while reading do not populate new order or return caches', async () => {
  const { api, state } = setup(() => ({ data: context }));
  const pending = api.dbRefreshLinkedReturnState('HD-01', 'C1');
  state.retentionEpoch += 1;
  await assert.rejects(pending, /Phiên làm việc đã thay đổi/);
  assert.equal(state.cachedOrders, undefined);
  assert.equal(state.cachedReturns, undefined);
});
