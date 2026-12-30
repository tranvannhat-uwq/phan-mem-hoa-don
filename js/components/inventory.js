import { state } from '../state.js';
import { confirmWarehouseDelete, closeDeleteDialog } from './tn-delete.js?v=20261230-purchase-group-v1';
import { safeCreateIcons, showToast } from '../utils.js';
import { inventoryGateway } from '../services/inventory.js?v=20261230-purchase-group-v1';
import { estimateInventoryUsage, validateInventoryDocument, INVENTORY_CACHE_MS, inventoryPreview, inventoryRange, inventoryReference, INVENTORY_PAGE_SIZE, INVENTORY_STOCK_PAGE_SIZE } from '../domain/inventory.js?v=20261230-purchase-group-v1';
import { setupInputPicker } from './input-picker.js?v=20261230-purchase-group-v1';

const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const quantity = value => Number(value || 0).toLocaleString('vi-VN', { maximumFractionDigits: 4 });
const kinds = { receipt: 'Nhập kho', issue: 'Xuất kho', count: 'Kiểm kê', sale: 'Đơn bán', production: 'Sản xuất' };
const scopes = [
  ['recorded','Đã ghi nhận','boxes'], ['automatic','Theo đơn bán','refresh-cw'],
  ['low','Cần bổ sung','alert-triangle'], ['unrecorded','Chưa có số liệu','clipboard-list'], ['all','Tất cả mã','layers']
];
const stockFilters = () => ({ mode:'stock', query:'', scope:'recorded', brand:'' });
const movementFilters = () => ({ mode:'movements', query:'', kind:'' });
const dateTime = new Intl.DateTimeFormat('vi-VN', { timeZone:'Asia/Ho_Chi_Minh', hour:'2-digit', minute:'2-digit', day:'2-digit', month:'2-digit', year:'numeric' });
const byId = id => document.getElementById('inventory-' + id);
let previousStock = null;
let historyFilters = movementFilters();
let targetLabel = '';
let lastSummary = null;
let actorScope = '';
let filters = stockFilters();
let cursors = [null];
let page = 0;
let loaded = null;
let loadedAt = 0;
let loading = false;
let errorText = '';
let requestGeneration = 0;
let draft = null;
let attemptedRequest = null;
let saving = false;
let switchingSync = false;

function sessionScope() {
  return state.currentUser ? `${state.currentUser.authUserId || state.currentUser.id}:${state.currentUser.role}` : '';
}
export function resetInventoryPanel() {
  closeDeleteDialog();
  actorScope = ''; filters = stockFilters();
  previousStock = null; historyFilters = movementFilters(); lastSummary = null; targetLabel = ''; cursors = [null]; page = 0;
  loaded = null; loadedAt = 0; loading = false; errorText = ''; draft = null; attemptedRequest = null; saving = false; switchingSync = false;
  requestGeneration++; inventoryGateway.clear();
  document.getElementById('inventory-document-host')?.remove();
  const panel = document.getElementById('inventory-panel');
  if (panel) { panel.removeEventListener('click', onClick); panel.replaceChildren(); delete panel.dataset.inventoryReady; }
}
function ensureSession() {
  const next = sessionScope();
  if (actorScope !== next) { resetInventoryPanel(); actorScope = next; }
  return ['admin', 'accounting'].includes(state.currentUser?.role);
}

