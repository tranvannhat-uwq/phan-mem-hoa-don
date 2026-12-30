import { state } from './state.js';
import {canViewDashboard} from './domain/dashboard-access.js';
import { canViewSouth } from './domain/south-access.js';
import {renderSystemStatus} from './components/system-status.js?v=20261230-purchase-group-v1';
import { withAuthTimeout } from './domain/auth-timeout.js';
import { COMPANY_SUPABASE_URL, COMPANY_SUPABASE_KEY, defaultProducts } from './config.js';
import { connectSupabase, disconnectSupabase, retrySupabaseConnection, syncLocalToCloud, isCloudActive, supabaseClient, loadLocalStorageBackup, backfillMultiCompanyAndRevenueData, clearSupabaseAuthStorage, fetchCloudData, getMaintenanceStatus, setMaintenanceMode, resetAuthenticatedBusinessState, getSupabaseEgressSnapshot, resetSupabaseEgressMetrics } from './services/supabase.js?v=20261230-purchase-group-v1';
import { setupBackupRestoreListeners } from './services/backup.js?v=20261230-purchase-group-v1';
import { updateDashboardStats, setupDashboardFilters, setupDashboardQuickActions, invalidateDashboardPayloadCache } from './components/dashboard.js?v=20261230-purchase-group-v1';
import { renderProductsTable, setupExcelImportAndTemplate, setupProductManagement } from './components/products.js?v=20261230-purchase-group-v1';
import { renderCustomersTable, setupCustomerManagement, populateManagedByDropdown } from './components/customers.js?v=20261230-purchase-group-v1';
import { renderInvoiceTable, setupInvoiceCreator, refreshInvoiceServerClock, resetInvoiceBuilder, resetInvoiceCustomer } from './components/invoice.js?v=20261230-purchase-group-v1';
import { renderPricelistsTable, setupPricelistManagement, populatePricelistsDropdowns } from './components/pricelists.js?v=20261230-purchase-group-v1';
import { renderUsersTable, setupUserManagement, handleLogin, handleLogout, showLoginGate, applyUserPermissions, populateCustomerEmployeeFilter, loadAuthenticatedProfile, clearAuthenticatedSessionState, startMaintenanceMonitor, noteMaintenanceStatusCheck } from './components/users.js?v=20261230-purchase-group-v1';
import { setupHistoryPanel, renderHistoryOrders } from './components/history.js?v=20261230-purchase-group-v1';
import { renderBrandsTable, setupBrandsPanel } from './components/brands.js?v=20261230-purchase-group-v1';
import { setupSoQuyPanel, renderSoQuyTable, getCashbookDateWindow } from './components/so_quy.js?v=20261230-purchase-group-v1';
import { renderSuppliersTable, setupSupplierManagement, populateSupplierDatalist } from './components/suppliers.js?v=20261230-purchase-group-v1';
import { renderGoodsPanel, setupGoodsPanel } from './components/goods.js?v=20261230-purchase-group-v1';
import { renderSouthInventory, resetSouthInventory } from './components/south-inventory.js?v=20261230-purchase-group-v1';
import { renderInventoryPanel, resetInventoryPanel } from './components/inventory.js?v=20261230-purchase-group-v1';
import { renderBomPanel, resetBomPanel } from './components/bom.js?v=20261230-purchase-group-v1';
import { setupReportsPanel, renderDebtReport, renderReturnsReport, renderEmployeeBusinessReport, invalidateEmployeeBusinessReportCache } from './components/reports.js?v=20261230-purchase-group-v1';
import { showToast, safeCreateIcons, updateDbStatusUI } from './utils.js';
import { startRealtimeSync, stopRealtimeSync, getRealtimeEventMetricsSnapshot, resetRealtimeEventMetrics } from './services/realtime.js?v=20261230-purchase-group-v1';
import { setupActivityLog, renderActivityLog } from './components/activity-log.js?v=20261230-purchase-group-v1';
import { setupRetentionSettings, renderRetentionSettings } from './components/data-retention.js?v=20261230-purchase-group-v1';
import { renderRetentionReview } from './components/retention-review.js?v=20261230-purchase-group-v1';
import { setupDealerSupport, renderDealerSupportSettings } from './components/dealer-support.js?v=20261230-purchase-group-v1';
import { setupIndependentReturns, renderIndependentReturns } from './components/independent-returns.js?v=20261230-purchase-group-v1';
import { syncRetentionState } from './services/supabase.js?v=20261230-purchase-group-v1';

if (typeof window !== 'undefined') {
  window.billingEgressMetrics = Object.freeze({
    async snapshot() {
      return {
        http: await getSupabaseEgressSnapshot(),
        realtime: getRealtimeEventMetricsSnapshot()
      };
    },
    reset() {
      resetSupabaseEgressMetrics();
      resetRealtimeEventMetrics();
    }
  });
}

const SALES_WORKSPACE_HASH = '#/ban-hang';

function isSalesWorkspaceRoute() {
  return window.location.hash.toLowerCase().startsWith(SALES_WORKSPACE_HASH);
}

