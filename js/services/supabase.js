import { state } from '../state.js';
import { withAuthTimeout } from '../domain/auth-timeout.js';
import { setOrderServerTime, getOrderServerTime, orderWeekWindow } from '../domain/order-business-date.js?v=20261230-purchase-tn-v1';
import { normalizeCustomerPhone } from '../domain/customer-query.js';
import { normalizeNewCustomerPriceListId } from '../domain/customer-creation.js';
import { fetchCustomerOrderWindow } from '../domain/customer-order-window.js';
import { createApplicationEgressReporter } from '../domain/application-egress.js';
import { COMPANY_SUPABASE_URL, COMPANY_SUPABASE_KEY, defaultProducts } from '../config.js';
import { showToast, updateDbStatusUI, isSameUser, getRevenueAttributes, getBrandById } from '../utils.js';
import { rawMaterialsSeed } from '../components/goods_seed.js';
import { normalizePriceListType, filterPriceListsForUser, canUserViewPriceList, canUserUsePriceListForCustomer } from '../domain/pricing.js?v=20261230-purchase-tn-v1';
import { isPrintOnlyPriceList } from '../domain/invoice-discount.js?v=20261230-purchase-tn-v1';
import { collectAllPages } from '../domain/pagination.js';
import { createListReader } from './list-delta.js';
import { createEgressMeter } from '../domain/egress-metrics.js?v=20261230-purchase-tn-v1';
import { getCustomerDebtPostingDate, mergeCustomerDebtHistory } from '../domain/customer-debt.js?v=20261230-purchase-tn-v1';
import { purgeGhostCustomerReceipts } from '../domain/cashbook.js?v=20261230-purchase-tn-v1';
import { loadAuthorizedPricingCache, saveAuthorizedPricingCache } from './pricing-cache.js?v=20261230-purchase-tn-v1';
import { clearRetainedHistoryCaches, openingDebtRow } from '../domain/data-retention.js';
import { prepareStagedRetentionBackup } from './retention-download.js?v=20261230-purchase-tn-v1';

export let supabaseClient = null;
export let isCloudActive = false;

let orderClockScope = '';
let orderClockSyncedAt = -Infinity;
let pendingClock = null;
let clockClient = null;
export async function dbSyncOrderServerTime({ force = false } = {}) {
  if (!isCloudActive || !supabaseClient) throw new Error('Cần kết nối Cloud để lấy đúng thời gian lên đơn.');
  const scope = getRetentionSessionScope();
  const client = supabaseClient;
  if (!force && client === clockClient && scope === orderClockScope && performance.now() - orderClockSyncedAt < 60000) {
    const cached = getOrderServerTime();
    if (cached) return cached;
  }
  if (!force && pendingClock?.scope === scope && pendingClock.client === client) return pendingClock.promise;
  const task = { scope, client };
  if (pendingClock?.client === client && pendingClock.scope === scope) pendingClock.next = task;
  pendingClock = task;
  task.promise = (async () => {
    const { data, error } = await client.rpc('rpc_order_server_time');
    if (error) throw new Error('Chưa lấy được thời gian máy chủ. Vui lòng thử lưu lại.');
    if (client !== supabaseClient || scope !== getRetentionSessionScope()) throw new Error('Phiên đăng nhập đã thay đổi. Vui lòng thử lại.');
    if (task.next) return task.next.promise;
    if (task !== pendingClock) throw new Error('Vui lòng đồng bộ lại thời gian máy chủ.');
    setOrderServerTime(data);
    clockClient = client;
    orderClockScope = scope;
    orderClockSyncedAt = performance.now();
    return getOrderServerTime();
  })();
  try { return await task.promise; }
  finally { if (pendingClock === task) pendingClock = null; }
}

// Counts only this Supabase client's HTTP responses. Realtime WebSocket and
// static assets remain visible in the Supabase Usage dashboard, not here.
const supabaseEgressMeter = createEgressMeter();
const applicationEgressReporter = createApplicationEgressReporter({
  snapshot: getSupabaseEgressSnapshot,
  rpc: (name,args) => supabaseClient.rpc(name,args),
  actor: () => isCloudActive && state.currentUser?.authUserId ? String(state.currentUser.authUserId) : ''
});
let retentionProjectUrl = '';
let activeLists;

// A change delivered while the corresponding snapshot is being fetched must
// not be overwritten by the older response. Revalidate the complete group.
const listChanges = new Map();
function markListChange(kind) {
  listChanges.set(kind, (listChanges.get(kind) || 0) + 1);
}
async function readStableList(kind, load) {
  const session = listSession();
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = listChanges.get(kind);
    const result = await load();
    if (!session.current()) throw new Error('Phiên dữ liệu đã thay đổi.');
    if (before === listChanges.get(kind)) return result;
  }
  throw new Error('Dữ liệu đang thay đổi liên tục. Vui lòng tải lại.');
}

function listSession() {
  const client = supabaseClient, user = state.currentUser, epoch = state.retentionEpoch;
  const scope = JSON.stringify([retentionProjectUrl, currentPricingScope(), epoch]);
  const current = () => isCloudActive && client === supabaseClient && user === state.currentUser &&
    scope === JSON.stringify([retentionProjectUrl, currentPricingScope(), state.retentionEpoch]);
  if (!activeLists?.current()) {
    const read = user?.authUserId && retentionProjectUrl && Number.isSafeInteger(epoch)
      && tableOrdersName === 'orders' && typeof structuredClone === 'function' && globalThis.crypto?.subtle
      ? createListReader() : null;
    activeLists = { current, read: async (kind, filters, legacy) => {
      const rows = await (read ? read(client, kind, filters, legacy, current) : legacy());
      if (!current()) throw new Error('Phiên dữ liệu đã thay đổi.');
      return rows;
    }};
  }
  return activeLists;
}

function retentionAwareFetch(input, init = {}) {
  const url = typeof input === 'string' ? input : String(input?.url || input || '');
  const isRest = url.includes('/rest/v1/');
  const epochAtStart = state.retentionEpoch;
  const headers = new Headers(init.headers || input?.headers || {});
  if (isRest && epochAtStart !== null) headers.set('x-retention-epoch', String(epochAtStart));
  const request = supabaseEgressMeter.fetch(input, { ...init, headers, ...(isRest ? { cache: 'no-store' } : {}) });
  return (url.includes('/auth/v1/') ? withAuthTimeout(request) : request)
    .then(response => {
      if (isRest && !url.includes('/rpc/rpc_retention_status') && state.retentionEpoch !== epochAtStart) {
        throw new Error('RETENTION_EPOCH_CHANGED: Phiên dữ liệu đã đổi. Hãy tải lại màn hình.');
      }
      return response;
    });
}

let pendingRetention;
export async function syncRetentionState({ force = false } = {}) {
  if (!supabaseClient || !state.currentUser) return { available: false };
  const client = supabaseClient; const user = state.currentUser; const project = retentionProjectUrl;
  if (!force && pendingRetention?.client === client && pendingRetention.user === user
      && pendingRetention.project === project) return pendingRetention.promise;
  const task = { client, user, project, promise: readRetentionStatus(client, user, project) };
  pendingRetention = task;
  try { return await task.promise; }
  finally { if (task === pendingRetention) pendingRetention = null; }
}

async function readRetentionStatus(client, user, project) {
  const { data, error } = await client.rpc('rpc_retention_status');
  if (client !== supabaseClient || user !== state.currentUser || project !== retentionProjectUrl) throw new Error('Phiên đăng nhập đã thay đổi.');
  const markerKey = `billing_retention_epoch:${project}`;
  let storedEpoch = 0;
  try { storedEpoch = Number(localStorage.getItem(markerKey) || 0); } catch (_) { /* optional storage */ }
  if (error) {
    if (['PGRST202', '42883'].includes(error.code) && !storedEpoch && !state.retentionAvailable) {
      state.retentionAvailable = false;
      return { available: false };
    }
    throw new Error('Không thể xác minh mốc dữ liệu còn lưu. Hãy kết nối lại trước khi tiếp tục.');
  }
  const epoch = Number(data.epoch);
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error('Phiên dữ liệu máy chủ không hợp lệ.');
  const initialSync = state.retentionEpoch === null;
  if (!initialSync && epoch < state.retentionEpoch) throw new Error('Phiên dữ liệu đã thay đổi.');
  const changed = epoch !== (initialSync ? storedEpoch : state.retentionEpoch);
  state.retentionAvailable = true;
  state.retentionEpoch = epoch;
  state.retentionCutoff = data.cutoff || null;
  try {
    if (changed) clearRetainedHistoryCaches(localStorage);
    localStorage.setItem(markerKey, String(epoch));
  } catch (_) { /* storage failure cannot restore purged records */ }
  if (changed) {
    activeLists = null;
    for (const domain of ['savedOrders', 'customers', 'salesReturns', 'cashbookTransactions', 'purchases', 'suppliers']) state[domain] = [];
    clearCashbookView();
    state.cloudLoadStatus = {};
    state.customerSnapshotScope = '';
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('billing-retention-changed', { detail: { ...data, initial_sync: initialSync } }));
  }
  return { ...data, changed };
}

async function retentionRpc(name, args = {}) {
  if (!isCloudActive || !supabaseClient) throw new Error('Chức năng này cần kết nối Supabase.');
  const client = supabaseClient; const user = state.currentUser;
  const { data, error } = await client.rpc(name, args);
  if (client !== supabaseClient || user !== state.currentUser) throw new Error('Phiên đăng nhập đã thay đổi. Hãy kiểm tra kết quả trên tài khoản đã thực hiện.');
  if (error) {
    if (['PGRST202', '42883'].includes(error.code)) throw new Error(
      ['rpc_start_retention_backup', 'rpc_stage_retention_backup_table', 'rpc_finish_retention_backup', 'rpc_retention_backup_parts', 'rpc_release_retention_backup'].includes(name)
        ? 'Máy chủ chưa cài luồng sao lưu theo từng phần. Cần cập nhật migration 0121.'
        : ['rpc_hold_retention_warnings', 'rpc_retention_review_orders'].includes(name)
        ? 'Máy chủ chưa cài chức năng giữ chứng từ đối soát. Cần cập nhật migration 0118.'
        : 'Máy chủ chưa cài đầy đủ chức năng. Cần cập nhật migration 0106–0114.');
    throw error;
  }
  return data;
}
export function getRetentionSessionScope() {
  if (!supabaseClient || !state.currentUser) return '';
  return `${retentionProjectUrl}|${state.currentUser.authUserId || state.currentUser.id || ''}`;
}
export const dbPreviewMonthlyRetention = includeArchive => retentionRpc('rpc_preview_monthly_retention', { p_include_archive: includeArchive });
export async function dbPrepareMonthlyRetention(requestKey, includeArchive = false, onProgress) {
  if (includeArchive) throw new Error('Nhật ký lưu trữ cũ không thuộc phạm vi sao lưu trên web.');
  const scope = getRetentionSessionScope();
  const assertScope = () => {
    if (!scope || getRetentionSessionScope() !== scope) throw new Error('Phiên đăng nhập đã thay đổi. Hãy tạo lại bản sao trên tài khoản ban đầu.');
  };
  const result = await prepareStagedRetentionBackup(async (name, args) => {
    assertScope(); const data = await retentionRpc(name, args); assertScope(); return data;
  }, requestKey, onProgress);
  assertScope(); return result;
}
export const dbReleaseRetentionBackup = jobId => retentionRpc('rpc_release_retention_backup', { p_id: jobId });
export const dbRetentionJob = jobId => retentionRpc('rpc_retention_job', { p_job_id: jobId });
export const dbHoldRetentionWarnings = includeArchive => retentionRpc('rpc_hold_retention_warnings', { p_include_archive: includeArchive });
export const dbRetentionReviewOrders = (offset = 0) => retentionRpc('rpc_retention_review_orders', { p_offset: offset, p_limit: 25 });
export async function dbExecuteMonthlyRetention(jobId, backupSha256, confirmation) {
  const scope = getRetentionSessionScope();
  const result = await retentionRpc('rpc_execute_monthly_retention', { p_job_id: jobId, p_backup_sha256: backupSha256, p_confirmation: confirmation });
  if (result?.verified !== true || getRetentionSessionScope() !== scope) throw new Error('Chưa xác nhận được kết quả xóa. Hãy kiểm tra kết quả trên tài khoản đã thực hiện.');
  const job = await dbRetentionJob(jobId);
  if (getRetentionSessionScope() !== scope || job?.job_id !== jobId || job.state !== 'completed'
    || !job.completed_at || job.backup_sha256 !== backupSha256 || job.result?.verified !== true
    || !Number.isSafeInteger(job.result.epoch) || job.result.epoch < 1) {
    throw new Error('Database chưa ghi nhận xóa hoàn tất. Chưa thể báo xóa thành công; hãy bấm Kiểm tra kết quả.');
  }
  const status = await syncRetentionState({ force: true });
  if (getRetentionSessionScope() !== scope || status.epoch < job.result.epoch
    || !(Date.parse(status.cutoff) >= Date.parse(job.cutoff))) {
    throw new Error('Chưa đối chiếu được mốc dữ liệu sau xóa. Hãy bấm Kiểm tra kết quả trước khi tiếp tục.');
  }
  return job.result;
}
export const dbRecordIndependentReturn = input => retentionRpc('rpc_record_independent_return', { p_input: input });
export const dbListIndependentReturns = input => retentionRpc('rpc_list_independent_returns', { p_input: input });
export const dbDealerSupportProducts = (search = '', offset = 0) => retentionRpc('rpc_dealer_support_products', { p_search: search, p_offset: offset, p_limit: 25 });
export const dbSetDealerSupportProducts = changes => retentionRpc('rpc_set_dealer_support_products', { p_changes: changes });
export const dbDealerSupportHistory = (customerId, offset = 0) => retentionRpc('rpc_dealer_support_history', { p_customer_id: customerId, p_offset: offset, p_limit: 25 });
export async function getSupabaseEgressSnapshot() {
  await supabaseEgressMeter.flush();
  return supabaseEgressMeter.snapshot();
}
export function resetSupabaseEgressMetrics() {
  supabaseEgressMeter.reset();
  applicationEgressReporter.reset();
}

export const reportApplicationEgress = () => applicationEgressReporter.flush();
export async function dbAdminSystemStatus(refresh = false) {
  if (state.currentUser?.role !== 'admin') throw new Error('Chỉ Admin được xem tình trạng hệ thống.');
  if (!isCloudActive || !supabaseClient) throw new Error('Cần kết nối Cloud để xem tình trạng hệ thống.');
  const {data,error}=await supabaseClient.rpc('rpc_admin_system_status',{p_refresh:refresh===true});
  if(error)throw new Error(['PGRST202','42883'].includes(error.code)?'Cloud chưa có bản cập nhật tình trạng hệ thống 0132.':error.message);
  return data;
}

export function resetAuthenticatedBusinessState() {
  activeLists = null;
  pendingClock = clockClient = null;
  applicationEgressReporter.reset();
  clearCashbookView();
  for (const domain of [
    'products', 'payrollProductGroups', 'brands', 'savedOrders', 'customers',
    'cashbookTransactions', 'suppliers', 'purchases', 'rawMaterials',
    'semiFinished', 'recipes', 'productionLogs', 'finishedGoodsStock',
    'salesReturns', 'invoiceItems', 'pricelists', 'allPricelists',
    'priceListItems', 'allPriceListItems', 'users'
  ]) state[domain] = [];
  state.customerSnapshotScope = '';
  state.activeCustomerId = '';
  state.activeCustomerBrand = 'Tất cả';
  state.isQuickCustomerMode = false;
  state.cloudLoadStatus = {};
  state.dashboardFilter.customerId = 'all';
  const dashboardCustomerSearch = globalThis.document?.getElementById('dashboard-customer-search-input');
  if (dashboardCustomerSearch) dashboardCustomerSearch.value = '';
  const dashboardCustomerClear = globalThis.document?.getElementById('btn-clear-customer-search');
  if (dashboardCustomerClear) dashboardCustomerClear.style.display = 'none';
  state.pricingSnapshotActorId = '';
  state.pricingSnapshotRole = '';
  state.pricingSnapshotSource = '';
  state.pricingSnapshotComplete = false;
  state.pricingSnapshotCachedAt = '';
  state.pricingSnapshotRevision = '';
  state.selectedPriceListIds = [];
  for (const id of ['dealer-support-history-body', 'dealer-support-summary', 'dealer-support-history-status', 'dealer-support-products', 'dealer-support-config-status']) {
    globalThis.document?.getElementById(id)?.replaceChildren?.();
  }
  try { localStorage.removeItem('billing_system_customers'); } catch (_error) { /* optional browser cache */ }
}

const ORDER_CACHE_KEY = 'billing_system_orders';
const ORDER_CACHE_MAX_ITEMS = 120;
const ORDER_CACHE_MAX_JSON_CHARS = 750000;

function readLocalJsonCache(key, fallback) {
  try {
    const stored = localStorage.getItem(key);
    return stored ? JSON.parse(stored) : fallback;
  } catch (error) {
    console.warn(`Could not read the ${key} browser cache:`, error?.message || error);
    return fallback;
  }
}

function writeLocalJsonCache(key, value, reclaimSpace) {
  try {
    const payload = JSON.stringify(value);
    try {
      localStorage.setItem(key, payload);
    } catch (error) {
      if (error?.name !== 'QuotaExceededError' || !reclaimSpace?.()) throw error;
      localStorage.setItem(key, payload);
    }
    return true;
  } catch (error) {
    // Browser storage is an optional offline cache. A quota or privacy-mode
    // error must never turn a successful Cloud read into a failed data load.
    console.warn(`Could not update the ${key} browser cache:`, error?.message || error);
    return false;
  }
}

function parseJsonValue(value, fallback) {
  if (typeof value !== 'string') return value ?? fallback;
  try {
    return JSON.parse(value);
  } catch (_error) {
    return fallback;
  }
}

function getCustomerCacheScope() {
  const user = state.currentUser;
  if (!user) return '';
  return [user.authUserId || user.id || '', user.role || '', user.companyId || ''].join('|');
}

const SCOPED_CUSTOMER_CACHE_PREFIX = 'billing_system_customers__';

function getScopedCustomerCacheKey(scope = getCustomerCacheScope()) {
  return scope ? `${SCOPED_CUSTOMER_CACHE_PREFIX}${encodeURIComponent(scope)}` : '';
}

function readScopedCustomerCache(scope = getCustomerCacheScope()) {
  const key = getScopedCustomerCacheKey(scope);
  if (!key) return [];
  const cached = readLocalJsonCache(key, []);
  return Array.isArray(cached) ? cached : [];
}

function writeCustomerCache(customers) {
  const key = getScopedCustomerCacheKey();
  if (!key) return;

  // Return documents are loaded from Cloud when opening customer details.
  const snapshot = customers.map(({ returnDocuments, ...customer }) => customer);
  writeLocalJsonCache(key, snapshot, () => {
    let removed = false;
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const cachedKey = localStorage.key(index);
      if (cachedKey !== key && cachedKey?.startsWith(SCOPED_CUSTOMER_CACHE_PREFIX)) {
        localStorage.removeItem(cachedKey);
        removed = true;
      }
    }
    return removed;
  });
}

export function cacheCustomersLocally() {
  if (isCloudActive) {
    writeCustomerCache(state.customers);
  } else {
    // In local mode this is the persistent copy, so write failures must surface.
    localStorage.setItem('billing_system_customers', JSON.stringify(state.customers));
  }
}

