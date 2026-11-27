import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as cashbookDomain from '../js/domain/cashbook.js';

const service = readFileSync(new URL('../js/services/supabase.js', import.meta.url), 'utf8');
const panel = readFileSync(new URL('../js/components/so_quy.js', import.meta.url), 'utf8');
function section(source, from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, from);
  return source.slice(start, end).replace(/^export /gm, '');
}

const day = '2026-11-27';
const start = day + 'T00:00:00.000Z';
const end = '2026-11-28T00:00:00.000Z';
const receipt = { id: 'PT-test', display_number: 42, status: 'completed', transaction_type: 'customer_payment',
  customer_id: 'c1', category: 'Thu tiền khách hàng', partner: 'Đại lý', method: 'cash', value: 500, date: day + 'T12:00:00Z' };
const result = rows => ({ data: { data: rows, opening_net_by_method: { cash: 100 } } });

function harness(rpc) {
  const ctx = vm.createContext({
    ...cashbookDomain, isCloudActive: true, supabaseClient: { rpc },
    state: { currentUser: { role: 'accounting' }, customers: [], suppliers: [], users: [] },
    console: { warn() {} },
    localStorage: {
      getItem() { throw new Error('Browser cache unavailable'); },
      setItem() { throw new Error('Browser cache full'); }
    },
    findSupplierByInput: () => null
  });
  vm.runInContext([
    section(service, 'function readLocalJsonCache(', 'function parseJsonValue('),
    section(service, 'let cashbookRangeRequest =', 'function mapOrderRowForState('),
    section(service, 'function replaceLoadedCashbookWindow(', '// Keep History aligned'),
    section(panel, 'function getCashbookEditRoute(', 'function populateCashbookCounterpartyOptions('),
    section(panel, 'export function getCashbookTransactions(', 'function isEligibleForCloudReceiptRepair('),
    section(panel, 'export function getStartingBalances(', 'export async function saveStartingBalances('),
    section(panel, 'let activeFilters =', 'async function reloadCashbookDateWindow('),
    section(panel, 'function getProcessedData(', '// Get filtered list'),
    "activeFilters.timeMode = 'custom'; activeFilters.startDate = activeFilters.endDate = '" + day + "';"
  ].join('\n'), ctx);
  return ctx;
}

test('accounting sees a linked collection by display number, customer and debt impact with unusable storage', async () => {
  const ctx = harness((name, range) => {
    assert.equal(name, 'rpc_get_cashbook_window');
    assert.equal(range.p_end_exclusive, end);
    return result([receipt, { ...receipt, id: 'VOID-test', status: 'cancelled' }]);
  });
  const actualStart = ctx.getCashbookDateWindow().startIso;
  await ctx.dbLoadCashbookForRange(actualStart, end);
  ctx.applyStartingBalanceRealtimePayload({ new: { cash: 25 } });
  vm.runInContext("Object.assign(activeFilters, {partnerType:'customer', debtImpactNo:false, debtImpactNone:false, searchQuery:'pt-000042'})", ctx);
  const { filteredTransactions, stats } = ctx.getProcessedData();
  assert.deepEqual(Array.from(filteredTransactions, t => t.id), ['PT-test']);
  assert.equal(stats.income, 500);
  assert.equal(stats.balance, 625);
  ctx.applyCashbookRealtimePayload({ eventType: 'UPDATE', new: { ...receipt, value: 600 } });
  assert.equal(ctx.getProcessedData().stats.income, 600);
  ctx.applyCashbookRealtimePayload({ eventType: 'DELETE', old: receipt });
  assert.equal(ctx.getProcessedData().filteredTransactions.length, 0);
});

test('an empty or superseded cashbook window and a session reset cannot bring old vouchers back', async () => {
  let resolveFirst;
  const replies = [new Promise(resolve => { resolveFirst = resolve; }), result([receipt]), result([])];
  const ctx = harness(() => replies.shift());
  const late = ctx.dbLoadCashbookForRange(start, end);
  await ctx.dbLoadCashbookForRange(start, end);
  resolveFirst(result([{ ...receipt, id: 'outdated' }]));
  await late;
  assert.deepEqual(Array.from(ctx.readCashbookRows(), t => t.id), ['PT-test']);
  await ctx.dbLoadCashbookForRange(start, end);
  assert.equal(ctx.readCashbookRows().length, 0);
  ctx.applyCashbookRealtimePayload({ eventType: 'INSERT', new: receipt });
  ctx.clearCashbookView();
  assert.equal(ctx.readCashbookRows().length, 0);
  assert.equal(ctx.state.cashbookOpeningNetByMethod, null);
});