const PANEL_CLOUD_DOMAINS = Object.freeze({
  'dashboard-panel': [],
  'products-panel': ['products', 'payrollProductGroups'],
  'customers-panel': ['customers'],
  'invoice-panel': ['pricelists'],
  'pricelists-panel': ['pricelists', 'products', 'customers'],
  'history-panel': ['orders', 'salesReturns', 'products', 'customers'],
  'independent-returns-panel': ['products', 'customers'],
  'so-quy-panel': ['cashbook', 'startingBalances', 'customers'],
  'suppliers-panel': ['suppliers'],
  'goods-panel': ['suppliers', 'purchases', 'products'],
  'inventory-panel': ['products'],
  'materials-panel': [],
  'production-panel': [],
  'south-inventory-panel': [],
  'reports-panel': ['customers'],
  'brands-panel': ['products', 'customers']
});
const CLOUD_DOMAIN_LABELS = Object.freeze({
  products: 'sản phẩm', payrollProductGroups: 'nhóm sản phẩm', orders: 'đơn hàng',
  customers: 'khách hàng', pricelists: 'bảng giá', users: 'nhân viên', brands: 'nhãn hàng',
  cashbook: 'sổ quỹ', startingBalances: 'số dư đầu kỳ', suppliers: 'nhà cung cấp',
  purchases: 'phiếu mua hàng', rawMaterials: 'nguyên liệu', semiFinished: 'bán thành phẩm',
  recipes: 'công thức', productionLogs: 'lịch sử sản xuất', finishedGoodsStock: 'tồn kho thành phẩm',
  salesReturns: 'phiếu trả hàng'
});
let panelCloudSessionId = '';
let panelCloudClient = null;
const loadedPanelDomains = new Set();
const pendingPanelDomainLoads = new Map();

function setupRetentionMonitor() {
  let checking = false;
  let lastVerified = -Infinity;
  window.addEventListener('billing-retention-changed', event => {
    loadedPanelDomains.clear(); pendingPanelDomainLoads.clear();
    invalidateDashboardPayloadCache(); invalidateEmployeeBusinessReportCache();
    if (!event.detail?.initial_sync) window.location.reload();
  });
  const check = async (event) => {
    if (checking || !state.currentUser || !isCloudActive || document.hidden) return;
    // Visibility and focus commonly fire together. Keep periodic checks,
    // reconnects, Cloud reads and all server-side write guards independent.
    if (event?.type === 'focus' && performance.now() - lastVerified < 10000) return;
    checking = true;
    try {
      const result = await syncRetentionState();
      lastVerified = performance.now();
      if (result.changed) window.location.reload();
    } catch (_) { /* Financial RPCs still enforce the server epoch and reject stale writes. */ }
    finally { checking = false; }
  };
  window.addEventListener('focus', check);
  window.addEventListener('online', check);
  document.addEventListener('visibilitychange', check);
  setInterval(check, 60000);
}

function currentPanelCloudSessionId() {
  const user = state.currentUser;
  return user ? [user.authUserId || user.id || '', user.role || '', user.companyId || ''].join('|') : '';
}

function syncPanelCloudSession() {
  const sessionId = currentPanelCloudSessionId();
  if (panelCloudSessionId !== sessionId || panelCloudClient !== supabaseClient) {
    panelCloudSessionId = sessionId;
    panelCloudClient = supabaseClient;
    loadedPanelDomains.clear();
    pendingPanelDomainLoads.clear();
  }
}

function panelNeedsCloudData(panelId) {
  if (!state.currentUser || !isCloudActive) return false;
  syncPanelCloudSession();
  return (PANEL_CLOUD_DOMAINS[panelId] || []).some(domain => {
    const status = state.cloudLoadStatus?.[domain]?.status;
    if (status === 'error') return true;
    return status !== 'ready' && status !== 'loading' && !loadedPanelDomains.has(domain);
  });
}

function panelHasPricingSnapshot(panelId) {
  if (!['invoice-panel', 'pricelists-panel'].includes(panelId)) return false;
  const actorId = String(state.currentUser?.authUserId || state.currentUser?.id || '');
  return Boolean(
    actorId &&
    state.pricingSnapshotActorId === actorId &&
    state.pricingSnapshotRole === String(state.currentUser?.role || '') &&
    state.pricingSnapshotComplete &&
    state.pricingSnapshotSource
  );
}

function renderPanelCloudLoading(panelId) {
  const targets = {
    'products-panel': ['products-table-body', '<tr><td colspan="16" style="text-align:center;padding:3rem;color:var(--text-muted);">Đang tải sản phẩm…</td></tr>'],
    'invoice-panel': ['invoice-items-body', '<tr><td colspan="8" style="text-align:center;padding:3rem;color:var(--text-muted);">Đang tải dữ liệu bảng giá…</td></tr>'],
    'customers-panel': ['customers-table-body', '<tr><td colspan="18" style="text-align:center;padding:3rem;color:var(--text-muted);">Đang tải danh sách khách hàng…</td></tr>'],
    'pricelists-panel': ['pricelists-table-body', '<tr><td colspan="8" style="text-align:center;padding:3rem;color:var(--text-muted);">Đang tải chi tiết bảng giá…</td></tr>'],
    'history-panel': ['history-orders-container', '<div class="empty-state"><div class="empty-state-title">Đang tải lịch sử giao dịch…</div></div>'],
    'so-quy-panel': ['so-quy-table-body', '<tr><td colspan="8" style="text-align:center;padding:3rem;color:var(--text-muted);">Đang tải dữ liệu Sổ quỹ…</td></tr>'],
    'suppliers-panel': ['suppliers-table-body', '<tr><td colspan="7" style="text-align:center;padding:3rem;color:var(--text-muted);">Đang tải nhà cung cấp…</td></tr>']
  };
  const target = targets[panelId];
  if (!target) return;
  const element = document.getElementById(target[0]);
  if (element) element.innerHTML = target[1];
}