export function renderInventoryPanel() {
  const panel = document.getElementById('inventory-panel');
  if (!panel?.classList.contains('active') || !ensureSession()) return;
  if (!panel.dataset.inventoryReady) {
    panel.dataset.inventoryReady = 'true';

    panel.innerHTML = `
      <header class="inventory-header">
        <div class="inventory-view-switch" role="group" aria-label="Nội dung kho">
          <button class="inventory-view-tab" data-inventory-view="stock"><i data-lucide="boxes"></i>Tồn kho</button>
          <button class="inventory-view-tab" data-inventory-view="movements"><i data-lucide="history"></i>Lịch sử kho</button>
        </div>
        <div class="inventory-actions">
          <button class="btn btn-primary" data-inventory-action="receipt"><i data-lucide="package-plus"></i>Nhập kho</button>
          <button class="btn btn-secondary" data-inventory-action="issue"><i data-lucide="package-minus"></i>Xuất kho</button>
        </div>
      </header>
      <div id="inventory-stock-view">
        <div id="inventory-scopes" role="group" aria-label="Lọc theo tình trạng toàn kho">
          ${scopes.map(([key,label,icon])=>`<button data-tn-scope="${key}" aria-pressed="false">
            <i data-lucide="${icon}"></i><span>${label}</span><strong>—</strong></button>`).join('')}
        </div>
        <div id="inventory-status" class="tn-status">
          <div><span class="inventory-status-indicator"></span><span id="inventory-status-title" role="status"></span></div>
          <button type="button" class="tn-link" data-inventory-action="settings" aria-controls="inventory-settings" aria-expanded="false"><i data-lucide="settings"></i>Thiết lập kho</button>
        </div>
        <section id="inventory-settings" hidden class="inventory-activation inventory-sync-control">
          <strong>Đồng bộ với đơn bán</strong>
          <p id="inventory-sync-description"></p>
          <div id="inventory-sync-control" hidden>
            <label id="inventory-opening-control"><input type="checkbox" id="inventory-opening-ack"> Tôi đã đối chiếu tồn đầu kỳ và các đơn đang xử lý.</label>
            <button type="button" class="btn btn-secondary" data-inventory-action="toggle-sync" role="switch" aria-checked="false">Bật đồng bộ kho</button>
          </div>
          <p>Nhập và xuất thủ công chỉ thay đổi số lượng ở Thái Nguyên. Ghi tiền tại Phiếu mua hàng hoặc Sổ quỹ. Kiểm kê đặt lại tồn bằng số thực đếm.</p>
          <p>Với NANO10 MN, đơn bán và kiểm kê thuộc Kho Miền Nam. Tại đây chỉ hiện số lượng đã nhập, xuất riêng ở Thái Nguyên.</p>
          <div id="inventory-status-metrics" class="inventory-status-metrics">
            <div class="inventory-status-metric"><span>Dung lượng hệ thống</span><strong id="inventory-database-size">—</strong></div>
            <div class="inventory-status-metric"><span>Dữ liệu kho</span><strong id="inventory-module-size">—</strong></div>
            <div class="inventory-status-metric inventory-budget-metric"><div><span>Giới hạn đọc</span><strong id="inventory-budget-label">—</strong></div><div class="inventory-budget-track"><span id="inventory-budget-bar"></span></div><small id="inventory-budget-cycle"></small></div>
          </div>
        </section>
        <section class="tn-list">
          <div id="inventory-target" hidden><button class="tn-link" data-inventory-action="back"><i data-lucide="arrow-left"></i>Về tồn kho</button><strong></strong><button class="tn-link" data-inventory-action="unpin">Xem mọi mã</button></div>
          <form id="inventory-search-form" class="tn-tools">
            <div class="inventory-search-field"><i data-lucide="search"></i><input id="inventory-search-input" type="search" name="query" class="form-control" maxlength="80" aria-label="Tìm kiếm trong kho" autocomplete="off"></div>
            <select id="inventory-brand" class="form-control" aria-label="Lọc nhãn hàng"></select>
            <select id="inventory-kind" class="form-control" aria-label="Lọc loại biến động" hidden><option value="">Mọi nghiệp vụ</option>${Object.entries(kinds).map(([key,label])=>`<option value="${key}">${label}</option>`).join('')}</select>
            <div id="inventory-date-controls" class="inventory-date-controls" hidden><label>Từ ngày<input class="form-control" type="date" id="inventory-start"></label><label>Đến ngày<input class="form-control" type="date" id="inventory-end"></label></div>
            <button type="submit" class="btn btn-primary" id="inventory-submit">Tìm kiếm</button>
            <button type="button" class="btn btn-secondary" data-inventory-action="refresh" aria-label="Tải lại dữ liệu kho" title="Tải lại dữ liệu kho"><i data-lucide="refresh-cw"></i></button>
          </form>
          <div class="tn-caption"><span id="inventory-hint"></span><button type="button" class="tn-link" data-inventory-action="clear" hidden>Xóa bộ lọc</button></div>
          <div id="inventory-error" class="inventory-error" role="alert" hidden></div>
          <div class="table-responsive inventory-table-wrap"><table class="table inventory-table" aria-label="Danh sách kho"><thead id="inventory-head"></thead><tbody id="inventory-body"></tbody></table></div>
          <div class="inventory-pagination"><span id="inventory-page-label" aria-live="polite"></span><div class="inventory-actions"><button class="btn btn-secondary" data-inventory-action="previous">Trang trước</button><button class="btn btn-secondary" data-inventory-action="next">Trang sau</button></div></div>
        </section>
      </div>`;
    panel.addEventListener('click', onClick);
    byId('search-form').addEventListener('submit', event => { event.preventDefault(); applyFilters(); });
    for (const key of ['brand','kind']) byId(key).addEventListener('change', () => applyFilters());
    byId('search-input').addEventListener('search', () => {
      if (!byId('search-input').value && filters.query) applyFilters();
    });
  }
  const brands = [...new Set(state.products.map(p => p.brand).filter(Boolean))].sort((a,b) => a.localeCompare(b,'vi'));
  const brand = byId('brand');
  if (brand.dataset.list !== JSON.stringify(brands)) {
    brand.dataset.list = JSON.stringify(brands);
    brand.innerHTML = '<option value="">Tất cả nhãn</option>' + brands.map(b => `<option>${escape(b)}</option>`).join('');
    brand.value = filters.brand || '';
  }
  draw();
  if ((!loaded || Date.now() - loadedAt >= INVENTORY_CACHE_MS) && !loading && !errorText) void load();
}