// Cloud is authoritative. This browser copy is only a bounded fallback cache and
// must never make a successful Cloud write look like a failed business action.
export function cacheOrdersLocally(orders = state.savedOrders) {
  const source = Array.isArray(orders) ? orders : [];
  const seen = new Set();
  const byNewest = [...source].sort((left, right) =>
    new Date(right?.date || right?.createdAt || 0) - new Date(left?.date || left?.createdAt || 0));
  const prioritized = [
    ...byNewest.filter(order => order?.status === 'draft'),
    ...byNewest.filter(order => order?.status !== 'draft')
  ].filter(order => {
    const key = String(order?.id || '');
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, ORDER_CACHE_MAX_ITEMS);

  try {
    let snapshot = prioritized;
    let payload = JSON.stringify(snapshot);
    while (payload.length > ORDER_CACHE_MAX_JSON_CHARS && snapshot.length > 1) {
      snapshot = snapshot.slice(0, Math.max(1, Math.floor(snapshot.length / 2)));
      payload = JSON.stringify(snapshot);
    }
    if (payload.length > ORDER_CACHE_MAX_JSON_CHARS) payload = '[]';

    try {
      localStorage.setItem(ORDER_CACHE_KEY, payload);
    } catch (error) {
      // Replacing an oversized legacy value can fail while that value still
      // occupies the quota. Remove only this disposable cache and retry once.
      localStorage.removeItem(ORDER_CACHE_KEY);
      localStorage.setItem(ORDER_CACHE_KEY, payload);
    }
    return true;
  } catch (error) {
    console.warn('Could not update the bounded order browser cache:', error?.message || error);
    return false;
  }
}

function removeStorageKeysByPrefix(storage, prefixes) {
  if (!storage) return;
  for (let i = storage.length - 1; i >= 0; i -= 1) {
    const key = storage.key(i);
    if (key && prefixes.some(prefix => key.startsWith(prefix))) {
      storage.removeItem(key);
    }
  }
}

export function clearSupabaseAuthStorage() {
  const authKeyPrefixes = ['sb-', 'supabase.auth.token'];
  removeStorageKeysByPrefix(localStorage, authKeyPrefixes);
  removeStorageKeysByPrefix(sessionStorage, authKeyPrefixes);
}

// Tên các bảng trên cơ sở dữ liệu (tự động điều chỉnh dựa trên sự tồn tại của tiền tố wl_)
export let tableProductsName = 'products';
export let tablePayrollProductGroupsName = 'payroll_product_groups';
export let tableOrdersName = 'orders';
export let tableDraftOrdersName = 'draft_orders';
export let tableCustomersName = 'customers';
export let tablePricelistsName = 'pricelists';
export let tablePriceListItemsName = 'price_list_items';
// Authorization profiles linked to Supabase Auth. Never query legacy users.password.
export let tableUsersName = 'profiles';
export let tableBrandsName = 'brands';
export let tableCashbookTransactionsName = 'cashbook_transactions';
export let tableStartingBalancesName = 'starting_balances';
export let tableRawMaterialsName = 'raw_materials';
export let tableSemiFinishedName = 'semi_finished';
export let tableRecipesName = 'recipes';
export let tableProductionLogsName = 'production_logs';
export let tableFinishedGoodsStockName = 'finished_goods_stock';
export let tableSalesReturnsName = 'sales_returns';
export let tableSalesReturnItemsName = 'sales_return_items';
export let tableOrderItemsName = 'order_items';
export let tableCustomerDebtTransactionsName = 'customer_debt_transactions';
export let tableCustomerDebtAmendmentVoidsName = 'customer_debt_amendment_voids';
export let tableCustomerAssignmentsName = 'customer_assignments';
export let tableCommissionRulesName = 'commission_rules';
export let tableCommissionTransactionsName = 'commission_transactions';


export function setCloudActive(active) {
  isCloudActive = active;
}

export async function getMaintenanceStatus() {
  if (!isCloudActive || !supabaseClient) {
    throw new Error('Không thể kiểm tra trạng thái bảo trì khi chưa kết nối Cloud.');
  }
  const { data, error } = await supabaseClient.rpc('rpc_get_maintenance_status');
  if (error) {
    const code = String(error.code || '').toUpperCase();
    const message = String(error.message || '').toLowerCase();
    const migrationMissing = ['PGRST202', '42883'].includes(code)
      || (message.includes('rpc_get_maintenance_status') && message.includes('schema cache'));
    if (migrationMissing) {
      return {
        enabled: false,
        message: 'Chế độ bảo trì chưa được cài đặt trên Cloud.',
        updatedAt: null,
        updatedBy: null,
        available: false
      };
    }
    throw error;
  }
  return {
    enabled: data?.enabled === true,
    message: String(data?.message || 'Hệ thống đang bảo trì. Vui lòng quay lại sau.'),
    updatedAt: data?.updated_at || null,
    updatedBy: data?.updated_by || null,
    ...(typeof data?.can_view_dashboard==='boolean'?{dashboardAccess:data.can_view_dashboard}:{}),
    ...(typeof data?.can_view_south_inventory === 'boolean' ? {southAccess: data.can_view_south_inventory} : {}),
    available: true
  };
}

export async function setMaintenanceMode(enabled, message = '') {
  if (!isCloudActive || !supabaseClient) {
    throw new Error('Cần kết nối Cloud để thay đổi chế độ bảo trì.');
  }
  const { data, error } = await supabaseClient.rpc('rpc_set_maintenance_mode', {
    p_enabled: enabled === true,
    p_message: String(message || '').trim()
  });
  if (error) throw error;
  return {
    enabled: data?.enabled === true,
    message: String(data?.message || ''),
    updatedAt: data?.updated_at || null,
    updatedBy: data?.updated_by || null
  };
}

// Tải dữ liệu dự phòng từ LocalStorage khi mất kết nối mạng
export function loadLocalStorageBackup() {
  const storedProducts = localStorage.getItem('billing_system_products');
  const storedOrders = localStorage.getItem('billing_system_orders');
  
  if (storedProducts && JSON.parse(storedProducts).length > 0) {
    state.products = JSON.parse(storedProducts);
  } else {
    state.products = [...defaultProducts];
    localStorage.setItem('billing_system_products', JSON.stringify(state.products));
  }
  
  if (storedOrders) {
    state.savedOrders = JSON.parse(storedOrders);
  } else {
    state.savedOrders = [];
    cacheOrdersLocally(state.savedOrders);
  }

  const storedCustomers = localStorage.getItem('billing_system_customers');
  if (storedCustomers && JSON.parse(storedCustomers).length > 0) {
    state.customers = JSON.parse(storedCustomers);
  } else {
    state.customers = [];
    localStorage.setItem('billing_system_customers', JSON.stringify(state.customers));
  }

  const storedSuppliers = localStorage.getItem('billing_system_suppliers');
  if (storedSuppliers && JSON.parse(storedSuppliers).length > 0) {
    state.suppliers = JSON.parse(storedSuppliers);
  } else {
    state.suppliers = [
      { id: 'supplier-abs', code: 'NCC001', name: 'CÔNG TY CỔ PHẦN ABS JAPAN', phone: '088.603.7878', address: 'Tiên Kha - Phúc Thịnh - Hà Nội', debt: 0, notes: 'Nhà máy cung cấp sơn chính hãng Nano10*' }
    ];
    localStorage.setItem('billing_system_suppliers', JSON.stringify(state.suppliers));
  }

  // Identity and role are never restored from browser-controlled storage.
  localStorage.removeItem('billing_system_users');
  state.users = [];

  // Price-list data is permission-sensitive and must never survive a user
  // switch in browser storage. Keep only non-secret bootstrap lists in memory.
  localStorage.removeItem('billing_system_pricelists');
  localStorage.removeItem('billing_system_price_list_items');
  state.pricelists = [
      {
        id: 'pl-02',
        name: 'Bảng giá 02',
        brandDiscounts: {
          'Nano10*': 74.7,
          'Hatacco nano': 0,
          'mutsutec': 0,
          'tdkaw': 0,
          'cova': 0,
          'festivanano': 0
        }
      },
      {
        id: 'pl-03',
        name: 'Bảng giá 03',
        brandDiscounts: {
          'Nano10*': 76,
          'Hatacco nano': 0,
          'mutsutec': 0,
          'tdkaw': 0,
          'cova': 0,
          'festivanano': 0
        }
      }
  ];
  state.allPricelists = [...state.pricelists];
  state.priceListItems = [];
  state.allPriceListItems = [];

  const storedBrands = localStorage.getItem('billing_system_brands');
  if (storedBrands) {
    state.brands = JSON.parse(storedBrands);
  } else {
    state.brands = [
      { name: 'COVA NANO', companyName: 'Công ty Cổ phần ABS JAPAN (Miền Bắc)', companyId: 'ABS_NORTH', logoFilename: 'absjapan.png' },
      { name: 'FESTIVA NANO', companyName: 'Công ty Cổ phần EMP Hoa Kỳ', companyId: 'EMP_USA', logoFilename: 'festiva.png' },
      { name: 'HATACCO NANO', companyName: 'Công ty Cổ phần EMP Hoa Kỳ', companyId: 'EMP_USA', logoFilename: 'hatacco.png' },
      { name: 'MUTSUTEC NANO', companyName: 'Công ty Cổ phần ABS JAPAN (Miền Bắc)', companyId: 'ABS_NORTH', logoFilename: 'absjapan.png' },
      { name: 'NANO10 MB', companyName: 'Công ty Cổ phần ABS JAPAN (Miền Bắc)', companyId: 'ABS_NORTH', logoFilename: 'absjapan.png' },
      { name: 'NANO10 MN', companyName: 'Công ty Cổ phần ABS JAPAN - Chi nhánh Miền Nam', companyId: 'ABS_SOUTH', logoFilename: 'absjapan.png' },
      { name: 'TDKAW NANO', companyName: 'Công ty Cổ phần ABS JAPAN (Miền Bắc)', companyId: 'ABS_NORTH', logoFilename: 'absjapan.png' }
    ];
  }

  const storedRaw = localStorage.getItem('billing_system_raw_materials');
  if (storedRaw && JSON.parse(storedRaw).length > 0) {
    state.rawMaterials = JSON.parse(storedRaw);
  } else {
    state.rawMaterials = [...rawMaterialsSeed];
    localStorage.setItem('billing_system_raw_materials', JSON.stringify(state.rawMaterials));
  }

  const storedSemi = localStorage.getItem('billing_system_semi_finished');
  if (storedSemi) {
    state.semiFinished = JSON.parse(storedSemi);
  } else {
    state.semiFinished = [];
    localStorage.setItem('billing_system_semi_finished', JSON.stringify([]));
  }

  const storedRecipes = localStorage.getItem('billing_system_recipes');
  if (storedRecipes) {
    state.recipes = JSON.parse(storedRecipes);
  } else {
    state.recipes = [];
    localStorage.setItem('billing_system_recipes', JSON.stringify([]));
  }

  const storedLogs = localStorage.getItem('billing_system_production_logs');
  if (storedLogs) {
    state.productionLogs = JSON.parse(storedLogs);
  } else {
    state.productionLogs = [];
    localStorage.setItem('billing_system_production_logs', JSON.stringify([]));
  }

  const storedFgs = localStorage.getItem('billing_system_finished_goods_stock');
  if (storedFgs) {
    state.finishedGoodsStock = JSON.parse(storedFgs);
  } else {
    state.finishedGoodsStock = [];
    localStorage.setItem('billing_system_finished_goods_stock', JSON.stringify([]));
  }
}

// Kết nối đến Supabase
export async function connectSupabase(url, key, verbose = true) {
  try {
    if (typeof supabase === 'undefined') {
      throw new Error('Thư viện Supabase chưa được tải (vui lòng kiểm tra kết nối mạng).');
    }
    supabaseEgressMeter.reset();
    applicationEgressReporter.reset();
    retentionProjectUrl = url;
    state.retentionEpoch = null;
    state.retentionAvailable = false;
    state.retentionCutoff = null;
    const client = supabase.createClient(url, key, { global: { fetch: retentionAwareFetch } });
    const { data: { session: connectionSession } } = await withAuthTimeout(client.auth.getSession());
    
    // Kiểm tra cấu trúc bảng để gán tiền tố wl_ nếu có (Kiểm tra bảng gốc trước để tránh ném lỗi 404 vào Console trình duyệt)
    if (connectionSession?.user) {
    let { error: testNormalErr } = await withAuthTimeout(client.from('products').select('code').limit(1));
    if (!testNormalErr) {
      tableProductsName = 'products';
      tableOrdersName = 'orders';
      tableDraftOrdersName = 'draft_orders';
      tableCustomersName = 'customers';
      tablePricelistsName = 'pricelists';
      tablePriceListItemsName = 'price_list_items';
      tableUsersName = 'profiles';
      tableBrandsName = 'brands';
      tableCashbookTransactionsName = 'cashbook_transactions';
      tableStartingBalancesName = 'starting_balances';
      tableRawMaterialsName = 'raw_materials';
      tableSemiFinishedName = 'semi_finished';
      tableRecipesName = 'recipes';
      tableProductionLogsName = 'production_logs';
      tableFinishedGoodsStockName = 'finished_goods_stock';
      tableSalesReturnsName = 'sales_returns';
      tableSalesReturnItemsName = 'sales_return_items';
      tableOrderItemsName = 'order_items';
    } else {
      let { error: testWlErr } = await withAuthTimeout(client.from('wl_products').select('code').limit(1));
      if (!testWlErr) {
        tableProductsName = 'wl_products';
        tableOrdersName = 'wl_orders';
        tableDraftOrdersName = 'wl_draft_orders';
        tableCustomersName = 'wl_customers';
        tablePricelistsName = 'wl_pricelists';
        tablePriceListItemsName = 'wl_price_list_items';
        tableUsersName = 'profiles';
        tableBrandsName = 'wl_brands';
        tableCashbookTransactionsName = 'wl_cashbook_transactions';
        tableStartingBalancesName = 'wl_starting_balances';
        tableRawMaterialsName = 'wl_raw_materials';
        tableSemiFinishedName = 'wl_semi_finished';
        tableRecipesName = 'wl_recipes';
        tableProductionLogsName = 'wl_production_logs';
        tableFinishedGoodsStockName = 'wl_finished_goods_stock';
        tableSalesReturnsName = 'wl_sales_returns';
        tableSalesReturnItemsName = 'wl_sales_return_items';
        tableOrderItemsName = 'wl_order_items';
      } else {
        tableProductsName = 'products';
        tableOrdersName = 'orders';
        tableDraftOrdersName = 'draft_orders';
        tableCustomersName = 'customers';
        tablePricelistsName = 'pricelists';
        tablePriceListItemsName = 'price_list_items';
        tableUsersName = 'profiles';
        tableBrandsName = 'brands';
        tableCashbookTransactionsName = 'cashbook_transactions';
        tableStartingBalancesName = 'starting_balances';
        tableRawMaterialsName = 'raw_materials';
        tableSemiFinishedName = 'semi_finished';
        tableRecipesName = 'recipes';
        tableProductionLogsName = 'production_logs';
        tableFinishedGoodsStockName = 'finished_goods_stock';
        tableSalesReturnsName = 'sales_returns';
        tableSalesReturnItemsName = 'sales_return_items';
        tableOrderItemsName = 'order_items';
      }
    }
    
    }
    supabaseClient = client;
    clearCashbookView();
    isCloudActive = true;
    applicationEgressReporter.start();
    
    localStorage.setItem('billing_supabase_url', url);
    localStorage.setItem('billing_supabase_key', key);
    
    const dbUrlInput = document.getElementById('db-url');
    const dbKeyInput = document.getElementById('db-anon-key');
    if (dbUrlInput) dbUrlInput.value = url;
    if (dbKeyInput) dbKeyInput.value = key;
    
    const disconnectBtn = document.getElementById('btn-disconnect-db');
    const syncSection = document.getElementById('sync-section');
    const backupSection = document.getElementById('backup-section');
    if (disconnectBtn) disconnectBtn.style.display = 'inline-flex';
    if (syncSection) syncSection.style.display = 'block';
    if (backupSection) backupSection.style.display = 'block';
    
    updateDbStatusUI('cloud');
    
    // On initial session recovery the Auth session exists before the database
    // profile has been validated. Do not load role-scoped pricing until
    // state.currentUser contains that authoritative profile.
    if (connectionSession?.user && state.currentUser) {
      try {
        await fetchCloudData({ leanBootstrap: true, hydrateCustomerHistory: false });
      } catch (cloudErr) {
        console.warn('Lỗi tải dữ liệu đám mây, chuyển về dùng LocalStorage backup:', cloudErr);
        loadLocalStorageBackup();
      }
    }
    
    if (verbose) {
      showToast('Kết nối cơ sở dữ liệu đám mây Supabase thành công!');
    }
    return true;
  } catch(err) {
    console.error('Supabase connection error:', err);
    if (verbose) {
      let errMsg = 'Kiểm tra lại URL hoặc API Key';
      if (err) {
        errMsg = err.message || err.details || JSON.stringify(err);
      }
      showToast('Lỗi kết nối Supabase: ' + errMsg, 'danger');
    }
    return false;
  }
}

// Ngắt kết nối đám mây
export function disconnectSupabase() {
  applicationEgressReporter.stop();
  const connectedClient = supabaseClient;
  localStorage.removeItem('billing_supabase_url');
  localStorage.removeItem('billing_supabase_key');
  clearSupabaseAuthStorage();
  
  supabaseClient = null;
  clearCashbookView();
  isCloudActive = false;
  supabaseEgressMeter.reset();
  if (connectedClient?.removeAllChannels) {
    void connectedClient.removeAllChannels().catch(error => {
      console.warn('Could not close Cloud realtime channels:', error);
    });
  }
  
  const form = document.getElementById('supabase-config-form');
  const disconnectBtn = document.getElementById('btn-disconnect-db');
  const syncSection = document.getElementById('sync-section');
  const backupSection = document.getElementById('backup-section');
  
  if (form) form.reset();
  if (disconnectBtn) disconnectBtn.style.display = 'none';
  if (syncSection) syncSection.style.display = 'none';
  if (backupSection) backupSection.style.display = 'none';
  
  updateDbStatusUI('local');
  showToast('Đã ngắt kết nối đám mây, chuyển về LocalStorage cục bộ.', 'warning');
}

// Kết nối lại
export async function retrySupabaseConnection() {
  const savedUrl = localStorage.getItem('billing_supabase_url');
  const savedKey = localStorage.getItem('billing_supabase_key');
  if (!savedUrl || !savedKey) {
    showToast('Chưa có thông tin cấu hình Cloud. Vui lòng cấu hình trong phần Cấu hình Cloud.', 'warning');
    return false;
  }
  
  updateDbStatusUI('connecting', 'Đang kết nối lại...');
  const connected = await connectSupabase(savedUrl, savedKey, true);
  if (!connected) {
    updateDbStatusUI('local_failed');
  }
  return connected;
}

// Hàm phụ trợ tải toàn bộ dữ liệu (bỏ giới hạn mặc định 1000 dòng của PostgREST)
async function fetchFullTableData(tableName, columns = '*', client = supabaseClient, isRequestCurrent = null) {
  if (tableName === 'customers' && columns === CUSTOMER_LIST_COLUMNS && client === supabaseClient) {
    return readStableList('customers', () =>
      listSession().read('customers', {}, () => readTablePages(tableName, columns, client, isRequestCurrent)));
  }
  return readTablePages(tableName, columns, client, isRequestCurrent);
}

async function readTablePages(tableName, columns, client, isRequestCurrent) {
  const pageSize = 1000;
  return collectAllPages((offset, end) => {
    if (isRequestCurrent && !isRequestCurrent()) throw new Error('session_changed');
    return client
      .from(tableName)
      .select(columns, { count: 'exact' })
      .range(offset, end);
  }, pageSize);
}

const CUSTOMER_LIST_COLUMNS = [
  'id', 'code', 'name', 'phone', 'phone2', 'email', 'facebook', 'birthday', 'gender', 'avatar_url',
  'province', 'ward', 'customer_group_id', 'company_name', 'tax_code', 'invoice_address', 'address',
  'status', 'created_by', 'assigned_brand', 'brand_discounts', 'shipping_support', 'debt',
  'total_transaction', 'total_return', 'net_revenue', 'imported_debt_baseline',
  'imported_total_transaction_baseline', 'imported_total_return_baseline',
  'imported_net_revenue_baseline', 'imported_last_order_at_baseline', 'imported_created_at_baseline',
  'financial_baseline_imported_at', 'last_order_at', 'last_payment_at', 'notes', 'pricelist_id',
  'default_price_list_id', 'managed_by', 'created_at', 'updated_at', 'deleted_at'
].join(',');

async function fetchPriceListItemsForIds(priceListIds, client = supabaseClient, isRequestCurrent = null) {
  const uniqueIds = [...new Set((priceListIds || []).map(String).filter(Boolean))];
  if (uniqueIds.length === 0) return [];

  const rows = [];
  const chunkSize = 100;
  for (let start = 0; start < uniqueIds.length; start += chunkSize) {
    const chunk = uniqueIds.slice(start, start + chunkSize);
    const chunkRows = await collectAllPages((offset, end) => {
      if (isRequestCurrent && !isRequestCurrent()) throw new Error('session_changed');
      return client
      .from(tablePriceListItemsName)
      .select('*', { count: 'exact' })
      .in('price_list_id', chunk)
      .range(offset, end);
    }, 1000);
    rows.push(...chunkRows);
  }
  return rows;
}

function mapAuthorizedPriceList(row) {
  return {
    id: row.id,
    code: row.code || '',
    name: row.name,
    type: normalizePriceListType(row.price_list_type || row.type, row.customer_id),
    customerId: row.customer_id || null,
    customerGroupId: row.customer_group_id || null,
    parentPriceListId: row.parent_price_list_id || null,
    effectiveFrom: row.effective_from || '',
    effectiveTo: row.effective_to || '',
    isActive: row.is_active !== false,
    isAvailableForSales: row.is_available_for_sales === true,
    isPrintOnly: row.is_print_only === true ? true : (row.is_print_only === false ? false : undefined),
    displayOrder: Number(row.display_order || 0),
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
    brandDiscounts: typeof row.brand_discounts === 'string' ? JSON.parse(row.brand_discounts) : (row.brand_discounts || {})
  };
}

function mapAuthorizedPriceListItem(row) {
  return {
    id: row.id || `${row.price_list_id}:${row.product_id}`,
    priceListId: row.price_list_id,
    productId: row.variant_id || row.product_id,
    variantId: row.variant_id || row.product_id,
    price: parseFloat(row.price || 0),
    isOverride: row.is_override !== false,
    sourceType: row.source_type || 'manual',
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
    updatedBy: row.updated_by || ''
  };
}

function publishAuthorizedPricingState() {
  state.pricelists = filterPriceListsForUser(state.allPricelists || [], state.currentUser);
  const visibleIds = new Set(state.pricelists.map(item => String(item.id)));
  state.priceListItems = (state.allPriceListItems || [])
    .filter(item => visibleIds.has(String(item.priceListId)));
}

function currentPricingActorId() {
  return String(
    state.currentUser?.authUserId || state.currentUser?.auth_user_id || state.currentUser?.id || ''
  );
}

const pricingLoadsByClient = new WeakMap();
const pricingSnapshotRpcUnavailable = new WeakSet();
let pricingMutationGeneration = 0;

export function invalidateAuthorizedPricingRevision() {
  pricingMutationGeneration += 1;
  state.pricingSnapshotRevision = '';
}

function currentPricingScope() {
  return JSON.stringify([currentPricingActorId(), state.currentUser?.role || '', state.currentUser?.companyId || '']);
}

async function loadPricingSnapshotFromCloud(client, cachedRevision = '') {
  if (pricingSnapshotRpcUnavailable.has(client)) return null;
  const { data, error } = await client.rpc('rpc_get_pricing_snapshot', {
    p_cached_revision: cachedRevision || null
  });
  if (error) {
    if (['42883', 'PGRST202'].includes(error.code)) {
      pricingSnapshotRpcUnavailable.add(client);
      return null;
    }
    throw error;
  }
  if (!data || typeof data.revision !== 'string' || !data.revision ||
      (data.not_modified !== true && (!Array.isArray(data.price_lists) || !Array.isArray(data.items)))) {
    throw new Error('Cloud returned an incomplete pricing snapshot.');
  }
  return data;
}

async function hydrateAuthorizedPricingCache(pricingActorId) {
  const pricingRole = String(state.currentUser?.role || '');
  if (!pricingActorId || (
    state.pricingSnapshotActorId === pricingActorId && state.pricingSnapshotRole === pricingRole
  )) return false;
  const userAtRequest = state.currentUser;
  const clientAtRequest = supabaseClient;
  const scopeAtRequest = currentPricingScope();
  const snapshot = await loadAuthorizedPricingCache(userAtRequest);
  if (!snapshot || state.currentUser !== userAtRequest || supabaseClient !== clientAtRequest ||
      currentPricingScope() !== scopeAtRequest || currentPricingActorId() !== pricingActorId ||
      state.currentUser?.role !== userAtRequest?.role) {
    return false;
  }

  state.allPricelists = snapshot.priceLists;
  state.allPriceListItems = snapshot.priceListItems;
  publishAuthorizedPricingState();
  state.pricingSnapshotActorId = pricingActorId;
  state.pricingSnapshotRole = pricingRole;
  state.pricingSnapshotSource = 'browser';
  state.pricingSnapshotComplete = true;
  state.pricingSnapshotCachedAt = snapshot.cachedAt;
  state.pricingSnapshotRevision = snapshot.revision || '';
  return true;
}

export async function persistAuthorizedPricingCache() {
  const pricingActorId = currentPricingActorId();
  if (!pricingActorId || !state.pricingSnapshotComplete ||
      state.pricingSnapshotActorId !== pricingActorId ||
      state.pricingSnapshotRole !== String(state.currentUser?.role || '')) return false;
  return saveAuthorizedPricingCache(
    state.currentUser,
    state.allPricelists || [],
    state.allPriceListItems || [],
    state.pricingSnapshotRevision || ''
  );
}

let pricingCacheWriteTimer = null;
function scheduleAuthorizedPricingCachePersist() {
  if (typeof setTimeout !== 'function') return;
  if (pricingCacheWriteTimer) clearTimeout(pricingCacheWriteTimer);
  pricingCacheWriteTimer = setTimeout(() => {
    pricingCacheWriteTimer = null;
    void persistAuthorizedPricingCache();
  }, 150);
}

export function applyPricingRealtimePayload(kind, payload = {}) {
  const row = payload.new || payload.old || {};
  const id = String(row.id || '');
  if (!id) return false;

  if (kind === 'priceList') {
    state.allPricelists = (state.allPricelists || []).filter(item => String(item.id) !== id);
    if (payload.eventType !== 'DELETE' && payload.new) {
      state.allPricelists.push(mapAuthorizedPriceList(payload.new));
    } else {
      state.allPriceListItems = (state.allPriceListItems || [])
        .filter(item => String(item.priceListId) !== id);
    }
  } else if (kind === 'priceListItem') {
    state.allPriceListItems = (state.allPriceListItems || []).filter(item => String(item.id) !== id);
    if (payload.eventType !== 'DELETE' && payload.new) {
      state.allPriceListItems.push(mapAuthorizedPriceListItem(payload.new));
    }
  } else {
    return false;
  }

  invalidateAuthorizedPricingRevision();
  publishAuthorizedPricingState();
  scheduleAuthorizedPricingCachePersist();
  return true;
}

// Retry only the exact list saved on the selected customer. RLS remains the
// authoritative permission and still hides it from unrelated customers.
export async function dbLoadCustomerAssignedPricing(customer) {
  if (!isCloudActive || !supabaseClient || !customer) return { loaded: false, reason: 'offline' };
  const client = supabaseClient;
  const userAtRequest = state.currentUser;
  const scopeAtRequest = currentPricingScope();
  const isCurrentRequest = () => isCloudActive && supabaseClient === client &&
    state.currentUser === userAtRequest && currentPricingScope() === scopeAtRequest;
  const references = [...new Set([customer.pricelistId, customer.defaultPriceListId]
    .map(value => String(value || '').trim())
    .filter(value => value && !['custom', 'retail'].includes(value)))];
  if (references.length === 0) return { loaded: false, reason: 'unassigned' };

  try {
    let row = null;
    let itemRows = null;
    const rpcResult = await client.rpc('rpc_get_customer_assigned_pricing', {
      p_customer_id: customer.id
    });
    if (!isCurrentRequest()) return { loaded: false, reason: 'session_changed' };

    if (!rpcResult.error && rpcResult.data?.price_list) {
      row = rpcResult.data.price_list;
      itemRows = Array.isArray(rpcResult.data.items) ? rpcResult.data.items : [];
    } else {
      const rpcMissing = ['42883', 'PGRST202'].includes(rpcResult.error?.code);
      if (rpcResult.error && !rpcMissing) throw rpcResult.error;

      // Compatibility path while 0041 is being rolled out. It remains limited
      // by the existing customer-aware RLS policies from migration 0040.
      for (const reference of references) {
        for (const column of ['id', 'code', 'name']) {
          const { data, error } = await client
            .from(tablePricelistsName)
            .select('*')
            .eq(column, reference)
            .limit(1);
          if (error) throw error;
          if (data?.[0]) {
            row = data[0];
            break;
          }
        }
        if (row) break;
      }
    }
    if (!isCurrentRequest()) return { loaded: false, reason: 'session_changed' };
    if (!row) return { loaded: false, reason: 'not_authorized' };

    const priceList = mapAuthorizedPriceList(row);
    if (!canUserUsePriceListForCustomer(state.currentUser, priceList, customer)) {
      return { loaded: false, reason: 'not_authorized' };
    }

    if (itemRows === null) {
      itemRows = await collectAllPages((offset, end) => client
        .from(tablePriceListItemsName)
        .select('*', { count: 'exact' })
        .eq('price_list_id', priceList.id)
        .range(offset, end), 1000);
    }
    if (!isCurrentRequest()) return { loaded: false, reason: 'session_changed' };
    const items = (itemRows || []).map(mapAuthorizedPriceListItem);

    state.allPricelists = [
      ...(state.allPricelists || []).filter(item => item.id !== priceList.id),
      priceList
    ];
    state.allPriceListItems = [
      ...(state.allPriceListItems || []).filter(item => item.priceListId !== priceList.id),
      ...items
    ];
    state.pricelists = filterPriceListsForUser(state.allPricelists, state.currentUser);
    const visibleIds = new Set(state.pricelists.map(item => item.id));
    state.priceListItems = state.allPriceListItems.filter(item => visibleIds.has(item.priceListId));
    state.pricingSnapshotActorId = currentPricingActorId();
    state.pricingSnapshotRole = String(state.currentUser?.role || '');
    state.pricingSnapshotSource = 'cloud';
    invalidateAuthorizedPricingRevision();
    scheduleAuthorizedPricingCachePersist();
    return { loaded: true, priceList };
  } catch (error) {
    console.warn('Could not load the selected customer assigned pricing:', error.message);
    return { loaded: false, reason: 'request_failed', error };
  }
}

function parseDebtHistory(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_error) {
    return [];
  }
}

function mapCustomerDebtTransaction(row) {
  const debtChange = Number(row.debt_change || 0);
  const typeMap = {
    order: 'charge', payment: 'payment', payment_cancel: 'payment_cancel',
    order_cancel: 'order_cancel', order_amend: 'adjust', return: 'return',
    return_cancel: 'return_cancel', adjust: 'adjust'
  };
  return {
    id: row.id,
    customerId: row.customer_id,
    type: typeMap[row.transaction_type] || 'adjust',
    transactionType: row.transaction_type || 'adjust',
    amount: Number(row.amount ?? Math.abs(debtChange)),
    debtChange,
    debtBefore: Number(row.balance_before || 0),
    debtAfter: Number(row.balance_after || 0),
    date: row.transaction_date || row.created_at,
    transactionDate: row.transaction_date || row.created_at,
    postedAt: row.created_at || row.transaction_date,
    createdAt: row.created_at || row.transaction_date,
    note: row.description || '',
    notes: row.description || '',
    orderId: row.order_id || null,
    salesReturnId: row.sales_return_id || null,
    cashbookTransactionId: row.cashbook_transaction_id || null,
    reversalOfId: row.reversal_of_id || null,
    amendsLedgerId: row.amends_ledger_id || null,
    voidedByAmendmentId: row.voided_by_amendment_id || null,
    historyCorrectionKey: row.history_correction_key || null,
    retentionOpening: row.retention_opening === true,
    paymentCarry: Number(row.payment_carry || 0)
  };
}

export function applyCustomerDebtRealtimePayload(payload = {}) {
  markListChange('customers');
  const row = payload.new || payload.old || {};
  const customerId = String(row.customer_id || '');
  const ledgerId = String(row.id || '');
  if (!customerId || !ledgerId) return false;
  const customer = (state.customers || []).find(item => String(item.id) === customerId);
  if (!customer) return false;

  const history = parseDebtHistory(customer.debtHistory)
    .filter(item => String(item.id) !== ledgerId);
  if (payload.eventType !== 'DELETE' && payload.new) {
    history.push(mapCustomerDebtTransaction(payload.new));
    if (payload.new.balance_after != null) customer.debt = Number(payload.new.balance_after);
  }
  customer.debtHistory = history.sort((a, b) =>
    new Date(getCustomerDebtPostingDate(a) || 0) - new Date(getCustomerDebtPostingDate(b) || 0));
  writeCustomerCache(state.customers);
  return true;
}

async function hydrateCustomerDebtHistory(customers) {
  if (!Array.isArray(customers) || customers.length === 0) return customers;
  const [rows, voidRows, correctionRows, checkpoints] = await Promise.all([
    fetchFullTableData(tableCustomerDebtTransactionsName),
    fetchCustomerDebtAmendmentVoidRows(),
    fetchCustomerDebtHistorySuppressions(),
    state.retentionCutoff ? fetchFullTableData('retention_customer_balances') : Promise.resolve([])
  ]);
  rows.unshift(...checkpoints.map(openingDebtRow));
  const voidsByLedgerId = new Map((voidRows || []).map(row => [
    String(row.ledger_id), row.reversal_amendment_id || ''
  ]));
  const correctionsByLedgerId = new Map((correctionRows || []).map(row => [
    String(row.ledger_id), row.correction_key || ''
  ]));
  const byCustomer = new Map();
  (rows || []).forEach(row => {
    const key = String(row.customer_id || '');
    if (!key) return;
    if (!byCustomer.has(key)) byCustomer.set(key, []);
    byCustomer.get(key).push(mapCustomerDebtTransaction({
      ...row,
      voided_by_amendment_id: voidsByLedgerId.get(String(row.id)) || null,
      history_correction_key: correctionsByLedgerId.get(String(row.id)) || null
    }));
  });
  customers.forEach(customer => {
    customer.debtHistory = mergeCustomerDebtHistory(
      parseDebtHistory(customer.debtHistory),
      byCustomer.get(String(customer.id)) || []
    );
  });
  return customers;
}

// One MVCC snapshot for balances, ordered postings, voids, corrections and
// returns. A cache merge here would resurrect old or purged transactions.
async function fetchCustomerDebtRows(customerId, orderId = null) {
  const client = supabaseClient;
  const user = state.currentUser;
  const epoch = state.retentionEpoch;
  const scope = invoiceSearchActorScope();
  const { data, error } = await client.rpc('rpc_customer_debt_statement', {
    p_customer_id: customerId, p_order_id: orderId
  });
  if (error) throw error;
  if (!isCloudActive || !user || client !== supabaseClient || user !== state.currentUser
      || scope !== invoiceSearchActorScope() || epoch !== state.retentionEpoch) throw new Error('session_changed');
  if (data?.customer?.id !== customerId || !Number.isSafeInteger(data.customer.debt)
      || !Array.isArray(data.ledger) || !Array.isArray(data.returns)
      || (data.opening && (data.opening.customer_id !== customerId || !Number.isSafeInteger(data.opening.debt_opening)))
      || data.returns.some(row => row.customer_id !== customerId)
      || (orderId && (data.invoice?.id !== orderId || data.invoice?.customer_id !== customerId))) {
    throw new Error('Invalid customer statement');
  }
  const ids = new Set();
  let balance = data.opening?.debt_opening ?? (data.ledger.length ? data.ledger[0].balance_before : data.customer.debt);
  if (!Number.isSafeInteger(balance)) throw new Error('Missing opening balance');
  for (const row of data.ledger) {
    if (row.customer_id !== customerId || !row.id || ids.has(row.id)
        || !Number.isSafeInteger(row.debt_change) || !row.transaction_type
        || !Number.isFinite(Date.parse(row.created_at || row.transaction_date))) {
      throw new Error('Invalid customer posting');
    }
    ids.add(row.id);
    balance += row.debt_change;
  }
  if (balance !== data.customer.debt) throw new Error('Customer balance does not reconcile');
  const ledgerRows = data.opening ? [openingDebtRow(data.opening), ...data.ledger] : data.ledger;
  return { customerRow: data.customer, invoice: data.invoice, ledgerRows,
    returnDocuments: data.returns.map(mapCustomerReturnDocument) };
}

async function fetchCustomerDebtHistorySuppressions(customerId = null) {
  if (!supabaseClient) return [];
  try {
    const rows = [];
    const pageSize = 1000;
    for (let from = 0; ; from += pageSize) {
      let query = supabaseClient
        .from('customer_debt_history_suppressions')
        .select('ledger_id,customer_id,correction_key')
        .order('ledger_id', { ascending: true })
        .range(from, from + pageSize - 1);
      if (customerId) query = query.eq('customer_id', customerId);
      const { data, error } = await query;
      if (error) {
        if (['42P01', 'PGRST205'].includes(error.code)) return [];
        throw error;
      }
      rows.push(...(data || []));
      if (!data || data.length < pageSize) break;
    }
    return rows;
  } catch (error) {
    console.warn('Could not load debt history corrections:', error.message || error);
    return [];
  }
}

async function fetchCustomerDebtAmendmentVoidRows(customerId = null) {
  if (!supabaseClient) return [];
  try {
    const rows = [];
    const pageSize = 1000;
    for (let from = 0; ; from += pageSize) {
      let query = supabaseClient
        .from(tableCustomerDebtAmendmentVoidsName)
        .select('ledger_id,customer_id,reversal_amendment_id')
        .order('ledger_id', { ascending: true })
        .range(from, from + pageSize - 1);
      if (customerId) query = query.eq('customer_id', customerId);
      const { data, error } = await query;
      if (error) {
        // Keep current history readable while a frontend is ahead of migration 0098.
        if (['42P01', 'PGRST205'].includes(error.code)) return [];
        throw error;
      }
      rows.push(...(data || []));
      if (!data || data.length < pageSize) break;
    }
    return rows;
  } catch (error) {
    console.warn('Could not load voided order-amendment markers:', error.message || error);
    return [];
  }
}

export async function dbFetchRevertibleOrderAmendments(customerId) {
  if (!isCloudActive || !supabaseClient || !customerId
    || !['admin', 'accounting'].includes(state.currentUser?.role)) return [];
  try {
    const { data, error } = await supabaseClient.rpc('rpc_get_revertible_order_amendments', {
      p_customer_id: customerId
    });
    if (error) throw error;
    return Array.isArray(data) ? data.map(String) : [];
  } catch (error) {
    console.warn('Could not load revertible debt adjustments:', error.message || error);
    return [];
  }
}

export async function dbRevertOrderAmendment(ledgerId) {
  if (!isCloudActive || !supabaseClient || !ledgerId) {
    return { success: false, message: 'Hoàn tác điều chỉnh cần kết nối Cloud.' };
  }
  try {
    const { data, error } = await supabaseClient.rpc('rpc_revert_order_amendment', {
      p_ledger_id: ledgerId,
      p_reason: 'Hoàn tác theo yêu cầu từ lịch sử công nợ'
    });
    if (error) throw error;
    return data || { success: false, message: 'Không nhận được kết quả hoàn tác.' };
  } catch (error) {
    console.warn('Could not revert order amendment:', error.message || error);
    return { success: false, message: error.message || 'Không thể hoàn tác điều chỉnh đơn.' };
  }
}

let cashbookRangeRequest = 0;
let cashbookRows = [];

function clearCashbookView() {
  ++cashbookRangeRequest;
  cashbookRows = [];
  state.cashbookStartingBalances = null;
  state.cashbookOpeningNetByMethod = null;
  state.cashbookOpeningStartIso = '';
}

export function readCashbookRows() {
  if (isCloudActive) return cashbookRows;
  const stored = readLocalJsonCache('billing_system_cashbook_transactions', []);
  return Array.isArray(stored) ? stored : [];
}

export function cacheCashbookRows(rows) {
  if (isCloudActive) cashbookRows = rows;
  writeLocalJsonCache('billing_system_cashbook_transactions', rows);
}

function mapCashbookTransaction(t) {
  const rawNote = t.note || '';
  const supplierMeta = rawNote.match(/__supplierId=([^\s]+)/);
  let cleanNote = rawNote.replace(/\s*__supplierId=[^\s]+/g, '').trim();
  let category = t.category || t.transaction_type;

  // Auto-heal corrupted receipt note & category from previous bug
  const isReceipt = (t.type === 'thu' || t.direction === 'in' || (t.transaction_type || t.transactionType) === 'customer_payment');
  if (isReceipt && /\s*-\s*TTM\d+$/i.test(cleanNote)) {
    const extractedCategory = cleanNote.replace(/^HD:\s*/i, '').replace(/\s*-\s*TTM\d+$/i, '').trim();
    if (extractedCategory) {
      category = extractedCategory;
      cleanNote = '';
    }
  }

  return {
    id: t.id, cloudId: t.id, date: t.date || t.transaction_date || t.transactionDate,
    displayNumber: String(t.display_number ?? t.displayNumber ?? ''),
    externalReference: t.external_reference || t.externalReference || '',
    type: t.type || (t.direction === 'out' ? 'chi' : 'thu'),
    direction: t.direction || (t.type === 'chi' ? 'out' : 'in'),
    transactionType: t.transaction_type || t.transactionType || null,
    operationType: t.operation_type || t.operationType || null,
    referenceType: t.reference_type || t.referenceType || null,
    referenceId: t.reference_id || t.referenceId || null,
    category: category,
    partner: t.partner, value: parseFloat(t.value || 0),
    method: t.method || t.payment_method || t.paymentMethod || 'cash', accounting: t.accounting,
    status: t.status, creator: t.creator || t.created_by || t.createdBy,
    note: cleanNote,
    starred: t.starred, customerId: t.customer_id || t.customerId || null,
    debtImpact: (t.transaction_type || t.transactionType) === 'customer_payment',
    supplierId: t.supplier_id || t.supplierId || (supplierMeta ? supplierMeta[1] : null),
    orderId: t.order_id || t.orderId || null, salesReturnId: t.sales_return_id || t.salesReturnId || null,
    employeeId: t.employee_id || t.employeeId || null, reversalOfId: t.reversal_of_id || t.reversalOfId || null,
    purchaseId: t.purchase_id || t.purchaseId || null, purchasePaymentId: t.purchase_payment_id || t.purchasePaymentId || null,
    collectorId: t.collector_id || t.collectorId || null,
    collectorName: t.collector_name || t.collectorName || t.creator || '',
    counterpartyType: t.counterparty_type || t.counterpartyType || ((t.customer_id || t.customerId) ? 'customer' : ((t.supplier_id || t.supplierId) ? 'supplier' : 'other')),
    counterpartyId: t.counterparty_id || t.counterpartyId || t.customer_id || t.customerId || t.supplier_id || t.supplierId || null,
    amendedAt: t.amended_at || t.amendedAt || null, amendmentCount: Number(t.amendment_count || t.amendmentCount || 0),
    cancelledAt: t.cancelled_at || t.cancelledAt || null,
    cancellationReason: t.cancellation_reason || t.cancellationReason || ''
  };
}

export function applyCashbookRealtimePayload(payload = {}) {
  const row = payload.new || payload.old || {};
  const id = String(row.id || '');
  if (!id) return false;
  const transactions = readCashbookRows().filter(item => String(item.id) !== id);
  if (payload.eventType !== 'DELETE' && payload.new) {
    transactions.unshift(mapCashbookTransaction(payload.new));
    transactions.sort((a, b) => new Date(b.date) - new Date(a.date));
  }
  cacheCashbookRows(transactions);
  return true;
}

export function upsertCashbookTransactionSnapshot(snapshot) {
  if (!snapshot?.id) return false;
  return applyCashbookRealtimePayload({ eventType: 'UPDATE', new: snapshot });
}

export function applyStartingBalanceRealtimePayload(payload = {}) {
  if (payload.eventType === 'DELETE' || !payload.new) return false;
  const row = payload.new;
  const balances = {
    cash: Number(row.cash || 0),
    bank: Number(row.bank || 0),
    wallet: Number(row.wallet || 0)
  };
  state.cashbookStartingBalances = balances;
  writeLocalJsonCache('billing_system_cashbook_start_balances', balances);
  return balances;
}

function mapOrderRowForState(order, isDraft = false) {
  return {
    id: order.id,
    customerId: order.customer_id || null,
    customerName: order.customer_name,
    notes: order.notes || '',
    items: typeof order.items === 'string' ? JSON.parse(order.items) : order.items,
    date: order.order_date || order.created_at,
    pricingVersion: order.pricing_version || order.pricingVersion || '',
    totalMarket: parseFloat(order.total_market || 0),
    totalDiscount: parseFloat(order.total_discount || 0),
    subtotal: parseFloat(order.subtotal !== undefined ? order.subtotal : (order.total_payable || 0)),
    discountValue: parseFloat(order.discount_value !== undefined ? order.discount_value : (order.discountValue || 0)),
    discountType: order.discount_type || order.discountType || 'amount',
    discountAmount: parseFloat(order.discount_amount !== undefined ? order.discount_amount : (order.discountAmount || 0)),
    otherFeeValue: parseFloat(order.other_fee_value !== undefined ? order.other_fee_value : (order.otherFeeValue || 0)),
    otherFeeType: order.other_fee_type || order.otherFeeType || 'amount',
    otherFeeAmount: parseFloat(order.other_fee_amount !== undefined ? order.other_fee_amount : (order.otherFeeAmount || 0)),
    shippingFeeValue: parseFloat(order.shipping_fee_value !== undefined ? order.shipping_fee_value : (order.shippingFeeValue || 0)),
    shippingFeeAmount: parseFloat(order.shipping_fee_amount !== undefined ? order.shipping_fee_amount : (order.shippingFeeAmount || 0)),
    totalPayable: parseFloat(order.total_payable || 0),
    returnedAmount: parseFloat(order.returned_amount || 0),
    netRevenue: parseFloat(order.net_revenue ?? order.total_payable ?? 0),
    paidAmount: parseFloat(order.paid_amount !== undefined ? order.paid_amount : (order.other_fee_amount || 0)),
    amountDue: Math.max(
      0,
      parseFloat(order.total_payable || 0)
        - parseFloat(order.paid_amount !== undefined ? order.paid_amount : (order.other_fee_amount || 0))
        + parseFloat(order.shipping_fee_amount !== undefined ? order.shipping_fee_amount : (order.shippingFeeAmount || 0))
    ),
    pricelistId: order.pricelist_id || 'retail',
    createdBy: order.created_by || 'admin',
    salespersonId: order.salesperson_id || order.salespersonId || order.created_by || order.createdBy || 'admin',
    customerManagerId: order.customer_manager_id || order.customerManagerId || '',
    companyId: order.company_id || order.companyId || 'ABS_NORTH',
    debtBeforeSnapshot: order.debt_before_snapshot == null ? null : Number(order.debt_before_snapshot),
    debtAfterSnapshot: order.debt_after_snapshot == null ? null : Number(order.debt_after_snapshot),
    debtSnapshotCustomerId: order.debt_snapshot_customer_id || null,
    debtSnapshotLedgerId: order.debt_snapshot_ledger_id || null,
    debtSnapshotPostedAt: order.debt_snapshot_posted_at || null,
    debtSnapshotBasis: order.debt_snapshot_basis || '',
    status: isDraft ? 'draft' : (order.status || 'settled')
  };
}

function getCurrentLocalWeekRange() {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const dayFromMonday = (start.getDay() + 6) % 7;
  start.setDate(start.getDate() - dayFromMonday);
  const endExclusive = new Date(start);
  endExclusive.setDate(endExclusive.getDate() + 7);
  return { startIso: start.toISOString(), endExclusiveIso: endExclusive.toISOString() };
}

function replaceLoadedCashbookWindow(rawTransactions, startIso, endExclusiveIso) {
  const startTime = new Date(startIso).getTime();
  const endTime = new Date(endExclusiveIso).getTime();
  const cached = readCashbookRows();
  const retained = cached.filter(transaction => {
    const transactionTime = new Date(transaction.date || transaction.transaction_date || 0).getTime();
    return !Number.isFinite(transactionTime)
      || transactionTime < startTime
      || transactionTime >= endTime;
  });
  const mapped = (rawTransactions || []).map(mapCashbookTransaction);
  const merged = [...mapped, ...retained]
    .filter((transaction, index, rows) => rows.findIndex(item => String(item.id) === String(transaction.id)) === index)
    .sort((left, right) => new Date(right.date || 0) - new Date(left.date || 0));
  const deduped = purgeGhostCustomerReceipts(merged);
  cacheCashbookRows(deduped);
  return mapped;
}