export async function ensurePanelCloudData(panelId, { force = false, domains: domainOverride = null, refreshCashbook = false } = {}) {
  if (!state.currentUser || !isCloudActive) return false;
  syncPanelCloudSession();

  const panelDomains = PANEL_CLOUD_DOMAINS[panelId] || [];
  const requestedDomains = Array.isArray(domainOverride)
    ? domainOverride.filter(domain => panelDomains.includes(domain))
    : panelDomains;
  const domains = force
    ? requestedDomains
    : requestedDomains.filter(domain => {
      const status = state.cloudLoadStatus?.[domain]?.status;
      if (domain === 'cashbook' && refreshCashbook && status !== 'loading') return true;
      if (status === 'error') return true;
      return status !== 'ready' && status !== 'loading' && !loadedPanelDomains.has(domain);
    });
  if (domains.length === 0) return false;

  const loadKey = [...domains].sort().join('|');
  if (!force && pendingPanelDomainLoads.has(loadKey)) return pendingPanelDomainLoads.get(loadKey);

  const sessionId = panelCloudSessionId;
  const client = supabaseClient;
  const load = fetchCloudData({
    onlyDomains: domains,
    cashbookRange: domains.includes('cashbook') ? getCashbookDateWindow() : null,
    hydrateCustomerHistory: false
  }).then(result => {
    if (sessionId !== currentPanelCloudSessionId() || client !== supabaseClient) return result;
    const failedDomains = new Set(result?.failedDomains || []);
    domains.forEach(domain => {
      if (failedDomains.has(domain)) loadedPanelDomains.delete(domain);
      else loadedPanelDomains.add(domain);
    });
    if (state.currentTab === panelId) renderAll();
    return result;
  }).finally(() => {
    if (pendingPanelDomainLoads.get(loadKey) === load) pendingPanelDomainLoads.delete(loadKey);
  });
  pendingPanelDomainLoads.set(loadKey, load);
  if (state.currentTab === panelId) {
    renderAll();
    if (!panelHasPricingSnapshot(panelId)) renderPanelCloudLoading(panelId);
  }
  return load;
}

function renderCloudLoadWarning() {
  const warning = document.getElementById('cloud-load-warning');
  const message = document.getElementById('cloud-load-warning-text');
  const retryButton = document.getElementById('btn-retry-cloud-load');
  if (!warning || !message) return;

  const statuses = state.cloudLoadStatus || {};
  const failed = Object.keys(statuses).filter(domain => statuses[domain]?.status === 'error');
  const loading = Object.keys(statuses).filter(domain => statuses[domain]?.status === 'loading');
  if (failed.length > 0) {
    const labels = failed.map(domain => CLOUD_DOMAIN_LABELS[domain] || domain);
    message.textContent = `Chưa tải được ${labels.join(', ')}. Dữ liệu đang có vẫn được giữ lại.`;
    warning.hidden = false;
  } else if (loading.length > 0) {
    message.textContent = 'Đang tải dữ liệu mới nhất…';
    warning.hidden = false;
  } else {
    warning.hidden = true;
    message.textContent = '';
  }
  if (retryButton) {
    retryButton.disabled = loading.length > 0;
    retryButton.textContent = loading.length > 0 ? 'Đang tải…' : 'Thử tải lại';
  }
}

function setupCloudLoadRetry() {
  const retryButton = document.getElementById('btn-retry-cloud-load');
  if (!retryButton || retryButton.dataset.bound === 'true') return;
  retryButton.dataset.bound = 'true';
  retryButton.addEventListener('click', async () => {
    if (!state.currentUser || !isCloudActive || retryButton.disabled) return;
    const failed = Object.entries(state.cloudLoadStatus || {})
      .filter(([, status]) => status?.status === 'error')
      .map(([domain]) => domain);
    const domains = failed.length ? failed : (PANEL_CLOUD_DOMAINS[state.currentTab] || []);
    if (domains.length === 0) return;
    syncPanelCloudSession();
    const sessionId = panelCloudSessionId;
    const client = supabaseClient;
    retryButton.disabled = true;
    const retryLoad = fetchCloudData({ onlyDomains: domains, hydrateCustomerHistory: false });
    renderAll();
    const result = await retryLoad;
    if (sessionId !== currentPanelCloudSessionId() || client !== supabaseClient) return;
    const failedAfterRetry = new Set(result?.failedDomains || []);
    domains.forEach(domain => {
      if (failedAfterRetry.has(domain)) loadedPanelDomains.delete(domain);
      else loadedPanelDomains.add(domain);
    });
    renderAll();
  });
}

// Chỉ render panel đang nhìn thấy. Các panel khác sẽ render khi người dùng
// chuyển tab, tránh dựng hàng nghìn dòng DOM ẩn trong mỗi lần cập nhật.
export function renderAll() {
  // Never render or query business modules before an authenticated database
  // profile has been established. This also prevents dashboard RPC noise on
  // the login screen and avoids leaking stale cached business data.
  if (!state.currentUser) {
    const warning = document.getElementById('cloud-load-warning');
    if (warning) warning.hidden = true;
    safeCreateIcons();
    return;
  }
  if(state.currentTab==='dashboard-panel'&&!canViewDashboard(state.currentUser)) {switchTab('invoice-panel');return;}
  if(state.currentTab==='system-status-panel'&&state.currentUser.role!=='admin') {switchTab('invoice-panel');return;}

  renderCloudLoadWarning();
  renderRetentionSettings();
  renderDealerSupportSettings();
  const retainedNotice = document.getElementById('retained-period-notice');
  if (retainedNotice) {
    retainedNotice.hidden = !state.retentionCutoff;
    if (state.retentionCutoff) retainedNotice.textContent = `Chi tiết đơn bán được lưu từ ${new Date(state.retentionCutoff).toLocaleDateString('vi-VN')}; chứng từ cần đối soát được giữ riêng trong Lịch sử giao dịch. Báo cáo khoảng thời gian trước mốc này không đầy đủ. Hồ sơ khách và các số tổng lũy kế vẫn được giữ nguyên; lịch sử hàng cấp của SKU đã chọn được giữ riêng.`;
  }

  backfillMultiCompanyAndRevenueData();

  switch (state.currentTab) {
    case 'system-status-panel':
      renderSystemStatus();
      break;
    case 'products-panel':
      renderProductsTable();
      break;
    case 'customers-panel':
      populateCustomerEmployeeFilter();
      renderCustomersTable();
      break;
    case 'suppliers-panel':
      renderSuppliersTable();
      populateSupplierDatalist();
      break;
    case 'invoice-panel':
      renderInvoiceTable();
      populatePricelistsDropdowns();
      break;
    case 'pricelists-panel':
      renderPricelistsTable();
      break;
    case 'history-panel':
      renderHistoryOrders();
      renderRetentionReview();
      break;
    case 'independent-returns-panel':
      renderIndependentReturns();
      break;
    case 'so-quy-panel':
      renderSoQuyTable();
      break;
    case 'users-panel':
      renderUsersTable();
      break;
    case 'brands-panel':
      renderBrandsTable();
      break;
    case 'goods-panel':
      renderGoodsPanel();
      break;
    case 'south-inventory-panel':
      renderSouthInventory();
      break;
    case 'inventory-panel':
      renderInventoryPanel();
      break;
    case 'materials-panel':
    case 'production-panel':
      renderBomPanel();
      break;
    case 'reports-panel': {
      populateCustomerEmployeeFilter();
      const activeReport = document.querySelector('.report-subtab-btn.active')?.getAttribute('data-subtab') || 'debt';
      if (activeReport === 'returns') renderReturnsReport();
      else if (activeReport === 'employee') renderEmployeeBusinessReport();
      else renderDebtReport();
      break;
    }
    case 'activity-log-panel':
      renderActivityLog();
      break;
    case 'dashboard-panel':
    default:
      updateDashboardStats();
      break;
  }

  safeCreateIcons();
}

