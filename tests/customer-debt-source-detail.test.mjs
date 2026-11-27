import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { getCashbookDisplayCode } from '../js/domain/cashbook.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = relativePath => fs.readFileSync(path.join(root, relativePath), 'utf8');
const html = read('index.html');
const customerUi = read('js/components/customers.js');
const styles = read('style.css');
const debtSnapshotMigration = read('migrations/0099_customer_debt_order_event_snapshot.sql');

test('customer debt history includes a clickable source-document column and detail modal', () => {
  const historyTable = html.slice(html.indexOf('detail-debt-history-body') - 1800, html.indexOf('detail-debt-history-body') + 200);
  assert.match(historyTable, /<colgroup>[\s\S]*<th>[^<]*ch[^<]*ng t[^<]*<\/th>/i);
  assert.match(html, /id="customer-debt-source-modal"/);
  assert.match(html, /id="customer-debt-source-items"/);
  assert.match(customerUi, /class="customer-debt-source-link"/);
  assert.match(customerUi, /openCustomerDebtSourceDetail\(\{ kind: sourceKind, id: sourceId \}, historyEntry, cust\)/);
});

test('order source links load an authorized snapshot for the exact customer-debt ledger event', () => {
  const resolverStart = customerUi.indexOf('function getCustomerDebtSource');
  const resolverEnd = customerUi.indexOf('function debtSourceMeta', resolverStart);
  const resolver = customerUi.slice(resolverStart, resolverEnd);
  assert.match(resolver, /historyEntry\.orderId \|\| historyEntry\.order_id/);
  assert.match(resolver, /historyEntry\.cashbookTransactionId \|\| historyEntry\.cashbook_transaction_id/);
  assert.match(resolver, /historyEntry\.salesReturnId \|\| historyEntry\.sales_return_id/);
  assert.doesNotMatch(resolver, /note|description|match\(/);
  assert.match(customerUi, /await dbFetchCustomerDebtOrderEventSnapshot\(ledgerId\)/);
  assert.doesNotMatch(resolver, /dbRefreshOrderById/);
  assert.match(customerUi, /String\(rawOrder\.customer_id\) !== String\(eventSnapshot\.customer_id\)/);
  assert.match(customerUi, /transfer_out: 'Đơn trước khi chuyển khỏi khách hàng'/);
  assert.match(customerUi, /Không có bản chụp đơn hàng thuộc khách hàng này/);
  assert.match(debtSnapshotMigration, /public\.can_access_customer\(ledger\.customer_id\)/);
  assert.match(debtSnapshotMigration, /DTX-OAM-OUT-/);
  assert.match(debtSnapshotMigration, /DTX-OAM-IN-/);
  assert.match(debtSnapshotMigration, /amendment\.old_data/);
  assert.match(debtSnapshotMigration, /amendment\.new_data/);
  assert.match(debtSnapshotMigration, /snapshot->>'customer_id' IS DISTINCT FROM ledger\.customer_id/);
  assert.match(customerUi, /await dbReadCashbookDetail\(source\.id\)/);
  assert.doesNotMatch(customerUi, /await dbFetchCashbookTransactions\(\)/);
});

const service = read('js/services/supabase.js');
function cashbookDetailHarness(reply) {
  const ids = [], nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { style: {}, classList: { add() {} } });
    return nodes.get(id);
  };
  const context = vm.createContext({
    state: { currentUser: { role: 'accounting' }, retentionEpoch: 1 }, isCloudActive: true,
    tableCashbookTransactionsName: 'cashbook_transactions', document: { getElementById: node },
    supabaseClient: { from(table) {
      assert.equal(table, 'cashbook_transactions');
      return { select(columns) {
        assert.equal(columns, '*');
        return { eq(key, id) {
          assert.equal(key, 'id'); ids.push(id);
          return { maybeSingle: () => reply(id) };
        }};
      }};
    }},
    getCashbookDisplayCode, safeCreateIcons() {}, formatCurrency: n => String(n),
    escapeCustomerHtml: v => String(v)
  });
  vm.runInContext([
    'let debtSourceRequest = 0;',
    "Object.defineProperty(globalThis, 'localStorage', {get() { throw Error('Storage unavailable'); }});",
    service.slice(service.indexOf('function mapCashbookTransaction('), service.indexOf('export function applyCashbookRealtimePayload(')),
    service.slice(service.indexOf('function selectCashbookTransactionById('), service.indexOf('export async function dbFetchCashbookTransactionById(')).replace('export ', ''),
    customerUi.slice(customerUi.indexOf('function formatExportDateTime('), customerUi.indexOf('function getVnDateInputValue(')),
    customerUi.slice(customerUi.indexOf('function getCustomerDebtSource('), customerUi.indexOf('function renderCustomerDetailSummary('))
  ].join('\n'), context);
  return { context, ids, node, open(id) {
    const entry = { transactionType: 'payment', cashbookTransactionId: id, orderId: 'order-1' };
    return context.openCustomerDebtSourceDetail(context.getCustomerDebtSource(entry), entry, { id: 'customer-1' });
  }};
}
const receipt = { id: 'PT-test', type: 'thu', date: '2026-11-27T09:12:00Z', customer_id: 'customer-1',
  category: 'Thu tiền khách hàng', display_number: 42, value: 785000, status: 'completed', method: 'bank', partner: 'Khách thử' };