function stockRow(row, control) {
  const low = row.recorded && Number(row.quantity) <= Number(row.minimum_quantity);
  const automatic = row.sync_active && control.syncEnabled;
  const label = row.sync_active ? automatic ? 'Theo đơn' : 'Tạm dừng' : 'Thủ công';
  const key = escape(row.product_id);
  return `<tr>
    <td data-label="Sản phẩm"><strong>${escape(row.sku)}</strong><small>${escape(row.name)}${row.is_active ? '' : ' · Ngừng sử dụng'}</small></td>
    <td data-label="Nhãn hàng">${escape(row.brand)}</td>
    <td data-label="Tồn hiện tại" class="tn-number ${low?'tn-low':''}"><strong>${row.recorded ? quantity(row.quantity) : '—'}</strong> ${escape(row.unit)}
      ${!row.recorded ? '<small>Chưa ghi nhận</small>' : low ? `<small>${Number(row.quantity)===0?'Hết hàng':'Cần bổ sung'}</small>` : ''}</td>
    <td data-label="Tối thiểu" class="tn-number">${Number(row.minimum_quantity)>0 ? quantity(row.minimum_quantity) : '—'}</td>
    <td data-label="Cập nhật tồn"><span class="tn-pill ${automatic?'tn-auto':''}">${label}</span></td>
    <td data-label="Thao tác"><div class="tn-row-actions">
      ${row.southern ? '<button class="tn-link" data-inventory-action="south" title="Kiểm kê NANO10 MN tại Kho Miền Nam">Kho Miền Nam ↗</button>'
        : `<button class="tn-link" data-inventory-count="${key}">Kiểm kê</button>`}
      <button class="tn-link" data-tn-history="${key}">Lịch sử</button>
      ${row.is_active ? ['receipt','issue'].map((action,i)=>`<button class="tn-icon" data-inventory-action="${action}" data-tn-id="${key}" title="${kinds[action]}" aria-label="${kinds[action]} ${escape(row.sku)}"><i data-lucide="${i?'minus':'plus'}"></i></button>`).join('') : ''}
      ${row.southern ? '' : `<button type="button" class="tn-link tn-delete" data-inventory-action="delete" data-tn-id="${key}" aria-label="Xóa sản phẩm ${escape(row.sku)}">Xóa</button>`}
    </div></td></tr>`;
}

function movementRow(row) {
  const delta = Number(row.delta);
  const source = row.kind==='sale' ? (delta>0?'Hoàn theo đơn':'Xuất theo đơn') : kinds[row.kind];
  const {code,note} = inventoryReference(row);
  return `<tr><td data-label="Thời gian">${escape(dateTime.format(new Date(row.created_at)))}</td>
    <td data-label="Sản phẩm"><strong>${escape(row.sku)}</strong><small>${escape(row.name)} · ${escape(row.brand)} · ${escape(row.unit)}</small></td>
    <td data-label="Nghiệp vụ">${escape(source || row.kind)}</td>
    <td data-label="Tồn trước" class="tn-number">${quantity(Number(row.balance_after)-delta)}</td>
    <td data-label="Thay đổi" class="tn-number ${delta<0?'tn-low':'inventory-positive'}"><strong>${delta>0?'+':''}${quantity(delta)}</strong></td>
    <td data-label="Tồn sau" class="tn-number"><strong>${quantity(row.balance_after)}</strong></td>
    <td data-label="Chứng từ" class="tn-ref"><strong>${escape(code||'—')}</strong>${note?`<small>${escape(note)}</small>`:''}</td></tr>`;
}