// Chuyển đổi giữa các phân hệ (Tab)
export function switchTab(panelId) {
  if(panelId==='system-status-panel'&&state.currentUser?.role!=='admin')panelId='invoice-panel';
  if (panelId === 'payroll-panel') panelId = 'dashboard-panel';
  if (state.currentUser?.role === 'sale' && ['products-panel', 'pricelists-panel'].includes(panelId)) {
    panelId = 'invoice-panel';
  }
  if (panelId === 'south-inventory-panel' && !canViewSouth(state.currentUser)) panelId = 'invoice-panel';
  if (['inventory-panel','materials-panel','production-panel'].includes(panelId) && !['admin', 'accounting'].includes(state.currentUser?.role)) {
    panelId = 'invoice-panel';
  }
  if (panelId === 'independent-returns-panel' && !['admin', 'accounting'].includes(state.currentUser?.role)) {
    panelId = 'invoice-panel';
  }
  if (!canViewDashboard(state.currentUser) && panelId === 'dashboard-panel') {
    panelId = 'invoice-panel';
  }

  if (state.currentTab === 'south-inventory-panel' && panelId !== state.currentTab) resetSouthInventory();
  if (state.currentTab === 'inventory-panel' && panelId !== state.currentTab) resetInventoryPanel();
  if (['materials-panel','production-panel'].includes(state.currentTab) && panelId !== state.currentTab) resetBomPanel();
  state.currentTab = panelId;
  if (state.currentUser && isCloudActive && panelId !== 'invoice-panel') {
    void refreshInvoiceServerClock().catch(() => {});
  }

  document.querySelectorAll('.nav-link').forEach(l => {
    if (l.classList.contains('inventory-menu-trigger')) {
      l.classList.toggle('active', ['inventory-panel','materials-panel','production-panel'].includes(panelId));
      return;
    }
    if (l.classList.contains('purchase-menu-trigger')) {
      l.classList.toggle('active', panelId === 'suppliers-panel' || panelId === 'goods-panel');
      return;
    }
    if (l.classList.contains('staff-menu-trigger')) {
      l.classList.toggle('active', panelId === 'users-panel' || panelId === 'reports-panel');
      return;
    }
    if (l.getAttribute('data-target') === panelId) {
      l.classList.add('active');
    } else {
      l.classList.remove('active');
    }
  });
  document.querySelectorAll('.nav-section').forEach(section => {
    section.classList.toggle('has-active-page', Boolean(section.querySelector('.nav-link.active')));
  });

  document.querySelectorAll('.panel').forEach(p => {
    if (p.id === panelId) {
      p.classList.add('active');
    } else {
      p.classList.remove('active');
    }
  });

  const heading = document.getElementById('page-title-heading');
  if (panelId === 'dashboard-panel') heading.innerText = 'Tổng quan hệ thống';
  else if (panelId === 'products-panel') heading.innerText = 'Quản lý sản phẩm';
  else if (panelId === 'invoice-panel') heading.innerText = 'Lập hóa đơn bán hàng';
  else if (panelId === 'history-panel') heading.innerText = 'Lịch sử giao dịch';
  else if (panelId === 'independent-returns-panel') heading.innerText = 'Nhận hàng trả độc lập';
  else if (panelId === 'so-quy-panel') heading.innerText = 'Sổ quỹ thu chi';
  else if (panelId === 'customers-panel') heading.innerText = 'Danh sách khách hàng & Đại lý';
  else if (panelId === 'suppliers-panel') heading.innerText = 'Danh sách nhà cung cấp';
  else if (panelId === 'pricelists-panel') heading.innerText = 'Quản lý Bảng giá & Chiết khấu';
  else if (panelId === 'users-panel') heading.innerText = 'Quản lý tài khoản người dùng';
  else if (panelId === 'settings-panel') heading.innerText = 'Cấu hình đám mây';
  else if (panelId === 'system-status-panel') heading.innerText = 'Tình trạng hệ thống';
  else if (panelId === 'goods-panel') heading.innerText = 'Phiếu mua hàng';
  else if (panelId === 'inventory-panel') heading.innerText = 'Kho sản phẩm · Thái Nguyên';
  else if (panelId === 'materials-panel') heading.innerText = 'Kho nguyên liệu · Thái Nguyên';
  else if (panelId === 'production-panel') heading.innerText = 'Sản xuất · Thái Nguyên';
  else if (panelId === 'south-inventory-panel') heading.innerText = 'Kho Miền Nam';
  else if (panelId === 'reports-panel') heading.innerText = 'Báo cáo nghiệp vụ';
  else if (panelId === 'activity-log-panel') heading.innerText = 'Lịch sử hoạt động';

  // Tự động làm mới dữ liệu và thống kê trên tất cả các tab khi chuyển đổi
  const waitForCloud = panelNeedsCloudData(panelId);
  if (waitForCloud && !panelHasPricingSnapshot(panelId)) renderPanelCloudLoading(panelId);
  else renderAll();
  void ensurePanelCloudData(panelId, { refreshCashbook: panelId === 'so-quy-panel' });
  if (panelId === 'settings-panel') void refreshMaintenanceSettings();
}