test('a linked payment opens the exact Cloud voucher with storage unavailable, even with an associated order', async () => {
  const h = cashbookDetailHarness(() => ({ data: receipt, error: null }));
  await h.open(receipt.id);
  assert.deepEqual(h.ids, [receipt.id]);
  assert.equal(h.node('customer-debt-source-title').innerText, 'Chi tiết phiếu thu PT-000042');
  assert.match(h.node('customer-debt-source-meta').innerHTML, /16:12/);
  assert.match(h.node('customer-debt-source-cashbook').innerHTML, /785000/);
  assert.match(h.node('customer-debt-source-cashbook').innerHTML, /Ngân hàng/);
  assert.equal(h.node('customer-debt-source-cashbook').style.display, 'block');
  assert.equal(h.context.getCustomerDebtSource({transactionType:'order', orderId:'o', cashbookTransactionId:'c'}).kind, 'order');
  assert.equal(h.context.getCustomerDebtSource({transactionType:'return', orderId:'o', salesReturnId:'r', cashbookTransactionId:'c'}).kind, 'return');
  h.context.state.currentUser.role = 'sale';
  assert.equal(h.context.getCustomerDebtSource({transactionType:'payment', orderId:'o', cashbookTransactionId:'c'}).kind, 'order');
});

test('lookup distinguishes no visible row, an expired session, denied access, offline and connection errors', async () => {
  for (const [reply, message] of [
    [() => ({ data:null,error:null }), /Không tìm thấy/],
    [() => ({ status:401,error:{} }), /đăng nhập lại/],
    [() => ({ status:403,error:{code:'42501'} }), /chưa có quyền/],
    [() => ({ status:0,error:{message:'Failed to fetch'} }), /Chưa tải được/],
    [() => Promise.reject(new Error('Network unavailable')), /Chưa tải được/],
    [() => ({ data:{ ...receipt, customer_id:'other' } }), /khách hàng khác/]
  ]) {
    const h = cashbookDetailHarness(reply);
    await h.open(receipt.id);
    assert.match(h.node('customer-debt-source-meta').innerHTML, message);
    assert.equal(h.node('customer-debt-source-cashbook').style.display, 'none');
  }
  const offline = cashbookDetailHarness(() => assert.fail('unexpected read'));
  offline.context.isCloudActive = false;
  await offline.open(receipt.id);
  assert.match(offline.node('customer-debt-source-meta').innerHTML, /Cần kết nối Cloud/);
});

test('a late reply from a previously opened receipt cannot overwrite the selected voucher', async () => {
  let finishFirst;
  const h = cashbookDetailHarness(id => id === 'PT-first' ? new Promise(resolve => { finishFirst = resolve; })
    : { data: { ...receipt, id, display_number: 43 } });
  const first = h.open('PT-first');
  await h.open('PT-second');
  finishFirst({status:500,error:{}});
  await first;
  assert.equal(h.node('customer-debt-source-title').innerText, 'Chi tiết phiếu thu PT-000043');
  assert.equal(h.node('customer-debt-source-cashbook').style.display, 'block');
});

test('source-document modal is read-only and does not alter debt workflows', () => {
  const modalStart = html.indexOf('id="customer-debt-source-modal"');
  const modalEnd = html.indexOf('id="customer-order-export-modal"', modalStart);
  const modal = html.slice(modalStart, modalEnd);
  assert.doesNotMatch(modal, /<(?:form|input|select|textarea)\b/i);

  const detailStart = customerUi.indexOf('async function openCustomerDebtSourceDetail');
  const detailEnd = customerUi.indexOf('export async function openCustomerDetailModal', detailStart);
  const detail = customerUi.slice(detailStart, detailEnd);
  assert.doesNotMatch(detail, /dbRecordCustomerPayment|dbAdjustCustomerDebt|dbSave|\.rpc\(/);
});

test('debt history keeps long document codes inside a compact non-overlapping layout', () => {
  assert.match(html, /class="modal-content customer-detail-modal-content"/);
  assert.match(html, /class="table-container customer-debt-history-scroll"/);
  assert.match(html, /class="table customer-debt-history-table"/);
  assert.match(customerUi, /function getCustomerDebtSourceDisplayCode/);
  assert.match(customerUi, /customer-debt-time-cell/);
  assert.match(styles, /\.customer-debt-history-table\s*\{[\s\S]*?min-width:\s*760px/);
  assert.match(styles, /\.customer-debt-source-link\s*\{[\s\S]*?max-width:\s*100%/);
  assert.match(styles, /\.customer-debt-source-link span\s*\{[\s\S]*?text-overflow:\s*ellipsis/);
});

test('customer detail export button uses the correct Vietnamese label', () => {
  const exportButton = html.match(/<button[^>]*id="btn-open-customer-order-export"[\s\S]*?<\/button>/)?.[0] || '';
  assert.match(exportButton, /Xuất Excel/);
  assert.doesNotMatch(exportButton, /Xu\?t Excel/);
});