async function loadCashbookWindowFromCloud(startIso, endExclusiveIso, current) {
  const { data, error } = await supabaseClient.rpc('rpc_get_cashbook_window', {
    p_start: startIso,
    p_end_exclusive: endExclusiveIso
  });
  if (error) throw error;
  if (!current()) return null;
  if (!Array.isArray(data?.data)) throw new Error('Dữ liệu Sổ quỹ trả về không hợp lệ.');
  const rows = data.data;
  const opening = data?.opening_net_by_method || {};
  state.cashbookOpeningNetByMethod = {
    cash: Number(opening.cash || 0),
    bank: Number(opening.bank || 0),
    wallet: Number(opening.wallet || 0)
  };
  state.cashbookOpeningStartIso = startIso;
  return replaceLoadedCashbookWindow(rows, startIso, endExclusiveIso);
}

async function loadFullCashbookFallback(current) {
  const { data, error } = await supabaseClient
    .from(tableCashbookTransactionsName)
    .select('*')
    .order('date', { ascending: false });
  if (error) throw error;
  if (!current()) return null;
  const transactions = purgeGhostCustomerReceipts((data || []).map(mapCashbookTransaction));
  cacheCashbookRows(transactions);
  state.cashbookOpeningNetByMethod = null;
  state.cashbookOpeningStartIso = '';
  return transactions;
}

export async function dbLoadCashbookForRange(startIso, endExclusiveIso) {
  if (!isCloudActive || !supabaseClient || !startIso || !endExclusiveIso) return false;
  const request = ++cashbookRangeRequest;
  const user = state.currentUser;
  const current = () => request === cashbookRangeRequest && state.currentUser === user;
  try {
    return await loadCashbookWindowFromCloud(startIso, endExclusiveIso, current);
  } catch (error) {
    if (!current()) return null;
    const code = String(error?.code || '').toUpperCase();
    const message = String(error?.message || '').toLowerCase();
    const migrationMissing = ['PGRST202', '42883'].includes(code)
      || (message.includes('rpc_get_cashbook_window') && message.includes('schema cache'));
    if (!migrationMissing) {
      console.warn('Không thể tải Sổ quỹ theo khoảng ngày:', error);
      return false;
    }
    if (state.retentionCutoff) {
      showToast('Không thể tải số chuyển kỳ của Sổ quỹ. Hãy kiểm tra bản cài đặt máy chủ.', 'danger');
      return false;
    }
    console.warn('Migration 0051 chưa có; tạm tải toàn bộ Sổ quỹ để giữ số dư chính xác.');
    try {
      return await loadFullCashbookFallback(current);
    } catch (fallbackError) {
      console.warn('Không thể tải dữ liệu Sổ quỹ dự phòng:', fallbackError);
      return false;
    }
  }
}

// Keep History aligned with Dashboard: legacy rows created before order_date was
// mandatory are dated from created_at. The expression is used as raw PostgREST
// syntax by Supabase's .or() API.
export function buildHistoryOrderWindowFilter(startIso = null, endExclusiveIso = null) {
  const orderDateFilters = [];
  const legacyCreatedAtFilters = ['order_date.is.null'];

  if (startIso) {
    orderDateFilters.push(`order_date.gte.${startIso}`);
    legacyCreatedAtFilters.push(`created_at.gte.${startIso}`);
  }
  if (endExclusiveIso) {
    orderDateFilters.push(`order_date.lt.${endExclusiveIso}`);
    legacyCreatedAtFilters.push(`created_at.lt.${endExclusiveIso}`);
  }
  if (orderDateFilters.length === 0) return '';

  const orderDateClause = orderDateFilters.length === 1
    ? orderDateFilters[0]
    : `and(${orderDateFilters.join(',')})`;
  return `${orderDateClause},and(${legacyCreatedAtFilters.join(',')})`;
}

function applyHistoryOrderWindow(query, startIso = null, endExclusiveIso = null) {
  const filter = buildHistoryOrderWindowFilter(startIso, endExclusiveIso);
  return filter ? query.or(filter) : query;
}

async function fetchOrderRowsForHistoryWindow(startIso = null, endExclusiveIso = null) {
  const legacy = () => collectAllPages((offset, end) => {
    const query = supabaseClient
      .from(tableOrdersName)
      .select('*', { count: 'exact' })
      .order('order_date', { ascending: false })
      .order('created_at', { ascending: false })
      .range(offset, end);
    return applyHistoryOrderWindow(query, startIso, endExclusiveIso);
  }, 500);
  return listSession().read('orders', {p_start:startIso,p_end:endExclusiveIso}, legacy);
}

function replaceLoadedOrderWindow(rawOrders, startIso = null, endExclusiveIso = null) {
  const startTime = startIso ? new Date(startIso).getTime() : null;
  const endTime = endExclusiveIso ? new Date(endExclusiveIso).getTime() : null;
  const isInsideWindow = order => {
    if (String(order.status || '').toLowerCase() === 'draft') return false;
    if (startTime === null && endTime === null) return true;
    const orderTime = new Date(order.date || order.orderDate || order.createdAt || 0).getTime();
    if (!Number.isFinite(orderTime)) return false;
    return (startTime === null || orderTime >= startTime)
      && (endTime === null || orderTime < endTime);
  };
  const retained = (state.savedOrders || []).filter(order => !isInsideWindow(order));
  const mapped = (rawOrders || []).map(order => mapOrderRowForState(order, false));
  state.savedOrders = [...mapped, ...retained]
    .filter((order, index, rows) => rows.findIndex(item => String(item.id) === String(order.id)) === index)
    .sort((left, right) => new Date(right.date || 0) - new Date(left.date || 0));
  cacheOrdersLocally(state.savedOrders);
  return mapped;
}

export async function dbLoadOrdersForHistoryRange(startIso = null, endExclusiveIso = null) {
  if (!isCloudActive || !supabaseClient) return false;
  try {
    const rows = await readStableList('orders', () => fetchOrderRowsForHistoryWindow(startIso, endExclusiveIso));
    return replaceLoadedOrderWindow(rows, startIso, endExclusiveIso);
  } catch (error) {
    console.warn('Không thể tải lịch sử đơn hàng theo khoảng ngày:', error);
    return false;
  }
}

export async function dbFetchOrdersForHistoryRange(startIso = null, endExclusiveIso = null) {
  if (!isCloudActive || !supabaseClient) return false;
  try {
    const rows = await readStableList('orders', () => fetchOrderRowsForHistoryWindow(startIso, endExclusiveIso));
    return (rows || []).map(order => mapOrderRowForState(order, false));
  } catch (error) {
    console.warn('Không thể truy vấn đơn hàng theo khoảng ngày:', error);
    return false;
  }
}

export async function dbSearchOrdersForHistory(
  searchTerm,
  startIso = null,
  endExclusiveIso = null,
  limit = 500,
  isCurrent = () => true
) {
  if (!isCloudActive || !supabaseClient) return false;
  const query = String(searchTerm || '').trim();
  if (!query) return [];

  try {
    const safeLimit = Math.min(500, Math.max(1, Number(limit) || 500));
    const matchingCustomerIds = (state.customers || [])
      .filter(customer => [customer.name, customer.code, customer.phone]
        .some(value => String(value || '').toLocaleLowerCase('vi').includes(query.toLocaleLowerCase('vi'))))
      .map(customer => String(customer.id || '').trim())
      .filter(Boolean);

    const legacy = async () => {
      const applyDateWindow = request => applyHistoryOrderWindow(request, startIso, endExclusiveIso);
      const createSearchQuery = (column) => applyDateWindow(supabaseClient
        .from(tableOrdersName)
        .select('*')
        .ilike(column, `%${query}%`))
        .order('order_date', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(safeLimit);
      const requests = [
        createSearchQuery('customer_name'),
        createSearchQuery('id')
      ];

      if (matchingCustomerIds.length > 0) {
        requests.push(fetchCustomerOrderWindow(supabaseClient.rpc.bind(supabaseClient), {
          customerIds: matchingCustomerIds, start: startIso, end: endExclusiveIso, limit: safeLimit
        }).then(data => ({ data, error: null })));
      }

      const results = await Promise.all(requests);
      const failed = results.find(result => result.error);
      if (failed) throw failed.error;

      return results.flatMap(result => result.data || [])
        .filter((order, index, rows) => rows.findIndex(item => String(item.id) === String(order.id)) === index);
    };
    const raw = await readStableList('orders', () => listSession().read('orders', {
      p_search: query, p_start: startIso, p_end: endExclusiveIso, p_ids: matchingCustomerIds, p_limit: safeLimit
    }, legacy));
    if (!isCurrent()) return [];
    const mapped = raw.map(order => mapOrderRowForState(order, false));
    const searchedIds = new Set(mapped.map(order => String(order.id)));
    state.savedOrders = [
      ...mapped,
      ...(state.savedOrders || []).filter(order => !searchedIds.has(String(order.id)))
    ].sort((left, right) => new Date(right.date || 0) - new Date(left.date || 0));
    cacheOrdersLocally(state.savedOrders);
    return mapped;
  } catch (error) {
    console.warn('Không thể tìm đơn hàng trên toàn bộ lịch sử:', error);
    return false;
  }
}

// Realtime already carries the changed row. Applying it directly avoids a
// second PostgREST download on every open browser after each order mutation.
// Fall back to dbRefreshOrderById only when an installation sends an
// incomplete payload.
export function applyOrderRealtimePayload(payload = {}, { isDraft = false } = {}) {
  markListChange('orders');
  const row = payload.new || payload.old || {};
  const orderId = String(row.id || '');
  if (!orderId) return false;

  const remaining = (state.savedOrders || [])
    .filter(order => String(order.id) !== orderId);
  if (payload.eventType !== 'DELETE') {
    if (!payload.new || !('items' in payload.new)) return false;
    remaining.push(mapOrderRowForState(payload.new, isDraft));
    remaining.sort((left, right) => new Date(right.date || 0) - new Date(left.date || 0));
  }
  state.savedOrders = remaining;
  cacheOrdersLocally(state.savedOrders);
  return true;
}

function isMissingSchemaCacheRelationError(error, relationName) {
  const message = String(error?.message || '');
  return error?.code === 'PGRST205' &&
    message.includes(`'${relationName}'`) &&
    message.toLowerCase().includes('schema cache');
}

function handleOptionalProductGroupsError(error) {
  if (isMissingSchemaCacheRelationError(error, 'public.product_groups') || isMissingSchemaCacheRelationError(error, 'product_groups')) {
    console.warn('Skipping product_groups sync because the table is not available in Supabase schema cache:', error.message);
    return true;
  }
  if (error?.code === '42501' && String(error?.message || '').includes('row-level security policy') && String(error?.message || '').includes('product_groups')) {
    console.warn('Skipping product_groups sync because Supabase RLS denied access:', error.message);
    return true;
  }
  return false;
}

const optionalProductSchemaColumns = new Set([
  'variant_code',
  'product_group_id',
  'base_code',
  'base_product_id',
  'parent_product_id',
  'brand_id',
  'packaging_name',
  'weight_or_volume',
  'unit_name',
  'conversion_quantity',
  'barcode',
  'purchase_price',
  'product_group',
  'payroll_product_group_id',
  'is_legacy'
]);
const unavailableProductSchemaColumns = new Set();

function getMissingSchemaCacheColumnName(error, tableName) {
  const message = String(error?.message || '');
  if (error?.code !== 'PGRST204' || !message.toLowerCase().includes('schema cache')) return null;
  if (tableName && !message.includes(`'${tableName}'`)) return null;
  const match = message.match(/Could not find the '([^']+)' column/i);
  return match?.[1] || null;
}

function stripUnavailableProductColumns(row) {
  const clone = { ...row };
  unavailableProductSchemaColumns.forEach(column => delete clone[column]);
  return clone;
}

async function runProductWriteWithSchemaFallback(writeFactory) {
  for (let attempt = 0; attempt < optionalProductSchemaColumns.size + 1; attempt += 1) {
    const { error } = await writeFactory(stripUnavailableProductColumns);
    if (!error) return { error: null };

    const missingColumn = getMissingSchemaCacheColumnName(error, tableProductsName);
    if (!missingColumn || !optionalProductSchemaColumns.has(missingColumn) || unavailableProductSchemaColumns.has(missingColumn)) {
      return { error };
    }

    unavailableProductSchemaColumns.add(missingColumn);
    console.warn(`Retrying product save without unavailable Supabase column "${missingColumn}".`);
  }
  return { error: new Error('Supabase products schema is missing too many optional columns.') };
}

function normalizeProductRow(row, localProducts = []) {
  const local = localProducts.find(lp => lp.id === row.id || (lp.code === row.code && lp.brand === row.brand));
  return {
    id: row.id || null,
    code: row.code,
    variantCode: row.variant_code || row.code,
    productGroupId: row.product_group_id || row.base_product_id || row.parent_product_id || null,
    baseCode: row.base_code || '',
    baseProductId: row.base_product_id || row.parent_product_id || row.baseProductId || null,
    parentProductId: row.parent_product_id || row.base_product_id || row.parentProductId || null,
    name: row.name,
    brand: row.brand || (local ? local.brand : 'Nano10*'),
    brandId: row.brand_id || (local ? local.brandId : null),
    group: row.product_group || row.group || (local ? local.group : ''),
    payrollProductGroupId: row.payroll_product_group_id || (local ? local.payrollProductGroupId : null) || null,
    packageType: row.package_type || row.packageType || row.packaging_name || row.packagingName || '',
    packagingName: row.packaging_name || row.package_type || row.packageType || '',
    packageWeight: row.package_weight || row.packageWeight || '',
    weightOrVolume: row.weight_or_volume ?? row.package_weight ?? row.packageWeight ?? '',
    packageWeightUnit: row.package_weight_unit || row.packageWeightUnit || row.unit || (local ? local.packageWeightUnit : 'kg'),
    unitName: row.unit_name || row.package_weight_unit || row.packageWeightUnit || row.unit || 'kg',
    displaySpecification: row.display_specification || row.displaySpecification || '',
    conversionQuantity: Number(row.conversion_quantity || 1),
    barcode: row.barcode || '',
    purchasePrice: Number(row.purchase_price || 0),
    categoryId: row.category_id || null,
    description: row.description || '',
    isActive: row.is_active !== false,
    isLegacy: row.is_legacy === true,
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || ''
  };
}

function normalizePayrollProductGroupRow(row = {}) {
  return {
    id: row.id || '',
    code: row.code || '',
    name: row.name || '',
    description: row.description || '',
    isActive: row.is_active !== false,
    createdBy: row.created_by || '',
    createdAt: row.created_at || '',
    updatedBy: row.updated_by || '',
    updatedAt: row.updated_at || ''
  };
}

export function applyPayrollProductGroupRealtimePayload(payload = {}) {
  const row = payload.new || payload.old || {};
  const id = String(row.id || '');
  if (!id) return false;
  const remaining = (state.payrollProductGroups || []).filter(group => String(group.id) !== id);
  if (payload.eventType !== 'DELETE' && payload.new) {
    remaining.push(normalizePayrollProductGroupRow(payload.new));
    remaining.sort((a, b) => String(a.code || '').localeCompare(String(b.code || ''), 'vi'));
  }
  state.payrollProductGroups = remaining;
  localStorage.setItem('billing_system_payroll_product_groups', JSON.stringify(remaining));
  return true;
}

export function applyProductRealtimePayload(payload = {}) {
  markListChange('products');
  const row = payload.new || payload.old || {};
  const id = String(row.id || '');
  const code = String(row.code || '');
  if (!id && !code) return false;
  const remaining = (state.products || []).filter(product =>
    id ? String(product.id) !== id : String(product.code) !== code
  );
  if (payload.eventType !== 'DELETE' && payload.new) {
    remaining.push(normalizeProductRow(payload.new, state.products || []));
    remaining.sort((a, b) => String(a.code || '').localeCompare(String(b.code || ''), 'vi'));
  }
  state.products = remaining;
  writeLocalJsonCache('billing_system_products', state.products);
  return true;
}

function mapBrandRow(row = {}) {
  return {
    id: row.id || ('brand_' + String(row.name || '').toLowerCase().replace(/[^a-z0-9]/g, '')),
    name: row.name || '',
    companyId: row.company_id || row.companyId || null,
    companyName: row.company_name || row.companyName || 'Dùng chung',
    logoFilename: row.logo_filename || row.logoFilename || '',
    hotline: row.hotline || '',
    cskh: row.cskh || '',
    email: row.email || '',
    addressMain: row.address_main || row.addressMain || '',
    addressFactory: row.address_factory || row.addressFactory || '',
    addressBusiness: row.address_business || row.addressBusiness || null,
    invoiceWarehouseText: row.invoice_warehouse_text || row.invoiceWarehouseText || 'Xuất Tại kho số 03 Chi nhánh Thái Nguyên',
    salesPhone: row.sales_phone || row.salesPhone || ''
  };
}

export function applyBrandRealtimePayload(payload = {}) {
  const row = payload.new || payload.old || {};
  const id = String(row.id || '');
  if (!id) return false;
  const brands = (state.brands || []).filter(brand => String(brand.id) !== id);
  if (payload.eventType !== 'DELETE' && payload.new) brands.push(mapBrandRow(payload.new));
  brands.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'vi'));
  state.brands = brands;
  localStorage.setItem('billing_system_brands', JSON.stringify(state.brands));
  return true;
}