async function refreshMaintenanceSettings() {
  const section = document.getElementById('maintenance-mode-section');
  const statusLabel = document.getElementById('maintenance-status-label');
  const toggleButton = document.getElementById('btn-toggle-maintenance');
  const messageInput = document.getElementById('maintenance-message');
  if (!section || state.currentUser?.role !== 'admin') {
    if (section) section.style.display = 'none';
    return;
  }
  section.style.display = 'block';
  try {
    const status = await getMaintenanceStatus();
    if (status.available === false) {
      section.dataset.enabled = 'false';
      statusLabel.textContent = 'Chưa cài bản cập nhật bảo trì trên Cloud.';
      statusLabel.className = 'maintenance-status is-enabled';
      toggleButton.disabled = true;
      return;
    }
    toggleButton.disabled = false;
    section.dataset.enabled = status.enabled ? 'true' : 'false';
    statusLabel.textContent = status.enabled ? 'Đang bật — nhân viên bị chặn truy cập' : 'Đang tắt — mọi tài khoản truy cập bình thường';
    statusLabel.className = status.enabled ? 'maintenance-status is-enabled' : 'maintenance-status';
    toggleButton.textContent = status.enabled ? 'Tắt chế độ bảo trì' : 'Bật chế độ bảo trì';
    toggleButton.className = status.enabled ? 'btn btn-secondary' : 'btn btn-danger';
    if (messageInput && status.message) messageInput.value = status.message;
  } catch (error) {
    statusLabel.textContent = 'Không thể tải trạng thái bảo trì.';
    console.warn('Could not load maintenance status:', error);
  }
}

function setupMaintenanceSettings() {
  const button = document.getElementById('btn-toggle-maintenance');
  const section = document.getElementById('maintenance-mode-section');
  const messageInput = document.getElementById('maintenance-message');
  if (!button || !section) return;
  button.addEventListener('click', async () => {
    if (state.currentUser?.role !== 'admin') return;
    const enabling = section.dataset.enabled !== 'true';
    const question = enabling
      ? 'Bật chế độ bảo trì? Các phiên nhân viên đang mở sẽ bị đưa về màn hình đăng nhập.'
      : 'Tắt chế độ bảo trì để nhân viên truy cập lại?';
    if (!confirm(question)) return;
    button.disabled = true;
    try {
      await setMaintenanceMode(enabling, messageInput?.value || '');
      await refreshMaintenanceSettings();
      showToast(enabling ? 'Đã bật chế độ bảo trì.' : 'Đã tắt chế độ bảo trì.', 'success');
    } catch (error) {
      console.error('Maintenance toggle failed:', error);
      showToast('Không thể thay đổi chế độ bảo trì. Vui lòng thử lại.', 'danger');
    } finally {
      button.disabled = false;
    }
  });
}