function draw() {
  const panel = byId('panel');
  if (!panel?.dataset.inventoryReady) return;
  const history = filters.mode === 'movements';
  panel.dataset.inventoryMode = filters.mode;
  byId('scopes').hidden = history;
  byId('brand').hidden = history;
  byId('date-controls').hidden = !history;
  byId('kind').hidden = !history;
  byId('target').hidden = !filters.productId;
  byId('target').querySelector('strong').textContent = targetLabel;
  byId('search-input').placeholder = history ? 'Tìm mã hàng, đơn, phiếu, ghi chú…' : 'Tìm mã, tên hàng hoặc nhãn trong toàn kho…';
  byId('submit').textContent = history ? 'Áp dụng' : 'Tìm kiếm';
  panel.querySelectorAll('[data-tn-scope]').forEach(btn => {
    const scope = btn.dataset.tnScope;
    btn.setAttribute('aria-pressed', String(scope===filters.scope));
    btn.querySelector('strong').textContent = lastSummary ? quantity(lastSummary[scope]) : '—';
  });
  const help = {
    recorded:'Các mã đã có số tồn từ phiếu kho, kiểm kê hoặc đơn bán.',
    automatic:'Các mã đã liên kết với đơn bán. Khi tạm dừng, đơn mới sẽ chờ xử lý.',
    low:'Các mã có số tồn bằng 0 hoặc không vượt mức tối thiểu.',
    unrecorded:'Chưa biết số tồn thực tế. Chọn Kiểm kê để ghi số đếm ban đầu. NANO10 MN kiểm kê ở Kho Miền Nam.',
    all:'Dấu — ở cột tồn nghĩa là chưa có số liệu. Số 0 nghĩa là đã hết hàng.'
  };
  byId('hint').textContent = history ? 'Chỉ hiện lần thay đổi số lượng. Chọn tối đa 31 ngày mỗi lần, theo giờ Việt Nam.'
    : help[filters.scope] + (filters.query || filters.brand ? ' Số trên các nhóm tính cho toàn kho.' : '');
  panel.querySelector('[data-inventory-action="clear"]').hidden = !(filters.query || filters.brand || filters.kind || filters.start || filters.productId || (!history && filters.scope!=='recorded'));
  const headings = history ? ['Thời gian','Sản phẩm','Nghiệp vụ','Tồn trước','Thay đổi','Tồn sau','Chứng từ / Ghi chú']
    : ['Sản phẩm','Nhãn hàng','Tồn hiện tại','Tối thiểu','Cập nhật tồn','Thao tác'];
  byId('head').innerHTML = '<tr>' + headings.map(label=>`<th scope="col">${label}</th>`).join('') + '</tr>';
  const rows = loaded?.rows || [];
  const empty = loading ? 'Đang tải dữ liệu kho…' : errorText ? 'Chưa tải được dữ liệu. Hãy bấm Tải lại.'
    : history ? 'Không có biến động phù hợp trong khoảng ngày này.'
    : filters.scope==='low' && !filters.query && !filters.brand ? 'Chưa có mã nào cần bổ sung.'
    : 'Không có mã phù hợp. Chọn Tất cả mã hoặc đổi từ khóa tìm kiếm.';
  byId('body').innerHTML = loading || !rows.length
    ? `<tr><td colspan="${headings.length}" class="inventory-empty">${empty}</td></tr>`
    : rows.map(row=>history ? movementRow(row) : stockRow(row,loaded.control)).join('');
  byId('error').hidden = !errorText;
  byId('error').textContent = errorText;
  byId('page-label').textContent = loading ? 'Đang tải…' : `Trang ${page+1} · ${rows.length} ${history?'biến động':'mã'}`;
  panel.querySelectorAll('[data-inventory-view]').forEach(button => {
    const active = button.dataset.inventoryView === filters.mode;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  panel.querySelectorAll('#inventory-stock-view button, .tn-tools input, .tn-tools select, .inventory-header > .inventory-actions button, [data-inventory-view]').forEach(element => { element.disabled = switchingSync; });
  panel.querySelector('[data-inventory-action="previous"]').disabled = switchingSync || loading || page === 0;
  panel.querySelector('[data-inventory-action="next"]').disabled = switchingSync || loading || !loaded?.hasMore;
  panel.querySelector('[data-inventory-action="refresh"]').disabled = switchingSync || loading;
  const control = loaded?.control;
  const usage = loaded?.usage;
  const syncEnabled = Boolean(control?.syncEnabled);
  const pendingOrders = Number(control?.pendingOrders || 0);
  byId('status').dataset.syncState = !control ? 'unknown' : syncEnabled ? 'enabled' : 'paused';
  byId('status-title').textContent = !control ? loading ? 'Đang cập nhật…' : 'Chưa xác định trạng thái kho'
    : !control.activatedAt ? 'Chưa liên kết đơn bán. Kiểm kê để bắt đầu theo dõi từng mã.'
    : !syncEnabled ? `Đã tạm dừng tự động · ${pendingOrders} đơn chờ xử lý. Không xuất bù bằng tay.`
    : control.syncMode==='selected' ? 'Chỉ mã “Theo đơn” tự cập nhật khi bán, sửa, trả hoặc hủy đơn.'
    : 'Các mã tự cập nhật theo đơn bán, trừ NANO10 MN.';
  panel.querySelector('#inventory-status-metrics').hidden = !usage;
  if (usage) {
    const megabytes = bytes => `${(Number(bytes || 0) / 1e6).toFixed(1)} MB`;
    const used = Number(usage.budgetUsed || 0); const limit = Number(usage.budgetLimit || 0);
    const percent = limit > 0 ? Math.min(100, Math.max(0, used / limit * 100)) : 0;
    panel.querySelector('#inventory-database-size').textContent = megabytes(usage.databaseBytes);
    panel.querySelector('#inventory-module-size').textContent = megabytes(usage.moduleBytes);
    panel.querySelector('#inventory-budget-label').textContent = `${megabytes(used)} / ${megabytes(limit)}`;
    panel.querySelector('#inventory-budget-bar').style.width = `${percent}%`;
    panel.querySelector('#inventory-budget-cycle').textContent = `Chu kỳ từ ${usage.cycleStart}`;
  }
  panel.querySelector('#inventory-sync-control').hidden = !control || state.currentUser?.role !== 'admin' || (control.productSyncAvailable && !control.activatedAt);
  panel.querySelector('#inventory-opening-control').hidden = Boolean(control?.productSyncAvailable) || Boolean(control?.activatedAt);
  const toggle = panel.querySelector('[data-inventory-action="toggle-sync"]');
  toggle.setAttribute('aria-checked', String(syncEnabled));
  toggle.textContent = switchingSync ? 'Đang xử lý…' : syncEnabled ? 'Tắt đồng bộ kho'
    : pendingOrders ? `Bật và xử lý ${pendingOrders} đơn chờ` : 'Bật đồng bộ kho';
  toggle.className = `btn ${syncEnabled ? 'btn-secondary' : 'btn-primary'}`;
  toggle.disabled = loading || saving || Boolean(draft) || switchingSync || !control?.syncAvailable;
  toggle.hidden = Boolean(control?.productSyncAvailable) && !control?.activatedAt;
  panel.querySelector('#inventory-sync-description').textContent = !control ? '' : !control.syncAvailable
    ? 'Cần cập nhật Cloud phiên bản 0089 để sử dụng nút bật/tắt đồng bộ.'
    : !control.activatedAt ? 'Chọn Kiểm kê và tích tự cập nhật theo đơn cho từng mã cần theo dõi. Không cần chờ kiểm kê hết kho. Đơn cũ được giữ làm mốc, không trừ lại số hàng đã xuất.'
      : syncEnabled ? 'Các mã theo đơn tự trừ khi bán và hoàn lại khi trả hoặc hủy. Không lập phiếu xuất tay cho những đơn đã tự trừ.'
        : pendingOrders ? `Khi bật lại, mỗi lượt xử lý tối đa 50 đơn chờ. Chỉ bật tự động sau khi xử lý hết. Không xuất tay để bù các đơn này; xử lý hàng đợi trước khi kiểm kê.`
          : 'Đang tạm dừng cập nhật tồn từ đơn hàng. Đơn phát sinh sẽ vào hàng đợi và được xử lý khi bật lại.';
  safeCreateIcons();
}


function showFilters() {
  byId('search-input').value = filters.query;
  byId('brand').value = filters.brand || '';
  byId('kind').value = filters.kind || '';
  byId('start').value = filters.start || '';
  byId('end').value = filters.end || '';
}
async function load(force = false) {
  if (!ensureSession() || loading) return;
  const generation = ++requestGeneration; const actor = sessionScope();
  loading = true; errorText = ''; draw();
  try {
    const limit = filters.mode === 'stock' ? INVENTORY_STOCK_PAGE_SIZE : INVENTORY_PAGE_SIZE;
    const data = await inventoryGateway.read({ ...filters, cursor: cursors[page], limit }, { force });
    if (generation !== requestGeneration || actor !== sessionScope()) return;
    if (!data.control || (filters.mode==='stock' && !data.summary)) throw new Error('Cần cập nhật chức năng tra cứu kho trên máy chủ.');
    loaded = data; loadedAt = Date.now();
    if (data.summary) lastSummary = data.summary;
    if (filters.mode==='movements' && !filters.start) {
      byId('start').value = data.start;
      byId('end').value = data.end;
    }
  } catch (error) {
    if (generation === requestGeneration && actor === sessionScope()) {
      loaded = null; lastSummary = null; errorText = error.message;
    }
  } finally {
    if (generation === requestGeneration && actor === sessionScope()) { loading = false; draw(); }
  }
}
function restart(force = false) {
  requestGeneration++; loading = false; page = 0; cursors = [null]; loaded = null;
  showFilters(); void load(force);
}
function applyFilters() {
  if (switchingSync || !ensureSession()) return;
  const query = byId('search-input').value.trim();
  if (filters.mode==='movements') {
    const start = byId('start').value, end = byId('end').value;
    const span = (Date.parse(end)-Date.parse(start))/86400000;
    if (!Number.isFinite(span) || span<0 || span>30) {
      showToast('Chọn ngày bắt đầu và kết thúc trong phạm vi tối đa 31 ngày.', 'warning'); return;
    }
    filters = { ...filters, query, start, end, kind:byId('kind').value };
  } else {
    const brand = byId('brand').value;
    // The default list omits unknown balances. A text search must find a new
    // code too, but explicitly filtering by brand must preserve the group.
    const searchAll = query && query!==filters.query && filters.scope==='recorded';
    filters = { ...filters, query, brand, scope:searchAll ? 'all' : filters.scope };
  }
  restart();
}
function changeView(mode, row) {
  if (mode===filters.mode) return;
  if (mode==='movements') {
    previousStock = {filters,page,cursors};
    targetLabel = row ? `${row.sku} · ${row.brand}` : '';
    filters = row ? {...movementFilters(), productId:row.product_id, ...inventoryRange(loaded.today,31)} : historyFilters;
    restart();
  } else {
    if (!filters.productId) historyFilters = filters;
    targetLabel = '';
    ({filters,page,cursors} = previousStock);
    previousStock = null;
    requestGeneration++; loading = false; loaded = null;
    showFilters(); void load();
  }
}
function onClick(event) {
  const button = event.target.closest('button');
  if (!button || button.disabled || switchingSync || !ensureSession()) return;
  const {inventoryView,tnScope,tnHistory,inventoryCount,inventoryAction:action,tnId} = button.dataset;
  if (inventoryView) return changeView(inventoryView);
  if (tnScope) {
    filters = {...filters, scope:tnScope};
    restart(); return;
  }
  const id = tnHistory || inventoryCount || tnId;
  const row = id && loaded?.rows.find(r=>r.product_id===id);
  if (id && !row) return;
  if (tnHistory) return changeView('movements',row);
  if (inventoryCount) return openDocument('count',row);
  if (action==='delete' && row && filters.mode==='stock') {
    return confirmWarehouseDelete(row, () => {
      inventoryGateway.clear();
      if (filters.brand && !state.products.some(p => p.brand===filters.brand)) filters.brand='';
      restart(true);
      renderInventoryPanel();
    });
  }
  if (action==='back') return changeView('stock');
  if (action==='unpin' || action==='clear') {
    filters = filters.mode==='stock' ? stockFilters() : movementFilters();
    targetLabel = ''; restart(); return;
  }
  if (action==='settings') {
    const settings = byId('settings');
    settings.hidden = !settings.hidden;
    button.setAttribute('aria-expanded',String(!settings.hidden)); return;
  }
  if (action==='south') return document.querySelector('.nav-link[data-target="south-inventory-panel"]')?.click();
  if (action==='receipt' || action==='issue') return openDocument(action,row);
  if (action==='refresh' && !loading) { inventoryGateway.clear(); loaded = null; showFilters(); void load(true); }
  if (action==='previous' && page>0) { page--; loaded = null; showFilters(); void load(); }
  if (action==='next' && loaded?.hasMore) { cursors[++page] = loaded.nextCursor; loaded = null; showFilters(); void load(); }
  if (action==='toggle-sync') void toggleSync();
}

function availableProducts() {
  return state.products.filter(p => p.isActive !== false && !p.isLegacy && (p.packagingName || p.packageType));
}
const productLabel = p => `${p.variantCode || p.code} · ${p.brand}`;
function lineProduct(field) {
  const matches = availableProducts().filter(p => field.dataset.pickerId
    ? String(p.id)===field.dataset.pickerId : productLabel(p)===field.value);
  return matches.length===1 ? matches[0] : null;
}
function closeDocument() {
  byId('document-host')?.remove();
  draft = null;
  draw();
}
function openDocument(kind, row = null) {
  if (saving || draft) return;
  const counting = kind==='count';
  const product = row && !counting && availableProducts().find(p => p.id===row.product_id);
  if (row && !counting && !product) {
    showToast('Danh mục chưa có mã này. Tải lại trang trước khi lập phiếu.', 'warning'); return;
  }
  draft = { requestKey: crypto.randomUUID(), kind, row }; attemptedRequest = null;
  const host = document.createElement('div');
  host.id = 'inventory-document-host';
  document.body.append(host);
  const intro = { receipt:'Cộng số lượng nhập vào tồn hiện tại. Phiếu này không ghi tiền.',
    issue:'Trừ số lượng xuất khỏi tồn. Không xuất lại hàng đã tự trừ theo đơn bán.',
    count:'Nhập tổng số thực đếm, kể cả khi bằng 0. Hệ thống sẽ tính phần chênh lệch.' };
  host.innerHTML = `<div class="modal-overlay active"><div class="modal-content inventory-document" role="dialog" aria-modal="true" aria-label="${kinds[kind]}">
    <div class="modal-header"><h3>${kinds[kind]} · Thái Nguyên</h3><button type="button" class="modal-close" aria-label="Đóng phiếu kho">&times;</button></div>
    <form id="inventory-document-form"><div class="modal-body"><p class="tn-intro">${intro[kind]}</p>
    ${counting ? `<div class="tn-count-info"><strong>${escape(row.sku)} · ${escape(row.brand)}</strong>
      <span>${escape(row.name)}</span><p id="inventory-count-baseline" role="status">Đang lấy số tồn mới nhất…</p></div>
      <div class="tn-count-fields"><label>Thực đếm (${escape(row.unit)})<input class="form-control" name="countQuantity" type="number" min="0" max="100000000" step="0.0001" placeholder="Nhập số lượng" required disabled></label>
      <label>Tồn tối thiểu<input class="form-control" name="minimumQuantity" type="number" min="0" max="100000000" step="0.0001" required disabled></label></div>
      <output id="inventory-count-result"></output>
      <label class="tn-auto-toggle" hidden><input type="checkbox" name="autoSync">Tự cập nhật mã này theo đơn bán</label>
      <p id="inventory-product-sync-note"></p>`
      : `<div id="inventory-document-lines"></div><button type="button" class="btn btn-secondary" id="inventory-add-line">+ Thêm sản phẩm</button>`}
    <label>Ghi chú<textarea class="form-control" name="note" maxlength="240" rows="2" placeholder="Lý do hoặc mã chứng từ liên quan"></textarea></label>
    <p id="inventory-document-error" class="inventory-error" role="alert" hidden></p></div>
    <div class="modal-footer"><button type="button" class="btn btn-secondary" id="inventory-close">Đóng</button>
    <button type="submit" class="btn btn-primary" id="inventory-save-document">${counting ? 'Lưu kiểm kê' : kind==='issue'?'Ghi xuất kho':'Ghi nhập kho'}</button></div></form></div></div>`;
  const close = () => { if (!saving) closeDocument(); };
  host.querySelector('.modal-close').addEventListener('click', close);
  byId('close').addEventListener('click',close);
  host.addEventListener('keydown', event => { if (event.key === 'Escape') close(); });
  byId('document-form').addEventListener('submit', saveDocument);
  if (!counting) {
    byId('add-line').addEventListener('click', () => addLine());
    addLine(product);
  } else void prepareCount(draft, host);
  draw();
}
async function prepareCount(currentDraft, host) {
  const actor = sessionScope(); const button = byId('save-document');
  const {countQuantity,minimumQuantity,autoSync} = byId('document-form').elements;
  button.disabled = true;
  try {
    const context = await inventoryGateway.countContext(currentDraft.row.product_id);
    if (draft !== currentDraft || actor !== sessionScope()) return;
    currentDraft.context = context;
    const {unit} = currentDraft.row;
    currentDraft.row = { ...currentDraft.row, quantity: context.quantity, minimum_quantity: context.minimumQuantity };
    byId('count-baseline').textContent = `Tồn hệ thống khi mở phiếu · ${quantity(context.quantity)} ${unit}`;
    countQuantity.disabled = minimumQuantity.disabled = false;
    minimumQuantity.value = context.minimumQuantity;
    const paused = Boolean(loaded?.control?.activatedAt && !context.syncEnabled);
    autoSync.closest('label').hidden = context.syncActive || paused;
    autoSync.checked = !context.syncActive && !paused;
    const update = () => {
      const result = inventoryPreview('count',context.quantity,countQuantity.value);
      byId('count-result').textContent = result ? `Chênh lệch  ${result.delta>0?'+':''}${quantity(result.delta)} ${unit}` : '';
      byId('product-sync-note').textContent = (paused
        ? 'Đồng bộ đang tạm dừng. Kiểm tra các đơn chờ trước khi chốt số đếm.'
        : context.syncActive ? 'Mã này đang theo đơn bán. Lưu kiểm kê giữ nguyên liên kết.'
        : autoSync.checked ? 'Sau khi lưu, các đơn mới sẽ tự trừ tồn Thái Nguyên. Đơn đã bán không bị trừ lại.'
        : 'Chỉ ghi số đếm ở Thái Nguyên. Đơn bán không tự trừ mã này tại đây.');
      button.textContent = autoSync.checked ? 'Lưu và bật tự động' : 'Lưu kiểm kê';
    };
    countQuantity.addEventListener('input',update);
    autoSync.addEventListener('change',update);
    update(); button.disabled = false; countQuantity.focus();
  } catch (error) {
    if (draft !== currentDraft || actor !== sessionScope()) return;
    const box = host.querySelector('#inventory-document-error'); box.textContent = error.message; box.hidden = false;
  }
}
function addLine(product) {
  const lines = byId('document-lines');
  if (!lines || lines.children.length >= 50 || saving) return;
  const line = document.createElement('div'); line.className = 'inventory-document-line';
  line.innerHTML = `<div><label>Sản phẩm</label><input class="form-control" data-inventory-product placeholder="Tìm mã, tên hoặc nhãn…" aria-label="Sản phẩm" required></div>
    <label>Số lượng<input class="form-control" data-inventory-quantity type="number" min="0.0001" max="100000000" step="0.0001" placeholder="0" required></label>
    <button type="button" class="btn btn-secondary" data-inventory-remove aria-label="Bỏ dòng">×</button>
    <output class="tn-preview"></output>`;
  const field = line.querySelector('[data-inventory-product]');
  const amount = line.querySelector('[data-inventory-quantity]');
  const output = line.querySelector('output');
  const updateButtons = () => {
    byId('add-line').disabled = lines.children.length>=50;
    lines.querySelectorAll('[data-inventory-remove]').forEach(b=>{b.disabled = lines.children.length===1;});
  };
  line.querySelector('[data-inventory-remove]').addEventListener('click', () => {
    if (lines.children.length > 1 && !saving) { line.remove(); updateButtons(); }
  });
  lines.appendChild(line); updateButtons();
  setupInputPicker(field, {
    label:'Danh sách sản phẩm',
    getOptions: () => availableProducts().map(p=>({
      id:p.id, value:productLabel(p), label:productLabel(p),
      description:[p.name,p.displaySpecification || p.packagingName || p.packageType].join(' · '),
      searchText:p.code
    })),
    emptyText:'Không tìm thấy sản phẩm phù hợp.'
  });
  let balance = null;
  function preview() {
    if (!balance) return;
    const result = inventoryPreview(draft.kind,balance.quantity,amount.value);
    const unit = balance.unit;
    const low = result && result.after<0;
    output.classList.toggle('tn-low',Boolean(low));
    const before = balance.recorded ? `Tồn ${quantity(balance.quantity)} ${unit}` : 'Chưa ghi nhận tồn';
    const after = !result ? '' : low ? ` · Thiếu ${quantity(-result.after)} ${unit}` : ` → Dự kiến ${quantity(result.after)} ${unit}`;
    output.textContent = `${balance.name} · ${before}${after}` + (balance.southern
      ? ' · Chỉ ghi ở Thái Nguyên, không thay đổi số kg Kho Miền Nam.' : balance.sync_active ? ' · Đã liên kết đơn bán' : '');
  }
  async function select() {
    balance = null;
    const selected = lineProduct(field);
    output.textContent = '';
    if (!selected) return;
    const current = draft;
    output.textContent = 'Đang kiểm tra số tồn…';
    try {
      const result = await inventoryGateway.read({mode:'stock',productId:selected.id,limit:1});
      if (draft!==current || !line.isConnected || lineProduct(field)?.id!==selected.id) return;
      balance = result.rows.find(r=>r.product_id===selected.id);
      if (!balance) throw new Error();
      preview();
    } catch {
      if (draft===current && lineProduct(field)?.id===selected.id) output.textContent = 'Chưa tải được số tồn dự kiến. Máy chủ sẽ kiểm tra khi lưu.';
    }
  }
  field.addEventListener('input',select);
  amount.addEventListener('input',preview);
  if (product) {
    field.value = productLabel(product); field.dataset.pickerId = product.id;
    void select(); amount.focus();
  } else field.focus();
}
async function saveDocument(event) {
  event.preventDefault(); if (saving || !draft || !ensureSession()) return;
  const form = event.currentTarget; const actor = sessionScope();
  const errorBox = form.querySelector('#inventory-document-error'); errorBox.hidden = true;
  try {
    const data = new FormData(form);
    const items = draft.kind === 'count'
      ? [{ productId: draft.row.product_id, quantity: Number(data.get('countQuantity')), expectedQuantity: Number(draft.row.quantity), minimumQuantity: Number(data.get('minimumQuantity')) }]
      : [...form.querySelectorAll('.inventory-document-line')].map(line => {
        const field = line.querySelector('[data-inventory-product]');
        const product = lineProduct(field);
        if (!product) throw new Error('Chọn đúng sản phẩm từ danh sách gợi ý.');
        return { productId: product.id, quantity: Number(line.querySelector('[data-inventory-quantity]').value) };
      });
    if (draft.kind === 'count' && !draft.context) throw new Error('Chờ tải mốc kiểm kê trước khi lưu.');
    const input = { requestKey: draft.requestKey, kind: draft.kind, note: String(data.get('note') || '').trim(), items };
    if (draft.kind === 'count') Object.assign(input, { countToken: draft.context.token, activateProduct: data.has('autoSync') });
    validateInventoryDocument(input);
    // An uncertain response must retry the same payload/key. A changed form
    // cannot accidentally create a second voucher after a network timeout.
    if (attemptedRequest && attemptedRequest !== JSON.stringify(input)) throw new Error('Phiếu đã được gửi. Giữ nguyên nội dung để thử lại; kiểm tra lịch sử trước khi tạo phiếu khác.');
    attemptedRequest = JSON.stringify(input);
    saving = true; form.querySelector('#inventory-save-document').disabled = true;
    if (draft.kind === 'count') await inventoryGateway.countProduct(input);
    else await inventoryGateway.post(input);
    if (actor !== sessionScope() || !form.isConnected) return;
    closeDocument();
    showToast(input.activateProduct ? 'Đã lưu kiểm kê và bật tự động theo đơn.' : 'Đã lưu phiếu ' + kinds[input.kind].toLowerCase() + '.');
    if (filters.mode==='stock' && !['unrecorded','low'].includes(filters.scope)) {
      loaded = null;
      await load(true);
    } else {
      if (filters.mode==='stock') filters.scope = 'recorded';
      else { filters = movementFilters(); targetLabel = ''; }
      restart(true);
    }
  } catch (error) {
    if (actor === sessionScope()) {
      if (error.definitive) attemptedRequest = null;
      errorBox.textContent = error.message; errorBox.hidden = false;
      errorBox.scrollIntoView({block:'nearest'});
    }
  } finally {
    if (actor === sessionScope()) { saving = false; const button = form.querySelector('#inventory-save-document'); if (button) button.disabled = false; draw(); }
  }
}
async function toggleSync() {
  if (loading || saving || draft || switchingSync || !loaded?.control?.syncAvailable || state.currentUser?.role !== 'admin') return;
  const control = loaded.control;
  const enabled = !control.syncEnabled;
  const acknowledgeOpening = document.getElementById('inventory-opening-ack').checked;
  if (enabled && !control.activatedAt && !acknowledgeOpening) { showToast('Cần xác nhận đã đối chiếu tồn đầu kỳ.', 'warning'); return; }
  switchingSync = true; draw();
  const actor = sessionScope();
  try {
    const result = await inventoryGateway.setSync(enabled, { acknowledgeOpening });
    if (actor !== sessionScope()) return;
    loaded.control = { ...loaded.control, activatedAt: result.activatedAt, syncEnabled: result.enabled,
      pendingOrders: result.pendingOrders, syncUpdatedAt: result.updatedAt };
    showToast(result.enabled ? 'Đã bật đồng bộ kho.' : enabled
      ? `Đã xử lý ${result.processed} đơn. Còn ${result.pendingOrders} đơn chờ; bấm tiếp để hoàn tất.`
      : 'Đã tắt đồng bộ kho. Đơn mới sẽ được lưu vào hàng đợi.');
    await load(true);
  }
  catch (error) { if (actor === sessionScope()) showToast(escape(error.message), 'danger'); }
  finally { if (actor === sessionScope()) { switchingSync = false; draw(); } }
}

// Exposed for the local capacity report without loading any cloud history.
export const inventoryCapacityEstimate = estimateInventoryUsage();