// Tải toàn bộ dữ liệu từ Supabase về State
export async function fetchCloudData(options = {}) {
  if (!supabaseClient) return;
  await syncRetentionState();
  const cloudClientAtRequest = supabaseClient;
  const cloudEpochAtRequest = state.retentionEpoch;
  const cloudUserAtRequest = state.currentUser;
  const cloudScopeAtRequest = currentPricingScope();
  const isCurrentCloudRequest = () => supabaseClient === cloudClientAtRequest && state.currentUser === cloudUserAtRequest && currentPricingScope() === cloudScopeAtRequest && state.retentionEpoch === cloudEpochAtRequest;
  const deferSecondary = options.deferSecondary === true;
  const leanBootstrap = options.leanBootstrap === true;
  const hydrateCustomerHistory = options.hydrateCustomerHistory === true;
  const onlyDomains = Array.isArray(options.onlyDomains)
    ? new Set(options.onlyDomains.filter(Boolean))
    : null;
  const failedDomains = new Set();
  const markDomainFailed = (domain, error) => {
    if (!isCurrentCloudRequest()) return;
    failedDomains.add(domain);
    state.cloudLoadStatus[domain] = {
      status: 'error',
      message: String(error?.message || error || 'Không thể tải dữ liệu.'),
      updatedAt: new Date().toISOString()
    };
  };
  const loadDomain = async (domain, loader) => {
    if (!isCurrentCloudRequest()) return false;
    state.cloudLoadStatus[domain] = { status: 'loading', updatedAt: new Date().toISOString() };
    failedDomains.delete(domain);
    try {
      await loader();
    } catch (error) {
      markDomainFailed(domain, error);
    }
    if (!isCurrentCloudRequest()) return false;
    if (!failedDomains.has(domain)) {
      state.cloudLoadStatus[domain] = {
        status: domain === 'pricelists' && leanBootstrap ? 'partial' : 'ready',
        updatedAt: new Date().toISOString()
      };
    }
    return !failedDomains.has(domain);
  };
  try {
    // Luồng tải dữ liệu lõi (nếu lỗi sẽ dừng và báo lỗi toàn cục)
    const fetchProducts = async () => {
      try {
        const legacy = () => collectAllPages((offset, end) => supabaseClient
          .from(tableProductsName)
          .select('*', { count: 'exact' })
          .order('code', { ascending: true })
          .range(offset, end));
        const prodData = await readStableList('products', () => listSession().read('products', {}, legacy));
        
        if (!isCurrentCloudRequest()) return;
        state.products = (prodData || []).map(row => normalizeProductRow(row));
        writeLocalJsonCache('billing_system_products', state.products);
      } catch (prodErr) {
        if (!isCurrentCloudRequest()) return;
        console.warn('Could not load products from Supabase:', prodErr.message);
        markDomainFailed('products', prodErr);
        // The global legacy product cache is not account-scoped; never use it
        // as an authenticated fallback after a failed RLS-scoped request.
      }
    };

    const fetchPayrollProductGroups = async () => {
      try {
        const data = await collectAllPages((offset, end) => supabaseClient
          .from(tablePayrollProductGroupsName)
          .select('*', { count: 'exact' })
          .order('code', { ascending: true })
          .range(offset, end));
        if (!isCurrentCloudRequest()) return;
        state.payrollProductGroups = (data || []).map(normalizePayrollProductGroupRow);
        writeLocalJsonCache('billing_system_payroll_product_groups', state.payrollProductGroups);
      } catch (error) {
        if (!isCurrentCloudRequest()) return;
        const missing = isMissingSchemaCacheRelationError(error, `public.${tablePayrollProductGroupsName}`) ||
          isMissingSchemaCacheRelationError(error, tablePayrollProductGroupsName);
        if (!missing) console.warn('Could not load payroll product groups from Supabase:', error.message);
        if (!missing) markDomainFailed('payrollProductGroups', error);
        // A legacy global browser cache cannot prove the current RLS scope.
      }
    };

    const fetchOrders = async () => {
      try {
        const serverNow = await dbSyncOrderServerTime();
        if (!isCurrentCloudRequest()) return;
        // Preserve the existing login cleanup behavior, but never delete rows
        // from a read-only Realtime catch-up refresh.
        if (!onlyDomains) {
          try {
            const twoDaysAgo = new Date(serverNow.getTime() - 48 * 60 * 60 * 1000);
            await supabaseClient
              .from(tableDraftOrdersName)
              .delete()
              .lt('created_at', twoDaysAgo.toISOString());
          } catch (cleanErr) {
            console.warn("Could not auto-cleanup old drafts on Cloud:", cleanErr.message);
          }
        }

        const { start, endExclusive } = orderWeekWindow(serverNow);
        const currentWeek = { startIso: start.toISOString(), endExclusiveIso: endExclusive.toISOString() };
        const [rawOrders, rawDrafts] = await readStableList('orders', () => Promise.all([
          fetchOrderRowsForHistoryWindow(currentWeek.startIso, currentWeek.endExclusiveIso),
          listSession().read('draft_orders', {}, () => fetchFullTableData(tableDraftOrdersName))
        ]));
        if (!isCurrentCloudRequest()) return;
        replaceLoadedOrderWindow(rawOrders, currentWeek.startIso, currentWeek.endExclusiveIso);
        const mappedDrafts = rawDrafts.map(o => mapOrderRowForState(o, true));
        const withoutOldDrafts = state.savedOrders.filter(order => order.status !== 'draft');
        state.savedOrders = [...mappedDrafts, ...withoutOldDrafts]
          .sort((a, b) => new Date(b.date) - new Date(a.date));
        cacheOrdersLocally(state.savedOrders);
      } catch (ordErr) {
        if (!isCurrentCloudRequest()) return;
        console.warn("Could not refresh orders from Supabase:", ordErr.message);
        markDomainFailed('orders', ordErr);
      }
    };

    // Các luồng tải phụ trợ (lỗi từng bảng sẽ được bắt riêng biệt để tránh hỏng cả ứng dụng)
    const fetchCustomers = async () => {
      try {
        // The paginated RPC intentionally caps one call at 500 rows. The
        // customer screen filters client-side, so load every RLS-visible page.
        const customerData = await fetchFullTableData(tableCustomersName, CUSTOMER_LIST_COLUMNS);
        if (!isCurrentCloudRequest()) return;
        const cacheScope = getCustomerCacheScope();
        const previousCustomers = state.customerSnapshotScope === cacheScope && Array.isArray(state.customers)
          ? state.customers
          : readScopedCustomerCache(cacheScope);
        // A successful empty Cloud response is authoritative (for example
        // after the guarded business-data reset). Local data is used only in
        // the catch branch when the Cloud request actually fails.
        const loadedCustomers = (customerData || []).map(cust => ({
            id: cust.id,
            code: cust.code,
            name: cust.name,
            phone: cust.phone,
            address: cust.address,
            assignedBrand: cust.assigned_brand || 'Tất cả',
            brandDiscounts: parseJsonValue(cust.brand_discounts, {}),
            shippingSupport: cust.shipping_support || false,
            debt: parseFloat(cust.debt || 0),
            totalTransaction: parseFloat(cust.total_transaction || 0),
            totalReturn: parseFloat(cust.total_return || 0),
            netRevenue: parseFloat(cust.net_revenue || 0),
            importedDebtBaseline: parseFloat(cust.imported_debt_baseline || 0),
            importedTotalTransactionBaseline: parseFloat(cust.imported_total_transaction_baseline || 0),
            importedTotalReturnBaseline: parseFloat(cust.imported_total_return_baseline || 0),
            importedNetRevenueBaseline: parseFloat(cust.imported_net_revenue_baseline || 0),
            importedLastOrderAtBaseline: cust.imported_last_order_at_baseline || null,
            importedCreatedAtBaseline: cust.imported_created_at_baseline || null,
            financialBaselineImportedAt: cust.financial_baseline_imported_at || null,
            lastOrderAt: cust.last_order_at || null,
            lastPaymentAt: cust.last_payment_at || null,
            createdAt: cust.created_at || null,
            updatedAt: cust.updated_at || null,
            notes: cust.notes || '',
            pricelistId: cust.pricelist_id || cust.default_price_list_id || '',
            defaultPriceListId: cust.default_price_list_id || cust.pricelist_id || '',
            customerGroupId: cust.customer_group_id || '',
            managedBy: cust.managed_by || '',
            debtHistory: previousCustomers.find(item => String(item.id) === String(cust.id))?.debtHistory || []
          }));
        if (hydrateCustomerHistory && loadedCustomers.length > 0) {
          await hydrateCustomerDebtHistory(loadedCustomers);
        }
        if (!isCurrentCloudRequest()) return;
        state.customers = loadedCustomers;
        state.customerSnapshotScope = cacheScope;
        if (state.activeCustomerId && !state.customers.some(customer => String(customer.id) === String(state.activeCustomerId))) {
          state.activeCustomerId = null;
        }
        writeCustomerCache(state.customers);
      } catch (custErr) {
        if (!isCurrentCloudRequest()) return;
        console.warn("Could not load customers from Supabase; keeping the last available data:", custErr.message);
        markDomainFailed('customers', custErr);
        const cacheScope = getCustomerCacheScope();
        if (state.customerSnapshotScope !== cacheScope) {
          state.customers = readScopedCustomerCache(cacheScope);
          state.customerSnapshotScope = cacheScope;
        }
      }
    };

    const fetchPricelists = async ({ includeItems = true } = {}) => {
      const pricingActorId = currentPricingActorId();
      const pricingRole = String(state.currentUser?.role || '');
      const client = cloudClientAtRequest;
      let pricingLoads = pricingLoadsByClient.get(client);
      if (!pricingLoads) {
        pricingLoads = new Map();
        pricingLoadsByClient.set(client, pricingLoads);
      }
      const loadKey = JSON.stringify([cloudScopeAtRequest, includeItems]);
      const pendingLoad = pricingLoads.get(loadKey);
      if (pendingLoad?.user === cloudUserAtRequest) return pendingLoad.promise;
      const request = (async () => {
        await hydrateAuthorizedPricingCache(pricingActorId);
        if (!isCurrentCloudRequest()) return;
        // Keep a complete cached snapshot atomic until the full loader can
        // validate it. A metadata page must not prune rows from that snapshot.
        if (!includeItems && state.pricingSnapshotComplete &&
            state.pricingSnapshotActorId === pricingActorId && state.pricingSnapshotRole === pricingRole) {
          publishAuthorizedPricingState();
          return;
        }
        try {
          let plData = null;
          let itemData = null;
          let revision = '';
          if (includeItems && !tablePriceListItemsName.startsWith('wl_')) {
            const cachedRevision = state.pricingSnapshotComplete &&
              state.pricingSnapshotActorId === pricingActorId && state.pricingSnapshotRole === pricingRole
              ? state.pricingSnapshotRevision || '' : '';
            let snapshot;
            let mutationAtRead;
            for (let attempt = 0; attempt < 3; attempt += 1) {
              mutationAtRead = pricingMutationGeneration;
              snapshot = await loadPricingSnapshotFromCloud(client, attempt === 0 ? cachedRevision : '');
              if (!isCurrentCloudRequest()) return;
              if (!snapshot || mutationAtRead === pricingMutationGeneration) break;
            }
            if (snapshot && mutationAtRead !== pricingMutationGeneration) {
              throw new Error('Bảng giá đang thay đổi. Vui lòng thử tải lại sau khi cập nhật hoàn tất.');
            }
            // A Realtime update can invalidate the cache while validation is in
            // flight. Fetch current rows rather than trusting the earlier cache.
            if (snapshot?.not_modified && (!cachedRevision ||
                snapshot.revision !== cachedRevision ||
                state.pricingSnapshotRevision !== cachedRevision || !state.pricingSnapshotComplete)) {
              snapshot = await loadPricingSnapshotFromCloud(client);
              if (!isCurrentCloudRequest()) return;
              if (snapshot?.not_modified) throw new Error('Cloud did not return the required pricing rows.');
            }
            if (snapshot) {
              if (snapshot.actor_id !== pricingActorId || snapshot.role !== pricingRole) {
                throw new Error('Cloud pricing snapshot does not match the authenticated profile.');
              }
              if (snapshot.not_modified) {
                publishAuthorizedPricingState();
                state.pricingSnapshotSource = 'cloud';
                state.pricingSnapshotCachedAt = new Date().toISOString();
                scheduleAuthorizedPricingCachePersist();
                return;
              }
              plData = snapshot.price_lists;
              itemData = snapshot.items;
              revision = snapshot.revision;
            }
          }
          if (includeItems && plData === null && state.currentUser?.role === 'sale') {
            const { data: snapshot, error: snapshotError } = await client
              .rpc('rpc_get_sale_pricing_snapshot');
            if (!snapshotError) {
              plData = Array.isArray(snapshot?.price_lists) ? snapshot.price_lists : [];
              itemData = Array.isArray(snapshot?.items) ? snapshot.items : [];
            } else if (!['42883', 'PGRST202'].includes(snapshotError.code)) {
              throw snapshotError;
            }
          }

          // Compatibility path while migration 0043 is being deployed, and the
          // unchanged direct-table path for Admin/Accounting price management.
          if (plData === null) {
            plData = await fetchFullTableData(tablePricelistsName, '*', client, isCurrentCloudRequest);
          }
          if (!isCurrentCloudRequest()) return;
          const mappedPricelists = (plData || []).map(mapAuthorizedPriceList);
          const visiblePricelists = filterPriceListsForUser(mappedPricelists, state.currentUser);
          const visiblePriceListIds = new Set(visiblePricelists.map(priceList => priceList.id));
          // Build one complete authorized snapshot before touching shared state.
          // A price-list refresh is used by login and Realtime; publishing the
          // list before its item rows arrive makes prices briefly disappear.
          // Sale loads only the global lists explicitly enabled by Accounting.
          // Customer-assigned exceptions are loaded on demand by
          // dbLoadCustomerAssignedPricing after the exact dealer is selected.
          // This avoids evaluating the customer-assignment RLS branch for every
          // unrelated price row and prevents one slow item request from erasing
          // the otherwise valid visible price-list snapshot.
          if (!includeItems) {
            itemData = [];
          } else if (itemData === null) {
            itemData = state.currentUser?.role === 'sale'
              ? await fetchPriceListItemsForIds([...visiblePriceListIds], client, isCurrentCloudRequest)
              : await fetchFullTableData(tablePriceListItemsName, '*', client, isCurrentCloudRequest);
          }
          const mappedPriceListItems = (itemData || []).map(mapAuthorizedPriceListItem);
          if (!includeItems) {
            const authorizedIds = new Set(mappedPricelists.map(priceList => String(priceList.id)));
            mappedPriceListItems.push(...(state.allPriceListItems || []).filter(item =>
              authorizedIds.has(String(item.priceListId))
            ));
          }

          if (!isCurrentCloudRequest()) return;
          state.allPricelists = mappedPricelists;
          state.pricelists = visiblePricelists;
          state.allPriceListItems = mappedPriceListItems;
          state.priceListItems = mappedPriceListItems
            .filter(item => visiblePriceListIds.has(String(item.priceListId)));
          state.pricingSnapshotActorId = pricingActorId;
          state.pricingSnapshotRole = String(state.currentUser?.role || '');
          state.pricingSnapshotSource = includeItems ? 'cloud' : (state.pricingSnapshotSource || 'cloud-metadata');
          if (includeItems) state.pricingSnapshotComplete = true;
          if (includeItems) state.pricingSnapshotCachedAt = new Date().toISOString();
          if (includeItems) state.pricingSnapshotRevision = revision;
          scheduleAuthorizedPricingCachePersist();
        } catch (plErr) {
          if (!isCurrentCloudRequest()) return;
          markDomainFailed('pricelists', plErr);
          // Keep the last in-memory snapshot for this authenticated session on
          // transient refresh failures. Bootstrap data or a snapshot belonging
          // to another account must still fail closed.
          const canKeepCurrentSnapshot = Boolean(
            pricingActorId && state.pricingSnapshotActorId === pricingActorId &&
            state.pricingSnapshotRole === String(state.currentUser?.role || '')
          );
          if (!canKeepCurrentSnapshot) {
            state.pricelists = [];
            state.allPricelists = [];
            state.priceListItems = [];
            state.allPriceListItems = [];
            state.pricingSnapshotActorId = '';
            state.pricingSnapshotRole = '';
            state.pricingSnapshotSource = '';
            state.pricingSnapshotComplete = false;
            state.pricingSnapshotCachedAt = '';
            state.pricingSnapshotRevision = '';
          }
          console.warn(
            canKeepCurrentSnapshot
              ? "Could not refresh authorized pricelists from Supabase; keeping the last snapshot:"
              : "Could not load an authorized pricing snapshot from Supabase:",
            plErr.message
          );
          throw plErr;
        }
      })();
      const loadEntry = { user: cloudUserAtRequest, promise: request };
      pricingLoads.set(loadKey, loadEntry);
      try {
        return await request;
      } finally {
        if (pricingLoads.get(loadKey) === loadEntry) pricingLoads.delete(loadKey);
      }
    };

    const fetchUsers = async () => {
      try {
        const { data: userData, error: userErr } = await supabaseClient
          .from(tableUsersName)
          .select('*');

        if (userErr) throw userErr;
        if (!isCurrentCloudRequest()) return;

        const cloudUsers = (userData || []).map(u => {
          return {
            id: u.id,
            authUserId: u.auth_user_id || null,
            username: u.username,
            displayName: u.display_name,
            role: u.role || 'sale',
            position: u.position || '',
            companyId: u.company_id || u.companyId || 'ABS_NORTH',
            isExternal: u.is_external || false,
            canViewDashboard: u.can_view_dashboard !== false,
            canViewSouthInventory: u.can_view_south_inventory === true,
            isActive: u.is_active !== false
          };
        });

        const merged = [...cloudUsers];
        
        const uniqueUsers = [];
        merged.forEach(u => {
          const isOldAbs = u.username === 'abs_japan' || u.username === 'abs-japan' || u.username === 'absjapan';
          if (isOldAbs) {
            const hasNewAbs = merged.some(ru => ru.username === 'ctyabs@lendon.com');
            if (hasNewAbs) return;
          }
          const isDup = uniqueUsers.some(uu =>
            String(uu.id) === String(u.id) ||
            isSameUser(uu.username, u.username) ||
            (uu.authUserId && u.authUserId && String(uu.authUserId) === String(u.authUserId))
          );
          if (!isDup) {
            uniqueUsers.push(u);
          }
        });

        state.users = uniqueUsers;
      } catch (uErr) {
        if (!isCurrentCloudRequest()) return;
        console.warn("Could not load authenticated profiles from Supabase:", uErr.message);
        markDomainFailed('users', uErr);
      }
    };

    const fetchBrands = async () => {
      try {
        const { data: brandData, error: brandErr } = await supabaseClient
          .from(tableBrandsName)
          .select('*')
          .order('name', { ascending: true });

        if (brandErr) throw brandErr;
        if (!isCurrentCloudRequest()) return;

        const sourceData = brandData || [];

        const uniqueBrands = [];
        const seenIds = new Set();
        const seenNames = new Set();
        (sourceData || []).forEach(b => {
          const bId = b.id || ('brand_' + String(b.name).toLowerCase().replace(/[^a-z0-9]/g, ''));
          const normName = String(b.name).toLowerCase();
          if (!seenIds.has(bId) && !seenNames.has(normName)) {
            seenIds.add(bId);
            seenNames.add(normName);
            uniqueBrands.push({
              id: bId,
              name: b.name,
              companyId: b.company_id || b.companyId || null,
              companyName: b.company_name || b.companyName || 'Dùng chung',
              logoFilename: b.logo_filename || b.logoFilename || '',
              hotline: b.hotline || '',
              cskh: b.cskh || '',
              email: b.email || '',
              addressMain: b.address_main || b.addressMain || '',
              addressFactory: b.address_factory || b.addressFactory || '',
              addressBusiness: b.address_business || b.addressBusiness || null,
              invoiceWarehouseText: b.invoice_warehouse_text || b.invoiceWarehouseText || 'Xuất Tại kho số 03 Chi nhánh Thái Nguyên',
              salesPhone: b.sales_phone || b.salesPhone || ''
            });
          }
        });

        state.brands = uniqueBrands;
        writeLocalJsonCache('billing_system_brands', state.brands);
      } catch (brandErr) {
        if (!isCurrentCloudRequest()) return;
        console.warn("Could not load brands from Supabase:", brandErr.message);
        markDomainFailed('brands', brandErr);
      }
    };

    const fetchCashbook = async () => {
      try {
        const range = options.cashbookRange || getCurrentLocalWeekRange();
        const loaded = await dbLoadCashbookForRange(range.startIso, range.endExclusiveIso);
        if (loaded === false && isCurrentCloudRequest()) throw new Error('Cashbook window could not be loaded');
      } catch (txErr) {
        console.warn("Could not load cashbook transactions from Supabase:", txErr.message);
        markDomainFailed('cashbook', txErr);
      }
    };

    const fetchStartingBalances = async () => {
      try {
        const { data: balData, error: balErr } = await supabaseClient
          .from(tableStartingBalancesName)
          .select('*')
          .eq('id', 'current_balances')
          .maybeSingle();

        if (balErr) throw balErr;

        const cloudBal = {
          cash: parseFloat(balData?.cash || 0),
          bank: parseFloat(balData?.bank || 0),
          wallet: parseFloat(balData?.wallet || 0)
        };
        if (isCurrentCloudRequest()) applyStartingBalanceRealtimePayload({ new: cloudBal });
      } catch (balErr) {
        console.warn("Could not load starting balances from Supabase:", balErr.message);
        markDomainFailed('startingBalances', balErr);
      }
    };
    const fetchSuppliers = async () => {
      try {
        const data = await collectAllPages(async (offset, end) => {
          const result = await supabaseClient.rpc('rpc_supplier_directory', { p_offset: offset, p_limit: end - offset + 1 });
          if (!result.error && (!Array.isArray(result.data?.rows) || !Number.isFinite(result.data?.total))) {
            throw new Error('Dữ liệu danh sách nhà cung cấp không hợp lệ. Hãy cập nhật lại.');
          }
          return { data: result.data?.rows, count: result.data?.total, error: result.error };
        }, 200);
        console.log("[SUPPLIERS] API:", data?.length || 0);
        if (data) {
          state.suppliers = data.map(s => ({
            id: s.id,
            code: s.code,
            name: s.name,
            phone: s.phone,
            address: s.address,
            debt: parseFloat(s.debt || 0),
            openingDebt: parseFloat(s.opening_debt || 0),
            totalPurchase: parseFloat(s.total_purchase || 0),
            totalPaid: parseFloat(s.total_paid || 0),
            notes: s.notes || '',
            createdAt: s.created_at || null,
            updatedAt: s.updated_at || null,
            lastPurchaseAt: s.last_purchase_at || null,
            lastPaymentAt: s.last_payment_at || null,
            isActive: s.is_active !== false
          })).filter(s => s.isActive);
        }
        console.log("[SUPPLIERS] STATE:", state.suppliers?.length || 0);
      } catch (err) {
        console.warn("Could not load suppliers from Supabase:", err.message);
        markDomainFailed('suppliers', err);
      }
    };
    const fetchPurchases = async () => {
      try {
        const [purchaseResult, itemResult, paymentResult] = await Promise.all([
          supabaseClient.from('purchases').select('*,supplier:suppliers(code,name)').order('purchase_date', { ascending: false }),
          supabaseClient.from('purchase_items').select('*').order('line_number', { ascending: true }),
          supabaseClient.from('purchase_payments').select('*').order('created_at', { ascending: true })
        ]);
        if (purchaseResult.error) throw purchaseResult.error;
        if (itemResult.error) throw itemResult.error;
        if (paymentResult.error) throw paymentResult.error;
        const itemsByPurchase = new Map();
        (itemResult.data || []).forEach(item => {
          const list = itemsByPurchase.get(item.purchase_id) || [];
          list.push({
            id: item.id,
            lineNumber: item.line_number,
            code: item.item_code,
            name: item.item_name,
            unit: item.unit || '',
            quantity: Number(item.quantity || 0),
            unitPrice: Number(item.unit_price || 0),
            lineTotal: Number(item.line_total || 0)
          });
          itemsByPurchase.set(item.purchase_id, list);
        });
        const paymentsByPurchase = new Map();
        (paymentResult.data || []).forEach(payment => {
          if (!payment.purchase_id) return;
          const list = paymentsByPurchase.get(payment.purchase_id) || [];
          list.push({
            id: payment.id,
            amount: Number(payment.amount || 0),
            paymentMethod: payment.payment_method || 'cash',
            cashbookTransactionId: payment.cashbook_transaction_id || null,
            status: payment.status,
            notes: payment.notes || '',
            createdBy: payment.created_by,
            createdAt: payment.created_at,
            cancelledAt: payment.cancelled_at,
            cancellationReason: payment.cancellation_reason || ''
          });
          paymentsByPurchase.set(payment.purchase_id, list);
        });
        state.purchases = (purchaseResult.data || []).map(purchase => {
          const supplier = purchase.supplier || state.suppliers.find(s => String(s.id) === String(purchase.supplier_id));
          return {
            id: purchase.id,
            code: purchase.code,
            supplierId: purchase.supplier_id,
            supplierName: supplier?.name || '',
            supplierCode: supplier?.code || '',
            invoiceNumber: purchase.invoice_number || '',
            purchaseDate: purchase.purchase_date,
            date: purchase.purchase_date,
            status: purchase.status,
            totalAmount: Number(purchase.total_amount || 0),
            totalPayable: Number(purchase.total_amount || 0),
            subtotalAmount: Number(purchase.subtotal_amount ?? purchase.total_amount ?? 0),
            discountType: purchase.discount_type || 'amount',
            discountValue: Number(purchase.discount_value || 0),
            discountAmount: Number(purchase.discount_amount || 0),
            discountTiming: purchase.discount_timing || 'before_vat',
            vatRate: Number(purchase.vat_rate || 0),
            vatAmount: Number(purchase.vat_amount || 0),
            paidAmount: Number(purchase.paid_amount || 0),
            balanceDue: Number(purchase.balance_due || 0),
            paymentMethod: purchase.payment_method || 'cash',
            notes: purchase.notes || '',
            sourceReport: purchase.source_report || null,
            createdBy: purchase.created_by,
            cancelledBy: purchase.cancelled_by,
            cancelledAt: purchase.cancelled_at,
            cancellationReason: purchase.cancellation_reason || '',
            items: itemsByPurchase.get(purchase.id) || [],
            payments: paymentsByPurchase.get(purchase.id) || []
          };
        });
      } catch (err) {
        console.warn('Could not load authoritative purchases from Supabase:', err.message || err);
        markDomainFailed('purchases', err);
      }
    };
    const fetchRawMaterials = async () => {
      try {
        const data = await fetchFullTableData(tableRawMaterialsName);
        if (data && data.length > 0) {
          state.rawMaterials = data.map(r => ({
            id: r.id,
            sourceKind: r.source_kind || 'order',
            code: r.code,
            name: r.name,
            unit: r.unit || 'kg',
            importPrice: parseFloat(r.import_price || 0),
            quantity: parseFloat(r.quantity || 0),
            notes: r.notes || ''
          }));
          writeLocalJsonCache('billing_system_raw_materials', state.rawMaterials);
        } else {
          state.rawMaterials = [...rawMaterialsSeed];
          writeLocalJsonCache('billing_system_raw_materials', state.rawMaterials);
        }
      } catch (err) {
        console.warn("Could not load raw materials from Supabase, using local:", err.message);
        markDomainFailed('rawMaterials', err);
        if (!state.rawMaterials?.length) state.rawMaterials = readLocalJsonCache('billing_system_raw_materials', []);
      }
    };
    const fetchSemiFinished = async () => {
      try {
        const data = await fetchFullTableData(tableSemiFinishedName);
        if (data) {
          state.semiFinished = data.map(s => ({
            id: s.id,
            code: s.code,
            name: s.name,
            unit: s.unit || 'kg',
            quantity: parseFloat(s.quantity || 0),
            notes: s.notes || ''
          }));
          writeLocalJsonCache('billing_system_semi_finished', state.semiFinished);
        }
      } catch (err) {
        console.warn("Could not load semi finished from Supabase, using local:", err.message);
        markDomainFailed('semiFinished', err);
        if (!state.semiFinished?.length) state.semiFinished = readLocalJsonCache('billing_system_semi_finished', []);
      }
    };
    const fetchRecipes = async () => {
      try {
        const data = await fetchFullTableData(tableRecipesName);
        if (data) {
          state.recipes = data.map(r => ({
            id: r.id,
            name: r.name,
            semiFinishedId: r.semi_finished_id,
            outputQuantity: parseFloat(r.output_quantity || 1),
            ingredients: typeof r.ingredients === 'string' ? JSON.parse(r.ingredients) : (r.ingredients || []),
            notes: r.notes || ''
          }));
          writeLocalJsonCache('billing_system_recipes', state.recipes);
        }
      } catch (err) {
        console.warn("Could not load recipes from Supabase, using local:", err.message);
        markDomainFailed('recipes', err);
        if (!state.recipes?.length) state.recipes = readLocalJsonCache('billing_system_recipes', []);
      }
    };
    const fetchProductionLogs = async () => {
      try {
        const data = await fetchFullTableData(tableProductionLogsName);
        if (data) {
          state.productionLogs = data.map(l => ({
            id: l.id,
            recipeId: l.recipe_id,
            recipeName: l.recipe_name,
            semiFinishedName: l.semi_finished_name,
            quantity: parseFloat(l.quantity || 0),
            rawMaterialsUsed: typeof l.raw_materials_used === 'string' ? JSON.parse(l.raw_materials_used) : (l.raw_materials_used || []),
            createdBy: l.created_by || 'admin',
            date: l.created_at
          }));
          writeLocalJsonCache('billing_system_production_logs', state.productionLogs);
        }
      } catch (err) {
        console.warn("Could not load production logs from Supabase, using local:", err.message);
        markDomainFailed('productionLogs', err);
        if (!state.productionLogs?.length) state.productionLogs = readLocalJsonCache('billing_system_production_logs', []);
      }
    };
    const fetchFinishedGoodsStock = async () => {
      try {
        const data = await fetchFullTableData(tableFinishedGoodsStockName);
        if (data) {
          state.finishedGoodsStock = data.map(s => ({
            productCode: s.product_code,
            brand: s.brand,
            packageType: s.package_type,
            quantity: parseFloat(s.quantity || 0)
          }));
          writeLocalJsonCache('billing_system_finished_goods_stock', state.finishedGoodsStock);
        }
      } catch (err) {
        console.warn("Could not load finished goods stock from Supabase, using local:", err.message);
        markDomainFailed('finishedGoodsStock', err);
        if (!state.finishedGoodsStock?.length) {
          state.finishedGoodsStock = readLocalJsonCache('billing_system_finished_goods_stock', []);
        }
      }
    };

    const fetchSalesReturns = async () => {
      try {
        const [returnsData, itemsData] = await readStableList('salesReturns', () => Promise.all([
          listSession().read('sales_returns', {}, () => fetchFullTableData(tableSalesReturnsName)),
          listSession().read('sales_return_items', {}, () => fetchFullTableData(tableSalesReturnItemsName))
        ]));
        if (!isCurrentCloudRequest()) return;
        if (returnsData) {
          const itemsMap = new Map();
          if (itemsData) {
            itemsData.forEach(i => {
              const arr = itemsMap.get(i.return_id) || [];
              arr.push({
                id: i.id,
                returnId: i.return_id,
                saleItemId: i.sale_item_id,
                productId: i.product_id,
                variantId: i.variant_id || null,
                variantCode: i.variant_code_snapshot || i.product_id,
                productName: i.product_name,
                quantity: parseFloat(i.quantity || 0),
                importPrice: parseFloat(i.import_price || 0),
                discountType: i.discount_type,
                discountValue: parseFloat(i.discount_value || 0),
                refundPrice: parseFloat(i.refund_price || 0),
                subtotal: parseFloat(i.subtotal || 0),
                packageType: i.packaging_name_snapshot || i.package_type,
                packagingName: i.packaging_name_snapshot || i.package_type,
                specificationSnapshot: i.specification_snapshot || ''
              });
              itemsMap.set(i.return_id, arr);
            });
          }
          
          state.salesReturns = returnsData.map(r => ({
            id: r.id,
            saleId: r.sale_id,
            orderId: r.order_id || r.sale_id,
            customerId: r.customer_id,
            customerName: state.customers.find(customer => customer.id === r.customer_id)?.name || '',
            salespersonId: r.salesperson_id || null,
            createdBy: r.created_by,
            createdAt: r.created_at,
            returnDate: r.return_date || r.created_at,
            reason: r.reason,
            totalRefund: parseFloat(r.total_refund ?? r.total_return_amount ?? 0),
            debtReductionAmount: parseFloat(r.debt_reduction_amount || 0),
            refundAmount: parseFloat(r.refund_amount || 0),
            refundCashbookId: r.refund_cashbook_transaction_id || null,
            status: r.status,
            cancelledAt: r.cancelled_at || null,
            cancellationReason: r.cancellation_reason || '',
            items: itemsMap.get(r.id) || []
          }));
          saveSalesReturns(state.salesReturns);
        }
      } catch (err) {
        console.warn("Could not refresh sales returns from Supabase:", err.message);
        markDomainFailed('salesReturns', err);
      }
    };

    const enrichSecondaryState = () => {
      state.purchases = (state.purchases || []).map(purchase => {
        const supplier = state.suppliers.find(item => String(item.id) === String(purchase.supplierId));
        return {
          ...purchase,
          supplierName: purchase.supplierName || supplier?.name || '',
          supplierCode: purchase.supplierCode || supplier?.code || ''
        };
      });

      state.salesReturns = (state.salesReturns || []).map(ret => {
        const sourceOrder = state.savedOrders.find(order => String(order.id) === String(ret.saleId));
        const customer = state.customers.find(item => String(item.id) === String(ret.customerId));
        const creator = state.users.find(user =>
          String(user.authUserId || user.auth_user_id || user.id) === String(ret.createdBy)
          || isSameUser(user.username, ret.createdBy)
        );
        return {
          ...ret,
          customerName: ret.customerName || customer?.name || sourceOrder?.customerName || '',
          creatorName: ret.creatorName || creator?.displayName || ret.createdBy
        };
      });
      saveSalesReturns(state.salesReturns);
    };

    // Realtime catch-up refreshes only the affected domain. This path remains
    // read-only and avoids downloading unrelated business tables.
    const loaders = {
      products: fetchProducts,
      payrollProductGroups: fetchPayrollProductGroups,
      orders: fetchOrders,
      customers: fetchCustomers,
      pricelists: fetchPricelists,
      users: fetchUsers,
      brands: fetchBrands,
      cashbook: fetchCashbook,
      startingBalances: fetchStartingBalances,
      suppliers: fetchSuppliers,
      purchases: fetchPurchases,
      rawMaterials: fetchRawMaterials,
      semiFinished: fetchSemiFinished,
      recipes: fetchRecipes,
      productionLogs: fetchProductionLogs,
      finishedGoodsStock: fetchFinishedGoodsStock,
      salesReturns: fetchSalesReturns
    };
    const runDomain = (domain, loader = loaders[domain]) =>
      loader ? loadDomain(domain, loader) : Promise.resolve(false);

    if (onlyDomains) {
      await Promise.all([...onlyDomains]
        .map(domain => runDomain(domain)));
      if (onlyDomains.has('purchases') || onlyDomains.has('salesReturns')) enrichSecondaryState();
      return { background: null, domains: [...onlyDomains], failedDomains: [...failedDomains] };
    }

    // Start every request together, but login may stop waiting once the data
    // needed for the first useful screen is ready. Secondary panels continue
    // loading in the background and are rendered again when complete.
    const coreLoad = Promise.all([
      ...(leanBootstrap ? [] : [runDomain('products')]),
      runDomain('payrollProductGroups'),
      ...(leanBootstrap ? [] : [runDomain('customers')]),
      runDomain('pricelists', () => fetchPricelists({ includeItems: !leanBootstrap })),
      runDomain('users'),
      runDomain('brands'),
      ...(leanBootstrap ? [] : [runDomain('orders')])
    ]);
    const secondaryLoad = Promise.all(leanBootstrap ? [] : [
      runDomain('cashbook'),
      runDomain('startingBalances'),
      runDomain('suppliers'),
      runDomain('purchases', fetchPurchases),
      runDomain('rawMaterials'),
      runDomain('semiFinished'),
      runDomain('recipes'),
      runDomain('productionLogs'),
      runDomain('finishedGoodsStock'),
      runDomain('salesReturns')
    ]);

    await coreLoad;

    const finishSecondaryLoad = async () => {
      await secondaryLoad;
      // Returns load in parallel with customers/orders; enrich display-only names
      // after every authoritative collection has completed.
      enrichSecondaryState();
      return { failedDomains: [...failedDomains] };
    };

    if (deferSecondary) {
      const background = finishSecondaryLoad().catch(error => {
        console.error('Error loading secondary cloud data:', error);
        return false;
      });
      return { background };
    }

    const secondaryResult = await finishSecondaryLoad();
    return { background: null, failedDomains: secondaryResult.failedDomains };

  } catch(err) {
    console.error('Error fetching cloud data:', err);
    showToast('Lỗi đồng bộ dữ liệu đám mây!', 'danger');
    return { failedDomains: [...failedDomains], error: err };
  }
}

// Đồng bộ an toàn: Supabase là nguồn dữ liệu duy nhất. Khi chưa có outbox,
// version và conflict resolution, không được phát lại cache trình duyệt lên DB.
export async function syncLocalToCloud({ domains = [] } = {}) {
  if (!isCloudActive || !supabaseClient) {
    showToast('Không thể tải dữ liệu vì chưa kết nối Supabase.', 'warning');
    return false;
  }
  try {
    updateDbStatusUI('connecting', 'Đang tải dữ liệu mới nhất từ Cloud...');
    const retainedDomains = Object.entries(state.cloudLoadStatus || {})
      .filter(([, status]) => ['ready', 'partial'].includes(status?.status))
      .map(([domain]) => domain);
    const requestedDomains = [...new Set([
      'payrollProductGroups', 'pricelists', 'users', 'brands',
      ...retainedDomains,
      ...(Array.isArray(domains) ? domains : [])
    ])];
    const result = await fetchCloudData({ onlyDomains: requestedDomains, hydrateCustomerHistory: false });
    if (result?.failedDomains?.length) {
      updateDbStatusUI('cloud');
      showToast(`Chưa tải được: ${result.failedDomains.join(', ')}. Hãy thử tải lại các mục đang báo lỗi.`, 'warning');
      return false;
    }
    updateDbStatusUI('cloud');
    showToast('Đã tải lại dữ liệu Cloud đang dùng. Danh sách lớn sẽ được tải khi mở màn hình tương ứng.', 'success');
    return true;
  } catch (error) {
    console.error('Cloud refresh failed:', error);
    updateDbStatusUI('local_failed');
    showToast('Không thể tải lại dữ liệu Cloud. Không có dữ liệu nào bị ghi hoặc thay đổi.', 'danger');
    return false;
  }
}

// Kept temporarily for reference while old installations are upgraded. It is
// intentionally not exported or called because it predates safe conflict handling.
async function legacyLocalUploadDisabled() {
  if (!isCloudActive || !supabaseClient) {
    showToast('Vui lòng kết nối với Supabase trước!', 'warning');
    return false;
  }
  
  const localProducts = JSON.parse(localStorage.getItem('billing_system_products') || '[]');
  const localOrders = JSON.parse(localStorage.getItem('billing_system_orders') || '[]');
  const localCustomers = JSON.parse(localStorage.getItem('billing_system_customers') || '[]');
  const localPricelists = [];
  const localBrands = JSON.parse(localStorage.getItem('billing_system_brands') || '[]');
  const localTxs = JSON.parse(localStorage.getItem('billing_system_cashbook_transactions') || '[]');
  const localBalances = JSON.parse(localStorage.getItem('billing_system_cashbook_start_balances') || 'null');
  const localSuppliers = JSON.parse(localStorage.getItem('billing_system_suppliers') || '[]');
  // Inventory and production are outside the final project scope. Legacy local
  // data is preserved, but this sync path must never upload or depend on it.
  const localRaw = [];
  const localSemi = [];
  const localRecipes = [];
  const localLogs = [];
  const localFgs = [];
  
  if (localProducts.length === 0 && localOrders.length === 0 && localCustomers.length === 0 && localBrands.length === 0 && localTxs.length === 0 && !localBalances && localSuppliers.length === 0 && localRaw.length === 0 && localSemi.length === 0 && localRecipes.length === 0 && localLogs.length === 0 && localFgs.length === 0) {
    showToast('Không tìm thấy dữ liệu LocalStorage nào để đồng bộ!', 'warning');
    return false;
  }
  
  try {
    updateDbStatusUI('connecting');
    
    // 1. Sync Products
    if (localProducts.length > 0) {
      const { data: existingProducts, error: existingProductsError } = await supabaseClient
        .from(tableProductsName)
        .select('id,code,brand');
      if (existingProductsError) throw existingProductsError;

      const productKey = product => `${String(product.code || '').trim().toUpperCase()}\u0000${String(product.brand || '').trim().toLowerCase()}`;
      const existingById = new Map((existingProducts || []).map(product => [product.id, product]));
      const existingByKey = new Map((existingProducts || []).map(product => [productKey(product), product]));

      const dbRows = localProducts
        .filter(p => p.id && p.packageType)
        .map(p => {
          const existing = existingById.get(p.id) || existingByKey.get(productKey(p));
          if (existing?.id) p.id = existing.id;
          return {
            id: p.id,
            code: p.code,
            name: p.name,
            brand: p.brand || '',
            brand_id: p.brandId || null,
            base_product_id: p.baseProductId || p.parentProductId || null,
            parent_product_id: p.parentProductId || p.baseProductId || null,
            package_type: p.packageType,
            package_weight: p.packageWeight || null,
            package_weight_unit: p.packageWeightUnit || 'kg',
            display_specification: p.displaySpecification || '',
            product_group: p.group || null,
            payroll_product_group_id: p.payrollProductGroupId || null,
            is_active: p.isActive !== false,
            is_legacy: p.isLegacy === true,
            updated_at: new Date().toISOString()
          };
        });
      
      const { error } = dbRows.length > 0
        ? await supabaseClient.from(tableProductsName).upsert(dbRows, { onConflict: 'id' })
        : { error: null };
        
      if (error) throw error;
      localStorage.setItem('billing_system_products', JSON.stringify(localProducts));
    }
    
    // 2. Sync Orders
    if (localOrders.length > 0) {
      const draftRows = localOrders.filter(o => o.status === 'draft').map(o => ({
        id: o.id,
        customer_id: o.customerId || null,
        customer_name: o.customerName,
        notes: o.notes,
        items: o.items,
        total_market: o.totalMarket,
        total_discount: o.totalDiscount,
        subtotal: o.subtotal !== undefined ? o.subtotal : o.totalPayable,
        discount_value: o.discountValue || 0,
        discount_type: o.discountType || 'amount',
        discount_amount: o.discountAmount || 0,
        other_fee_value: o.otherFeeValue || 0,
        other_fee_type: o.otherFeeType || 'amount',
        other_fee_amount: o.otherFeeAmount || 0,
        total_payable: o.totalPayable,
        created_at: o.date,
        pricelist_id: o.pricelistId || 'retail',
        created_by: o.createdBy || 'admin',
        status: 'draft'
      }));
      
      if (draftRows.length > 0) {
        let { error } = await supabaseClient
          .from(tableDraftOrdersName)
          .upsert(draftRows, { onConflict: 'id' });
        if (error) throw error;
      }
    }

    // 3. Sync Customers
    if (localCustomers.length > 0) {
      const dbRows = localCustomers.map(c => ({
        id: c.id,
        code: c.code,
        name: c.name,
        phone: c.phone,
        address: c.address,
        assigned_brand: c.assignedBrand,
        brand_discounts: c.brandDiscounts,
        shipping_support: c.shippingSupport || false,
        notes: c.notes,
        pricelist_id: c.pricelistId || null,
        default_price_list_id: resolveCustomerDefaultPriceListId(c),
        managed_by: c.managedBy || 'nhat'
      }));
      
      const { error } = await supabaseClient
        .from(tableCustomersName)
        .upsert(dbRows, { onConflict: 'id' });
        
      if (error) throw error;
    }

    // Price lists, profiles, and roles are never synchronized from localStorage.

    // 6. Sync Brands
    if (localBrands.length > 0) {
      const dbRows = localBrands.map(b => ({
        id: b.id || ('brand_' + String(b.name).toLowerCase().replace(/[^a-z0-9]/g, '')),
        name: b.name,
        company_id: b.companyId || null,
        company_name: b.companyName || 'Dùng chung',
        logo_filename: b.logoFilename || '',
        hotline: b.hotline || '',
        cskh: b.cskh || '',
        email: b.email || '',
        address_main: b.addressMain || '',
        address_factory: b.addressFactory || '',
        address_business: b.addressBusiness || null,
        invoice_warehouse_text: b.invoiceWarehouseText || 'Xuất Tại kho số 03 Chi nhánh Thái Nguyên',
        sales_phone: b.salesPhone || ''
      }));
      
      const { error } = await supabaseClient
        .from(tableBrandsName)
        .upsert(dbRows, { onConflict: 'name' });
        
      if (error) throw error;
    }

    // Finalized orders, customer balances, cashbook entries and opening balances
    // are authoritative on the database. Never replay browser cache into them.
    
    // 9. Sync Suppliers
    if (localSuppliers.length > 0) {
      try {
        const tableName = tableProductsName.startsWith('wl_') ? 'wl_suppliers' : 'suppliers';
        const dbRows = localSuppliers.map(s => ({
          id: s.id,
          code: s.code,
          name: s.name,
          phone: s.phone,
          address: s.address,
          debt: parseFloat(s.debt || 0),
          notes: s.notes || ''
        }));
        const { error } = await supabaseClient
          .from(tableName)
          .upsert(dbRows, { onConflict: 'id' });
        if (error) throw error;
      } catch (err) {
        console.warn("Could not sync suppliers to cloud:", err.message);
      }
    }
    
    // 10. Sync Raw Materials
    if (localRaw.length > 0) {
      try {
        const dbRows = localRaw.map(r => ({
          id: r.id,
          code: r.code,
          name: r.name,
          unit: r.unit || 'kg',
          import_price: parseFloat(r.importPrice || 0),
          quantity: parseFloat(r.quantity || 0),
          notes: r.notes || ''
        }));
        await supabaseClient.from(tableRawMaterialsName).upsert(dbRows, { onConflict: 'id' });
      } catch (err) {
        console.warn("Could not sync raw materials:", err.message);
      }
    }

    // 11. Sync Semi Finished
    if (localSemi.length > 0) {
      try {
        const dbRows = localSemi.map(s => ({
          id: s.id,
          code: s.code,
          name: s.name,
          unit: s.unit || 'kg',
          quantity: parseFloat(s.quantity || 0),
          notes: s.notes || ''
        }));
        await supabaseClient.from(tableSemiFinishedName).upsert(dbRows, { onConflict: 'id' });
      } catch (err) {
        console.warn("Could not sync semi finished:", err.message);
      }
    }

    // 12. Sync Recipes
    if (localRecipes.length > 0) {
      try {
        const dbRows = localRecipes.map(r => ({
          id: r.id,
          name: r.name,
          semi_finished_id: r.semiFinishedId,
          output_quantity: parseFloat(r.outputQuantity || 1),
          ingredients: r.ingredients || [],
          notes: r.notes || ''
        }));
        await supabaseClient.from(tableRecipesName).upsert(dbRows, { onConflict: 'id' });
      } catch (err) {
        console.warn("Could not sync recipes:", err.message);
      }
    }

    // 13. Sync Production Logs
    if (localLogs.length > 0) {
      try {
        const dbRows = localLogs.map(l => ({
          id: l.id,
          recipe_id: l.recipeId,
          recipe_name: l.recipeName,
          semi_finished_name: l.semiFinishedName,
          quantity: parseFloat(l.quantity || 0),
          raw_materials_used: l.rawMaterialsUsed || [],
          created_by: l.createdBy || 'admin',
          created_at: l.date || new Date().toISOString()
        }));
        await supabaseClient.from(tableProductionLogsName).upsert(dbRows, { onConflict: 'id' });
      } catch (err) {
        console.warn("Could not sync production logs:", err.message);
      }
    }

    // 14. Sync Finished Goods Stock
    if (localFgs.length > 0) {
      try {
        const dbRows = localFgs.map(s => ({
          product_code: s.productCode,
          brand: s.brand,
          package_type: s.packageType,
          quantity: parseFloat(s.quantity || 0),
          updated_at: new Date().toISOString()
        }));
        await supabaseClient.from(tableFinishedGoodsStockName).upsert(dbRows, { onConflict: 'product_code,brand,package_type' });
      } catch (err) {
        console.warn("Could not sync finished goods stock:", err.message);
      }
    }
    
    await fetchCloudData();
    updateDbStatusUI('cloud');
    showToast(
      (localTxs.length > 0 || localBalances || localOrders.some(order => order.status !== 'draft'))
        ? 'Đã đồng bộ danh mục và đơn nháp. Dữ liệu tài chính local không được ghi đè lên Cloud.'
        : 'Đồng bộ dữ liệu lên đám mây thành công!',
      'success'
    );
    return true;
  } catch(err) {
    console.error('Migration failed:', err);
    showToast('Lỗi đồng bộ dữ liệu: ' + err.message, 'danger');
    updateDbStatusUI('cloud');
    return false;
  }
}

// --- Thao tác CSDL chi tiết (Sản phẩm) ---
export async function dbSaveProduct(product) {
  if (isCloudActive && supabaseClient) {
    try {
      let existingRow = null;

      if (product.id) {
        const { data, error } = await supabaseClient
          .from(tableProductsName)
          .select('id')
          .eq('id', product.id)
          .maybeSingle();
        if (error) throw error;
        existingRow = data;
      }

      if (!existingRow) {
        const { data, error } = await supabaseClient
          .from(tableProductsName)
          .select('id')
          .eq('code', product.code)
          .eq('brand', product.brand || '')
          .maybeSingle();
        if (error) throw error;
        existingRow = data;
      }

      if (existingRow?.id) {
        // Keep the primary key because price-list rows and order history reference it.
        product.id = existingRow.id;
      }

      const dbRow = {
        id: product.id,
        code: product.code,
        variant_code: product.variantCode || product.code,
        product_group_id: product.productGroupId || product.baseProductId || product.parentProductId || null,
        base_code: product.baseCode || null,
        base_product_id: product.baseProductId || product.parentProductId || null,
        parent_product_id: product.parentProductId || product.baseProductId || null,
        name: product.name,
        brand: product.brand || '',
        brand_id: product.brandId || ('brand_' + String(product.brand).toLowerCase().replace(/[^a-z0-9]/g, '')),
        package_type: product.packageType || '',
        packaging_name: product.packagingName || product.packageType || '',
        package_weight: product.packageWeight === '' ? null : product.packageWeight,
        weight_or_volume: product.weightOrVolume === '' ? (product.packageWeight === '' ? null : product.packageWeight) : product.weightOrVolume,
        package_weight_unit: product.packageWeightUnit || 'kg',
        unit_name: product.unitName || product.packageWeightUnit || 'kg',
        display_specification: product.displaySpecification || '',
        conversion_quantity: Number(product.conversionQuantity || 1),
        barcode: product.barcode || null,
        purchase_price: Number(product.purchasePrice || 0),
        product_group: product.group || null,
        payroll_product_group_id: product.payrollProductGroupId || null,
        is_active: product.isActive !== false,
        is_legacy: product.isLegacy === true,
        updated_at: new Date().toISOString()
      };

      if (dbRow.product_group_id && product.baseCode) {
        const hasOtherActiveVariant = (state.products || []).some(candidate =>
          candidate.id !== product.id &&
          (candidate.productGroupId || candidate.baseProductId || candidate.parentProductId) === dbRow.product_group_id &&
          candidate.isActive !== false
        );
        const { error: groupError } = await supabaseClient
          .from('product_groups')
          .upsert({
            id: dbRow.product_group_id,
            base_code: product.baseCode,
            product_name: product.name,
            brand_id: product.brandId || null,
            brand_name: product.brand || '',
            category_id: product.categoryId || null,
            description: product.description || null,
            is_active: product.isActive !== false || hasOtherActiveVariant,
            updated_at: new Date().toISOString()
          }, { onConflict: 'id' });
        if (groupError && !handleOptionalProductGroupsError(groupError)) throw groupError;
      }

      let error = null;
      if (existingRow?.id) {
        const { id: _preservedId, ...changes } = dbRow;
        ({ error } = await runProductWriteWithSchemaFallback(stripUnavailableColumns =>
          supabaseClient
            .from(tableProductsName)
            .update(stripUnavailableColumns(changes))
            .eq('id', existingRow.id)
        ));
      } else {
        ({ error } = await runProductWriteWithSchemaFallback(stripUnavailableColumns =>
          supabaseClient
            .from(tableProductsName)
            .insert(stripUnavailableColumns(dbRow))
        ));
      }

      if (error) throw error;
      return true;
    } catch(err) {
      console.error(err);
      showToast('Không thể lưu sản phẩm lên đám mây: ' + err.message, 'danger');
      return false;
    }
  }
  return true;
}