// Trình quản lý thanh điều hướng
function setupNavigation() {
  // Tự động xóa trạng thái thu nhỏ cũ để tránh ẩn thanh điều hướng trên máy khách
  localStorage.removeItem('sidebar_collapsed');

  const mobileNavToggle = document.getElementById('btn-mobile-nav-toggle');
  const navMenu = document.getElementById('primary-navigation');
  const groupToggles = [...(navMenu?.querySelectorAll('[data-nav-group-toggle]') || [])];
  const closeNestedNavMenus = () => {
    navMenu?.querySelectorAll('.nav-item.is-submenu-open').forEach(item => {
      item.classList.remove('is-submenu-open');
      item.querySelector('.nav-link[aria-controls]')?.setAttribute('aria-expanded', 'false');
    });
  };
  const setExpandedNavGroup = group => {
    closeNestedNavMenus();
    navMenu.dataset.expandedGroup = group;
    groupToggles.forEach(button => {
      const expanded = button.dataset.navGroupToggle === group;
      button.setAttribute('aria-expanded', String(expanded));
      button.closest('.nav-section')?.classList.toggle('is-group-open', expanded);
    });
  };
  groupToggles.forEach(button => {
    button.addEventListener('click', () => {
      const group = button.dataset.navGroupToggle;
      setExpandedNavGroup(navMenu.dataset.expandedGroup === group ? '' : group);
    });
  });
  navMenu?.querySelectorAll('.nav-link[aria-controls]').forEach(button => {
    button.addEventListener('click', () => {
      if (!document.querySelector('.sidebar')?.classList.contains('open') && !button.closest('.nav-section.is-group-open') && !button.classList.contains('staff-menu-trigger')) return;
      const item = button.closest('.nav-item');
      const shouldOpen = !item.classList.contains('is-submenu-open');
      closeNestedNavMenus();
      item.classList.toggle('is-submenu-open', shouldOpen);
      button.setAttribute('aria-expanded', String(shouldOpen));
    });
  });
  const navLinks = document.querySelectorAll('.nav-link');
  navLinks.forEach(link => {
    link.addEventListener('click', (e) => {
      const targetPanel = link.getAttribute('data-target');
      if (!targetPanel) return;
      e.preventDefault();
      switchTab(targetPanel);
      setExpandedNavGroup('');
      closeMobileSidebar();
    });
  });

  const sidebarOverlay = document.getElementById('sidebar-overlay');

  mobileNavToggle?.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (!document.querySelector('.sidebar')?.classList.contains('open')) {
      const activeItem = navMenu?.querySelector('.nav-item[data-nav-group] > .nav-link.active');
      setExpandedNavGroup(activeItem?.parentElement?.dataset.navGroup || '');
    }
    toggleMobileSidebar();
  });

  if (sidebarOverlay) {
    sidebarOverlay.addEventListener('click', () => {
      closeMobileSidebar();
    });
  }

  document.addEventListener('click', event => {
    if (!document.querySelector('.sidebar')?.classList.contains('open') && !event.target.closest('.nav-section, .staff-nav-item')) {
      setExpandedNavGroup('');
    }
  });

  window.addEventListener('resize', () => {
    if (window.innerWidth > 1350) {
      closeMobileSidebar();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeMobileSidebar();
  });

  const staffMenuTrigger = document.querySelector('.staff-menu-trigger');
  const staffMenu = document.querySelector('.staff-menu');
  const positionStaffMenu = () => {
    if (!staffMenuTrigger || !staffMenu) return;
    const triggerRect = staffMenuTrigger.getBoundingClientRect();
    const menuWidth = staffMenu.offsetWidth || 230;
    const left = Math.min(
      Math.max(8, triggerRect.left),
      Math.max(8, window.innerWidth - menuWidth - 8)
    );
    staffMenu.style.left = `${left}px`;
    staffMenu.style.right = 'auto';
    staffMenu.style.top = `${triggerRect.bottom + 4}px`;
  };
  const openAndPositionStaffMenu = () => {
    positionStaffMenu();
    requestAnimationFrame(positionStaffMenu);
  };
  ['pointerenter', 'focus', 'click'].forEach(eventName => {
    staffMenuTrigger?.addEventListener(eventName, openAndPositionStaffMenu);
  });
  document.querySelector('.nav-menu')?.addEventListener('scroll', positionStaffMenu, { passive: true });
  window.addEventListener('resize', positionStaffMenu);

  // Toggle global settings dropdown
  const settingsMenu = document.getElementById('global-settings-menu');

  window.toggleSettingsDropdown = function(e) {
    if (e) e.stopPropagation();
    if (settingsMenu) {
      const isHidden = settingsMenu.style.display === 'none' || settingsMenu.style.display === '';
      settingsMenu.style.display = isHidden ? 'block' : 'none';
    }
  };

  if (settingsMenu) {
    document.addEventListener('click', (e) => {
      const isToggleClick = e.target.closest('#btn-settings-toggle');
      const isMenuClick = e.target.closest('#global-settings-menu');
      if (!isToggleClick && !isMenuClick) {
        settingsMenu.style.display = 'none';
      }
    });

    // Handle clicks on dropdown navigation links
    const dropdownLinks = document.querySelectorAll('.dropdown-nav-link');
    dropdownLinks.forEach(link => {
      link.addEventListener('click', (e) => {
        e.preventDefault();
        const targetPanel = link.getAttribute('data-target');
        switchTab(targetPanel);

        // Update active nav-link highlighting in the main navbar
        document.querySelectorAll('.nav-link').forEach(nl => {
          if (nl.getAttribute('data-target') === targetPanel) {
            nl.classList.add('active');
          } else {
            nl.classList.remove('active');
          }
        });

        // Close dropdown
        settingsMenu.style.display = 'none';
      });
    });
  }
}

function toggleMobileSidebar() {
  const sidebar = document.querySelector('.sidebar');
  const overlay = document.getElementById('sidebar-overlay');
  const toggle = document.getElementById('btn-mobile-nav-toggle');
  if (sidebar && overlay) {
    const isOpen = sidebar.classList.contains('open');
    if (isOpen) {
      closeMobileSidebar();
    } else {
      sidebar.classList.add('open');
      overlay.classList.add('active');
      document.body.classList.add('mobile-nav-open');
      toggle?.setAttribute('aria-expanded', 'true');
      toggle?.setAttribute('aria-label', 'Đóng menu điều hướng');
    }
  }
}

function closeMobileSidebar() {
  const sidebar = document.querySelector('.sidebar');
  const overlay = document.getElementById('sidebar-overlay');
  const toggle = document.getElementById('btn-mobile-nav-toggle');
  if (sidebar) sidebar.classList.remove('open');
  const navMenu = sidebar?.querySelector('.nav-menu');
  if (navMenu) navMenu.dataset.expandedGroup = '';
  navMenu?.querySelectorAll('.nav-section.is-group-open').forEach(section => {
    section.classList.remove('is-group-open');
    section.querySelector('.nav-section-toggle')?.setAttribute('aria-expanded', 'false');
  });
  sidebar?.querySelectorAll('.nav-item.is-submenu-open').forEach(item => {
    item.classList.remove('is-submenu-open');
    item.querySelector('.nav-link[aria-controls]')?.setAttribute('aria-expanded', 'false');
  });
  if (overlay) overlay.classList.remove('active');
  document.body.classList.remove('mobile-nav-open');
  toggle?.setAttribute('aria-expanded', 'false');
  toggle?.setAttribute('aria-label', 'Mở menu điều hướng');
}

