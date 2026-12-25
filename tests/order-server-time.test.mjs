import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const domain = readFileSync(new URL('../js/domain/order-business-date.js', import.meta.url), 'utf8');
const service = readFileSync(new URL('../js/services/supabase.js', import.meta.url), 'utf8');
const invoice = readFileSync(new URL('../js/components/invoice.js', import.meta.url), 'utf8');

function clockHarness(localTime) {
  let tick = 100;
  const RealDate = Date;
  class WrongDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [localTime])); }
    static now() { return new RealDate(localTime).getTime(); }
  }
  const context = vm.createContext({ Date: WrongDate, Intl, performance: { now: () => tick } });
  vm.runInContext(domain.replaceAll('export ', ''), context);
  return { context, advance: ms => { tick += ms; } };
}

test('server clock ignores device dates years ahead/behind and follows Vietnam midnight', () => {
  for (const local of ['2020-01-01T00:00:00Z', '2036-01-01T00:00:00Z']) {
    const clock = clockHarness(local);
    clock.context.setOrderServerTime('2026-12-16T16:59:50Z');
    assert.equal(clock.context.currentBusinessDateTimeInputValue(), '2026-12-16T23:59');
    clock.advance(20000);
    assert.equal(clock.context.currentBusinessDateTimeInputValue(), '2026-12-17T00:00');
    const automatic = clock.context.resolveOrderBusinessDateTimeForSave('2036-01-01T00:00', { useCurrentTime: true });
    assert.equal(automatic.value, '2026-12-17T00:00:00+07:00');
    const manual = clock.context.resolveOrderBusinessDateTimeForSave('2026-12-16T10:30', { useCurrentTime: false });
    assert.equal(manual.value, '2026-12-16T10:30:00+07:00');
    assert.equal(clock.context.resolveOrderBusinessDateTimeForSave('2026-12-18T10:30', {}).ok, false);
  }
});

test('order command delegates automatic timestamps to the database and preserves explicit dates', () => {
  const context = vm.createContext({});
  vm.runInContext(service.slice(service.indexOf('function buildOrderCommand('), service.indexOf('async function recoverCommittedOrderAfterConfirmError')), context);
  assert.equal(context.buildOrderCommand({ date: '2036-01-01T00:00:00Z', useServerTime: true }).date, null);
  assert.equal(context.buildOrderCommand({ date: '2026-12-15T10:30:00+07:00', useServerTime: false }).date, '2026-12-15T10:30:00+07:00');
});

test('simultaneous clock paints share a read but a forced save always uses a fresh server response', async () => {
  const {context} = clockHarness('2040-01-01T00:00:00Z');
  const pending = [];
  Object.assign(context, {isCloudActive:true, getRetentionSessionScope:()=> 'user',
    supabaseClient:{rpc:()=>new Promise(resolve=>pending.push(resolve))}});
  vm.runInContext(service.slice(service.indexOf('let orderClockScope ='),service.indexOf('// Counts only')).replace('export async function','async function'),context);
  const first = context.dbSyncOrderServerTime();
  const shared = context.dbSyncOrderServerTime();
  const save = context.dbSyncOrderServerTime({force:true});
  assert.equal(pending.length,2);
  const now = '2026-12-25T02:01:00.000Z';
  pending[1]({data:now});
  assert.equal((await save).toISOString(),now);
  pending[0]({data:'2026-12-25T01:59:59Z'});
  for (const time of await Promise.all([first,shared])) assert.equal(time.toISOString(),now);
  assert.equal(context.getOrderServerTime().toISOString(),now);
});

test('clock synchronization caches by session, refreshes on save and fails closed on errors', async () => {
  const clock = clockHarness('2036-01-01T00:00:00Z');
  let calls = 0; let scope = 'admin|project'; let fail = false;
  Object.assign(clock.context, { isCloudActive: true,
    getRetentionSessionScope: () => scope,
    supabaseClient: { rpc: async name => {
      assert.equal(name, 'rpc_order_server_time'); calls++;
      return fail ? { error: { message: 'Network error' } } : { data: '2026-12-16T02:00:00Z' };
    } } });
  vm.runInContext(service.slice(service.indexOf("let orderClockScope ="), service.indexOf('// Counts only')).replace('export async function', 'async function'), clock.context);
  assert.equal((await clock.context.dbSyncOrderServerTime()).toISOString(), '2026-12-16T02:00:00.000Z');
  clock.advance(2000);
  assert.equal((await clock.context.dbSyncOrderServerTime()).toISOString(), '2026-12-16T02:00:02.000Z');
  assert.equal(calls, 1);
  await clock.context.dbSyncOrderServerTime({ force: true });
  assert.equal(calls, 2);
  scope = 'accounting|other-project';
  await clock.context.dbSyncOrderServerTime();
  assert.equal(calls, 3);
  fail = true;
  await assert.rejects(clock.context.dbSyncOrderServerTime({ force: true }), /thời gian máy chủ/);
  clock.context.isCloudActive = false;
  await assert.rejects(clock.context.dbSyncOrderServerTime(), /kết nối Cloud/);
});