export async function dbSaveProductsBulk(products) {
  if (!Array.isArray(products) || products.length === 0) return true;
  if (!isCloudActive || !supabaseClient) return true;

  try {
    const existingProducts = await collectAllPages((offset, end) => supabaseClient
      .from(tableProductsName)
      .select('id,code,brand', { count: 'exact' })
      .order('id', { ascending: true })
      .range(offset, end));

    const productKey = product => `${String(product.code || '').trim().toUpperCase()}\u0000${String(product.brand || '').trim().toLowerCase()}`;
    const existingById = new Map((existingProducts || []).map(product => [product.id, product]));
    const existingByKey = new Map((existingProducts || []).map(product => [productKey(product), product]));
    const rowsByKey = new Map();
    const resolvedIdByKey = new Map();

    products.forEach(product => {
      const key = productKey(product);
      const existing = existingById.get(product.id) || existingByKey.get(key);
      if (existing?.id) product.id = existing.id;
      else if (resolvedIdByKey.has(key)) product.id = resolvedIdByKey.get(key);
      resolvedIdByKey.set(key, product.id);

      rowsByKey.set(key, {
        id: product.id,
        code: product.code,
        variant_code: product.variantCode || product.code,
        product_group_id: product.productGroupId || product.baseProductId || product.parentProductId || null,
        base_code: product.baseCode || null,
        base_product_id: product.baseProductId || product.parentProductId || null,
        parent_product_id: product.parentProductId || product.baseProductId || null,
        name: product.name,
        brand: product.brand || '',
        brand_id: product.brandId || ('brand_' + String(product.brand).toLowerCase().replace(/[^a-z0-9]/g, '')),
        package_type: product.packageType || '',
        packaging_name: product.packagingName || product.packageType || '',
        package_weight: product.packageWeight === '' ? null : product.packageWeight,
        weight_or_volume: product.weightOrVolume === '' ? (product.packageWeight === '' ? null : product.packageWeight) : product.weightOrVolume,
        package_weight_unit: product.packageWeightUnit || 'kg',
        unit_name: product.unitName || product.packageWeightUnit || 'kg',
        display_specification: product.displaySpecification || '',
        conversion_quantity: Number(product.conversionQuantity || 1),
        barcode: product.barcode || null,
        purchase_price: Number(product.purchasePrice || 0),
        product_group: product.group || null,
        payroll_product_group_id: product.payrollProductGroupId || null,
        is_active: product.isActive !== false,
        is_legacy: product.isLegacy === true,
        updated_at: new Date().toISOString()
      });
    });

    const rows = [...rowsByKey.values()];
    const savedVariantIds = new Set(products.map(product => product.id).filter(Boolean));
    const groupsById = new Map();
    products
      .filter(product => product.productGroupId && product.baseCode)
      .forEach(product => {
        const current = groupsById.get(product.productGroupId);
        groupsById.set(product.productGroupId, {
          id: product.productGroupId,
          base_code: product.baseCode,
          product_name: product.name,
          brand_id: product.brandId || current?.brand_id || null,
          brand_name: product.brand || '',
          category_id: product.categoryId || current?.category_id || null,
          description: product.description || current?.description || null,
          is_active: Boolean(current?.is_active) ||
            product.isActive !== false ||
            (state.products || []).some(candidate =>
              !savedVariantIds.has(candidate.id) &&
              (candidate.productGroupId || candidate.baseProductId || candidate.parentProductId) === product.productGroupId &&
              candidate.isActive !== false
            ),
          updated_at: new Date().toISOString()
        });
      });
    const groupRows = [...groupsById.values()];
    if (groupRows.length > 0) {
      const { error: groupError } = await supabaseClient
        .from('product_groups')
        .upsert(groupRows, { onConflict: 'id' });
      if (groupError && !handleOptionalProductGroupsError(groupError)) throw groupError;
    }

    const chunkSize = 200;
    for (let index = 0; index < rows.length; index += chunkSize) {
      const chunk = rows.slice(index, index + chunkSize);
      const { error } = await runProductWriteWithSchemaFallback(stripUnavailableColumns =>
        supabaseClient
          .from(tableProductsName)
          .upsert(chunk.map(stripUnavailableColumns), { onConflict: 'id' })
      );
      if (error) throw error;
    }

    return true;
  } catch (err) {
    console.error(err);
    showToast('Không thể nhập danh sách sản phẩm lên đám mây: ' + err.message, 'danger');
    return false;
  }
}

export async function dbSavePayrollProductGroup(group) {
  if (!group?.id || !group?.code || !group?.name) return false;
  if (!isCloudActive || !supabaseClient) return true;
  if (!['admin', 'accounting'].includes(String(state.currentUser?.role || '').toLowerCase())) {
    showToast('Chỉ Admin hoặc Kế toán được quản lý nhóm sản phẩm tính lương.', 'danger');
    return false;
  }

  try {
    const row = {
      id: group.id,
      code: String(group.code).trim().toUpperCase(),
      name: String(group.name).trim(),
      description: String(group.description || '').trim() || null,
      is_active: group.isActive !== false,
      created_by: group.createdBy || state.currentUser?.username || state.currentUser?.id || null,
      updated_by: state.currentUser?.username || state.currentUser?.id || null,
      updated_at: new Date().toISOString()
    };
    const { error } = await supabaseClient
      .from(tablePayrollProductGroupsName)
      .upsert(row, { onConflict: 'id' });
    if (error) throw error;
    return true;
  } catch (error) {
    console.error(error);
    showToast('Không thể lưu nhóm sản phẩm tính lương: ' + error.message, 'danger');
    return false;
  }
}

export async function dbSetPayrollProductGroupActive(groupId, isActive) {
  if (!groupId) return false;
  if (!isCloudActive || !supabaseClient) return true;
  if (!['admin', 'accounting'].includes(String(state.currentUser?.role || '').toLowerCase())) return false;

  try {
    const { error } = await supabaseClient
      .from(tablePayrollProductGroupsName)
      .update({
        is_active: isActive === true,
        updated_by: state.currentUser?.username || state.currentUser?.id || null,
        updated_at: new Date().toISOString()
      })
      .eq('id', groupId);
    if (error) throw error;
    return true;
  } catch (error) {
    console.error(error);
    showToast('Không thể đổi trạng thái nhóm sản phẩm: ' + error.message, 'danger');
    return false;
  }
}

export async function dbRenameBrandProducts(brandId, oldName, newName) {
  if (!isCloudActive || !supabaseClient) return true;

  try {
    const changes = {
      brand: newName,
      brand_id: brandId || null,
      updated_at: new Date().toISOString()
    };

    if (brandId) {
      const { error } = await supabaseClient
        .from(tableProductsName)
        .update(changes)
        .eq('brand_id', brandId);
      if (error) throw error;
    }

    if (oldName) {
      const { error } = await supabaseClient
        .from(tableProductsName)
        .update(changes)
        .ilike('brand', oldName);
      if (error) throw error;
    }

    return true;
  } catch (err) {
    console.error(err);
    showToast('Đã đổi tên hãng nhưng chưa thể cập nhật các sản phẩm trên đám mây: ' + err.message, 'danger');
    return false;
  }
}

export async function dbDeleteThaiNguyenItem(input) {
  const user = state.currentUser, client = supabaseClient;
  if (!['admin','accounting'].includes(user?.role)) throw new Error('Chỉ Admin và Kế toán được xóa mã kho.');
  if (!isCloudActive || !client || tableProductsName !== 'products') throw new Error('Cần kết nối đúng kho trên đám mây để xóa.');
  const unknown = 'Chưa xác nhận được kết quả xóa. Hãy tải lại danh sách trước khi thử lại.';
  let result;
  try {
    result = await client.rpc('rpc_tn_delete_item', {p_input:input});
  } catch { throw new Error(unknown); }
  if (user !== state.currentUser || client !== supabaseClient) throw new Error('Phiên làm việc đã thay đổi.');
  const {data,error} = result;
  if (error) {
    if (error.code === 'PGRST202') throw new Error('Máy chủ chưa cập nhật chức năng xóa mã kho.');
    if (error.code === '42501') throw new Error('Tài khoản không có quyền xóa mã kho.');
    throw new Error(error.code === 'P0001' ? error.message : unknown);
  }
  if (!data?.deleted || data.id !== input.id || data.kind !== input.kind) throw new Error(unknown);
  if (input.kind === 'sku') {
    invalidateAuthorizedPricingRevision();
    for (const key of ['priceListItems','allPriceListItems']) {
      state[key] = state[key].filter(item => (item.variantId || item.productId) !== input.id);
    }
    applyProductRealtimePayload({eventType:'DELETE',old:{id:input.id}});
  }
  return data;
}

export async function dbDeleteProduct(code, brand) {
  if (isCloudActive && supabaseClient) {
    try {
      const { error } = await supabaseClient
        .from(tableProductsName)
        .update({ is_active: false, updated_at: new Date().toISOString() })
        .eq('code', code)
        .eq('brand', brand || '');
        
      if (error) throw error;
      return true;
    } catch(err) {
      console.error(err);
      showToast('Không thể xóa sản phẩm trên đám mây: ' + err.message, 'danger');
      return false;
    }
  }
  return true;
}

// --- Thao tác CSDL chi tiết (Khách hàng) ---
function resolveCustomerDefaultPriceListId(customer) {
  // The customer editor writes pricelistId. Keep the compatibility copy in
  // default_price_list_id synchronized with that current business selection.
  const candidate = customer.pricelistId || customer.defaultPriceListId || '';
  if (!candidate || candidate === 'custom' || candidate === 'retail') return null;

  const priceLists = state.pricelists || [];
  if (priceLists.length && !priceLists.some(priceList => priceList.id === candidate)) {
    return null;
  }

  return candidate;
}

// Profile-only whitelist. Financial balances are intentionally excluded and
// can only change through reviewed debt/payment/order RPCs.
function mapCustomerToDbRow(customer) {
  return {
    id: customer.id,
    code: customer.code,
    name: customer.name,
    phone: customer.phone,
    phone2: customer.phone2 || null,
    email: customer.email || null,
    facebook: customer.facebook || null,
    birthday: customer.birthday || null,
    gender: customer.gender || null,
    avatar_url: customer.avatarUrl || customer.avatar_url || null,
    province: customer.province || null,
    ward: customer.ward || null,
    customer_group_id: customer.customerGroupId || customer.customer_group_id || null,
    company_name: customer.companyName || customer.company_name || null,
    tax_code: customer.taxCode || customer.tax_code || null,
    invoice_address: customer.invoiceAddress || customer.invoice_address || null,
    address: customer.address,
    status: customer.status || 'active',
    assigned_brand: customer.assignedBrand,
    assigned_brand_id: customer.assignedBrandId || null,
    brand_discounts: customer.brandDiscounts,
    shipping_support: customer.shippingSupport || false,
    notes: customer.notes,
    pricelist_id: customer.pricelistId === undefined ? null : customer.pricelistId,
    default_price_list_id: resolveCustomerDefaultPriceListId(customer),
    managed_by: customer.managedBy === undefined ? null : customer.managedBy,
    updated_at: new Date().toISOString(),
    deleted_at: customer.deletedAt || customer.deleted_at || null
  };
}

export async function dbSaveCustomer(customer) {
  if (!isCloudActive || !supabaseClient) return true;
  const { error } = await supabaseClient.from(tableCustomersName)
    .upsert(mapCustomerToDbRow(customer), { onConflict: 'id' });
  if (error) throw error;
  return true;
}

// Match the quick-create RPC's primary phone rule, including punctuation in
// stored numbers. RLS limits this query to profiles the caller may see.
export async function dbFindCustomersByPhone(phone) {
  const digits = normalizeCustomerPhone(phone);
  if (!digits) return [];
  if (!isCloudActive) {
    const actor = state.currentUser;
    if (!actor) throw new Error('Cần đăng nhập.');
    return (state.customers || []).filter(row => !row.deletedAt && !row.deleted_at
      && (actor.role !== 'sale' || isSameUser(row.managedBy, actor.username))
      && normalizeCustomerPhone(row.phone) === digits).slice(0, 2);
  }
  // Bound the size of the GET filter. Longer inputs still go through the RPC.
  if (digits.length > 32) return [];
  const client = supabaseClient;
  const scope = invoiceSearchActorScope();
  if (!client || !state.currentUser) throw new Error('Cần kết nối Cloud.');
  const gap = '[^0-9]*';
  const pattern = '^' + gap + digits.split('').join(gap) + gap + '$';
  const { data, error } = await client.from(tableCustomersName)
    .select('id,code,name,phone,status')
    .is('deleted_at', null)
    .regexMatch('phone', pattern)
    .limit(2);
  if (error || client !== supabaseClient || scope !== invoiceSearchActorScope()) {
    throw new Error('Không thể xác minh số điện thoại.');
  }
  return (data || []).filter(row => normalizeCustomerPhone(row.phone) === digits);
}

// Customer creation from orders and the customer directory is available to every role,
// but it goes through a narrow server RPC instead of widening direct customer
// table writes. The database forces Sale users to own the new customer and
// ignores every financial field from the browser.
export async function dbCreateQuickCustomer(customer) {
  if (!isCloudActive || !supabaseClient) return true;

  const command = {
    id: customer.id,
    code: customer.code,
    name: customer.name,
    phone: customer.phone || '',
    address: customer.address || '',
    province: customer.brandDiscounts?.province || customer.province || '',
    assignedBrand: customer.assignedBrand || 'Tất cả',
    pricelistId: normalizeNewCustomerPriceListId(customer.pricelistId),
    managedBy: customer.managedBy || null,
    notes: customer.notes || 'Thêm nhanh từ màn hình lên đơn'
  };
  const { data, error } = await supabaseClient.rpc('rpc_create_quick_customer', {
    p_customer: command
  });
  if (error) throw error;
  if (!data?.success) throw new Error(data?.message || 'Máy chủ không tạo được khách hàng');
  return data.customer || true;
}

export async function dbSaveCustomersBulk(customers) {
  if (isCloudActive && supabaseClient) {
    try {
      const dbRows = customers.map(customer => mapCustomerToDbRow(customer));
      const chunkSize = 200;

      if (dbRows.length > 0) {
        console.info('[Customer Excel Import] Customer profile upsert payload sample', {
          payload: dbRows[0],
          dateFields: 'created_at and last_order_at are sent through the reviewed baseline RPC'
        });
      }

      for (let offset = 0; offset < dbRows.length; offset += chunkSize) {
        const chunk = dbRows.slice(offset, offset + chunkSize);
        const { error } = await supabaseClient
          .from(tableCustomersName)
          .upsert(chunk, { onConflict: 'id' });

        if (error) throw error;
      }
      return true;
    } catch(err) {
      console.error(err);
      showToast('Không thể lưu danh sách khách hàng lên đám mây: ' + err.message, 'danger');
      return false;
    }
  }
  return true;
}