// Quản lý tab Cấu hình đám mây
function setupSupabaseSettings() {
  const form = document.getElementById('supabase-config-form');
  const disconnectBtn = document.getElementById('btn-disconnect-db');
  const syncBtn = document.getElementById('btn-sync-to-cloud');
  if (!form) return;

  const savedUrl = localStorage.getItem('billing_supabase_url');
  const savedKey = localStorage.getItem('billing_supabase_key');
  if (savedUrl) {
    document.getElementById('db-url').value = savedUrl;
  }
  if (savedKey) {
    document.getElementById('db-anon-key').value = savedKey;
  }
  if (savedUrl && savedKey) {
    disconnectBtn.style.display = 'inline-flex';
    document.getElementById('sync-section').style.display = 'block';
    if (document.getElementById('backup-section')) {
      document.getElementById('backup-section').style.display = 'block';
    }
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = document.getElementById('db-url').value.trim();
    const anonKey = document.getElementById('db-anon-key').value.trim();

    updateDbStatusUI('connecting');
    const success = await connectSupabase(url, anonKey, true);
    if (success) {
      renderAll();
    } else {
      if (isCloudActive) updateDbStatusUI('cloud');
      else updateDbStatusUI('local', 'Kết nối thất bại');
    }
  });

  disconnectBtn.addEventListener('click', async () => {
    await stopRealtimeSync();
    disconnectSupabase();
  });
  syncBtn.addEventListener('click', () => syncLocalToCloud({
    domains: PANEL_CLOUD_DOMAINS[state.currentTab] || []
  }).then(() => renderAll()));
}

// loadLocalStorageBackup đã được chuyển sang services/supabase.js để tối ưu hóa

// Khởi chạy ứng dụng
function setupLoginEntry() {
  const loginForm = document.getElementById('login-form');
  if (loginForm) {
    loginForm.addEventListener('submit', handleLogin);
    loginForm.addEventListener('submit', () => {
      const rememberAccount = document.getElementById('login-remember-account');
      const username = document.getElementById('login-username')?.value.trim() || '';
      try {
        if (rememberAccount?.checked && username) localStorage.setItem('sovie_remembered_login_account', username);
        else localStorage.removeItem('sovie_remembered_login_account');
      } catch (_) {
        // Login remains available when browser storage is disabled.
      }
    });
  }

  const logoutBtn = document.getElementById('btn-logout');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', handleLogout);
  }

  const landingPage = document.getElementById('landing-page');
  const loginScreen = document.getElementById('login-screen');
  try {
    const rememberedAccount = localStorage.getItem('sovie_remembered_login_account') || '';
    const usernameField = document.getElementById('login-username');
    const rememberCheckbox = document.getElementById('login-remember-account');
    if (usernameField && rememberedAccount) usernameField.value = rememberedAccount;
    if (rememberCheckbox) rememberCheckbox.checked = Boolean(rememberedAccount || rememberCheckbox.checked);
  } catch (_) {
    // Private browsing can disable storage without blocking authentication.
  }
  document.querySelectorAll('.js-open-login').forEach(button => {
    button.addEventListener('click', () => {
      if (loginScreen) loginScreen.style.display = 'flex';
      document.getElementById('login-username')?.focus();
    });
  });
  document.getElementById('btn-close-login')?.addEventListener('click', () => {
    window.location.replace(`${window.location.pathname}${window.location.search}`);
  });
  loginScreen?.addEventListener('click', event => {
    if (event.target === loginScreen) loginScreen.style.display = 'none';
  });

}

function setLoginStartupState(status, message) {
  const form = document.getElementById('login-form');
  if (form) form.dataset.loginState = status;
  const label = document.getElementById('login-startup-status');
  if (label) label.textContent = message;
  const submit = document.getElementById('btn-login-submit');
  if (submit) submit.disabled = status !== 'ready';
  const retry = document.getElementById('btn-retry-login-startup');
  if (retry) retry.hidden = status !== 'error';
}

