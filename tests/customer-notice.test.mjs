import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { customerSaveIssue } from '../js/components/customer-notice.js';
import { normalizeCustomerPhone } from '../js/domain/customer-query.js';
import { buildRetentionDatabase, asActor, saleId } from './helpers/retention-db.mjs';

const read = file => readFileSync(new URL('../js/' + file, import.meta.url), 'utf8');
const invoice = read('components/invoice.js');
const check = invoice.slice(invoice.indexOf('function quickPhoneRequestIsCurrent'), invoice.indexOf('async function confirmQuickCustomerForInvoice'));
const phone = '0901234567';
const visible = { id: 'one', name: 'Đại lý mẫu', code: 'KH01', phone: '0901.234.567', status: 'active' };
const conflict = customerSaveIssue({ code: '23505', message: 'Phone number already belongs to another customer' });

test('customer errors explain the cause in Vietnamese and never echo database details', () => {
  for (const [message, code, title] of [
    ['Phone number already belongs to another customer', '23505', /Số điện thoại/],
    ['Customer code already exists', '23505', /Mã khách hàng/],
    ['Customer id already exists', '23505', /Hồ sơ bị trùng/],
    ['Customer id, code and name are required', '', /Thiếu thông tin/],
    ['Customer name or code is too long', '', /quá dài/],
    ['Customer manager was not found', '', /người phụ trách/],
    ['403: price list is not available to this user', '42501', /bảng giá/],
    ['403: role cannot create quick customers', '42501', /quyền/],
    ['JWT expired', 'PGRST301', /đăng nhập/],
    ['Failed to fetch', '', /Chưa xác nhận/],
    ['internal database exception', '', /Chưa xác nhận/]
  ]) {
    const issue = customerSaveIssue({ message, code, details: 'private data' });
    assert.match(issue.title, title);
    assert.ok(!JSON.stringify(issue).includes(message));
    assert.doesNotMatch(issue.message, /private data/);
  }
});

function form({ matches = [visible], approved = false, detail = visible } = {}) {
  const input = { value: phone };
  const notices = [];
  const state = { isQuickCustomerMode: true };
  const context = vm.createContext({
    state, quickCustomerSession: 1, isCloudActive: true, invoiceCustomerSearchSequence: 1,
    invoiceSearchScope: () => 'sale', document: { getElementById: () => input }, normalizeCustomerPhone,
    dbFindCustomersByPhone: async () => matches,
    dbFetchInvoiceCustomerDetail: async () => detail,
    showQuickCustomerIssue: async issue => { notices.push(issue); return approved; },
    showQuickPhoneError: (message, title) => notices.push({ message, title }),
    exitQuickCustomerMode: () => { state.isQuickCustomerMode = false; },
    applyInvoiceCustomer: async customer => { state.activeCustomerId = customer.id; },
    showToast() {}
  });
  vm.runInContext(check, context);
  return { state, input, notices, context, run: issue => context.checkQuickCustomerPhone(phone, issue) };
}

test('a visible match requires consent, rechecks the profile and never continues to create another customer', async () => {
  for (const approved of [false, true]) {
    const h = form({ approved });
    assert.equal(await h.run(), false);
    assert.match(h.notices[0].message, /Đại lý mẫu \(KH01\)/);
    assert.equal(h.state.activeCustomerId, approved ? 'one' : undefined);
    assert.equal(h.state.isQuickCustomerMode, !approved);
  }
});

test('a server conflict always keeps the form open if the profile is invisible or lookup fails', async () => {
  for (const failed of [true, false]) {
    const h = form({ matches: [] });
    if (failed) h.context.dbFindCustomersByPhone = async () => { throw new Error('private data'); };
    assert.equal(await h.run(), true);
    assert.equal(await h.run(conflict), false);
    assert.equal(h.notices[0].title, conflict.title);
    assert.equal(h.notices[0].message, conflict.message);
    assert.equal(h.state.isQuickCustomerMode, true);
  }
});

test('ambiguous, inactive, deleted or changed profiles cannot be selected', async () => {
  for (const overrides of [
    { matches: [visible, visible] }, { matches: [{ ...visible, status: 'inactive' }] },
    { detail: null }, { detail: { ...visible, deletedAt: '2026-11-01' } },
    { detail: { ...visible, phone: '0900000000' } }
  ]) {
    const h = form({ approved: true, ...overrides });
    assert.equal(await h.run(), false);
    assert.equal(h.state.isQuickCustomerMode, true);
    assert.ok(h.notices.at(-1).message);
    assert.ok(!h.notices.at(-1).confirmLabel);
  }
});

test('changing the number or reopening the form invalidates pending results', async () => {
  for (const change of [h => { h.input.value = '0987654321'; }, h => { h.context.quickCustomerSession++; }]) {
    const h = form({ approved: true });
    const pending = h.run();
    change(h);
    assert.equal(await pending, false);
    assert.equal(h.notices.length, 0);
  }
});

test('the actual phone filter respects Sale permissions and matches formatted primary numbers only', async () => {
  const db = await buildRetentionDatabase();
  try {
    await db.exec(`INSERT INTO public.customers(id,code,name,phone,managed_by) VALUES
      ('one','KH01','Visible','0901.234 567','retention-sale@test.invalid'),
      ('other','KH02','Hidden','0901.234 568','retention-admin@test.invalid'),
      ('long','KH03','Partial','0901.234 5678','retention-sale@test.invalid')`);
    await asActor(db, saleId);
    const client = {
      from() { return this; }, select() { return this; },
      is(key, value) { assert.equal(key, 'deleted_at'); assert.equal(value, null); return this; },
      regexMatch(key, pattern) { assert.equal(key, 'phone'); this.pattern = pattern; return this; },
      async limit(n) {
        const result = await db.query('SELECT id,code,name,phone,status FROM public.customers WHERE deleted_at IS NULL AND phone ~ $1 LIMIT $2', [this.pattern, n]);
        return { data: result.rows };
      }
    };
    const service = read('services/supabase.js');
    const lookup = service.slice(service.indexOf('export async function dbFindCustomersByPhone'), service.indexOf('export async function dbCreateQuickCustomer'));
    const context = vm.createContext({ isCloudActive: true, supabaseClient: client, tableCustomersName: 'customers',
      state: { currentUser: { role: 'sale' } }, invoiceSearchActorScope: () => 'sale', normalizeCustomerPhone });
    vm.runInContext(lookup.replace('export ', ''), context);
    assert.deepEqual((await context.dbFindCustomersByPhone(phone)).map(x => x.id), ['one']);
    assert.equal((await context.dbFindCustomersByPhone('0901234568')).length, 0);
    await assert.rejects(db.query('SELECT public.rpc_create_quick_customer($1)', [JSON.stringify({
      id: 'new', code: 'KH04', name: 'New', phone: '0901234568'
    })]), error => customerSaveIssue(error).field === 'phone');
  } finally { await db.close(); }
});