// Customer profile fields and imported financial baselines use separate write
// boundaries. This RPC is Admin/Accounting-only and replaces only the previous
// imported contribution, so retrying the same file cannot double the totals.
export async function dbImportCustomerFinancialBaselines(customers) {
  if (!isCloudActive || !supabaseClient) {
    showToast('Cần kết nối Supabase để lưu số liệu đầu kỳ của khách hàng.', 'warning');
    return false;
  }

  try {
    const importedAt = new Date().toISOString();
    const rows = (customers || []).map(customer => {
      const presence = customer.importFieldPresence || {};
      return {
        id: customer.id,
        debt: presence.debt === false ? null : Number(customer.debt ?? 0),
        totalTransaction: presence.totalTransaction === false ? null : Number(customer.totalTransaction ?? 0),
        totalReturn: presence.totalReturn === false ? null : Number(customer.totalReturn ?? 0),
        netRevenue: presence.netRevenue === false ? null : Number(customer.netRevenue ?? 0),
        lastOrderAt: presence.lastOrderAt === false ? null : (customer.lastOrderAt || null),
        createdAt: presence.createdAt === false ? null : (customer.createdAt || null),
        importedAt: customer.salesBaselineImportedAt || importedAt
      };
    });
    if (rows.length > 0) {
      console.info('[Customer Excel Import] Supabase RPC payload sample', {
        rpc: 'rpc_import_customer_financial_baselines',
        databaseMapping: {
          createdAt: 'customers.created_at',
          lastOrderAt: 'customers.last_order_at',
          debt: 'customers.debt + customer_debt_transactions',
          totalTransaction: 'customers.total_transaction',
          totalReturn: 'customers.total_return',
          netRevenue: 'customers.net_revenue'
        },
        payload: rows[0]
      });
    }
    const chunkSize = 200;

    for (let offset = 0; offset < rows.length; offset += chunkSize) {
      const chunk = rows.slice(offset, offset + chunkSize);
      const batchNumber = Math.floor(offset / chunkSize) + 1;
      const { data, error } = await supabaseClient.rpc('rpc_import_customer_financial_baselines', {
        p_rows: chunk
      });
      if (error) {
        const batchError = new Error(`Batch ${batchNumber}, dòng ${offset + 2}-${offset + chunk.length + 1}: ${error.message}`);
        batchError.code = error.code;
        throw batchError;
      }
      if (!data?.success || Number(data.processed) !== Math.min(chunkSize, rows.length - offset)) {
        throw new Error(`Batch ${batchNumber}: Máy chủ không xác nhận đủ ${chunk.length} dòng số liệu đầu kỳ.`);
      }
    }
    return true;
  } catch (error) {
    console.error('Error importing customer financial baselines:', error);
    const migrationMissing = error?.code === 'PGRST202'
      || String(error?.message || '').includes('rpc_import_customer_financial_baselines');
    const variableConflict = /column reference ["']customer_id["'] is ambiguous/i
      .test(String(error?.message || ''));
    showToast(
      variableConflict
        ? 'Supabase đang dùng RPC nhập khách hàng bản cũ. Hãy chạy migration 0016 rồi nhập lại file; dữ liệu đầu kỳ chưa được cộng ở batch lỗi.'
        : migrationMissing
        ? 'Máy chủ chưa có bản nâng cấp nhập số liệu khách hàng (migration 0015). Chưa có số liệu tài chính nào bị ghi trực tiếp.'
        : `Không thể lưu số liệu đầu kỳ khách hàng: ${error.message}`,
      'danger'
    );
    return false;
  }
}

export async function dbFetchCustomers({ includeHistory = false } = {}) {
  if (isCloudActive && supabaseClient) {
    try {
      const customerData = await fetchFullTableData(tableCustomersName, CUSTOMER_LIST_COLUMNS);
      state.customers = (customerData || []).map(cust => ({
        id: cust.id,
        code: cust.code,
        name: cust.name,
        phone: cust.phone,
        phone2: cust.phone2 || '',
        email: cust.email || '',
        facebook: cust.facebook || '',
        birthday: cust.birthday || '',
        gender: cust.gender || '',
        avatarUrl: cust.avatar_url || '',
        province: cust.province || '',
        ward: cust.ward || '',
        customerGroupId: cust.customer_group_id || '',
        companyName: cust.company_name || '',
        taxCode: cust.tax_code || '',
        invoiceAddress: cust.invoice_address || '',
        address: cust.address,
        status: cust.status || 'active',
        createdBy: cust.created_by || '',
        assignedBrand: cust.assigned_brand || 'Tất cả',
        brandDiscounts: parseJsonValue(cust.brand_discounts, {}),
        shippingSupport: cust.shipping_support || false,
        debt: parseFloat(cust.debt || 0),
        totalTransaction: parseFloat(cust.total_transaction || 0),
        totalReturn: parseFloat(cust.total_return || 0),
        netRevenue: parseFloat(cust.net_revenue || 0),
        importedDebtBaseline: parseFloat(cust.imported_debt_baseline || 0),
        importedTotalTransactionBaseline: parseFloat(cust.imported_total_transaction_baseline || 0),
        importedTotalReturnBaseline: parseFloat(cust.imported_total_return_baseline || 0),
        importedNetRevenueBaseline: parseFloat(cust.imported_net_revenue_baseline || 0),
        importedLastOrderAtBaseline: cust.imported_last_order_at_baseline || null,
        importedCreatedAtBaseline: cust.imported_created_at_baseline || null,
        financialBaselineImportedAt: cust.financial_baseline_imported_at || null,
        lastOrderAt: cust.last_order_at || null,
        lastPaymentAt: cust.last_payment_at || null,
        notes: cust.notes || '',
        pricelistId: cust.pricelist_id || cust.default_price_list_id || '',
        defaultPriceListId: cust.default_price_list_id || cust.pricelist_id || '',
        managedBy: cust.managed_by || '',
        debtHistory: (state.customers || []).find(item => String(item.id) === String(cust.id))?.debtHistory || [],
        createdAt: cust.created_at || null,
        updatedAt: cust.updated_at || null,
        deletedAt: cust.deleted_at || null
      }));
      if (includeHistory) await hydrateCustomerDebtHistory(state.customers);
      state.customerSnapshotScope = getCustomerCacheScope();
      writeCustomerCache(state.customers);
      return true;
    } catch (err) {
      console.error("Error fetching customers:", err);
      return false;
    }
  }
  return false;
}

// Refresh one profile after an edit instead of downloading every customer and
// every debt-ledger row. Existing ledger history stays in memory unchanged.
export async function dbFetchCustomerById(customerId) {
  if (!isCloudActive || !supabaseClient || !customerId) return false;
  const client = supabaseClient;
  const user = state.currentUser;
  const epoch = state.retentionEpoch;
  try {
    const { data: cust, error } = await client
      .from(tableCustomersName)
      .select(CUSTOMER_LIST_COLUMNS)
      .eq('id', customerId)
      .single();
    if (!isCloudActive || client !== supabaseClient || user !== state.currentUser || epoch !== state.retentionEpoch) return false;
    if (error) throw error;

    const existingIndex = (state.customers || []).findIndex(item => String(item.id) === String(customerId));
    const existing = existingIndex >= 0 ? state.customers[existingIndex] : null;
    const customer = {
      ...(existing || {}),
      id: cust.id,
      code: cust.code,
      name: cust.name,
      phone: cust.phone,
      phone2: cust.phone2 || '',
      email: cust.email || '',
      facebook: cust.facebook || '',
      birthday: cust.birthday || '',
      gender: cust.gender || '',
      avatarUrl: cust.avatar_url || '',
      province: cust.province || '',
      ward: cust.ward || '',
      customerGroupId: cust.customer_group_id || '',
      companyName: cust.company_name || '',
      taxCode: cust.tax_code || '',
      invoiceAddress: cust.invoice_address || '',
      address: cust.address,
      status: cust.status || 'active',
      createdBy: cust.created_by || '',
      assignedBrand: cust.assigned_brand || 'Tất cả',
      brandDiscounts: parseJsonValue(cust.brand_discounts, {}),
      shippingSupport: cust.shipping_support || false,
      debt: Number(cust.debt || 0),
      totalTransaction: Number(cust.total_transaction || 0),
      totalReturn: Number(cust.total_return || 0),
      netRevenue: Number(cust.net_revenue || 0),
      importedDebtBaseline: Number(cust.imported_debt_baseline || 0),
      importedTotalTransactionBaseline: Number(cust.imported_total_transaction_baseline || 0),
      importedTotalReturnBaseline: Number(cust.imported_total_return_baseline || 0),
      importedNetRevenueBaseline: Number(cust.imported_net_revenue_baseline || 0),
      importedLastOrderAtBaseline: cust.imported_last_order_at_baseline || null,
      importedCreatedAtBaseline: cust.imported_created_at_baseline || null,
      financialBaselineImportedAt: cust.financial_baseline_imported_at || null,
      lastOrderAt: cust.last_order_at || null,
      lastPaymentAt: cust.last_payment_at || null,
      notes: cust.notes || '',
      pricelistId: cust.pricelist_id || cust.default_price_list_id || '',
      defaultPriceListId: cust.default_price_list_id || cust.pricelist_id || '',
      managedBy: cust.managed_by || '',
      debtHistory: existing?.debtHistory || [],
      createdAt: cust.created_at || null,
      updatedAt: cust.updated_at || null,
      deletedAt: cust.deleted_at || null
    };

    if (existingIndex >= 0) state.customers[existingIndex] = customer;
    else state.customers.push(customer);
    writeCustomerCache(state.customers);
    return customer;
  } catch (error) {
    console.error('Error refreshing customer profile:', error);
    return false;
  }
}

// Customer UPDATE payloads contain the complete visible row. Merge only
// fields present in the payload so older schemas remain compatible and local
// debt-history hydration is preserved without another network request.
export function applyCustomerRealtimePayload(payload = {}) {
  markListChange('customers');
  const row = payload.new || payload.old || {};
  const customerId = String(row.id || '');
  if (!customerId) return false;

  const existingIndex = (state.customers || [])
    .findIndex(customer => String(customer.id) === customerId);
  if (payload.eventType === 'DELETE') {
    state.customers = (state.customers || [])
      .filter(customer => String(customer.id) !== customerId);
    writeCustomerCache(state.customers);
    return true;
  }
  if (!payload.new) return false;

  const existing = existingIndex >= 0 ? state.customers[existingIndex] : {};
  const fieldMap = {
    code: 'code', name: 'name', phone: 'phone', phone2: 'phone2', email: 'email',
    facebook: 'facebook', birthday: 'birthday', gender: 'gender', avatar_url: 'avatarUrl',
    province: 'province', ward: 'ward', customer_group_id: 'customerGroupId',
    company_name: 'companyName', tax_code: 'taxCode', invoice_address: 'invoiceAddress',
    address: 'address', status: 'status', created_by: 'createdBy', assigned_brand: 'assignedBrand',
    shipping_support: 'shippingSupport', imported_last_order_at_baseline: 'importedLastOrderAtBaseline',
    imported_created_at_baseline: 'importedCreatedAtBaseline',
    financial_baseline_imported_at: 'financialBaselineImportedAt', last_order_at: 'lastOrderAt',
    last_payment_at: 'lastPaymentAt', notes: 'notes', managed_by: 'managedBy',
    created_at: 'createdAt', updated_at: 'updatedAt', deleted_at: 'deletedAt'
  };
  const customer = { ...existing, id: row.id, debtHistory: existing.debtHistory || [] };
  Object.entries(fieldMap).forEach(([databaseField, stateField]) => {
    if (databaseField in row) customer[stateField] = row[databaseField] ?? '';
  });
  if ('brand_discounts' in row) {
    customer.brandDiscounts = typeof row.brand_discounts === 'string'
      ? JSON.parse(row.brand_discounts)
      : (row.brand_discounts || {});
  }
  const numericFields = {
    debt: 'debt', total_transaction: 'totalTransaction', total_return: 'totalReturn',
    net_revenue: 'netRevenue', imported_debt_baseline: 'importedDebtBaseline',
    imported_total_transaction_baseline: 'importedTotalTransactionBaseline',
    imported_total_return_baseline: 'importedTotalReturnBaseline',
    imported_net_revenue_baseline: 'importedNetRevenueBaseline'
  };
  Object.entries(numericFields).forEach(([databaseField, stateField]) => {
    if (databaseField in row) customer[stateField] = Number(row[databaseField] || 0);
  });
  if ('pricelist_id' in row || 'default_price_list_id' in row) {
    customer.pricelistId = row.pricelist_id || row.default_price_list_id || '';
    customer.defaultPriceListId = row.default_price_list_id || row.pricelist_id || '';
  }
  if (!customer.assignedBrand) customer.assignedBrand = 'Tất cả';
  if (!customer.status) customer.status = 'active';

  if (existingIndex >= 0) state.customers[existingIndex] = customer;
  else state.customers.push(customer);
  writeCustomerCache(state.customers);
  return customer;
}

export async function dbRefreshOrderById(orderId, { isDraft = false, deleted = false } = {}) {
  if (!isCloudActive || !supabaseClient || !orderId) return false;
  const client = supabaseClient;
  const user = state.currentUser;
  const epoch = state.retentionEpoch;
  const removeFromState = () => {
    state.savedOrders = (state.savedOrders || []).filter(order => String(order.id) !== String(orderId));
    cacheOrdersLocally(state.savedOrders);
  };

  if (deleted) {
    removeFromState();
    return true;
  }

  try {
    const tableName = isDraft ? tableDraftOrdersName : tableOrdersName;
    const { data, error } = await client
      .from(tableName)
      .select('*')
      .eq('id', orderId)
      .maybeSingle();
    if (!isCloudActive || client !== supabaseClient || user !== state.currentUser || epoch !== state.retentionEpoch) return false;
    if (error) throw error;
    if (!data) {
      removeFromState();
      return true;
    }

    const mapped = mapOrderRowForState(data, isDraft);
    state.savedOrders = (state.savedOrders || []).filter(order => String(order.id) !== String(orderId));
    state.savedOrders.push(mapped);
    state.savedOrders.sort((a, b) => new Date(b.date) - new Date(a.date));
    cacheOrdersLocally(state.savedOrders);
    return mapped;
  } catch (error) {
    console.error('Error refreshing realtime order:', error);
    return false;
  }
}

export async function dbRefreshSalesReturnById(returnId, { deleted = false } = {}) {
  markListChange('salesReturns');
  if (!isCloudActive || !supabaseClient || !returnId) return false;
  const removeFromState = () => {
    state.salesReturns = (state.salesReturns || [])
      .filter(item => String(item.id) !== String(returnId));
    saveSalesReturns(state.salesReturns);
  };
  if (deleted) {
    removeFromState();
    return true;
  }

  try {
    const [{ data: row, error: rowError }, { data: itemRows, error: itemError }] = await Promise.all([
      supabaseClient.from(tableSalesReturnsName).select('*').eq('id', returnId).maybeSingle(),
      supabaseClient.from(tableSalesReturnItemsName).select('*').eq('return_id', returnId)
    ]);
    if (rowError) throw rowError;
    if (itemError) throw itemError;
    if (!row) {
      removeFromState();
      return true;
    }

    const items = (itemRows || []).map(item => ({
      id: item.id,
      returnId: item.return_id,
      saleItemId: item.sale_item_id,
      productId: item.product_id,
      variantId: item.variant_id || null,
      variantCode: item.variant_code_snapshot || item.product_id,
      productName: item.product_name,
      quantity: Number(item.quantity || 0),
      importPrice: Number(item.import_price || 0),
      discountType: item.discount_type,
      discountValue: Number(item.discount_value || 0),
      refundPrice: Number(item.refund_price || 0),
      subtotal: Number(item.subtotal || 0),
      packageType: item.packaging_name_snapshot || item.package_type,
      packagingName: item.packaging_name_snapshot || item.package_type,
      specificationSnapshot: item.specification_snapshot || ''
    }));
    const sourceOrder = (state.savedOrders || []).find(order =>
      String(order.id) === String(row.order_id || row.sale_id));
    const customer = (state.customers || []).find(item => String(item.id) === String(row.customer_id));
    const creator = (state.users || []).find(user =>
      String(user.authUserId || user.auth_user_id || user.id) === String(row.created_by)
      || isSameUser(user.username, row.created_by));
    const mapped = {
      id: row.id,
      saleId: row.sale_id,
      sourceKind: row.source_kind || 'order',
      orderId: row.order_id || row.sale_id,
      customerId: row.customer_id,
      customerName: customer?.name || sourceOrder?.customerName || '',
      salespersonId: row.salesperson_id || null,
      createdBy: row.created_by,
      creatorName: creator?.displayName || row.created_by || '',
      createdAt: row.created_at,
      returnDate: row.return_date || row.created_at,
      reason: row.reason,
      totalRefund: Number(row.total_refund ?? row.total_return_amount ?? 0),
      debtReductionAmount: Number(row.debt_reduction_amount || 0),
      refundAmount: Number(row.refund_amount || 0),
      refundCashbookId: row.refund_cashbook_transaction_id || null,
      status: row.status,
      cancelledAt: row.cancelled_at || null,
      cancellationReason: row.cancellation_reason || '',
      items
    };
    state.salesReturns = (state.salesReturns || [])
      .filter(item => String(item.id) !== String(returnId));
    state.salesReturns.push(mapped);
    state.salesReturns.sort((a, b) => new Date(b.returnDate) - new Date(a.returnDate));
    saveSalesReturns(state.salesReturns);
    return mapped;
  } catch (error) {
    console.warn('Could not refresh one sales return:', error.message || error);
    return false;
  }
}

export async function dbFetchCashbookTransactions() {
  if (!isCloudActive || !supabaseClient) return false;
  const user = state.currentUser;
  const request = cashbookRangeRequest;
  try {
    const { data, error } = await supabaseClient
      .from(tableCashbookTransactionsName)
      .select('*')
      .order('date', { ascending: false });
    if (error) throw error;
    if (user !== state.currentUser || request !== cashbookRangeRequest) return false;
    const transactions = purgeGhostCustomerReceipts((data || []).map(mapCashbookTransaction));
    cacheCashbookRows(transactions);
    return transactions;
  } catch (error) {
    console.error('Error fetching cashbook transactions:', error);
    return false;
  }
}

function selectCashbookTransactionById(cashbookId) {
  return supabaseClient.from(tableCashbookTransactionsName)
    .select('*')
    .eq('id', cashbookId)
    .maybeSingle();
}

// The debt-history detail is a read-only view. Its result does not depend on
// the shared cashbook cache being present, current or writable.
export async function dbReadCashbookDetail(cashbookId) {
  if (!isCloudActive || !supabaseClient) throw new Error('Cần kết nối Cloud để xem chi tiết phiếu thu/chi.');
  let response;
  try {
    response = await selectCashbookTransactionById(cashbookId);
  } catch {
    throw new Error('Chưa tải được phiếu thu/chi từ Cloud. Vui lòng thử lại.');
  }
  if (response.error) {
    if (response.status === 401) throw new Error('Phiên đăng nhập chưa hợp lệ. Vui lòng đăng nhập lại để xem phiếu.');
    if (response.status === 403 || response.error.code === '42501') throw new Error('Tài khoản chưa có quyền đọc phiếu thu/chi này.');
    throw new Error('Chưa tải được phiếu thu/chi từ Cloud. Vui lòng thử lại.');
  }
  return response.data ? mapCashbookTransaction(response.data) : null;
}

export async function dbFetchCashbookTransactionById(cashbookId) {
  if (!isCloudActive || !supabaseClient || !cashbookId) return false;
  const client = supabaseClient;
  const user = state.currentUser;
  const epoch = state.retentionEpoch;
  try {
    const { data, error } = await selectCashbookTransactionById(cashbookId);
    if (client !== supabaseClient || user !== state.currentUser || epoch !== state.retentionEpoch) return false;
    if (error) throw error;
    if (!data) return false;
    const transaction = mapCashbookTransaction(data);
    upsertCashbookTransactionSnapshot(data);
    return transaction;
  } catch (error) {
    console.warn('Could not refresh one cashbook transaction:', error.message || error);
    return false;
  }
}

function mapCustomerReturnDocument(row) {
  return { id: row.id, customerId: row.customer_id,
    saleId: row.sale_id || row.order_id, totalRefund: Number(row.total_refund || row.total_return_amount || 0),
    debtReductionAmount: Number(row.debt_reduction_amount || 0), refundAmount: Number(row.refund_amount || 0),
    refundCashbookId: row.refund_cashbook_transaction_id, status: row.status,
    createdAt: row.created_at, returnDate: row.return_date || row.created_at, reason: row.reason || '' };
}

export async function dbRefreshCustomerFinancialState(customerId, { includeHistory = true } = {}) {
  if (!isCloudActive || !supabaseClient || !customerId) return false;
  const client = supabaseClient;
  const user = state.currentUser;
  const epoch = state.retentionEpoch;
  try {
    let customerRow, ledgerRows, returnDocuments;
    if (includeHistory) {
      ({ customerRow, ledgerRows, returnDocuments } = await fetchCustomerDebtRows(customerId));
    } else {
      const { data, error } = await client.from(tableCustomersName)
        .select('id,debt,total_transaction,total_return,net_revenue,last_order_at,last_payment_at,updated_at')
        .eq('id', customerId)
        .single();
      if (error) throw error;
      customerRow = data;
    }
    if (client !== supabaseClient || user !== state.currentUser || epoch !== state.retentionEpoch) return false;

    const customer = (state.customers || []).find(item => String(item.id) === String(customerId));
    if (!customer) return false;
    customer.debt = Number(customerRow.debt || 0);
    customer.totalTransaction = Number(customerRow.total_transaction || 0);
    customer.totalReturn = Number(customerRow.total_return || 0);
    customer.netRevenue = Number(customerRow.net_revenue || 0);
    customer.lastOrderAt = customerRow.last_order_at || null;
    customer.lastPaymentAt = customerRow.last_payment_at || null;
    customer.updatedAt = customerRow.updated_at || null;
    if (returnDocuments) customer.returnDocuments = returnDocuments;

    if (ledgerRows) {
      customer.debtHistory = ledgerRows.map(mapCustomerDebtTransaction);
    }
    writeCustomerCache(state.customers);
    return customer;
  } catch (error) {
    console.error('Error refreshing customer financial state:', error);
    return false;
  }
}

export async function dbDeleteCustomer(id) {
  if (isCloudActive && supabaseClient) {
    try {
      const { error } = await supabaseClient
        .from(tableCustomersName)
        .delete()
        .eq('id', id);
        
      if (error) throw error;
      return true;
    } catch(err) {
      console.error(err);
      showToast('Không thể xóa khách hàng trên đám mây: ' + err.message, 'danger');
      return false;
    }
  }
  return true;
}

export async function dbDeleteCustomersBulk(customerIds) {
  if (!Array.isArray(customerIds) || customerIds.length === 0) return true;
  if (!['admin', 'accounting'].includes(state.currentUser?.role)) {
    showToast('Chỉ Admin hoặc Kế toán được ghi đè danh sách khách hàng.', 'danger');
    return false;
  }
  if (!isCloudActive || !supabaseClient) {
    showToast('Cần kết nối Supabase để ghi đè danh sách khách hàng.', 'danger');
    return false;
  }

  try {
    const uniqueIds = [...new Set(customerIds.map(id => String(id || '')).filter(Boolean))];
    const chunkSize = 200;
    for (let offset = 0; offset < uniqueIds.length; offset += chunkSize) {
      const chunk = uniqueIds.slice(offset, offset + chunkSize);
      const { error } = await supabaseClient
        .from(tableCustomersName)
        .delete()
        .in('id', chunk);
      if (error) throw error;
    }
    return true;
  } catch (error) {
    console.error('Customer overwrite cleanup failed:', error);
    showToast('Dữ liệu mới đã được lưu nhưng không thể xóa hết khách hàng cũ: ' + error.message, 'danger');
    return false;
  }
}

// --- Thao tác CSDL chi tiết (Bảng giá) ---
export async function dbSavePricelist(pricelist) {
  if (state.currentUser?.role === 'sale') {
    showToast('TÃ i khoáº£n kinh doanh khÃ´ng cÃ³ quyá»n lÆ°u báº£ng giÃ¡.', 'danger');
    return false;
  }
  if (isCloudActive && supabaseClient) {
    try {
      const dbRow = {
        id: pricelist.id,
        code: pricelist.code || null,
        name: pricelist.name,
        type: normalizePriceListType(pricelist.type, pricelist.customerId),
        price_list_type: normalizePriceListType(pricelist.type, pricelist.customerId),
        customer_id: pricelist.customerId || null,
        customer_group_id: pricelist.customerGroupId || null,
        parent_price_list_id: pricelist.parentPriceListId || null,
        effective_from: pricelist.effectiveFrom || null,
        effective_to: pricelist.effectiveTo || null,
        is_active: pricelist.isActive !== false,
        is_available_for_sales: pricelist.isAvailableForSales === true,
        is_print_only: pricelist.isPrintOnly === true,
        display_order: Number(pricelist.displayOrder || 0),
        brand_discounts: pricelist.brandDiscounts || {},
        updated_at: new Date().toISOString()
      };
      
      const { error } = await supabaseClient
        .from(tablePricelistsName)
        .upsert(dbRow, { onConflict: 'id' });
        
      if (error) throw error;
      return true;
    } catch(err) {
      console.error(err);
      showToast('Không thể lưu bảng giá lên đám mây: ' + err.message, 'danger');
      return false;
    }
  }
  return true;
}

export async function dbSavePriceListItems(items) {
  if (state.currentUser?.role === 'sale') {
    showToast('TÃ i khoáº£n kinh doanh khÃ´ng cÃ³ quyá»n lÆ°u chi tiáº¿t báº£ng giÃ¡.', 'danger');
    return false;
  }
  if (isCloudActive && supabaseClient && items.length > 0) {
    try {
      const dbRows = items.map(item => ({
        id: item.id || `${item.priceListId}:${item.productId}`,
        price_list_id: item.priceListId,
        product_id: item.productId,
        variant_id: item.variantId || item.productId,
        price: Number(item.price),
        is_override: true,
        source_type: item.sourceType || 'manual',
        updated_at: new Date().toISOString(),
        updated_by: item.updatedBy || (state.currentUser ? state.currentUser.username : 'admin')
      }));
      const chunkSize = 200;
      for (let offset = 0; offset < dbRows.length; offset += chunkSize) {
        const chunk = dbRows.slice(offset, offset + chunkSize);
        let { error } = await supabaseClient
          .from(tablePriceListItemsName)
          .upsert(chunk, { onConflict: 'price_list_id,product_id' });

        if (error && /variant_id|schema cache|column/i.test(error.message || '')) {
          const legacyChunk = chunk.map(({ variant_id, ...row }) => row);
          const retry = await supabaseClient
            .from(tablePriceListItemsName)
            .upsert(legacyChunk, { onConflict: 'price_list_id,product_id' });
          error = retry.error;
        }

        if (error) throw error;
      }
      return true;
    } catch(err) {
      console.error(err);
      showToast('KhÃ´ng thá»ƒ lÆ°u chi tiáº¿t giÃ¡ lÃªn Ä‘Ã¡m mÃ¢y: ' + err.message, 'danger');
      return false;
    }
  }
  return true;
}

export async function dbDeletePriceListItem(priceListId, productId) {
  if (state.currentUser?.role === 'sale') {
    showToast('TÃ i khoáº£n kinh doanh khÃ´ng cÃ³ quyá»n xÃ³a giÃ¡.', 'danger');
    return false;
  }
  if (isCloudActive && supabaseClient) {
    try {
      const { error } = await supabaseClient
        .from(tablePriceListItemsName)
        .delete()
        .eq('price_list_id', priceListId)
        .eq('product_id', productId);
      if (error) throw error;
      return true;
    } catch (err) {
      console.error(err);
      showToast('Không thể xóa giá riêng: ' + err.message, 'danger');
      return false;
    }
  }
  return true;
}

export async function dbDeletePricelist(id) {
  if (state.currentUser?.role === 'sale') {
    showToast('TÃ i khoáº£n kinh doanh khÃ´ng cÃ³ quyá»n ngá»«ng báº£ng giÃ¡.', 'danger');
    return false;
  }
  if (isCloudActive && supabaseClient) {
    try {
      const { error } = await supabaseClient
        .from(tablePricelistsName)
        .update({ is_active: false, updated_at: new Date().toISOString() })
        .eq('id', id);
        
      if (error) throw error;
      return true;
    } catch(err) {
      console.error(err);
      showToast('Không thể xóa bảng giá trên đám mây: ' + err.message, 'danger');
      return false;
    }
  }
  return true;
}

// --- Thao tác CSDL chi tiết (Hóa đơn / Đơn hàng) ---
function findPrintOnlyOrderPriceList(order) {
  const priceLists = [...(state.allPricelists || []), ...(state.pricelists || [])];
  const usedIds = new Set([
    order?.pricelistId,
    ...(order?.items || []).map(item => item.priceListId)
  ].filter(id => id && id !== 'retail'));
  return priceLists.find(priceList =>
    usedIds.has(priceList.id) && isPrintOnlyPriceList(priceList)
  ) || null;
}

export async function dbSaveOrder(order) {
  if (order.useServerTime && (!isCloudActive || !supabaseClient)) {
    throw new Error('Cần kết nối Cloud để lấy đúng thời gian lên đơn.');
  }
  const printOnlyList = findPrintOnlyOrderPriceList(order);
  if (printOnlyList) {
    showToast('Bảng giá này chưa được Kế toán cho phép lưu; chỉ có thể in và không được ghi công nợ.', 'warning');
    return false;
  }
  if (state.currentUser?.role === 'sale') {
    const orderCustomer = (state.customers || []).find(customer => customer.id === order.customerId) || null;
    const authorizedPriceLists = [...(state.allPricelists || []), ...(state.pricelists || [])];
    const usedPriceListIds = new Set([
      order.pricelistId,
      ...(order.items || []).map(item => item.priceListId)
    ].filter(id => id && id !== 'retail'));
    const forbiddenId = [...usedPriceListIds].find(id => {
      const priceList = authorizedPriceLists.find(item => item.id === id);
      return !priceList || !canUserUsePriceListForCustomer(state.currentUser, priceList, orderCustomer);
    });
    if (forbiddenId) {
      const error = new Error(`403: Price list ${forbiddenId} is not available for sales`);
      error.status = 403;
      console.error(error);
      showToast('403: Báº£ng giÃ¡ khÃ´ng Ä‘Æ°á»£c cáº¥p quyá»n cho kinh doanh.', 'danger');
      return false;
    }
  }
  if (isCloudActive && supabaseClient) {
    try {
      const targetTable = order.status === 'draft' ? tableDraftOrdersName : tableOrdersName;
      if (order.useServerTime === true) order.date = (await dbSyncOrderServerTime({ force: true })).toISOString();
      const commonRow = {
        id: order.id,
        idempotency_key: order.idempotencyKey || null,
        customer_id: order.customerId || null,
        customer_name: order.customerName,
        company_id: order.companyId || 'ABS_NORTH',
        notes: order.notes,
        items: order.items,
        total_market: order.totalMarket || 0,
        total_discount: order.totalDiscount || 0,
        subtotal: order.subtotal !== undefined ? order.subtotal : order.totalPayable,
        discount_value: order.discountValue || 0,
        discount_type: order.discountType || 'amount',
        discount_amount: order.discountAmount || order.totalDiscount || 0,
        other_fee_value: order.otherFeeValue || 0,
        other_fee_type: order.otherFeeType || 'amount',
        other_fee_amount: order.otherFeeAmount || 0,
        shipping_fee_value: order.shippingFeeValue || 0,
        shipping_fee_amount: order.shippingFeeAmount || 0,
        total_payable: order.totalPayable,
        status: order.status || 'settled',
        created_by: state.currentUser?.authUserId || null,
        created_at: order.date || order.createdAt || new Date().toISOString(),
        pricelist_id: order.pricelistId || 'retail'
      };

      const dbRow = order.status === 'draft' ? commonRow : {
        ...commonRow,
        salesperson_id: order.salespersonId || order.createdBy || null,
        customer_manager_id: order.customerManagerId || order.managedBy || null,
        revenue_brand_id: order.revenueBrandId || null,
        total_amount: order.totalPayable || order.totalAmount || 0,
        paid_amount: order.paidAmount || 0,
        debt_amount: order.debtAmount || order.amountDue || (order.totalPayable - (order.paidAmount || 0)),
        returned_amount: order.returnedAmount || 0,
        net_revenue: order.netRevenue || (order.totalPayable - (order.returnedAmount || 0)),
        order_date: order.date || order.orderDate || new Date().toISOString(),
        confirmed_at: order.confirmedAt || (order.status === 'settled' ? (order.date || new Date().toISOString()) : null),
        updated_at: new Date().toISOString()
      };
      
      let { error } = await supabaseClient
        .from(targetTable)
        .upsert(dbRow, { onConflict: 'id' });

      if (error && order.status === 'draft' && /idempotency_key/i.test(error.message || '')) {
        delete dbRow.idempotency_key;
        const retry = await supabaseClient.from(targetTable).upsert(dbRow, { onConflict: 'id' });
        error = retry.error;
      }

      // Keep legacy databases usable, but persist "Thu khac" on every current
      // draft. Previously these fields were omitted for all drafts, so editing a
      // draft appeared successful while the added amount disappeared on reload.
      if (error && order.status === 'draft'
        && /shipping_fee_(?:value|amount)/i.test(error.message || '')
        && /schema cache|column/i.test(error.message || '')) {
        delete dbRow.shipping_fee_value;
        delete dbRow.shipping_fee_amount;
        const retry = await supabaseClient.from(targetTable).upsert(dbRow, { onConflict: 'id' });
        error = retry.error;
      }
        
      if (error) throw error;

      // Đồng bộ chi tiết mặt hàng đơn vào bảng order_items nếu có
      if (order.status !== 'draft' && order.items && Array.isArray(order.items) && order.items.length > 0) {
        const itemRows = order.items.map((item, idx) => ({
          id: item.id || `${order.id}-item-${idx}`,
          order_id: order.id,
          product_id: item.variantId || item.productId || item.productCode || item.code || null,
          product_group_id: item.productGroupId || null,
          variant_id: item.variantId || item.productId || null,
          brand_id: item.brandId || item.brand || null,
          product_code_snapshot: item.productCode || item.code || '',
          variant_code_snapshot: item.variantCode || item.productCode || item.code || '',
          product_name_snapshot: item.productName || item.name || '',
          packaging_name_snapshot: item.packagingName || item.package || item.packageType || '',
          weight_or_volume_snapshot: item.weightOrVolumeSnapshot || item.specificationSnapshot || item.displaySpecification || '',
          specification_snapshot: item.specificationSnapshot || item.displaySpecification || item.package || item.packageType || '',
          unit_snapshot: item.packageWeightUnit || item.unit || item.package || item.packageType || '',
          price_list_name_snapshot: item.priceListNameSnapshot || order.priceListNameSnapshot || '',
          quantity: parseFloat(item.quantity || 0),
          unit_price: parseFloat(item.unitPrice ?? item.price ?? 0),
          final_unit_price: parseFloat(item.finalUnitPrice ?? item.salePrice ?? item.price ?? 0),
          price_list_id: item.priceListId || order.pricelistId || null,
          price_source: item.priceSource || '',
          price_selected_by: item.priceSelectedBy || order.priceSelectedBy || null,
          list_price: parseFloat(item.listPrice ?? item.price ?? 0),
          sale_price: parseFloat(item.salePrice ?? item.finalPrice ?? item.price ?? 0),
          discount_percent: parseFloat(item.discountPercent || item.discount || 0),
          discount_amount: parseFloat(item.discountAmount || 0),
          line_total: parseFloat(item.total || item.lineTotal || ((item.quantity || 0) * (item.price || 0) * (1 - (item.discountPercent || 0) / 100))),
          cost_price: parseFloat(item.costPrice || 0),
          profit_amount: parseFloat(item.profitAmount || 0),
          returned_quantity: parseFloat(item.returnedQuantity || 0),
          returned_amount: parseFloat(item.returnedAmount || 0),
          net_amount: parseFloat(item.netAmount || item.total || item.lineTotal || ((item.quantity || 0) * (item.price || 0) * (1 - (item.discountPercent || 0) / 100))),
          created_at: order.date || new Date().toISOString()
        }));
        const { error: itemError } = await supabaseClient
          .from(tableOrderItemsName)
          .upsert(itemRows, { onConflict: 'id' });
        if (itemError) throw itemError;
      }
      return true;
    } catch(err) {
      console.error(err);
      if (/^Nhãn đơn hàng\./.test(err?.message)) throw err;
      showToast('Không thể lưu hóa đơn lên đám mây: ' + err.message, 'danger');
      return false;
    }
  }
  return true;
}

export async function dbDeleteOrder(id, status = null) {
  if (isCloudActive && supabaseClient) {
    try {
      if (status === 'draft') {
        const { error } = await supabaseClient
          .from(tableDraftOrdersName)
          .delete()
          .eq('id', id);
        if (error) throw error;
      } else if (status === 'settled') {
        showToast('Đơn đã chốt không được xóa vật lý. Hủy/đảo giao dịch sẽ được bổ sung ở giai đoạn 2.', 'warning');
        return false;
      } else {
        // Unknown status is treated as draft-only. Finalized history is immutable.
        await supabaseClient.from(tableDraftOrdersName).delete().eq('id', id);
      }
      return true;
    } catch(err) {
      console.error(err);
      showToast('Không thể xóa hóa đơn trên đám mây: ' + err.message, 'danger');
      return false;
    }
  }
  return true;
}

export async function dbDeleteAllOrders() {
  if (isCloudActive && supabaseClient) {
    try {
      const { error: err2 } = await supabaseClient
        .from(tableDraftOrdersName)
        .delete()
        .neq('id', 'temp_id_none');
      if (err2) throw err2;
      showToast('Chỉ đơn nháp được xóa. Lịch sử đơn đã chốt được giữ nguyên.', 'warning');
      return true;
    } catch(err) {
      console.error(err);
      showToast('Không thể xóa lịch sử trên đám mây: ' + err.message, 'danger');
      return false;
    }
  }
  return true;
}

// --- Thao tác CSDL chi tiết (Người dùng & Auth) ---
async function getEdgeFunctionError(error, fallback) {
  try {
    const payload = await error?.context?.json?.();
    return payload?.error || payload?.message || error?.message || fallback;
  } catch (_) {
    return error?.message || fallback;
  }
}

export async function authRegisterOrUpdateUser(user, isNew, initialPassword = '') {
  if (!isCloudActive || !supabaseClient) return false;
  const previousEmail = isNew ? undefined : state.users.find(existing => existing.id === user.id)?.username;
  const renamed = !isNew && previousEmail?.trim().toLowerCase() !== user.username.trim().toLowerCase();
  if (!user.isExternal && (isNew || initialPassword || renamed)) {
    const { data, error } = await supabaseClient.functions.invoke('admin-create-user', {
      body: {
        operation: isNew ? 'create' : initialPassword ? 'reset_password' : 'rename_login',
        profileId: isNew ? undefined : user.id,
        previousEmail,
        email: user.username,
        ...(initialPassword ? { password: initialPassword } : {}),
        displayName: user.displayName,
        role: user.role,
        companyId: user.companyId || 'ABS_NORTH'
      }
    });
    if (error) {
      throw new Error(await getEdgeFunctionError(error, 'Không thể lưu tài khoản đăng nhập.'));
    }
    if (!data?.user?.id || !data?.profile?.id) {
      throw new Error(isNew ? 'Supabase không trả về tài khoản vừa tạo.' : 'Máy chủ chưa xác nhận thay đổi thông tin đăng nhập.');
    }
    if (!isNew && (data.profile.id !== user.id || (user.authUserId && data.user.id !== user.authUserId)
      || data.user.email?.toLowerCase() !== user.username.toLowerCase())) {
      throw new Error('Chưa xác nhận được tên đăng nhập. Hãy tải lại trang và kiểm tra tài khoản.');
    }
    if (isNew) user.id = data.profile.id;
    user.authUserId = data.user.id;
  }
  return true;
}

export async function dbSaveUser(user, { initialPassword = '' } = {}) {
  if (isCloudActive && supabaseClient) {
    let loginUpdated = false;
    try {
      const previous = state.users.find(existing => existing.id === user.id);
      const isNew = !previous;
      if (!(await authRegisterOrUpdateUser(user, isNew, initialPassword))) return false;
      loginUpdated = !isNew && !user.isExternal && (!!initialPassword || previous.username !== user.username);
      const dbRow = {
        id: user.id,
        auth_user_id: user.authUserId || (/^[0-9a-f-]{36}$/i.test(String(user.id)) ? user.id : null),
        username: user.username,
        display_name: user.displayName,
        role: user.role,
        company_id: user.companyId || 'ABS_NORTH',
        is_external: user.isExternal || false,
        is_active: user.isActive !== false,
        can_view_dashboard: user.canViewDashboard !== false,
        can_view_south_inventory: user.role === 'sale' && !user.isExternal && user.canViewSouthInventory === true,
        updated_at: new Date().toISOString()
      };
      
      const { error } = await supabaseClient
        .from(tableUsersName)
        .upsert(dbRow, { onConflict: 'id' });
        
      if (error) throw error;
      return true;
    } catch(err) {
      console.error(err);
      showToast(loginUpdated
        ? 'Thông tin đăng nhập đã đổi nhưng chưa lưu được đầy đủ hồ sơ. Hãy tải lại trang và kiểm tra.'
        : 'Không thể lưu tài khoản. ' + err.message, 'danger');
      return false;
    }
  }
  showToast('Chưa kết nối máy chủ. Thông tin tài khoản và quyền truy cập chưa được lưu.', 'danger');
  return false;
}

export async function dbDeleteUser(id) {
  if (isCloudActive && supabaseClient) {
    try {
      const { error } = await supabaseClient
        .from(tableUsersName)
        .update({ is_active: false, updated_at: new Date().toISOString() })
        .eq('id', id);
        
      if (error) throw error;
      return true;
    } catch(err) {
      console.error(err);
      showToast('Không thể xóa người dùng trên đám mây: ' + err.message, 'danger');
      return false;
    }
  }
  return true;
}

// --- Thao tác CSDL chi tiết (Hãng sơn) ---
export async function dbSaveBrand(brand, oldName = null) {
  if (isCloudActive && supabaseClient) {
    try {
      const brandId = brand.id || ('brand_' + String(brand.name).toLowerCase().replace(/[^a-z0-9]/g, ''));
      const dbRow = {
        id: brandId,
        name: brand.name,
        company_id: brand.companyId || null,
        company_name: brand.companyName || 'Dùng chung',
        logo_filename: brand.logoFilename || '',
        hotline: brand.hotline || '',
        cskh: brand.cskh || '',
        email: brand.email || '',
        address_main: brand.addressMain || '',
        address_factory: brand.addressFactory || '',
        address_business: brand.addressBusiness || null,
        invoice_warehouse_text: brand.invoiceWarehouseText || 'Xuất Tại kho số 03 Chi nhánh Thái Nguyên',
        sales_phone: brand.salesPhone || ''
      };

      // Xóa các dòng cũ trên Cloud trùng ID hoặc Tên (bất kể chữ hoa/thường)
      if (brandId) {
        await supabaseClient.from(tableBrandsName).delete().eq('id', brandId);
      }
      if (oldName) {
        await supabaseClient.from(tableBrandsName).delete().ilike('name', oldName);
      }
      if (brand.name) {
        await supabaseClient.from(tableBrandsName).delete().ilike('name', brand.name);
      }
      
      const { error: upsertErr } = await supabaseClient
        .from(tableBrandsName)
        .upsert(dbRow);

      if (upsertErr) throw upsertErr;
      return true;
    } catch(err) {
      console.error(err);
      showToast('Không thể lưu hãng sơn lên đám mây: ' + err.message, 'danger');
      return false;
    }
  }
  return true;
}

export async function dbDeleteBrand(name, id = null) {
  if (isCloudActive && supabaseClient) {
    try {
      if (id) {
        await supabaseClient.from(tableBrandsName).delete().eq('id', id);
      }
      if (name) {
        await supabaseClient.from(tableBrandsName).delete().ilike('name', name);
      }
      return true;
    } catch(err) {
      console.error(err);
      return false;
    }
  }
  return true;
}

// --- Thao tác CSDL chi tiết (Sổ quỹ & Số dư đầu kỳ) ---
export async function dbSaveCashbookTransaction(tx, { onError } = {}) {
  if (isCloudActive && supabaseClient) {
    try {
      if (tx.customerId) {
        throw new Error('Giao dịch công nợ phải dùng RPC nghiệp vụ riêng.');
      }
      const idempotencyKey = String(tx.idempotencyKey || `cashbook:${tx.id || ''}`).trim();
      const supplierPayment = tx.type === 'chi' && tx.supplierId
        && ['Chi tiền nhập hàng', 'Thanh toán nhà cung cấp'].includes(tx.category);
      if (supplierPayment && (!Number.isSafeInteger(Number(tx.value)) || Number(tx.value) <= 0)) {
        throw new Error('Số tiền thanh toán phải là số VNĐ nguyên dương.');
      }
      const { data, error } = await supabaseClient.rpc(supplierPayment ? 'rpc_create_supplier_cashbook_payment' : 'rpc_create_cashbook_transaction', {
        p_input: {
          ...(supplierPayment ? { supplierId: tx.supplierId } : {}),
          idempotencyKey,
          externalReference: tx.id || '',
          transactionDate: tx.date || tx.transactionDate || new Date().toISOString(),
          type: tx.type,
          category: tx.category || '',
          partner: tx.partner || '',
          value: Number(tx.value || 0),
          method: tx.paymentMethod || tx.method || 'cash',
          accounting: tx.accounting !== false,
          note: tx.note || ''
        }
      });
      if (error) {
        if (supplierPayment && ['PGRST202', '42883'].includes(error.code)) {
          throw new Error('Cloud cần chạy migration 0137 để phiếu chi nhà cung cấp cập nhật công nợ. Phiếu chưa được tạo.');
        }
        throw error;
      }
      if (supplierPayment && (!data?.success || !data?.supplier || !data?.transaction?.purchasePaymentId)) {
        throw new Error('Chưa xác nhận được phiếu chi đã ghi vào công nợ nhà cung cấp. Hãy thử lại với cùng phiếu.');
      }
      if (data?.supplier) applyCanonicalSupplier(data.supplier);
      if (data?.transaction) Object.assign(tx, data.transaction);
      return data || { success: true };
    } catch(err) {
      console.warn('Không thể ghi giao dịch Sổ quỹ:', err.message || err);
      onError?.(err.message || 'Không thể kết nối Cloud.');
      return false;
    }
  }
  const message = 'Sổ quỹ chỉ được ghi khi đã kết nối và xác thực với Cloud.';
  onError?.(message);
  if (!onError) showToast(message, 'danger');
  return false;
}

export async function dbSaveStartingBalances(balances) {
  if (isCloudActive && supabaseClient) {
    try {
      const { data, error } = await supabaseClient.rpc('rpc_set_cashbook_starting_balances', {
        p_cash: Number(balances.cash || 0),
        p_bank: Number(balances.bank || 0),
        p_wallet: Number(balances.wallet || 0)
      });
      if (error) throw error;
      return data || { success: true };
    } catch(err) {
      console.error(err);
      showToast('Không thể lưu Số dư đầu kỳ lên đám mây: ' + err.message, 'danger');
      return false;
    }
  }
  showToast('Số dư đầu kỳ chỉ được ghi khi đã kết nối và xác thực với Cloud.', 'danger');
  return false;
}

export async function dbSaveSupplier(supplier) {
  if (!isCloudActive || !supabaseClient) {
    showToast('Nhà cung cấp chỉ được lưu khi đã kết nối Cloud.', 'danger');
    return false;
  }
  try {
    const { data, error } = await supabaseClient.rpc('rpc_save_supplier', {
      p_input: {
        id: supplier.id || null,
        code: supplier.code,
        name: supplier.name,
        phone: supplier.phone || '',
        address: supplier.address || '',
        openingDebt: Number(supplier.openingDebt ?? supplier.debt ?? 0),
        notes: supplier.notes || ''
      }
    });
    if (error) throw error;
    if (data?.supplier) applyCanonicalSupplier(data.supplier);
    return data || { success: true };
  } catch (err) {
    console.warn('Cloud supplier RPC failed:', err.message || err);
    showToast(err.message || 'Không thể lưu nhà cung cấp.', 'danger');
    return false;
  }
}

async function legacyDbSaveSuppliersBulk(suppliers) {
  if (isCloudActive && supabaseClient && suppliers.length > 0) {
    try {
      const dbRows = suppliers.map(supplier => ({
        id: supplier.id,
        code: supplier.code,
        name: supplier.name,
        phone: supplier.phone,
        address: supplier.address,
        debt: parseFloat(supplier.debt || 0),
        notes: supplier.notes || ''
      }));
      const tableName = tableProductsName.startsWith('wl_') ? 'wl_suppliers' : 'suppliers';
      const { error } = await supabaseClient
        .from(tableName)
        .upsert(dbRows, { onConflict: 'id' });
      if (error) throw error;
      return true;
    } catch (err) {
      console.error(err);
      showToast('Không thể lưu danh sách nhà cung cấp lên đám mây: ' + err.message, 'danger');
      return false;
    }
  }
  return true;
}

async function legacyDbDeleteSupplier(supplierId) {
  if (isCloudActive && supabaseClient) {
    try {
      const tableName = tableProductsName.startsWith('wl_') ? 'wl_suppliers' : 'suppliers';
      const { error } = await supabaseClient
        .from(tableName)
        .delete()
        .eq('id', supplierId);
      if (error) {
        console.warn("Could not delete supplier from cloud table:", error.message);
      }
    } catch (err) {
      console.warn("Cloud delete supplier failed:", err);
    }
  }
  return true;
}

// --- Thao tác CSDL chi tiết (Phân hệ Hàng hóa & Sản xuất) ---

export async function dbSaveSuppliersBulk(suppliers) {
  if (!Array.isArray(suppliers) || suppliers.length === 0) return { success: true, saved: 0 };
  let saved = 0;
  for (const supplier of suppliers) {
    const result = await dbSaveSupplier(supplier);
    if (!result) return false;
    saved += 1;
  }
  return { success: true, saved };
}

export async function dbImportSupplierDebtReport(payload) {
  if (!isCloudActive || !supabaseClient) throw new Error('Cần kết nối Cloud để nhập công nợ.');
  const {data,error} = await supabaseClient.rpc('rpc_import_supplier_debt_report',{p_input:payload});
  if (error) throw error;
  if (!data?.success) throw new Error('Chưa xác nhận được kết quả nhập báo cáo.');
  return data;
}
export async function dbSupplierDebtHistory(supplierId, offset=0) {
  if (!isCloudActive || !supabaseClient) throw new Error('Cần kết nối Cloud để xem lịch sử.');
  const {data,error}=await supabaseClient.rpc('rpc_supplier_debt_history',{p_supplier_id:supplierId,p_offset:offset,p_limit:20});
  if(error)throw error;
  if(!Array.isArray(data?.rows)||!Number.isFinite(data?.total))throw new Error('Lịch sử trả về không hợp lệ.');
  return data;
}

export async function dbSupplierDebtReport(filters, offset=0, limit=20) {
  if (!isCloudActive || !supabaseClient) throw new Error('Cần kết nối Cloud để lập báo cáo công nợ.');
  const {data,error}=await supabaseClient.rpc('rpc_supplier_debt_report',{p_input:{...filters,offset,limit}});
  if(error)throw error;
  if(!Array.isArray(data?.rows)||!Number.isFinite(data?.total)||!data?.totals||!data?.fingerprint)
    throw new Error('Dữ liệu báo cáo trả về không hợp lệ.');
  return data;
}

export async function dbDeleteSupplier(supplierId, reason = 'Ngừng sử dụng nhà cung cấp') {
  if (!isCloudActive || !supabaseClient) {
    showToast('Cần kết nối Cloud để xóa nhà cung cấp khỏi danh sách.', 'danger');
    return false;
  }
  try {
    const { data, error } = await supabaseClient.rpc('rpc_deactivate_supplier', {
      p_supplier_id: supplierId,
      p_reason: reason
    });
    if (error) throw error;
    state.suppliers = state.suppliers.filter(item => String(item.id) !== String(supplierId));
    return data || { success: true };
  } catch (err) {
    console.warn('Cloud supplier deactivation failed:', err.message || err);
    const message=String(err.message||'');
    showToast(message.includes('outstanding debt') ? 'Nhà cung cấp còn số dư công nợ. Hãy tải lại và đối chiếu trước khi xóa.' : message || 'Không thể xóa nhà cung cấp khỏi danh sách.', 'danger');
    return false;
  }
}

function applyCanonicalSupplier(supplier) {
  if (!supplier) return;
  const previous = state.suppliers.find(item => String(item.id) === String(supplier.id));
  const normalized = {
    createdAt: Object.hasOwn(supplier, 'createdAt') ? supplier.createdAt : previous?.createdAt ?? null,
    updatedAt: Object.hasOwn(supplier, 'updatedAt') ? supplier.updatedAt : previous?.updatedAt ?? null,
    lastPurchaseAt: Object.hasOwn(supplier, 'lastPurchaseAt') ? supplier.lastPurchaseAt : previous?.lastPurchaseAt ?? null,
    lastPaymentAt: Object.hasOwn(supplier, 'lastPaymentAt') ? supplier.lastPaymentAt : previous?.lastPaymentAt ?? null,
    id: supplier.id,
    code: supplier.code,
    name: supplier.name,
    phone: supplier.phone || '',
    address: supplier.address || '',
    openingDebt: Number(supplier.openingDebt || 0),
    totalPurchase: Number(supplier.totalPurchase || 0),
    totalPaid: Number(supplier.totalPaid || 0),
    debt: Number(supplier.debt || 0),
    notes: supplier.notes || '',
    isActive: supplier.isActive !== false
  };
  const index = state.suppliers.findIndex(item => String(item.id) === String(normalized.id));
  if (normalized.isActive) {
    if (index >= 0) state.suppliers[index] = normalized;
    else state.suppliers.push(normalized);
  } else if (index >= 0) state.suppliers.splice(index, 1);
}

function applyCanonicalPurchase(purchase) {
  if (!purchase) return;
  const normalized = {
    ...purchase,
    date: purchase.purchaseDate,
    totalAmount: Number(purchase.totalAmount || 0),
    totalPayable: Number(purchase.totalAmount || 0),
    subtotalAmount: Number(purchase.subtotalAmount ?? purchase.totalAmount ?? 0),
    discountType: purchase.discountType || 'amount',
    discountValue: Number(purchase.discountValue || 0),
    discountAmount: Number(purchase.discountAmount || 0),
    discountTiming: purchase.discountTiming || 'before_vat',
    vatRate: Number(purchase.vatRate || 0),
    vatAmount: Number(purchase.vatAmount || 0),
    paidAmount: Number(purchase.paidAmount || 0),
    balanceDue: Number(purchase.balanceDue || 0),
    items: Array.isArray(purchase.items) ? purchase.items.map(item => ({
      ...item,
      quantity: Number(item.quantity || 0),
      unitPrice: Number(item.unitPrice || 0),
      price: Number(item.unitPrice || 0),
      lineTotal: Number(item.lineTotal || 0)
    })) : [],
    payments: Array.isArray(purchase.payments) ? purchase.payments : []
  };
  const index = state.purchases.findIndex(item => String(item.id) === String(normalized.id));
  if (index >= 0) state.purchases[index] = normalized;
  else state.purchases.unshift(normalized);
}

function applyPhase4Response(data) {
  if (data?.supplier) applyCanonicalSupplier(data.supplier);
  if (data?.purchase) applyCanonicalPurchase(data.purchase);
  return data;
}

async function purchaseEditRpc(name, args) {
  if (!isCloudActive || !supabaseClient) {
    showToast('Cần kết nối Cloud để sửa phiếu nhập.', 'danger');
    return false;
  }
  try {
    const { data, error } = await supabaseClient.rpc(name, args);
    if (error) throw error;
    return data;
  } catch (err) {
    showToast(['PGRST202', '42883'].includes(err.code)
      ? 'Cloud cần cập nhật migration 0142 để sửa phiếu nhập.'
      : err.message || 'Không thể sửa phiếu nhập. Vui lòng thử lại.', 'danger');
    return false;
  }
}

export function dbGetPurchaseForEdit(id) {
  return purchaseEditRpc('rpc_purchase_for_edit', { p_id: id });
}

export async function dbEditPurchase(id, input) {
  const result = await purchaseEditRpc('rpc_edit_purchase', { p_id: id, p_input: input });
  if (!result) return false;
  if (result.previousSupplier) applyCanonicalSupplier(result.previousSupplier);
  applyPhase4Response(result);
  state.purchases.sort((a, b) => new Date(b.purchaseDate) - new Date(a.purchaseDate));
  return result;
}

export async function dbCreatePurchase(input) {
  if (!isCloudActive || !supabaseClient) {
    showToast('Phiếu mua chỉ được tạo khi đã kết nối Cloud.', 'danger');
    return false;
  }
  try {
    const vatRate = Number(input.vatRate ?? 0);
    if (!Number.isFinite(vatRate) || vatRate < 0 || vatRate > 100
      || Math.abs(vatRate * 100 - Math.round(vatRate * 100)) > 1e-7) {
      throw new Error('VAT phải từ 0 đến 100%, tối đa 2 chữ số thập phân.');
    }
    const discountType = input.discountType || 'amount';
    const discountValue = Number(input.discountValue ?? 0);
    if (!['percent', 'amount'].includes(discountType) || !Number.isFinite(discountValue) || discountValue < 0
      || (discountType === 'percent' && (discountValue > 100 || Math.abs(discountValue * 100 - Math.round(discountValue * 100)) > 1e-7))
      || (discountType === 'amount' && !Number.isInteger(discountValue))) {
      throw new Error('Giảm giá phải là số VNĐ nguyên hoặc phần trăm từ 0 đến 100, tối đa 2 chữ số thập phân.');
    }
    const discountTiming = input.discountTiming || 'before_vat';
    if (!['before_vat', 'after_vat'].includes(discountTiming)) throw new Error('Chọn giảm giá trước VAT hoặc sau VAT.');
    const { data, error } = await supabaseClient.rpc('rpc_create_purchase_tax_discount', {
      p_input: {
        supplierId: input.supplierId,
        invoiceNumber: input.invoiceNumber || '',
        purchaseDate: input.purchaseDate,
        paidAmount: Number(input.paidAmount || 0),
        discountType,
        discountValue,
        discountTiming,
        vatRate,
        paymentMethod: input.paymentMethod || 'cash',
        notes: input.notes || '',
        idempotencyKey: input.idempotencyKey,
        items: (input.items || []).map(item => ({
          code: item.code,
          name: item.name,
          unit: item.unit || '',
          quantity: Number(item.quantity || 0),
          unitPrice: Number(item.unitPrice ?? item.price ?? 0)
        }))
      }
    });
    if (error) throw error;
    return applyPhase4Response(data);
  } catch (err) {
    console.warn('Create purchase RPC failed:', err.message || err);
    if (['PGRST202', '42883'].includes(err.code)) {
      showToast('Cloud cần chạy migration 0136 để chọn giảm giá trước hoặc sau VAT.', 'danger');
      return false;
    }
    showToast(err.message || 'Không thể tạo phiếu mua.', 'danger');
    return false;
  }
}

export async function dbRecordSupplierPayment(input) {
  if (!isCloudActive || !supabaseClient) return false;
  try {
    const amount = Number(input.amount);
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Số tiền thanh toán phải là số VNĐ nguyên dương.');
    const { data, error } = await supabaseClient.rpc(input.purchaseId ? 'rpc_record_purchase_payment_advance' : 'rpc_record_supplier_payment', {
      p_input: {
        supplierId: input.supplierId,
        purchaseId: input.purchaseId || null,
        amount,
        paymentMethod: input.paymentMethod || 'cash',
        notes: input.notes || '',
        idempotencyKey: input.idempotencyKey
      }
    });
    if (error) throw error;
    return applyPhase4Response(data);
  } catch (err) {
    console.warn('Supplier payment RPC failed:', err.message || err);
    if (input.purchaseId && ['PGRST202', '42883'].includes(err.code)) {
      showToast('Cloud cần chạy migration 0134 để ghi nhận thanh toán vượt số tiền phiếu mua.', 'danger');
      return false;
    }
    showToast(err.message || 'Không thể ghi phiếu chi nhà cung cấp.', 'danger');
    return false;
  }
}

export async function dbCancelSupplierPayment(paymentId, reason) {
  if (!isCloudActive || !supabaseClient) return false;
  try {
    const { data, error } = await supabaseClient.rpc('rpc_cancel_supplier_payment', {
      p_payment_id: paymentId,
      p_reason: reason
    });
    if (error) throw error;
    return applyPhase4Response(data);
  } catch (err) {
    console.warn('Cancel supplier payment RPC failed:', err.message || err);
    showToast(err.message || 'Không thể hủy phiếu chi nhà cung cấp.', 'danger');
    return false;
  }
}

export async function dbCancelPurchase(purchaseId, reason) {
  if (!isCloudActive || !supabaseClient) return false;
  try {
    const { data, error } = await supabaseClient.rpc('rpc_cancel_purchase', {
      p_purchase_id: purchaseId,
      p_reason: reason
    });
    if (error) throw error;
    return applyPhase4Response(data);
  } catch (err) {
    console.warn('Cancel purchase RPC failed:', err.message || err);
    showToast(err.message || 'Không thể hủy phiếu mua.', 'danger');
    return false;
  }
}

export async function dbSaveRawMaterial(item) {
  if (isCloudActive && supabaseClient) {
    try {
      const dbRow = {
        id: item.id,
        code: item.code,
        name: item.name,
        unit: item.unit || 'kg',
        import_price: parseFloat(item.importPrice || 0),
        quantity: parseFloat(item.quantity || 0),
        notes: item.notes || ''
      };
      const { error } = await supabaseClient
        .from(tableRawMaterialsName)
        .upsert(dbRow, { onConflict: 'id' });
      if (error) throw error;
    } catch (err) {
      console.warn("Cloud save raw material failed, using local fallback:", err.message);
    }
  }
  return true;
}

export async function dbDeleteRawMaterial(id) {
  if (isCloudActive && supabaseClient) {
    try {
      const { error } = await supabaseClient
        .from(tableRawMaterialsName)
        .delete()
        .eq('id', id);
      if (error) throw error;
    } catch (err) {
      console.warn("Cloud delete raw material failed:", err.message);
    }
  }
  return true;
}

export async function dbSaveSemiFinished(item) {
  if (isCloudActive && supabaseClient) {
    try {
      const dbRow = {
        id: item.id,
        code: item.code,
        name: item.name,
        unit: item.unit || 'kg',
        quantity: parseFloat(item.quantity || 0),
        notes: item.notes || ''
      };
      const { error } = await supabaseClient
        .from(tableSemiFinishedName)
        .upsert(dbRow, { onConflict: 'id' });
      if (error) throw error;
    } catch (err) {
      console.warn("Cloud save semi finished failed, using local fallback:", err.message);
    }
  }
  return true;
}

export async function dbDeleteSemiFinished(id) {
  if (isCloudActive && supabaseClient) {
    try {
      const { error } = await supabaseClient
        .from(tableSemiFinishedName)
        .delete()
        .eq('id', id);
      if (error) throw error;
    } catch (err) {
      console.warn("Cloud delete semi finished failed:", err.message);
    }
  }
  return true;
}

export async function dbSaveRecipe(item) {
  if (isCloudActive && supabaseClient) {
    try {
      const dbRow = {
        id: item.id,
        name: item.name,
        semi_finished_id: item.semiFinishedId,
        output_quantity: parseFloat(item.outputQuantity || 1),
        ingredients: item.ingredients || [],
        notes: item.notes || ''
      };
      const { error } = await supabaseClient
        .from(tableRecipesName)
        .upsert(dbRow, { onConflict: 'id' });
      if (error) throw error;
    } catch (err) {
      console.warn("Cloud save recipe failed, using local fallback:", err.message);
    }
  }
  return true;
}

export async function dbDeleteRecipe(id) {
  if (isCloudActive && supabaseClient) {
    try {
      const { error } = await supabaseClient
        .from(tableRecipesName)
        .delete()
        .eq('id', id);
      if (error) throw error;
    } catch (err) {
      console.warn("Cloud delete recipe failed:", err.message);
    }
  }
  return true;
}

export async function dbSaveProductionLog(item) {
  if (isCloudActive && supabaseClient) {
    try {
      const dbRow = {
        id: item.id,
        recipe_id: item.recipeId,
        recipe_name: item.recipeName,
        semi_finished_name: item.semiFinishedName,
        quantity: parseFloat(item.quantity || 0),
        raw_materials_used: item.rawMaterialsUsed || [],
        created_by: item.createdBy || 'admin',
        created_at: item.date || new Date().toISOString()
      };
      const { error } = await supabaseClient
        .from(tableProductionLogsName)
        .upsert(dbRow, { onConflict: 'id' });
      if (error) throw error;
    } catch (err) {
      console.warn("Cloud save production log failed, using local fallback:", err.message);
    }
  }
  return true;
}

export async function dbSaveFinishedGoodsStock(item) {
  if (isCloudActive && supabaseClient) {
    try {
      const dbRow = {
        product_code: item.productCode,
        brand: item.brand,
        package_type: item.packageType,
        quantity: parseFloat(item.quantity || 0),
        updated_at: new Date().toISOString()
      };
      const { error } = await supabaseClient
        .from(tableFinishedGoodsStockName)
        .upsert(dbRow, { onConflict: 'product_code,brand,package_type' });
      if (error) throw error;
    } catch (err) {
      console.warn("Cloud save finished goods stock failed, using local fallback:", err.message);
    }
  }
  return true;
}

export async function dbSaveRawMaterialsBulk(items) {
  if (isCloudActive && supabaseClient && items.length > 0) {
    try {
      const dbRows = items.map(item => ({
        id: item.id,
        code: item.code,
        name: item.name,
        unit: item.unit || 'kg',
        import_price: parseFloat(item.importPrice || 0),
        quantity: parseFloat(item.quantity || 0),
        notes: item.notes || ''
      }));
      const { error } = await supabaseClient
        .from(tableRawMaterialsName)
        .upsert(dbRows, { onConflict: 'id' });
      if (error) throw error;
      return true;
    } catch (err) {
      console.error(err);
      showToast('Không thể lưu danh sách nguyên liệu lên đám mây: ' + err.message, 'danger');
      return false;
    }
  }
  return false;
}

export async function dbDeleteAllRawMaterials() {
  if (isCloudActive && supabaseClient) {
    try {
      const { error } = await supabaseClient
        .from(tableRawMaterialsName)
        .delete()
        .neq('id', '');
      if (error) throw error;
      return true;
    } catch(err) {
      console.error(err);
      showToast('Không thể xóa danh sách nguyên liệu trên đám mây: ' + err.message, 'danger');
      return false;
    }
  }
  return true;
}

export async function dbSaveSemiFinishedBulk(items) {
  if (isCloudActive && supabaseClient && items.length > 0) {
    try {
      const dbRows = items.map(item => ({
        id: item.id,
        code: item.code,
        name: item.name,
        unit: item.unit || 'kg',
        quantity: parseFloat(item.quantity || 0),
        notes: item.notes || ''
      }));
      const { error } = await supabaseClient
        .from(tableSemiFinishedName)
        .upsert(dbRows, { onConflict: 'id' });
      if (error) throw error;
      return true;
    } catch (err) {
      console.error(err);
      showToast('Không thể lưu danh sách bán thành phẩm lên đám mây: ' + err.message, 'danger');
      return false;
    }
  }
  return false;
}

export async function dbDeleteAllSemiFinished() {
  if (isCloudActive && supabaseClient) {
    try {
      const { error } = await supabaseClient
        .from(tableSemiFinishedName)
        .delete()
        .neq('id', '');
      if (error) throw error;
      return true;
    } catch(err) {
      console.error(err);
      showToast('Không thể xóa danh sách bán thành phẩm trên đám mây: ' + err.message, 'danger');
      return false;
    }
  }
  return true;
}

export function getSalesReturns() {
  const stored = readLocalJsonCache('billing_system_sales_returns', []);
  return Array.isArray(stored) ? stored : [];
}

export function saveSalesReturns(returns) {
  writeLocalJsonCache('billing_system_sales_returns', returns);
}

export async function dbSaveSalesReturn(ret) {
  void ret;
  showToast('Phiếu trả hàng chỉ được ghi bằng RPC nghiệp vụ có kiểm tra đơn gốc.', 'danger');
  return false;
}

export function backfillMultiCompanyAndRevenueData() {
  // 1. Backfill Brands ID & Deduplicate
  if (state.brands && state.brands.length > 0) {
    const uniqueBrands = [];
    const seenIds = new Set();
    state.brands.forEach(b => {
      if (!b.id && b.name) {
        b.id = 'brand_' + String(b.name).toLowerCase().replace(/[^a-z0-9]/g, '');
      }
      if (b.id && !seenIds.has(b.id)) {
        seenIds.add(b.id);
        uniqueBrands.push(b);
      }
    });
    state.brands = uniqueBrands;
    localStorage.setItem('billing_system_brands', JSON.stringify(state.brands));
  }

  // 2. Clean Sweep & Normalize Product Brands
  if (state.products && state.products.length > 0) {
    let prodChanged = false;
    state.products.forEach(p => {
      const canonical = getBrandById(p.brandId || p.brand);
      if (canonical) {
        if (p.brand !== canonical.name || p.brandId !== canonical.id) {
          p.brand = canonical.name;
          p.brandId = canonical.id;
          prodChanged = true;
        }
      }
    });
    if (prodChanged) {
      localStorage.setItem('billing_system_products', JSON.stringify(state.products));
    }
  }

  // 3. Clean Sweep & Normalize Customer Brands
  if (state.customers && state.customers.length > 0) {
    let custChanged = false;
    state.customers.forEach(c => {
      if (c.assignedBrand && c.assignedBrand !== 'Tất cả') {
        const canonical = getBrandById(c.assignedBrandId || c.assignedBrand);
        if (canonical) {
          if (c.assignedBrand !== canonical.name || c.assignedBrandId !== canonical.id) {
            c.assignedBrand = canonical.name;
            c.assignedBrandId = canonical.id;
            custChanged = true;
          }
        }
      }
    });
    if (custChanged) {
      writeCustomerCache(state.customers);
    }
  }

  // 4. Backfill Orders & Items
  if (state.savedOrders && state.savedOrders.length > 0) {
    state.savedOrders.forEach(order => {
      if (!order.companyId) {
        const creator = (state.users || []).find(u => isSameUser(u.username, order.createdBy));
        order.companyId = creator ? (creator.companyId || creator.company_id || 'ABS_NORTH') : 'ABS_NORTH';
      }

      let customerAgencyBrand = 'Nano10*';
      if (order.customerId) {
        const cust = (state.customers || []).find(c => c.id === order.customerId);
        if (cust && cust.assignedBrand && cust.assignedBrand !== 'Tất cả') {
          customerAgencyBrand = cust.assignedBrand;
        }
      }

      if (order.items) {
        order.items.forEach(item => {
          if (!item.companyId) item.companyId = order.companyId;
          if (!item.productBrand) item.productBrand = item.brand || 'Nano10*';
          if (!item.agencyBrand) item.agencyBrand = customerAgencyBrand;
          if (!item.revenueBrand || !item.revenueCompany) {
            const revAttrs = getRevenueAttributes(item.productBrand, item.agencyBrand, order.companyId, state.brands);
            item.revenueBrand = revAttrs.revenueBrand;
            item.revenueCompany = revAttrs.revenueCompany;
          }
        });
      }
    });
  }

  if (state.salesReturns && state.salesReturns.length > 0) {
    state.salesReturns.forEach(ret => {
      if (!ret.companyId) {
        const creator = (state.users || []).find(u => isSameUser(u.username, ret.createdBy));
        ret.companyId = creator ? (creator.companyId || creator.company_id || 'ABS_NORTH') : 'ABS_NORTH';
      }

      let customerAgencyBrand = 'Nano10*';
      if (ret.customerId) {
        const cust = (state.customers || []).find(c => c.id === ret.customerId);
        if (cust && cust.assignedBrand && cust.assignedBrand !== 'Tất cả') {
          customerAgencyBrand = cust.assignedBrand;
        }
      }

      if (ret.items) {
        ret.items.forEach(item => {
          if (!item.companyId) item.companyId = ret.companyId;
          if (!item.productBrand) item.productBrand = item.brand || 'Nano10*';
          if (!item.agencyBrand) item.agencyBrand = customerAgencyBrand;
          if (!item.revenueBrand || !item.revenueCompany) {
            const revAttrs = getRevenueAttributes(item.productBrand, item.agencyBrand, ret.companyId, state.brands);
            item.revenueBrand = revAttrs.revenueBrand;
            item.revenueCompany = revAttrs.revenueCompany;
          }
        });
      }
    });
  }
}

// --- THỦ TỤC TRANSACTIONAL CSDL (DATABASE TRANSACTIONS) ---

function buildOrderCommand(order) {
  return {
    id: order.id,
    idempotencyKey: order.idempotencyKey,
    draftId: order.draftId || null,
    customerId: order.customerId || null,
    customerName: order.customerName || '',
    date: order.useServerTime === true ? null : (order.date || null),
    notes: order.notes || '',
    pricelistId: order.pricelistId || null,
    priceListOverride: order.priceListOverride === true,
    manualPriceConfirmed: order.manualPriceConfirmed === true,
    discountType: order.discountType || 'amount',
    discountValue: Number(order.discountValue || 0),
    otherFeeType: order.otherFeeType || 'amount',
    otherFeeValue: Number(order.otherFeeValue || 0),
    shippingFeeValue: Number(order.shippingFeeValue || order.shippingFeeAmount || 0),
    shippingFeeAmount: Number(order.shippingFeeAmount || order.shippingFeeValue || 0),
    totalMarket: Number(order.totalMarket || 0),
    totalDiscount: Number(order.totalDiscount || 0),
    subtotal: Number(order.subtotal || 0),
    discountAmount: Number(order.discountAmount || 0),
    otherFeeAmount: Number(order.otherFeeAmount || 0),
    totalPayable: Number(order.totalPayable || 0),
    amountDue: Number(order.amountDue || 0),
    paidAmount: 0,
    items: (order.items || []).map(item => ({
      variantId: item.variantId || item.productId,
      quantity: Number(item.quantity),
      discountType: item.discountType || 'percent',
      discountValue: Number(item.discountValue ?? item.discountPercent ?? 0),
      discountPercent: Number(item.discountPercent || 0),
      price: Number(item.price ?? item.unitPrice ?? 0),
      unitPrice: Number(item.unitPrice ?? item.price ?? 0),
      listPrice: Number(item.listPrice ?? item.price ?? 0),
      finalUnitPrice: Number(item.finalUnitPrice ?? item.price ?? 0),
      priceListId: order.manualPriceConfirmed === true && order.pricelistId === 'retail'
        ? null
        : (item.priceListId || order.pricelistId || null),
      productId: item.productId || item.variantId,
      colorCode: item.colorCode || '',
      ...(item.southBase ? { southBase: item.southBase } : {}),
      ...(item.tintWarehouse ? { tintWarehouse: item.tintWarehouse } : {}),
      colorPercent: Number(item.colorPercent || 0),
      notes: item.notes || ''
    }))
  };
}

async function recoverCommittedOrderAfterConfirmError(order) {
  if (!order?.id || !supabaseClient) return null;
  try {
    const orderResult = await supabaseClient
      .from(tableOrdersName)
      .select('*')
      .eq('id', order.id)
      .eq('idempotency_key', order.idempotencyKey)
      .limit(1);
    if (orderResult.error) return null;
    const row = orderResult.data?.[0];
    if (!row || String(row.status || 'settled').toLowerCase() !== 'settled') return null;

    let customerState = null;
    if (row.customer_id) {
      const customerResult = await supabaseClient
        .from(tableCustomersName)
        .select('debt,total_transaction,net_revenue,last_order_at')
        .eq('id', row.customer_id)
        .limit(1);
      if (!customerResult.error && customerResult.data?.[0]) {
        customerState = customerResult.data[0];
      }
    }

    return {
      success: true,
      order: mapOrderRowForState(row, false),
      already_finalized: true,
      recovered_after_error: true,
      new_debt: customerState?.debt,
      customer_state: customerState
    };
  } catch (recoveryError) {
    console.warn('Could not reconcile an uncertain order confirmation:', recoveryError);
    return null;
  }
}

export async function dbConfirmOrder(order) {
  if (order.useServerTime && (!isCloudActive || !supabaseClient)) {
    throw new Error('Cần kết nối Cloud để lấy đúng thời gian lên đơn.');
  }
  const printOnlyList = findPrintOnlyOrderPriceList(order);
  if (printOnlyList) {
    showToast('Bảng giá này chưa được Kế toán cho phép lưu; không thể chốt đơn hoặc ghi công nợ.', 'warning');
    return false;
  }
  if (state.currentUser?.role === 'sale') {
    const orderCustomer = (state.customers || []).find(customer => customer.id === order.customerId) || null;
    const authorizedPriceLists = [...(state.allPricelists || []), ...(state.pricelists || [])];
    const usedPriceListIds = new Set([
      order.pricelistId,
      ...(order.items || []).map(item => item.priceListId)
    ].filter(id => id && id !== 'retail'));
    const forbiddenId = [...usedPriceListIds].find(id => {
      const priceList = authorizedPriceLists.find(item => item.id === id);
      return !priceList || !canUserUsePriceListForCustomer(state.currentUser, priceList, orderCustomer);
    });
    if (forbiddenId) {
      const error = new Error(`403: Price list ${forbiddenId} is not available for sales`);
      error.status = 403;
      console.error(error);
      showToast('403: Báº£ng giÃ¡ khÃ´ng Ä‘Æ°á»£c cáº¥p quyá»n cho kinh doanh.', 'danger');
      return false;
    }
  }
  if (isCloudActive && supabaseClient) {
    try {
      // The browser sends only business inputs. The database derives actors,
      // authorized prices, immutable snapshots and every persisted total.
      const command = {
        // Compatibility previews keep the current site usable while staging is
        // migrated. Migration 0006 deliberately ignores these monetary fields.
        id: order.id,
        idempotencyKey: order.idempotencyKey,
        draftId: order.draftId || null,
        customerId: order.customerId || null,
        customerName: order.customerName || '',
        date: order.useServerTime === true ? null : (order.date || null),
        notes: order.notes || '',
        pricelistId: order.pricelistId || null,
        priceListOverride: order.priceListOverride === true,
        manualPriceConfirmed: order.manualPriceConfirmed === true,
        discountType: order.discountType || 'amount',
        discountValue: Number(order.discountValue || 0),
        otherFeeType: order.otherFeeType || 'amount',
        otherFeeValue: Number(order.otherFeeValue || 0),
        shippingFeeValue: Number(order.shippingFeeValue || order.shippingFeeAmount || 0),
        shippingFeeAmount: Number(order.shippingFeeAmount || order.shippingFeeValue || 0),
        totalMarket: Number(order.totalMarket || 0),
        totalDiscount: Number(order.totalDiscount || 0),
        subtotal: Number(order.subtotal || 0),
        discountAmount: Number(order.discountAmount || 0),
        otherFeeAmount: Number(order.otherFeeAmount || 0),
        totalPayable: Number(order.totalPayable || 0),
        amountDue: Number(order.amountDue || 0),
        paidAmount: 0,
        items: (order.items || []).map(item => ({
          variantId: item.variantId || item.productId,
          quantity: Number(item.quantity),
          discountType: item.discountType || 'percent',
          discountValue: Number(item.discountValue ?? item.discountPercent ?? 0),
          discountPercent: Number(item.discountPercent || 0),
          price: Number(item.price ?? item.unitPrice ?? 0),
          unitPrice: Number(item.unitPrice ?? item.price ?? 0),
          listPrice: Number(item.listPrice ?? item.price ?? 0),
          finalUnitPrice: Number(item.finalUnitPrice ?? item.price ?? 0),
          priceListId: order.manualPriceConfirmed === true && order.pricelistId === 'retail'
            ? null
            : (item.priceListId || order.pricelistId || null),
          productId: item.productId || item.variantId,
          colorCode: item.colorCode || '',
          ...(item.southBase ? { southBase: item.southBase } : {}),
          ...(item.tintWarehouse ? { tintWarehouse: item.tintWarehouse } : {}),
          colorPercent: Number(item.colorPercent || 0),
          notes: item.notes || ''
        }))
      };
      const { data, error } = await supabaseClient.rpc('rpc_confirm_order', { p_order: command });
      if (error) throw error;
      if (data && data.success === false) {
        throw new Error(data.message || 'Transaction chốt đơn không thành công');
      }
      return data || { success: true };
    } catch (err) {
      console.error('RPC confirm order error:', err);
      if (/^Nhãn đơn hàng\./.test(err?.message)) throw err;
      // The transaction may have committed even if the HTTP response was
      // interrupted. Verify by the immutable order id before reporting an
      // error or allowing a second finalization attempt.
      const recovered = await recoverCommittedOrderAfterConfirmError(order);
      if (recovered) {
        console.warn(`Order ${order.id} was committed and recovered after an uncertain RPC response.`);
        return recovered;
      }
      const message = String(err.message || 'Transaction thất bại');
      if (/^Kho Miền Nam\b/i.test(message)) throw new Error(message);
      if (/Order date cannot be in the future/i.test(message)) {
        throw new Error('Không thể chốt đơn: Ngày lên đơn không được lớn hơn ngày hiện tại.');
      }
      if (/Customer debt chain mismatch/i.test(message)) {
        throw new Error('Không thể chốt đơn: Công nợ khách đang lệch với lịch sử giao dịch. Hãy đối soát/điều chỉnh công nợ trước khi chốt đơn.');
      }
      const missingPrice = message.match(/SKU\s+([^\s]+)\s+has no effective database price/i);
      if (missingPrice) {
        const product = (state.products || []).find(item => String(item.id) === missingPrice[1]);
        const skuLabel = product?.code || missingPrice[1];
        throw new Error(`Không thể chốt đơn: SKU ${skuLabel} chưa có giá trong bảng giá đang áp dụng.`);
      }
      throw new Error('Không thể chốt đơn: ' + message);
    }
  }
  return true;
}

export async function dbAmendOrder(originalOrderId, order, reason) {
  const printOnlyList = findPrintOnlyOrderPriceList(order);
  if (printOnlyList) {
    throw new Error('Bảng giá này chưa được Kế toán cho phép lưu; không thể cập nhật hóa đơn.');
  }
  if (!['admin', 'accounting'].includes(state.currentUser?.role)) {
    throw new Error('Chỉ Admin hoặc Kế toán được sửa đơn đã chốt.');
  }
  if (!isCloudActive || !supabaseClient) {
    throw new Error('Sửa đơn đã chốt cần kết nối Cloud để bảo đảm transaction.');
  }
  try {
    const { data, error } = await supabaseClient.rpc('rpc_amend_order', {
      p_order_id: originalOrderId,
      p_order: buildOrderCommand(order),
      p_reason: String(reason || '').trim()
    });
    if (error) throw error;
    if (data && data.success === false) {
      throw new Error(data.message || 'Transaction sửa đơn đã chốt không thành công');
    }
    return data || { success: true };
  } catch (err) {
    console.error('RPC amend order error:', err);
    const message = String(err?.message || 'Transaction thất bại');
    if (/^Kho Miền Nam\b/i.test(message)) throw new Error(message);
    const missingRpc = err?.code === 'PGRST202' || message.includes('rpc_amend_order');
    if (/Customer debt chain mismatch|Customer debt ledger row .* internally inconsistent/i.test(message)) {
      throw new Error('Không thể sửa đơn đã chốt: Công nợ khách đang lệch với lịch sử giao dịch. Hãy đối soát/điều chỉnh công nợ trước khi thử lại.');
    }
    throw new Error(missingRpc
      ? 'Chưa có chức năng sửa đơn tại chỗ trên Supabase. Hãy chạy migration 0057 rồi thử lại.'
      : 'Không thể sửa đơn đã chốt: ' + message);
  }
}

export async function dbUpdateOrderNotes(orderId, notes, isDraft = false) {
  if (!['admin', 'accounting'].includes(state.currentUser?.role)) {
    showToast('Chỉ Admin hoặc Kế toán được sửa ghi chú của đơn đã lưu.', 'danger');
    return false;
  }
  if (!isCloudActive || !supabaseClient) {
    showToast('Sửa ghi chú đơn cần kết nối Cloud để lưu nhật ký thay đổi.', 'danger');
    return false;
  }

  try {
    const rpcName = isDraft ? 'rpc_update_draft_order_notes' : 'rpc_update_order_notes';
    const parameters = isDraft
      ? { p_draft_id: String(orderId || ''), p_notes: String(notes || '') }
      : { p_order_id: String(orderId || ''), p_notes: String(notes || '') };
    const { data, error } = await supabaseClient.rpc(rpcName, parameters);
    if (error) throw error;
    return data || { success: true, order_id: orderId, notes: String(notes || '') };
  } catch (err) {
    console.error('RPC update order notes error:', err);
    const missingRpc = err?.code === 'PGRST202' || String(err?.message || '').includes(isDraft ? 'rpc_update_draft_order_notes' : 'rpc_update_order_notes');
    showToast(missingRpc
      ? `Chưa có chức năng sửa ghi chú ${isDraft ? 'đơn nháp' : 'đơn đã chốt'} trên Supabase. Hãy chạy migration ${isDraft ? '0037' : '0029'}.`
      : 'Không thể cập nhật ghi chú đơn: ' + (err.message || 'Lỗi hệ thống'), 'danger');
    return false;
  }
}

export async function dbRecordCustomerPayment(customerId, amount, notes, paymentMethod = 'cash', idempotencyKey = '', category = '', transactionDate = '') {
  if (isCloudActive && supabaseClient) {
    try {
      const cleanNotes = notes ? String(notes).trim() : '';
      const attempt = await supabaseClient.rpc('rpc_record_customer_receipt', {
        p_customer_id: customerId,
        p_amount: amount,
        p_notes: cleanNotes,
        p_payment_method: paymentMethod || 'cash',
        p_idempotency_key: idempotencyKey || globalThis.crypto.randomUUID(),
        p_category: category || 'Thu tiền khách hàng',
        p_transaction_date: transactionDate || new Date().toISOString()
      });
      if (attempt.error) {
        const migrationMissing = attempt.error.code === 'PGRST202'
          || String(attempt.error.message || '').includes('p_transaction_date')
          || String(attempt.error.message || '').includes('schema cache');
        if (migrationMissing) {
          throw new Error('Cloud chưa hỗ trợ ngày giờ phiếu thu đã chọn. Hãy chạy migration 0068 rồi lưu lại; phiếu chưa được tạo.');
        }
        throw attempt.error;
      }
      const data = attempt.data;
      return data || { success: true };
    } catch (err) {
      console.error('RPC customer receipt error:', err);
      const missingRpc = err?.code === 'PGRST202' || String(err?.message || '').includes('rpc_record_customer_receipt');
      showToast(missingRpc
        ? 'Cloud chưa hỗ trợ ngày giờ phiếu thu đã chọn. Hãy chạy migration 0068.'
        : 'Lỗi ghi nhận thu tiền: ' + err.message, 'danger');
      return false;
    }
  }
  showToast('Thu tiền khách hàng cần kết nối Cloud để bảo đảm transaction và ledger.', 'danger');
  return false;
}

export async function dbCancelCustomerPayment(cashbookId, _createdBy) {
  return dbCancelCashbookEntry(cashbookId, 'Hủy phiếu thu công nợ');
}

export async function dbReconcileSupplierCashbookPayment(cashbookId, supplierId) {
  if (!isCloudActive || !supabaseClient) return false;
  try {
    const { data, error } = await supabaseClient.rpc('rpc_reconcile_supplier_cashbook_payment', {
      p_cashbook_id: String(cashbookId || ''), p_supplier_id: String(supplierId || '')
    });
    if (error) throw error;
    if (!data?.success || !data?.supplier || !data?.transaction?.purchasePaymentId) throw new Error('Chưa xác nhận được kết quả ghi công nợ.');
    applyCanonicalSupplier(data.supplier);
    upsertCashbookTransactionSnapshot(data.transaction);
    return data;
  } catch (error) {
    showToast(['PGRST202', '42883'].includes(error.code)
      ? 'Cloud cần chạy migration 0137 để đối soát phiếu chi nhà cung cấp.'
      : `Không thể ghi công nợ: ${error.message || 'Lỗi hệ thống'}`, 'danger');
    return false;
  }
}

export async function dbReconcileLegacyCustomerReceipt(cashbookId, customerId) {
  if (!isCloudActive || !supabaseClient) {
    showToast('Đối soát phiếu thu cũ cần kết nối Cloud.', 'danger');
    return false;
  }
  if (!['admin', 'accounting'].includes(state.currentUser?.role)) {
    showToast('Chỉ Admin hoặc Kế toán được đối soát phiếu thu cũ.', 'danger');
    return false;
  }
  try {
    const { data, error } = await supabaseClient.rpc('rpc_reconcile_legacy_customer_receipt', {
      p_cashbook_id: String(cashbookId || ''),
      p_customer_id: String(customerId || '')
    });
    if (error) throw error;
    return data || { success: true };
  } catch (error) {
    console.error('RPC reconcile legacy customer receipt error:', error);
    const missingRpc = error?.code === 'PGRST202'
      || String(error?.message || '').includes('rpc_reconcile_legacy_customer_receipt');
    showToast(missingRpc
      ? 'Máy chủ chưa có chức năng đối soát phiếu thu cũ. Hãy chạy migration 0032.'
      : `Không thể đối soát phiếu thu: ${error.message || 'Lỗi hệ thống'}`, 'danger');
    return false;
  }
}

function getFinancialCancellationMessage(error, subject) {
  const message = String(error?.message || '').toLowerCase();
  if (message.includes('không đủ quyền') || error?.code === '42501') {
    return `Bạn không có quyền ${subject}.`;
  }
  if (message.includes('thiếu') && message.includes('liên kết')) {
    return `Dữ liệu cũ thiếu liên kết cần thiết, chưa thể ${subject} an toàn.`;
  }
  if (message.includes('đã hủy') || message.includes('already')) {
    return `Giao dịch này đã được hủy trước đó.`;
  }
  if (message.includes('failed to fetch') || message.includes('network')) {
    return `Không thể kết nối Cloud. Dữ liệu chưa thay đổi.`;
  }
  return `Không thể ${subject}. Dữ liệu chưa thay đổi; vui lòng thử lại.`;
}

export async function dbCancelCashbookEntry(cashbookId, reason = '') {
  if (isCloudActive && supabaseClient) {
    try {
      const { data, error } = await supabaseClient.rpc('rpc_cancel_cashbook_entry', {
        p_cashbook_id: cashbookId,
        p_reason: reason || 'Hủy phiếu sổ quỹ'
      });
      if (error) throw error;
      return data || { success: true };
    } catch (err) {
      const missingCompatibilityRpc = err?.code === 'PGRST202'
        || (String(err?.message || '').includes('rpc_cancel_cashbook_entry')
          && String(err?.message || '').toLowerCase().includes('schema cache'));
      if (missingCompatibilityRpc) {
        // Rolling-upgrade bridge only. Old database signatures remain server-side
        // authorities; the browser still does not infer a financial operation type.
        const legacyGeneric = await supabaseClient.rpc('rpc_cancel_cashbook_transaction', {
          p_cashbook_id: cashbookId,
          p_reason: reason || 'Hủy phiếu sổ quỹ'
        });
        if (!legacyGeneric.error) return legacyGeneric.data || { success: true };
        const legacyCustomer = await supabaseClient.rpc('rpc_cancel_customer_payment', {
          p_cashbook_id: cashbookId
        });
        if (!legacyCustomer.error) return legacyCustomer.data || { success: true };
        console.error('Legacy cashbook cancellation unavailable before migration 0013:', legacyGeneric.error);
        showToast('Cơ sở dữ liệu chưa được cập nhật để hủy phiếu cũ. Dữ liệu chưa thay đổi.', 'danger');
        return false;
      }
      console.error('RPC cancel cashbook error:', err);
      showToast(getFinancialCancellationMessage(err, 'hủy phiếu sổ quỹ'), 'danger');
      return false;
    }
  }
  showToast('Không thể kết nối Cloud. Dữ liệu chưa thay đổi.', 'danger');
  return false;
}

// Kept for older callers; classification now belongs to the database RPC.
export async function dbCancelCashbookTransaction(cashbookId, reason = '') {
  return dbCancelCashbookEntry(cashbookId, reason);
}

export async function dbSetCashbookStarred(cashbookId, starred) {
  if (isCloudActive && supabaseClient) {
    try {
      const { data, error } = await supabaseClient.rpc('rpc_set_cashbook_starred', {
        p_cashbook_id: cashbookId,
        p_starred: Boolean(starred)
      });
      if (error) throw error;
      return data || { success: true };
    } catch (err) {
      console.error('RPC cashbook starred error:', err);
      return false;
    }
  }
  return false;
}

export async function dbUpdateManualCashbookTransaction(cashbookId, input) {
  if (!isCloudActive || !supabaseClient) {
    showToast('Sổ quỹ chỉ được sửa khi đã kết nối và xác thực với Cloud.', 'danger');
    return false;
  }
  if (!['admin', 'accounting'].includes(state.currentUser?.role)) {
    showToast('Chỉ Admin hoặc Kế toán được sửa phiếu Sổ quỹ.', 'danger');
    return false;
  }
  try {
    const { data, error } = await supabaseClient.rpc('rpc_update_manual_cashbook_transaction', {
      p_cashbook_id: cashbookId,
      p_input: {
        transactionDate: input.transactionDate,
        category: input.category || '',
        partner: input.partner || '',
        value: Number(input.value || 0),
        method: input.method || 'cash',
        accounting: input.accounting !== false,
        note: input.note || ''
      }
    });
    if (error) throw error;
    return data || { success: true };
  } catch (err) {
    console.error('RPC update manual cashbook error:', err);
    showToast(err.message || 'Không thể sửa phiếu Sổ quỹ. Dữ liệu chưa thay đổi.', 'danger');
    return false;
  }
}

export async function dbAmendCashbookTransaction(cashbookId, input, { silent = false } = {}) {
  if (!isCloudActive || !supabaseClient) {
    if (!silent) showToast('Sổ quỹ chỉ được sửa khi đã kết nối và xác thực với Cloud.', 'danger');
    return false;
  }
  if (!['admin', 'accounting'].includes(String(state.currentUser?.role || '').toLowerCase())) {
    if (!silent) showToast('Chỉ Admin hoặc Kế toán được sửa phiếu thu/chi.', 'danger');
    return false;
  }
  try {
    const { data, error } = await supabaseClient.rpc('rpc_amend_cashbook_transaction', {
      p_cashbook_id: cashbookId,
      p_input: {
        transactionDate: input.transactionDate,
        category: input.category || '',
        partner: input.partner || '',
        counterpartyType: input.counterpartyType || 'other',
        counterpartyId: input.counterpartyId || '',
        collectorId: input.collectorId || '',
        collectorName: input.collectorName || '',
        value: Number(input.value || 0),
        method: input.method || 'cash',
        accounting: input.accounting !== false,
        note: input.note || '',
        reason: input.reason || 'Sửa phiếu thu/chi'
      }
    });
    if (error) throw error;
    return data || { success: true };
  } catch (err) {
    console.error('RPC amend cashbook error:', err);
    if (!silent) showToast(err.message || 'Không thể sửa phiếu thu/chi. Dữ liệu chưa thay đổi.', 'danger');
    return false;
  }
}

export async function dbCancelOrder(orderId, reason) {
  if (isCloudActive && supabaseClient) {
    try {
      const { data, error } = await supabaseClient.rpc('rpc_cancel_order', {
        p_order_id: orderId,
        p_reason: reason || ''
      });
      if (error) throw error;
      return data || { success: true };
    } catch (err) {
      console.error('RPC cancel order error:', err);
      showToast(getFinancialCancellationMessage(err, 'hủy đơn'), 'danger');
      return false;
    }
  }
  return false;
}

function linkedReturnSession() {
  if (!isCloudActive || !supabaseClient) throw new Error('Cần kết nối máy chủ để trả hàng theo đơn.');
  const client = supabaseClient;
  const user = state.currentUser;
  const epoch = state.retentionEpoch;
  const role = user?.role;
  if (!['admin', 'accounting'].includes(role)) throw new Error('Chỉ quản trị viên và kế toán được xử lý trả hàng.');
  return () => {
    if (!isCloudActive || client !== supabaseClient || user !== state.currentUser || role !== user.role || epoch !== state.retentionEpoch) {
      throw new Error('Phiên làm việc đã thay đổi. Vui lòng mở lại đơn và kiểm tra lịch sử trả hàng.');
    }
  };
}

function linkedReturnError(error, reading) {
  const { code, message = '' } = error || {};
  // A lost response may follow a committed return. Only a confirmed rejection
  // lets the form discard the original idempotency key when the user retries.
  const rejected = /^(?:22|23|40|42|P0)[A-Z0-9]{3}$/.test(code || '') || code === 'PGRST202' || error?.success === false;
  let detail;
  if (/^(Trả hàng|Kho Miền Nam)\. /.test(message)) detail = message;
  else if (code === '42501') detail = 'Chỉ quản trị viên và kế toán được xử lý trả hàng.';
  else if (code === 'PGRST202' || code === '42883') detail = 'Máy chủ chưa cập nhật chức năng trả hàng theo đơn. Vui lòng liên hệ quản trị viên.';
  else if (code === 'P0002' || /RETENTION_EPOCH_CHANGED/i.test(message)) detail = 'Không còn tìm thấy đơn hoặc phiếu trả. Vui lòng tải lại lịch sử đơn.';
  else if (/returned quantity exceeds/i.test(message)) detail = 'Số lượng trả vượt quá số lượng còn lại. Hãy mở lại đơn để kiểm tra.';
  else if (/deduction percentage/i.test(message)) detail = 'Khấu trừ phải từ 0 đến 100%.';
  else if (/reason of at least 3/i.test(message)) detail = 'Vui lòng nhập lý do ít nhất 3 ký tự.';
  else if (/appear only once|returned order item|positive quantity/i.test(message)) detail = 'Chọn ít nhất một dòng hàng, nhập số lượng dương và không chọn trùng dòng.';
  else if (/idempotency key/i.test(message)) detail = 'Mã yêu cầu không hợp lệ hoặc đã được sử dụng. Hãy kiểm tra các phiếu đã lập và mở lại đơn.';
  else if (/only settled|only a completed/i.test(message)) detail = 'Trạng thái đơn hoặc phiếu trả đã thay đổi. Vui lòng mở lại đơn.';
  else if (/guest order/i.test(message)) detail = 'Đơn phải có khách hàng để giảm công nợ.';
  else if (/legacy return|inconsistent|return debt ledger|return value exceeds/i.test(message)) detail = 'Phiếu trả cũ hoặc công nợ không khớp với đơn. Vui lòng đối soát trước khi tiếp tục.';
  else if (reading) detail = 'Không tải được chi tiết trả hàng. Vui lòng kiểm tra kết nối và mở lại đơn.';
  else if (rejected) detail = 'Máy chủ từ chối thao tác trả hàng. Vui lòng tải lại đơn và kiểm tra các phiếu đã lập.';
  else detail = 'Chưa xác nhận được kết quả. Vui lòng kiểm tra lịch sử trả hàng trước khi thử lại.';
  return Object.assign(new Error(detail), { rejected });
}

async function linkedReturnRpc(name, args) {
  const checkSession = linkedReturnSession();
  const reading = name === 'rpc_linked_return_context';
  let result;
  try {
    result = await supabaseClient.rpc(name, args);
  } catch (error) {
    throw linkedReturnError(error, reading);
  }
  checkSession();
  if (result?.error || !result?.data || result.data.success === false) {
    throw linkedReturnError(result?.error || result?.data, reading);
  }
  return result.data;
}

export async function dbGetLinkedReturnContext(orderId) {
  const data = await linkedReturnRpc('rpc_linked_return_context', { p_order_id: orderId });
  if (data.id !== orderId || !data.revision || !Array.isArray(data.items) || !Array.isArray(data.returns)
      || data.returns.some(row => !row?.id || (row.saleId || row.orderId) !== orderId)) {
    throw new Error('Chi tiết trả hàng không khớp với đơn. Vui lòng tải lại lịch sử đơn.');
  }
  return data;
}

export async function dbSubmitLinkedReturn({ orderId, revision, expectedTotal, idempotencyKey, reason, items }) {
  const data = await linkedReturnRpc('rpc_submit_linked_return', {
    p_input: {
      orderId, revision, expectedTotal, idempotencyKey, reason: String(reason || '').trim(), paymentMethod: 'cash',
      items: items.map(({ saleItemId, quantity, deductionPercent }) => ({
        saleItemId, quantity: Number(quantity), deductionPercent: Number(deductionPercent ?? 0)
      }))
    }
  });
  if (data.success !== true || !data.return_id || data.order_id !== orderId || data.status !== 'completed') {
    throw linkedReturnError(null, false);
  }
  return data;
}

export async function dbVoidLinkedReturn(returnId, reason) {
  const data = await linkedReturnRpc('rpc_cancel_sales_return', { p_return_id: returnId, p_reason: String(reason || '').trim() });
  if (data.success !== true || data.return_id !== returnId || data.status !== 'cancelled') throw linkedReturnError(null, false);
  return data;
}

// Keep a refresh failure separate from the committed write. Replace just this
// order's returns (including voids), preserving independent and other returns.
export async function dbRefreshLinkedReturnState(orderId, customerId) {
  const checkSession = linkedReturnSession();
  if (customerId && Array.isArray(state.customers) && !state.customers.some(customer => customer.id === customerId)) {
    await dbFetchCustomerById(customerId);
    checkSession();
  }
  const [order, context, customer] = await Promise.all([
    dbRefreshOrderById(orderId), dbGetLinkedReturnContext(orderId),
    customerId ? dbRefreshCustomerFinancialState(customerId, { includeHistory: true }) : null
  ]);
  checkSession();
  if (order?.id !== orderId || context.customerId !== order.customerId || context.status !== order.status
      || Number(context.returnedAmount) !== order.returnedAmount) {
    throw new Error('Đơn hàng đã thay đổi hoặc chưa tải được. Vui lòng tải lại lịch sử đơn.');
  }
  const returns = context.returns.map(row => {
    const creator = (state.users || []).find(user =>
      String(user.authUserId || user.auth_user_id || user.id) === String(row.createdBy));
    return {
      ...row, sourceKind: 'order', saleId: orderId, orderId,
      customerName: context.customerName || order.customerName || '',
      creatorName: creator?.displayName || row.createdBy || '',
      returnDate: row.returnDate || row.createdAt
    };
  });
  state.salesReturns = (state.salesReturns || [])
    .filter(row => (row.saleId || row.orderId || row.sale_id || row.order_id) !== orderId)
    .concat(returns).sort((a, b) => new Date(b.returnDate) - new Date(a.returnDate));
  saveSalesReturns(state.salesReturns);
  if (customerId !== context.customerId || (customerId && customer?.id !== customerId)) {
    throw new Error('Chưa cập nhật được công nợ. Vui lòng tải lại lịch sử khách hàng.');
  }
  return { order, returns, customer };
}

export async function dbRecordSalesReturn(ret, items) {
  if (isCloudActive && supabaseClient) {
    try {
      const { data, error } = await supabaseClient.rpc('rpc_record_sales_return_credit', {
        p_input: {
          orderId: ret.saleId || ret.orderId,
          reason: ret.reason || '',
          paymentMethod: ret.paymentMethod || 'cash',
          idempotencyKey: ret.idempotencyKey,
          items: (items || []).map(item => ({
            saleItemId: item.saleItemId,
            quantity: Number(item.quantity || 0),
            deductionPercent: Number(item.deductionPercent || 0)
          }))
        }
      });
      if (error) throw error;
      if (data && data.success === false) throw new Error(data.message || 'Không thể ghi nhận phiếu trả hàng');
      return data || { success: true };
    } catch (err) {
      console.warn('RPC sales return error:', err);
      if (['PGRST202', '42883'].includes(err.code)) {
        showToast('Cloud cần chạy migration 0103 để giữ tiền trả hàng cấn trừ công nợ.', 'danger');
        return false;
      }
      showToast('Không thể ghi nhận phiếu trả hàng. Dữ liệu chưa thay đổi để tránh lệch công nợ.', 'danger');
      return false;
    }
  }
  showToast('Trả hàng cần kết nối Cloud để bảo đảm transaction và giao dịch đảo.', 'danger');
  return false;
}

export async function dbCancelSalesReturn(returnId, reason) {
  if (isCloudActive && supabaseClient) {
    try {
      const { data, error } = await supabaseClient.rpc('rpc_cancel_sales_return', {
        p_return_id: returnId,
        p_reason: reason || '',
      });
      if (error) throw error;
      if (data && data.success === false) throw new Error(data.message || 'Không thể hủy phiếu trả hàng');
      return data || { success: true };
    } catch (err) {
      console.warn('RPC cancel sales return error:', err);
      showToast('Không thể hủy phiếu trả hàng. Dữ liệu chưa thay đổi để tránh lệch công nợ.', 'danger');
      return false;
    }
  }
  showToast('Hủy trả hàng cần kết nối Cloud để bảo đảm giao dịch đảo.', 'danger');
  return false;
}

export async function dbAdjustCustomerDebt(customerId, newDebt, description, _createdBy) {
  if (isCloudActive && supabaseClient) {
    try {
      const { data, error } = await supabaseClient.rpc('rpc_adjust_customer_debt', {
        p_customer_id: customerId,
        p_new_debt: newDebt,
        p_description: description || 'Điều chỉnh công nợ',
      });
      if (error) throw error;
      return data || { success: true };
    } catch (err) {
      console.error('RPC adjust customer debt error:', err);
      return false;
    }
  }
  showToast('Điều chỉnh công nợ cần kết nối Cloud.', 'danger');
  return false;
}

// --- BỘ LỌC VÀ PHÂN TRANG HIỆU NĂNG CAO (SERVER-SIDE PAGINATION & LAZY LOADING) ---

// Fetch a fresh, statement-derived balance even when reprinting the same order.
// Older deployments returned the at-issue snapshot under the same RPC name.
export async function dbFetchOrderDebtSnapshot(orderId, customerId) {
  const client = supabaseClient;
  const user = state.currentUser;
  const epoch = state.retentionEpoch;
  if (!isCloudActive || !client || !user || !orderId || !customerId) return null;
  const scope = invoiceSearchActorScope();
  try {
    const { data, error } = await client.rpc('rpc_get_order_debt_snapshot', {
      p_order_id: orderId, p_customer_id: customerId
    });
    if (error) throw error;
    if (!isCloudActive || client !== supabaseClient || user !== state.currentUser
        || scope !== invoiceSearchActorScope() || epoch !== state.retentionEpoch
        || data?.basis !== 'statement_v2' || data.orderId !== orderId || data.customerId !== customerId
        || !data.ledgerId || !Number.isFinite(Date.parse(data.postedAt))
        || ![data.debtBefore, data.debtAfter, data.currentDebt, data.amount, data.paid].every(Number.isSafeInteger)
        || data.paid < 0 || data.amount < data.paid
        || data.debtBefore + (data.amount - data.paid) !== data.debtAfter) return null;
    return data;
  } catch (error) {
    console.warn('Could not verify invoice debt:', error);
    return null;
  }
}

// Phase 5 summaries and payroll are authoritative database calculations.
export async function dbFetchPhase5Dashboard(filters = {}) {
  if (!isCloudActive || !supabaseClient) throw new Error('Cần kết nối Cloud để tải báo cáo chính xác.');
  const { data, error } = await supabaseClient.rpc('rpc_get_phase5_dashboard', { p_filters: filters });
  if (error) {
    if(state.currentUser?.role==='accounting' && String(error.message||'').includes('DASHBOARD_ACCESS_DENIED')) {
      state.currentUser.canViewDashboard=false;
      window.dispatchEvent(new Event('dashboard-access-denied'));
    }
    throw error;
  }
  return data;
}

function invoiceSearchActorScope() {
  const user = state.currentUser;
  return user ? [user.authUserId || user.id || '', user.role || '', user.companyId || ''].join('|') : '';
}

function mapInvoiceCustomerRow(row = {}) {
  return {
    id: row.id,
    code: row.code || '',
    name: row.name || '',
    phone: row.phone || '',
    address: row.address || '',
    assignedBrand: row.assigned_brand || 'Tất cả',
    brandDiscounts: parseJsonValue(row.brand_discounts, {}),
    shippingSupport: row.shipping_support === true,
    debt: Number(row.debt || 0),
    pricelistId: row.pricelist_id || row.default_price_list_id || '',
    defaultPriceListId: row.default_price_list_id || row.pricelist_id || '',
    customerGroupId: row.customer_group_id || '',
    managedBy: row.managed_by || '',
    status: row.status || 'active',
    deletedAt: row.deleted_at || null,
    notes: row.notes || ''
  };
}

async function invoiceReadRpc(name, args) {
  if (!isCloudActive || !supabaseClient || !state.currentUser) {
    throw new Error('Cần phiên Cloud hợp lệ để tìm dữ liệu hóa đơn.');
  }
  const client = supabaseClient;
  const actorScope = invoiceSearchActorScope();
  const { data, error } = await client.rpc(name, args);
  if (error) throw error;
  if (client !== supabaseClient || actorScope !== invoiceSearchActorScope()) {
    throw new Error('Phiên truy cập đã thay đổi. Hãy tìm lại dữ liệu.');
  }
  return data;
}

function boundedInvoiceSearchLimit(value, fallback) {
  const limit = Number(value);
  return Number.isInteger(limit) ? Math.min(50, Math.max(1, limit)) : fallback;
}

export async function dbSearchInvoiceCustomers(query, { limit = 30 } = {}) {
  const result = await invoiceReadRpc('rpc_egress_search_customers', {
    p_query: String(query || '').trim(),
    p_limit: boundedInvoiceSearchLimit(limit, 30)
  });
  const rows = (Array.isArray(result?.data) ? result.data : []).map(mapInvoiceCustomerRow);
  return Object.assign(rows, { hasMore: result?.hasMore === true, nextCursor: result?.nextCursor || null });
}

export async function dbSearchInvoiceProducts(query, { limit = 40, cursor = null, brand = null } = {}) {
  const args = {
    p_query: String(query || '').trim(),
    p_limit: boundedInvoiceSearchLimit(limit, 40),
    p_after_code: cursor?.code || null,
    p_after_id: cursor?.id || null
  };
  let result;
  try {
    result = await invoiceReadRpc('rpc_egress_search_invoice_products', {
      ...args,
      p_brand: getBrandById(brand)?.id || String(brand || '').trim() || null
    });
  } catch (error) {
    if (!['PGRST202', '42883'].includes(error?.code)) throw error;
    // Older databases still expose bounded pages. Keep their cursor so the
    // picker can show Load more even if this page contains another brand.
    result = await invoiceReadRpc('rpc_egress_search_products', { ...args, p_saleable_only: true });
  }
  const rows = (Array.isArray(result?.data) ? result.data : []).map(row => normalizeProductRow(row));
  return Object.assign(rows, { hasMore: result?.hasMore === true, nextCursor: result?.nextCursor || null });
}

export async function dbFetchInvoiceProductFamily(productId, { limit = 50 } = {}) {
  const result = await invoiceReadRpc('rpc_egress_product_family', {
    p_product_id: String(productId || ''),
    p_limit: boundedInvoiceSearchLimit(limit, 50)
  });
  return {
    data: (Array.isArray(result?.data) ? result.data : []).map(row => normalizeProductRow(row)),
    hasMore: result?.hasMore === true,
    nextCursor: result?.nextCursor || null
  };
}

export async function dbFetchInvoiceCustomerDetail(customerId) {
  const row = await invoiceReadRpc('rpc_egress_customer_detail', { p_id: String(customerId || '') });
  return row ? mapInvoiceCustomerRow(row) : null;
}

export async function dbFetchInvoiceProductDetail(productId) {
  const row = await invoiceReadRpc('rpc_egress_product_detail', { p_id: String(productId || '') });
  return row ? normalizeProductRow(row) : null;
}

export async function dbFetchActivityLogs(filters = {}) {
  if (!isCloudActive || !supabaseClient) throw new Error('Cần kết nối Cloud để tải lịch sử hoạt động.');
  const { data, error } = await supabaseClient.rpc('rpc_get_activity_logs', { p_filters: filters });
  if (error) throw error;
  return data || { rows: [], total: 0, limit: 20, offset: 0 };
}

export async function dbFetchOrderActivity(orderId, limit = 50) {
  if (!isCloudActive || !supabaseClient) throw new Error('Cần kết nối Cloud để tải lịch sử đơn hàng.');
  const { data, error } = await supabaseClient.rpc('rpc_get_order_activity', {
    p_order_id: orderId,
    p_limit: limit
  });
  if (error) throw error;
  return data || [];
}

export async function dbFetchPhase5Report(input = {}) {
  if (!isCloudActive || !supabaseClient) throw new Error('Cần kết nối Cloud để tải báo cáo chính xác.');
  const { data, error } = await supabaseClient.rpc('rpc_get_phase5_report', { p_input: input });
  if (error) throw error;
  return data;
}

// Employee business metrics are calculated only by the read-only Cloud RPC.
// The browser uses this payload for display/export and never reconstructs money
// figures from cached orders or local storage.
export async function dbFetchEmployeeBusinessReport(input = {}) {
  if (!isCloudActive || !supabaseClient) throw new Error('Cần kết nối Cloud để tải báo cáo nghiệp vụ chính xác.');
  const { data, error } = await supabaseClient.rpc('rpc_get_employee_business_report', { p_input: input });
  if (error) throw error;
  return data;
}

export async function dbFetchPayrollPeriod(period) {
  if (!isCloudActive || !supabaseClient) throw new Error('Cần kết nối Cloud để tính lương.');
  const { data, error } = await supabaseClient.rpc('rpc_get_payroll_period', { p_period: period });
  if (error) throw error;
  return data;
}

export async function dbSavePayrollAdjustment(input) {
  if (!isCloudActive || !supabaseClient) throw new Error('Cần kết nối Cloud để lưu điều chỉnh lương.');
  const { data, error } = await supabaseClient.rpc('rpc_save_payroll_adjustment', { p_input: input });
  if (error) throw error;
  return data;
}

export async function dbSetPayrollPeriodLock(period, lock, reason = null) {
  if (!isCloudActive || !supabaseClient) throw new Error('Cần kết nối Cloud để khóa kỳ lương.');
  const { data, error } = await supabaseClient.rpc('rpc_set_payroll_period_lock', {
    p_period: period,
    p_lock: Boolean(lock),
    p_reason: reason
  });
  if (error) throw error;
  return data;
}

export async function dbFetchCustomersPaginated(search = '', managedBy = null, limit = 50, offset = 0) {
  if (isCloudActive && supabaseClient) {
    try {
      const { data, error } = await supabaseClient.rpc('rpc_get_customers_paginated', {
        p_search: search,
        p_managed_by: managedBy,
        p_limit: limit,
        p_offset: offset
      });
      if (error) throw error;
      return data;
    } catch (err) {
      console.warn('Lỗi tải dữ liệu khách hàng phân trang:', err);
      return { total: 0, data: [] };
    }
  }
  return { total: (state.customers || []).length, data: (state.customers || []).slice(offset, offset + limit) };
}

export async function dbFetchOrdersPaginated(search = '', status = null, customerId = null, limit = 50, offset = 0) {
  if (isCloudActive && supabaseClient) {
    try {
      const { data, error } = await supabaseClient.rpc('rpc_get_orders_paginated', {
        p_search: search,
        p_status: status,
        p_customer_id: customerId,
        p_limit: limit,
        p_offset: offset
      });
      if (error) throw error;
      return data;
    } catch (err) {
      console.warn('Lỗi tải dữ liệu đơn hàng phân trang:', err);
      return { total: 0, data: [] };
    }
  }
  return { total: (state.savedOrders || []).length, data: (state.savedOrders || []).slice(offset, offset + limit) };
}

export async function dbFetchCustomerOrderHistory(customerId, startIso, endExclusiveIso, status = 'all') {
  return dbFetchCustomersOrderHistory([customerId], startIso, endExclusiveIso, status);
}

export async function dbFetchCustomerDebtOrderEventSnapshot(ledgerId) {
  if (!isCloudActive || !supabaseClient || !ledgerId) return null;
  const { data, error } = await supabaseClient.rpc('rpc_get_customer_debt_order_event_snapshot', {
    p_ledger_id: String(ledgerId)
  });
  if (error) throw error;
  return data || null;
}

export async function dbFetchCustomersOrderHistory(customerIds, startIso, endExclusiveIso, status = 'all') {
  const idSet = new Set((customerIds || []).map(id => String(id)).filter(Boolean));
  const mapOrderRow = (order) => ({
    id: order.id,
    customerId: order.customer_id || order.customerId || null,
    customerName: order.customer_name || order.customerName || '',
    customerPhone: order.customer_phone || order.customerPhone || '',
    customerAddress: order.customer_address || order.customerAddress || '',
    notes: order.notes || '',
    items: typeof order.items === 'string' ? JSON.parse(order.items || '[]') : (order.items || []),
    date: order.order_date || order.created_at || order.date || order.createdAt,
    pricingVersion: order.pricing_version || order.pricingVersion || '',
    createdAt: order.created_at || order.createdAt || order.date,
    updatedAt: order.updated_at || order.updatedAt || order.created_at || order.date,
    totalMarket: parseFloat(order.total_market ?? order.totalMarket ?? 0),
    totalDiscount: parseFloat(order.total_discount ?? order.totalDiscount ?? 0),
    subtotal: parseFloat(order.subtotal ?? order.total_payable ?? order.totalPayable ?? 0),
    discountValue: parseFloat(order.discount_value ?? order.discountValue ?? 0),
    discountType: order.discount_type || order.discountType || 'amount',
    discountAmount: parseFloat(order.discount_amount ?? order.discountAmount ?? 0),
    otherFeeAmount: parseFloat(order.other_fee_amount ?? order.otherFeeAmount ?? 0),
    shippingFeeValue: parseFloat(order.shipping_fee_value ?? order.shippingFeeValue ?? 0),
    shippingFeeAmount: parseFloat(order.shipping_fee_amount ?? order.shippingFeeAmount ?? 0),
    totalPayable: parseFloat(order.total_payable ?? order.totalPayable ?? 0),
    paidAmount: parseFloat(order.paid_amount ?? order.paidAmount ?? order.other_fee_amount ?? order.otherFeeAmount ?? 0),
    amountDue: parseFloat(order.debt_amount ?? order.amountDue ?? Math.max(
      0,
      parseFloat(order.total_payable ?? order.totalPayable ?? 0) -
      parseFloat(order.paid_amount ?? order.paidAmount ?? 0) +
      parseFloat(order.shipping_fee_amount ?? order.shippingFeeAmount ?? 0)
    )),
    pricelistId: order.pricelist_id || order.pricelistId || 'retail',
    createdBy: order.created_by || order.createdBy || '',
    salespersonId: order.salesperson_id || order.salespersonId || order.created_by || order.createdBy || '',
    customerManagerId: order.customer_manager_id || order.customerManagerId || '',
    status: order.status || 'settled',
    companyId: order.company_id || order.companyId || 'ABS_NORTH'
  });

  if (idSet.size === 0) return [];

  if (isCloudActive && supabaseClient) {
    try {
      const allRows = await fetchCustomerOrderWindow(supabaseClient.rpc.bind(supabaseClient), {
        customerIds: Array.from(idSet), start: startIso, end: endExclusiveIso,
        status: status || 'all', dateField: 'created', limit: 1000, allPages: true
      });
      return allRows.map(mapOrderRow);
    } catch (err) {
      console.warn('Loi tai lich su don hang khach hang tu Supabase:', err.message || err);
      throw new Error('Không tải đủ lịch sử đơn hàng từ Cloud. Vui lòng thử lại. ' + (err.message || ''));
    }
  }

  const startTime = new Date(startIso).getTime();
  const endTime = new Date(endExclusiveIso).getTime();
  return (state.savedOrders || [])
    .filter(o => idSet.has(String(o.customerId || o.customer_id || '')))
    .filter(o => {
      if (!status || status === 'all') return true;
      const orderStatus = String(o.status || 'settled').toLowerCase();
      if (status === 'settled') return ['settled', 'completed', 'complete', 'confirmed'].includes(orderStatus);
      if (status === 'cancelled') return ['cancelled', 'canceled'].includes(orderStatus);
      return orderStatus === String(status).toLowerCase();
    })
    .filter(o => {
      const deleted = o.deletedAt || o.deleted_at || o.isDeleted;
      const st = String(o.status || 'settled').toLowerCase();
      if ((!status || status === 'all') && (deleted || st === 'draft' || st === 'cancelled' || st === 'canceled')) return false;
      const time = new Date(o.date || o.createdAt || o.created_at).getTime();
      return Number.isFinite(time) && time >= startTime && time < endTime;
    })
    .sort((a, b) => new Date(a.date || a.createdAt) - new Date(b.date || b.createdAt))
    .map(mapOrderRow);
}