async function initApp() {
  if (window.__app_initialized) return;
  window.__app_initialized = true;

  const salesWorkspaceRequested = isSalesWorkspaceRoute();
  if (!salesWorkspaceRequested) {
    showLoginGate();
    safeCreateIcons();
    return;
  }

  const landingPage = document.getElementById('landing-page');
  const loginScreen = document.getElementById('login-screen');
  setupLoginEntry();
  showLoginGate();
  if (loginScreen) loginScreen.style.display = 'flex';
  setLoginStartupState('connecting', 'Đang kết nối đăng nhập...');
  document.getElementById('login-username')?.focus();

  setupNavigation();
  setupCloudLoadRetry();
  setupProductManagement();
  setupCustomerManagement();
  setupSupplierManagement();
  setupPricelistManagement();
  setupInvoiceCreator();
  setupHistoryPanel();
  setupRetentionSettings();
  setupDealerSupport();
  setupIndependentReturns();
  setupRetentionMonitor();
  setupSoQuyPanel();
  setupDashboardQuickActions();
  setupDashboardFilters();
  setupExcelImportAndTemplate();
  setupSupabaseSettings();
  setupMaintenanceSettings();
  setupUserManagement();
  setupBrandsPanel();
  setupGoodsPanel();
  setupReportsPanel();
  setupActivityLog();
  setupBackupRestoreListeners(renderAll);

  let savedUrl = localStorage.getItem('billing_supabase_url');
  let savedKey = localStorage.getItem('billing_supabase_key');

  // Nếu chưa có cấu hình trong LocalStorage, tự động dùng cấu hình đám mây mặc định của công ty
  if (!savedUrl || !savedKey) {
    savedUrl = COMPANY_SUPABASE_URL;
    savedKey = COMPANY_SUPABASE_KEY;
    localStorage.setItem('billing_supabase_url', savedUrl);
    localStorage.setItem('billing_supabase_key', savedKey);
  }

  if (savedUrl && savedKey) {
    let connected = false;
    // Không chặn màn hình đăng nhập bởi các lần retry tải dữ liệu Cloud.
    // connectSupabase đã có fallback LocalStorage khi Cloud không phản hồi.
    const retries = 1;

    for (let i = 1; i <= retries; i++) {
      updateDbStatusUI('connecting', `Kết nối Cloud (Lần ${i}/${retries})...`);
      connected = await connectSupabase(savedUrl, savedKey, false);
      if (connected) break;

    }

    if (!connected) {
      loadLocalStorageBackup();
      updateDbStatusUI('local_failed');
      showToast('Không thể kết nối Cloud, đã chuyển về chế độ offline.', 'warning');
    }
  } else {
    loadLocalStorageBackup();
    updateDbStatusUI('local');
  }

  let activeUser = null;
  if (isCloudActive && supabaseClient) {
    try {
      const { data: { session } } = await withAuthTimeout(supabaseClient.auth.getSession());
      if (session && session.user) {
        const profile = await withAuthTimeout(loadAuthenticatedProfile(session.user.id));
        activeUser = {
          id: profile.id,
          authUserId: profile.auth_user_id,
          username: profile.username,
          displayName: profile.display_name,
          role: profile.role,
          companyId: profile.company_id || 'ABS_NORTH',
          isExternal: profile.is_external === true,
          canViewDashboard: profile.can_view_dashboard !== false,
          canViewSouthInventory: profile.can_view_south_inventory === true,
          isActive: profile.is_active === true
        };
        const maintenance = await withAuthTimeout(getMaintenanceStatus());
        noteMaintenanceStatusCheck(activeUser.authUserId || activeUser.id);
        if (maintenance.enabled && activeUser.role !== 'admin') {
          throw new Error(maintenance.message || 'Hệ thống đang bảo trì. Chỉ admin có thể truy cập.');
        }
      }
    } catch (err) {
      console.warn('Session recovery rejected');
      activeUser = null;
      if (err?.loginCode !== 'NETWORK') {
        try { await withAuthTimeout(supabaseClient.auth.signOut(), 5000); } catch (_) { /* clear local state below */ }
        clearSupabaseAuthStorage();
      }
      clearAuthenticatedSessionState();
      if (err?.message) showToast(err.message, 'danger');
    }
  }

  let recoveredCloudLoad = null;
  if (activeUser) {
    resetAuthenticatedBusinessState();
    state.currentUser = activeUser;
    recoveredCloudLoad = await withAuthTimeout(fetchCloudData({
      deferSecondary: true,
      hydrateCustomerHistory: false,
      leanBootstrap: true
    }), 30000);
    state.currentUser = state.users.find(item =>
      item.authUserId === activeUser.authUserId || item.id === activeUser.id
    ) || activeUser;
    document.getElementById('login-screen').style.display = 'none';
    if (landingPage) landingPage.style.display = 'none';
    document.getElementById('app-layout').classList.remove('auth-hidden');
    const userInfoHeader = document.getElementById('user-info-header');
    if (userInfoHeader) userInfoHeader.style.display = 'flex';
    const logoutBtn = document.getElementById('btn-logout');
    if (logoutBtn) logoutBtn.style.display = 'inline-flex';
    const userDisplay = document.getElementById('header-user-display');
    if (userDisplay) {
      userDisplay.innerText = `${state.currentUser.displayName} (${state.currentUser.role === 'admin' ? 'Admin' : state.currentUser.role === 'accounting' ? 'Kế toán' : 'Sale'})`;
    }
    applyUserPermissions(state.currentUser);
    startMaintenanceMonitor();
  } else {
    showLoginGate();
    if (loginScreen) {
      loginScreen.style.display = 'flex';
      document.getElementById('login-username')?.focus();
    }
  }

  setLoginStartupState(isCloudActive ? 'ready' : 'error', isCloudActive ? 'Sẵn sàng đăng nhập.' : 'Chưa kết nối được. Bấm Thử tải lại để kết nối lại.');
  populatePricelistsDropdowns();



  if (activeUser) switchTab(canViewDashboard(state.currentUser) ? 'dashboard-panel' : 'invoice-panel');
  else renderAll();
  if (activeUser) {
    void startRealtimeSync(renderAll);
    const recoveredUserId = String(state.currentUser?.authUserId || state.currentUser?.id || '');
    if (recoveredCloudLoad?.background) {
      void recoveredCloudLoad.background.then(loaded => {
        const currentUserId = String(state.currentUser?.authUserId || state.currentUser?.id || '');
        if (loaded && currentUserId === recoveredUserId) renderAll();
      });
    }
  }
}

// Xử lý khi nhấn nút kết nối lại trên Badge trạng thái
document.addEventListener('click', async (e) => {
  if (e.target.closest('#btn-retry-connection')) {
    const success = await retrySupabaseConnection();
    if (success) {
      renderAll();
      if (state.currentUser) void startRealtimeSync(renderAll);
    }
  }
});

// Bắt và xử lý các lỗi Uncaught Promise Rejection từ extension hoặc script bên ngoài (như onboarding.js)
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason || {};
  const message = typeof reason === 'string' ? reason : reason.message || '';
  const stack = reason.stack || '';
  if (String(message).includes('getImageNode') || String(stack).includes('onboarding.js')) {
    console.warn('Đã xử lý an toàn lỗi Uncaught Promise Rejection từ Extension/Script bên ngoài:', event.reason?.message || event.reason);
    event.preventDefault(); // Ngăn chặn lỗi đỏ hiển thị ra Console
  }
});

async function startApp() {
  try { await initApp(); }
  catch (error) {
    console.error('Application startup failed:', error);
    clearAuthenticatedSessionState();
    if (isSalesWorkspaceRoute()) {
      const screen = document.getElementById('login-screen');
      if (screen) screen.style.display = 'flex';
      setLoginStartupState('error', 'Trang chưa khởi động được. Bấm Thử tải lại để kết nối lại.');
    }
  }
}
if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', startApp, { once: true });
else void startApp();