test('background clock sync updates automatic fields without replacing a manual edit', async () => {
  const clock = clockHarness('2036-01-01T00:00:00Z');
  let complete;
  const input = { value: '', disabled: false, dataset: { autoRefreshOnSave: 'true' } };
  const label = {};
  let tick;
  Object.assign(clock.context, { document: { getElementById: id => id === 'current-date-lbl' ? label : input },
    window: { setTimeout: callback => { tick = callback; } }, clearTimeout: () => {},
    state: { currentUser: {} }, isCloudActive: true,
    dbSyncOrderServerTime: () => new Promise(resolve => { complete = () => {
      clock.context.setOrderServerTime('2026-12-16T02:00:00Z');
      resolve(clock.context.getOrderServerTime());
    }; }) });
  vm.runInContext(invoice.slice(invoice.indexOf('let invoiceClockTimer;'), invoice.indexOf('function createClientUuid(')).replace('export ', ''), clock.context);
  let pending = clock.context.refreshInvoiceServerClock();
  complete(); await pending;
  assert.equal(input.value, '2026-12-16T09:00');
  assert.equal(label.textContent, '16/12/2026');
  clock.advance(60000);
  tick();
  assert.equal(input.value, '2026-12-16T09:01');
  pending = clock.context.refreshInvoiceServerClock();
  input.value = '2026-12-15T10:30';
  input.dataset.autoRefreshOnSave = 'false';
  complete(); await pending;
  assert.equal(input.value, '2026-12-15T10:30');
  assert.equal(input.max, '2026-12-16T09:00');
});

test('draft save writes the server timestamp instead of an incorrect client date', async () => {
  let persisted;
  const context = vm.createContext({ isCloudActive: true, state: { currentUser: { role: 'admin' } },
    findPrintOnlyOrderPriceList: () => null, tableDraftOrdersName: 'draft_orders', console,
    dbSyncOrderServerTime: async () => new Date('2026-12-16T02:30:45.123Z'),
    supabaseClient: { from: table => ({ upsert: async row => { assert.equal(table, 'draft_orders'); persisted = row; return {}; } }) } });
  vm.runInContext(service.slice(service.indexOf('export async function dbSaveOrder('), service.indexOf('export async function dbDeleteOrder(')).replace('export async function', 'async function'), context);
  assert.equal(await context.dbSaveOrder({ id: 'draft-time', date: '2036-01-01T00:00:00Z', status: 'draft', useServerTime: true }), true);
  assert.equal(persisted.created_at, '2026-12-16T02:30:45.123Z');
  await context.dbSaveOrder({ id: 'manual-time', date: '2026-12-15T10:30:00+07:00', status: 'draft', useServerTime: false });
  assert.equal(persisted.created_at, '2026-12-15T10:30:00+07:00');
});

test('Vietnam week and displayed time follow the server across Monday midnight', () => {
  const clock = clockHarness('2036-03-01T00:00:00Z');
  clock.context.setOrderServerTime('2026-12-20T16:59:59Z');
  const before = clock.context.orderWeekWindow();
  assert.equal(before.endExclusive.toISOString(), '2026-12-20T17:00:00.000Z');
  clock.advance(1000);
  const after = clock.context.orderWeekWindow();
  assert.equal(after.start.toISOString(), before.endExclusive.toISOString());
  assert.equal(after.endExclusive.toISOString(), '2026-12-27T17:00:00.000Z');
  assert.equal(clock.context.formatOrderBusinessDateTime(after.start), '21/12/2026 00:00');
});

test('actual confirmation RPC omits the device clock and refuses offline automatic saves', async () => {
  const dates = [];
  const ctx = vm.createContext({ isCloudActive: true, state: { currentUser: { role: 'admin' } },
    findPrintOnlyOrderPriceList: () => null, supabaseClient: { rpc: async (name, { p_order }) => {
      assert.equal(name, 'rpc_confirm_order');
      dates.push(p_order.date);
      return { data: { success: true } };
    } } });
  vm.runInContext(service.slice(service.indexOf('export async function dbConfirmOrder('), service.indexOf('export async function dbAmendOrder(')).replace('export ', ''), ctx);
  const automatic = { date: '2036-01-01T00:00:00Z', useServerTime: true };
  const manual = { date: '2026-12-15T10:30:00+07:00', useServerTime: false };
  await ctx.dbConfirmOrder(automatic);
  await ctx.dbConfirmOrder(manual);
  ctx.isCloudActive = false;
  await assert.rejects(ctx.dbConfirmOrder(automatic), /kết nối Cloud/);
  assert.deepEqual(dates, [null, manual.date]);
});

test('history day, month, year and range have Vietnam midnight boundaries', () => {
  const history = readFileSync(new URL('../js/components/history.js', import.meta.url), 'utf8');
  const { context } = clockHarness('2036-03-01T00:00:00Z');
  const values = { 'history-filter-date': '2024-02-29', 'history-filter-month': '2024-02',
    'history-filter-year': '2024', 'history-filter-from': '2024-02-01', 'history-filter-to': '2024-02-29' };
  context.document = { getElementById: id => ({ value: values[id] }) };
  vm.runInContext(history.slice(history.indexOf('function vietnamDateStart('), history.indexOf('async function reloadHistoryDateWindow(')), context);
  for (const [mode, start, end] of [
    ['date', '2024-02-28', '2024-02-29'], ['month', '2024-01-31', '2024-02-29'],
    ['year', '2023-12-31', '2024-12-31'], ['range', '2024-01-31', '2024-02-29']
  ]) {
    values['history-date-mode'] = mode;
    const window = context.getHistoryDateWindow();
    assert.equal(window.startIso, start + 'T17:00:00.000Z');
    assert.equal(window.endExclusiveIso, end + 'T17:00:00.000Z');
  }
});
