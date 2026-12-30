import { customerSaveIssue, showCustomerNotice } from './customer-notice.js?v=20261230-purchase-tn-v1';
import { state } from '../state.js';
import { showToast, formatCurrency, formatNumber, formatPhoneNumber, safeCreateIcons, getColorPercentFromCode, calculateColorMarkedUpPrice, isSameUser, getProvinceNameByCode, PROVINCES, makeSelectSearchable, docSoTienBangChu, getUserCompanyId, getRevenueAttributes, getBrandById, getBrandName, getCompanyName, getCustomerName, getUserById, getUserDisplayName, getPricelistName } from '../utils.js';
import { dbSaveOrder, dbCreateQuickCustomer, dbFindCustomersByPhone, dbConfirmOrder, dbAmendOrder, dbFetchOrderDebtSnapshot, dbLoadCustomerAssignedPricing, dbRefreshCustomerFinancialState, dbRefreshOrderById, dbSearchInvoiceCustomers, dbFetchInvoiceCustomerDetail, dbSearchInvoiceProducts, dbFetchInvoiceProductFamily, cacheOrdersLocally, cacheCustomersLocally, isCloudActive, dbSyncOrderServerTime } from '../services/supabase.js?v=20261230-purchase-tn-v1';
import { renderAll, switchTab } from '../main.js?v=20261230-purchase-tn-v1';
import { populatePricelistsDropdowns } from './pricelists.js?v=20261230-purchase-tn-v1';
import { generateUniqueCustomerCode } from './customers.js?v=20261230-purchase-tn-v1';
import { addCashbookTransaction } from './so_quy.js?v=20261230-purchase-tn-v1';
import { getStandardPriceList, getApplicablePriceList, resolveCustomerProductPrice, normalizePriceListType, PRICE_LIST_TYPES, filterPriceListsForUser, canUserViewPriceList, canUserUsePriceListForCustomer, isDealerPrivatePriceList, isUsableResolvedPrice, shouldOverrideWithGlobalCustomerPriceList } from '../domain/pricing.js?v=20261230-purchase-tn-v1';
import { normalizeCustomerPhone } from '../domain/customer-query.js';
import { isPrintOnlyPriceList, parseInvoicePercent, requiresOrderSaveApproval, sanitizeInvoicePercentInput, supportsInvoiceLineDiscount } from '../domain/invoice-discount.js?v=20261230-purchase-tn-v1';
import { buildProductFamilies, buildVariantSnapshot, normalizeCatalogText, searchProductFamilies, shouldAutoSelectVariant, variantSpecification } from '../domain/product-catalog.js?v=20261230-purchase-tn-v1';
import { chargeCustomerDebt, getOrderOutstandingAmount } from '../domain/customer-debt.js?v=20261230-purchase-tn-v1';
import { getOrderDisplayCode } from '../domain/order-display.js';
import { canAdjustOrderBusinessDate, currentBusinessDateTimeInputValue, resolveOrderBusinessDateTimeForSave, getOrderServerTime, formatOrderBusinessDateTime } from '../domain/order-business-date.js?v=20261230-purchase-tn-v1';
import { reorderOrderItems } from '../domain/order-edit.js?v=20261230-purchase-tn-v1';
import { inferSouthBase, southOrderBase } from '../domain/south-order-base.js?v=20261230-purchase-tn-v1';
import { isActiveUser } from '../domain/user-status.js?v=20261230-purchase-tn-v1';
import { checkOrderBrands } from '../domain/order-brand.js?v=20261230-purchase-tn-v1';

let currentOrderToPrint = null;
let printRequest = 0;
let readOnlyInvoice = null;
let lastFinalizedOrder = null;
let isSavingOrder = false;
let quickCustomerSession = 0;
let selectedProductFamilyKey = '';
let selectedProductFamilyScope = '';
let invoiceProductSearchSequence = 0;
let invoiceProductSearchTimer = null;
let invoiceProductSearchPromise = null;
let invoiceProductSearchPromiseKey = '';
let invoiceProductSearchResolvedQuery = '';
let invoiceProductSearchScope = '';
let invoiceSearchProducts = [];
let invoiceProductSearchHasMore = false;
let invoiceProductSearchNextCursor = null;
let invoiceProductSearchLoadingMore = false;
let invoiceProductSearchLoadMoreError = '';
let invoiceCustomerSearchSequence = 0;
let invoiceCustomerSearchTimer = null;
const ORDER_IDEMPOTENCY_STORAGE_KEY = 'billing_pending_order_idempotency_key';
const ORDER_PENDING_ID_STORAGE_KEY = 'billing_pending_order_id';
const INVOICE_SEARCH_DELAY_MS = 250;

function invoiceSearchScope() {
  const actor = state.currentUser || {};
  return [actor.authUserId || actor.id || '', actor.role || '', actor.username || ''].join(':');
}

function invoiceProductScope() {
  return [invoiceSearchScope(), state.activeCustomerId || '', state.activeCustomerBrand || ''].join('\u0000');
}

function invoiceProductEmptyMessage() {
  const brand = getBrandById(state.activeCustomerBrand)?.name || state.activeCustomerBrand;
  return brand && !['tat ca', 'all'].includes(normalizeCatalogText(brand))
    ? `Không tìm thấy sản phẩm thuộc nhãn "${brand}"`
    : 'Không tìm thấy sản phẩm';
}

function escapeInvoiceHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function resetInvoiceProductSearch() {
  invoiceProductSearchSequence += 1;
  clearTimeout(invoiceProductSearchTimer);
  invoiceProductSearchTimer = null;
  invoiceProductSearchResolvedQuery = '';
  invoiceProductSearchScope = '';
  invoiceSearchProducts = [];
  invoiceProductSearchHasMore = false;
  invoiceProductSearchNextCursor = null;
  invoiceProductSearchLoadingMore = false;
  invoiceProductSearchLoadMoreError = '';
  selectedProductFamilyKey = '';
  selectedProductFamilyScope = '';
  const input = document.getElementById('invoice-product-search');
  input?.removeAttribute('data-selected-family-key');
  input?.removeAttribute('data-matched-variant-id');
  input?.removeAttribute('data-exact-variant-id');
  const suggestions = document.getElementById('invoice-product-suggestions');
  if (suggestions) suggestions.style.display = 'none';
}

function resetInvoiceCustomerSearch() {
  invoiceCustomerSearchSequence += 1;
  clearTimeout(invoiceCustomerSearchTimer);
  invoiceCustomerSearchTimer = null;
}

export function resetInvoiceLookupSession() {
  quickCustomerSession++;
  resetInvoiceProductSearch();
  resetInvoiceCustomerSearch();
  invoiceProductSearchPromise = null;
  invoiceProductSearchPromiseKey = '';
  currentOrderToPrint = null;
  readOnlyInvoice = null;
  printRequest++;
  lastFinalizedOrder = null;
  const customerInput = document.getElementById('invoice-customer-search');
  if (customerInput) {
    customerInput.value = '';
    delete customerInput.dataset.selectedCustomerName;
  }
  const customerId = document.getElementById('invoice-customer-id');
  if (customerId) customerId.value = '';
  const suggestions = document.getElementById('invoice-customer-suggestions');
  if (suggestions) suggestions.style.display = 'none';
}

function abbreviateSalesPosition(position = '') {
  const raw = String(position || '').trim();
  if (/^[A-ZĐ]{2,8}$/u.test(raw)) return raw;
  const normalized = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').toLowerCase();
  if (normalized.includes('giam doc') && normalized.includes('kinh doanh')) return 'GĐKD';
  if (normalized.includes('truong phong') && normalized.includes('kinh doanh')) return 'TPKD';
  if (normalized.includes('pho phong') && normalized.includes('kinh doanh')) return 'PPKD';
  return 'NVKD';
}

function formatSalesManagerPrintLabel(managerId) {
  const manager = getUserById(managerId, state.users);
  const managerName = getUserDisplayName(managerId, managerId || 'N/A', state.users);
  return `${abbreviateSalesPosition(manager?.position)}: ${managerName}`;
}

export function syncInvoiceBusinessDateControl(value = null, isReadOnly = false, autoRefreshOnSave = false) {
  const group = document.getElementById('invoice-business-date-group');
  const input = document.getElementById('invoice-business-date');
  if (!group || !input) return;
  const allowed = canAdjustOrderBusinessDate(state.currentUser);
  group.style.display = allowed ? 'block' : 'none';
  input.disabled = !allowed || isReadOnly;
  const currentMax = currentBusinessDateTimeInputValue();
  input.max = value && value > currentMax ? value : currentMax;
  input.value = value || input.value || currentMax;
  input.dataset.autoRefreshOnSave = String(Boolean(autoRefreshOnSave && !isReadOnly));
  if (autoRefreshOnSave && !getOrderServerTime()) input.value = input.max = '';
  if (isCloudActive && !isReadOnly) {
    void refreshInvoiceServerClock().catch(() => {});
  }
}

let invoiceClockTimer;
export async function refreshInvoiceServerClock(force = false) {
  const now = await dbSyncOrderServerTime({ force });
  paintInvoiceClock(now);
  scheduleInvoiceClock(now);
  return now;
}

function paintInvoiceClock(now) {
  if (!now) return;
  const current = currentBusinessDateTimeInputValue(now);
  const label = document.getElementById('current-date-lbl');
  if (label) label.textContent = current.slice(0, 10).split('-').reverse().join('/');
  const input = document.getElementById('invoice-business-date');
  if (!input || input.disabled) return;
  input.max = current;
  if (input.dataset.autoRefreshOnSave === 'true' && document.activeElement !== input && input.value !== current) {
    input.value = current;
  }
}

function scheduleInvoiceClock(now) {
  clearTimeout(invoiceClockTimer);
  // Tick at the next server minute without querying Supabase every minute.
  invoiceClockTimer = window.setTimeout(() => {
    if (!state.currentUser || !isCloudActive) return;
    const current = getOrderServerTime();
    paintInvoiceClock(current);
    scheduleInvoiceClock(current);
  }, 60010 - (now.getTime() % 60000));
}

function createClientUuid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function getPendingOrderIdentity() {
  let key = sessionStorage.getItem(ORDER_IDEMPOTENCY_STORAGE_KEY);
  let orderId = sessionStorage.getItem(ORDER_PENDING_ID_STORAGE_KEY);
  // Older builds stored only the key and generated a different order id on
  // every click. Rotate that incomplete legacy pair once to prevent a 409.
  if (!key || !orderId) {
    key = createClientUuid();
    orderId = `DRAFT-${createClientUuid()}`;
    sessionStorage.setItem(ORDER_IDEMPOTENCY_STORAGE_KEY, key);
    sessionStorage.setItem(ORDER_PENDING_ID_STORAGE_KEY, orderId);
  }
  return { key, orderId };
}

function clearPendingOrderIdempotencyKey() {
  sessionStorage.removeItem(ORDER_IDEMPOTENCY_STORAGE_KEY);
  sessionStorage.removeItem(ORDER_PENDING_ID_STORAGE_KEY);
}

export function getActiveInvoiceDiscount(brand) {
  // Bảng giá mới lưu đơn giá SKU trực tiếp. Chiết khấu dòng là nghiệp vụ riêng,
  // không còn được suy ra từ brand_discounts của bảng giá cũ.
  return 0;
}

function activeInvoicePriceListSupportsDiscount() {
  const selectedId = document.getElementById('invoice-pricelist-select')?.value || '';
  if (!selectedId || selectedId === 'retail') return false;
  const priceLists = [...(state.allPricelists || []), ...(state.pricelists || [])];
  const selected = priceLists.find(priceList => String(priceList.id) === String(selectedId));
  if (supportsInvoiceLineDiscount(selected)) return true;

  // Legacy drafts may only retain the price-list name on each line.
  return (state.invoiceItems || []).some(item => String(item.priceListName || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().includes('thi truong'));
}

function getProductId(product) {
  return product.id || product.code;
}

function getOrderItemVariantCode(item) {
  return item.variantCode || item.variantCodeSnapshot || item.productCode || item.code || '';
}

function getOrderItemSpecification(item) {
  const immutableSnapshot = item.specificationSnapshot || item.weightOrVolumeSnapshot;
  if (immutableSnapshot) return immutableSnapshot;

  const directParts = [
    item.packagingName || item.packagingNameSnapshot || item.package,
    item.weightOrVolume ?? item.packageWeight,
    item.unitName || item.packageWeightUnit
  ].filter(value => value !== null && value !== undefined && value !== '');
  if (directParts.length > 1) return directParts.join(' ').trim();

  const variant = (state.products || []).find(product =>
    (item.variantId && product.id === item.variantId) ||
    product.code === getOrderItemVariantCode(item)
  );
  if (variant) {
    const currentSpecification = variantSpecification(variant);
    if (currentSpecification) return currentSpecification;

    const legacyPackage = item.package;
    if (legacyPackage === 'Bo') {
      return [
        variant.weightLon ? `Lon: ${variant.weightLon}` : '',
        variant.weightBao ? `Bao: ${variant.weightBao}` : ''
      ].filter(Boolean).join(' + ') || 'Bộ';
    }
    const legacyWeights = {
      Thung: variant.weightThung,
      Lon: variant.weightLon,
      Hop: variant.weightHop,
      Bao: variant.weightBao,
      Tui: variant.weightTui
    };
    const legacyLabels = { Thung: 'Thùng', Lon: 'Lon', Hop: 'Hộp', Bao: 'Bao', Tui: 'Túi' };
    if (legacyPackage && (legacyWeights[legacyPackage] || legacyLabels[legacyPackage])) {
      return [legacyLabels[legacyPackage] || legacyPackage, legacyWeights[legacyPackage]].filter(Boolean).join(' ');
    }
  }
  return directParts.join(' ').trim() || 'N/A';
}

const isTint = item => (item?.product?.brand || item?.brand) === 'Tinh màu';

function resolveProductPrice(product) {
  const productId = getProductId(product);
  if (isTint(product)) {
    const lists = state.allPricelists?.length ? state.allPricelists : state.pricelists;
    const common = getStandardPriceList(lists);
    const resolved = resolveCustomerProductPrice({
      productId, requestedPriceListId: common?.id, priceLists: common ? [common] : [],
      priceListItems: state.allPriceListItems?.length ? state.allPriceListItems : state.priceListItems
    });
    return resolved.price > 0 ? resolved : { ...resolved, status: 'missing', price: null };
  }
  const selectedId = document.getElementById('invoice-pricelist-select')?.value || '';
  const customer = state.activeCustomerId ? state.customers.find(c => c.id === state.activeCustomerId) : null;
  if (selectedId === 'retail') {
    return { status: 'missing', price: null, priceListId: null, priceListName: '', source: 'manual_override' };
  }
  const customerForPricing = isExplicitInvoicePriceListOverride() && selectedId ? null : customer;
  // Bảng giá gán cho khách có thể là bảng nội bộ/legacy và không nằm trong
  // dropdown của Sale, nhưng vẫn phải được dùng để tính giá của khách đó.
  const priceListsForPricing = customerForPricing
    ? (state.allPricelists.length ? state.allPricelists : state.pricelists)
    : filterPriceListsForUser(state.pricelists, state.currentUser);
  return resolveCustomerProductPrice({
    productId,
    customer: customerForPricing,
    requestedPriceListId: selectedId,
    priceLists: priceListsForPricing,
    priceListItems: customerForPricing && state.allPriceListItems.length
      ? state.allPriceListItems
      : state.priceListItems
  });
}

function invoicePricingIsUnavailable() {
  if (!isCloudActive) return false;
  const actorId = String(state.currentUser?.authUserId || state.currentUser?.id || '');
  return !actorId || state.pricingSnapshotActorId !== actorId
    || state.pricingSnapshotRole !== String(state.currentUser?.role || '')
    || !state.pricingSnapshotComplete;
}

function warnIfInvoicePricingUnavailable() {
  if (!invoicePricingIsUnavailable()) return false;
  const failed = state.cloudLoadStatus?.pricelists?.status === 'error';
  showToast(failed
    ? 'Không tải được bảng giá. Hãy bấm “Thử tải lại” rồi chọn sản phẩm.'
    : 'Đang tải bảng giá. Vui lòng chờ rồi chọn sản phẩm.', failed ? 'danger' : 'warning');
  return true;
}

function isExplicitInvoicePriceListOverride() {
  const select = document.getElementById('invoice-pricelist-select');
  return Boolean(
    select?.dataset.explicitOverride === 'true'
    && select.value
    && select.value !== 'retail'
  );
}

function getSelectedInvoicePriceListId() {
  return document.getElementById('invoice-pricelist-select')?.value || '';
}

function getSelectedInvoicePriceList() {
  const selectedId = getSelectedInvoicePriceListId();
  return selectedId && selectedId !== 'retail'
    ? (state.pricelists || []).find(priceList => priceList.id === selectedId) || null
    : null;
}

function isPrintOnlyInvoiceMode() {
  if (isPrintOnlyPriceList(getSelectedInvoicePriceList())) return true;
  const priceLists = [...(state.allPricelists || []), ...(state.pricelists || [])];
  return (state.invoiceItems || []).some(item => {
    const priceList = priceLists.find(candidate => String(candidate.id) === String(item.priceListId || ''));
    return isPrintOnlyPriceList(priceList);
  });
}

function invoiceBrandIssue(customer = null) {
  if (readOnlyInvoice || !state.invoiceItems.length) return null;
  const dealer = customer || (state.activeCustomerId && state.customers.find(c => c.id === state.activeCustomerId));
  const quick = !customer && state.isQuickCustomerMode;
  const assigned = quick ? document.getElementById('quick-cust-assigned-brand')?.value
    : dealer?.assignedBrand ?? state.activeCustomerBrand;
  const issue = checkOrderBrands(state.invoiceItems, assigned, state.brands);
  if (!issue) return null;
  const name = quick ? document.getElementById('quick-cust-name')?.value : dealer?.name;
  const lines = issue.errors.slice(0, 5).map(e =>
    `• Dòng ${e.index + 1} — ${e.code} (${e.brand || 'chưa rõ nhãn'})`);
  if (issue.errors.length > 5) lines.push(`… và ${issue.errors.length - 5} dòng khác.`);
  const message = [name, issue.reason, ...lines, 'Hãy kiểm tra các dòng tô đỏ hoặc chọn lại khách hàng trước khi lưu.']
    .filter(Boolean).join('\n');
  return { ...issue, title: 'Kiểm tra nhãn sản phẩm', message };
}

function warnInvoiceBrand(customer) {
  const issue = invoiceBrandIssue(customer);
  if (issue) void showCustomerNotice(issue);
  return Boolean(issue);
}

function syncInvoicePersistenceActions(issue = invoiceBrandIssue()) {
  const printOnly = isPrintOnlyInvoiceMode();
  const brandNotice = document.getElementById('invoice-brand-notice');
  if (brandNotice) {
    brandNotice.hidden = !issue;
    brandNotice.textContent = issue ? issue.reason + ' Kiểm tra các dòng tô đỏ để lưu đơn.' : '';
  }
  const saveBtn = document.getElementById('btn-save-order');
  const draftBtn = document.getElementById('btn-draft-order');
  const notice = document.getElementById('invoice-print-only-notice');
  [saveBtn, draftBtn].forEach(button => {
    if (!button || button.style.display === 'none' || isSavingOrder) return;
    button.disabled = printOnly || Boolean(issue);
    button.title = issue?.reason || (printOnly ? 'Bảng giá này chỉ được phép in, chưa được Kế toán cho phép lưu.' : '');
  });
  if (notice) notice.style.display = printOnly ? 'block' : 'none';
}

function isManualInvoicePriceMode() {
  return getSelectedInvoicePriceListId() === 'retail';
}

function canApproveManualInvoicePricing() {
  return ['admin', 'accounting'].includes(state.currentUser?.role);
}

function isTradeTermsDiscountPriceList(priceList = getSelectedInvoicePriceList()) {
  const label = `${priceList?.name || ''} ${priceList?.code || ''}`.toLowerCase();
  return label.includes('tt 20/07/2026') || label.includes('tt 20-07-2026') || label.includes('tt 20.07.2026');
}

function isUsingCustomerDefaultPriceList(customer) {
  if (!customer) return true;
  const selectedId = getSelectedInvoicePriceListId();
  if (!selectedId || selectedId === 'retail') return false;
  const applicable = getApplicablePriceList(
    customer,
    state.allPricelists.length ? state.allPricelists : state.pricelists
  );
  return applicable.priceList?.id === selectedId;
}

function canPersistCurrentInvoicePricing() {
  // Admin and Accounting may deliberately use the manual-price workflow for
  // an existing customer. Sale keeps the existing customer price-list rules.
  if (isManualInvoicePriceMode() && canApproveManualInvoicePricing()) return true;
  if (isExplicitInvoicePriceListOverride()) {
    const selected = getSelectedInvoicePriceList();
    const isApprovedRestrictedList = requiresOrderSaveApproval(selected)
      && selected?.isPrintOnly === false;
    return Boolean(
      selected
      && (
        normalizePriceListType(selected.type, selected.customerId) === PRICE_LIST_TYPES.GENERAL
        || isApprovedRestrictedList
      )
      && !selected.customerId
      && !selected.customerGroupId
      && canUserViewPriceList(state.currentUser, selected)
    );
  }
  if (!state.activeCustomerId || state.isQuickCustomerMode) return true;
  const customer = state.customers.find(item => item.id === state.activeCustomerId);
  return isUsingCustomerDefaultPriceList(customer);
}

function shouldRequestAuthoritativePriceListOverride() {
  const selected = getSelectedInvoicePriceList();
  if (!selected || isPrintOnlyPriceList(selected)) return false;
  const customer = state.activeCustomerId
    ? state.customers.find(item => item.id === state.activeCustomerId)
    : null;
  return shouldOverrideWithGlobalCustomerPriceList({
    priceList: selected,
    customer,
    explicitlySelected: isExplicitInvoicePriceListOverride()
  });
}

function getInvoiceProductFamilies(productsOverride = null) {
  const products = productsOverride || (isCloudActive
    && invoiceProductSearchResolvedQuery
    && invoiceProductSearchScope === invoiceProductScope()
    ? invoiceSearchProducts
    : state.products || []);
  let variants = products.filter(product =>
    product?.id &&
    (product.packageType || product.packagingName) &&
    !product.isLegacy &&
    product.isActive !== false
  );
  if (!['', 'tat ca', 'all'].includes(normalizeCatalogText(state.activeCustomerBrand))) {
    const selectedBrand = getBrandById(state.activeCustomerBrand);
    const selectedName = normalizeCatalogText(selectedBrand?.name || state.activeCustomerBrand);
    variants = variants.filter(product => {
      const brand = getBrandById(product.brandId) || getBrandById(product.brand);
      const name = normalizeCatalogText(brand?.name || product.brand);
      const isFestiva = ['festivanano', 'festiva'].includes(name.replace(/\s/g, ''));
      return isFestiva || name === 'tinh mau' || (selectedBrand && brand?.id === selectedBrand.id) || name === selectedName;
    });
  }
  return buildProductFamilies(variants);
}

function getLocalInvoiceProductMatches(query) {
  return searchProductFamilies(getInvoiceProductFamilies(state.products || []), query).slice(0, 30);
}

function renderInvoiceProductSuggestions(list, input, matches, message = '', hasMore = false) {
  if (!list || !input) return;
  if (!input.value.trim()) {
    list.style.display = 'none';
    return;
  }
  if (!matches.length) {
    const emptyMessage = hasMore
      ? 'Chưa thấy sản phẩm trong các kết quả đã tải.'
      : message || invoiceProductEmptyMessage();
    list.innerHTML = `<li class="suggestion-item" style="color: var(--text-muted); cursor: default;">${escapeInvoiceHtml(emptyMessage)}</li>`;
  } else {
    list.innerHTML = matches.map((family, index) => {
      const matchedVariant = family.variants.find(variant => variant.id === family.matchedVariantId);
      return `
        <li class="suggestion-item" data-family-index="${index}" style="text-align: left; display: flex; justify-content: space-between; align-items: center; width: 100%;">
          <div class="suggestion-info" style="text-align: left; align-items: flex-start; display: flex; flex-direction: column;">
            <span class="suggestion-code" style="font-weight: 700; color: var(--text-primary); font-size: 0.8rem;">${escapeInvoiceHtml(family.baseCode)}</span>
            <span class="suggestion-name" style="color: var(--text-secondary); font-size: 0.85rem;">${escapeInvoiceHtml(family.name)}</span>
            <span style="color: var(--text-muted); font-size: 0.75rem;">
              ${matchedVariant
                ? `Khớp ${escapeInvoiceHtml(matchedVariant.code)} • ${escapeInvoiceHtml(variantSpecification(matchedVariant))}`
                : `Có ${family.variants.length} quy cách`}
            </span>
          </div>
          <span class="suggestion-brand-badge" style="font-size: 0.7rem; padding: 2px 8px; border-radius: 6px; background: rgba(34, 197, 94, 0.15); color: #047857; border: 1px solid rgba(34, 197, 94, 0.3);">${escapeInvoiceHtml(family.brand)}</span>
        </li>`;
    }).join('');
  }
  if (invoiceProductSearchLoadMoreError) {
    list.insertAdjacentHTML('beforeend', `<li class="suggestion-item" style="color: var(--color-danger, #b91c1c); cursor: default;">${escapeInvoiceHtml(invoiceProductSearchLoadMoreError)}</li>`);
  }
  if (hasMore) {
    const loadMoreLabel = invoiceProductSearchLoadingMore ? 'Đang tải thêm sản phẩm…' : 'Tải thêm kết quả';
    list.insertAdjacentHTML('beforeend', `<li class="suggestion-item" data-load-more-products role="button" tabindex="0" aria-disabled="${invoiceProductSearchLoadingMore}" style="color: var(--color-primary); font-weight: 600; justify-content: center; cursor: ${invoiceProductSearchLoadingMore ? 'wait' : 'pointer'};">${loadMoreLabel}</li>`);
  }
  list.style.display = 'block';
  const renderedScope = invoiceProductScope();
  const renderedSequence = invoiceProductSearchSequence;
  list.querySelectorAll('.suggestion-item[data-family-index]').forEach(item => {
    item.addEventListener('click', () => {
      if (renderedScope !== invoiceProductScope()
          || renderedSequence !== invoiceProductSearchSequence) return;
      const family = matches[Number(item.dataset.familyIndex)];
      if (!family) return;
      invoiceProductSearchSequence += 1;
      clearTimeout(invoiceProductSearchTimer);
      selectedProductFamilyKey = family.key;
      selectedProductFamilyScope = renderedScope;
      input.value = family.baseCode;
      input.setAttribute('data-selected-family-key', family.key);
      input.setAttribute('data-matched-variant-id', family.matchedVariantId || '');
      input.setAttribute('data-exact-variant-id', family.matchRank === 0 ? family.matchedVariantId || '' : '');
      list.style.display = 'none';
      void addProductToInvoice();
    });
  });
  const loadMoreItem = list.querySelector('[data-load-more-products]');
  if (loadMoreItem) {
    const loadMore = () => {
      if (invoiceProductSearchLoadingMore) return;
      void loadMoreInvoiceProductSuggestions(input.value.trim(), renderedSequence, renderedScope, input, list);
    };
    loadMoreItem.addEventListener('click', loadMore);
    loadMoreItem.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        loadMore();
      }
    });
  }
}

function lookupInvoiceProducts(query, scope, cursor = null) {
  const cursorKey = cursor ? `${cursor.code || ''}\u0000${cursor.id || ''}` : '';
  const key = `${scope}\u0000${query}\u0000${cursorKey}`;
  if (invoiceProductSearchPromise && invoiceProductSearchPromiseKey === key) {
    return invoiceProductSearchPromise;
  }
  const promise = dbSearchInvoiceProducts(query, { limit: 40, cursor, brand: state.activeCustomerBrand });
  invoiceProductSearchPromise = promise;
  invoiceProductSearchPromiseKey = key;
  promise.finally(() => {
    if (invoiceProductSearchPromise === promise) {
      invoiceProductSearchPromise = null;
      invoiceProductSearchPromiseKey = '';
    }
  }).catch(() => {});
  return promise;
}

async function refreshInvoiceProductSuggestions(query, sequence, input, list) {
  const scope = invoiceProductScope();
  try {
    const products = await lookupInvoiceProducts(query, scope);
    if (sequence !== invoiceProductSearchSequence || scope !== invoiceProductScope()
        || input.value.trim() !== query) return false;
    invoiceSearchProducts = Array.isArray(products) ? products : [];
    invoiceProductSearchHasMore = products?.hasMore === true;
    invoiceProductSearchNextCursor = products?.nextCursor || null;
    invoiceProductSearchLoadMoreError = '';
    invoiceProductSearchResolvedQuery = query;
    invoiceProductSearchScope = scope;
    renderInvoiceProductSuggestions(
      list, input,
      searchProductFamilies(getInvoiceProductFamilies(), query),
      '', invoiceProductSearchHasMore
    );
    return true;
  } catch (error) {
    if (sequence === invoiceProductSearchSequence && scope === invoiceProductScope()
        && input.value.trim() === query) {
      renderInvoiceProductSuggestions(list, input, getLocalInvoiceProductMatches(query),
        'Không tải được sản phẩm. Hãy thử lại.');
    }
    return false;
  }
}

async function loadMoreInvoiceProductSuggestions(query, sequence, scope, input, list) {
  if (!query || !invoiceProductSearchHasMore || !invoiceProductSearchNextCursor
      || invoiceProductSearchLoadingMore) return;
  invoiceProductSearchLoadingMore = true;
  invoiceProductSearchLoadMoreError = '';
  const renderCurrentResults = () => renderInvoiceProductSuggestions(
    list, input,
    searchProductFamilies(getInvoiceProductFamilies(), query),
    '', invoiceProductSearchHasMore
  );
  renderCurrentResults();
  try {
    const page = await lookupInvoiceProducts(query, scope, invoiceProductSearchNextCursor);
    if (sequence !== invoiceProductSearchSequence || scope !== invoiceProductScope()
        || input.value.trim() !== query) return;
    const merged = new Map(invoiceSearchProducts.map(product => [String(product.id), product]));
    for (const product of Array.isArray(page) ? page : []) {
      merged.set(String(product.id), product);
    }
    invoiceSearchProducts = [...merged.values()];
    invoiceProductSearchHasMore = page?.hasMore === true;
    invoiceProductSearchNextCursor = page?.nextCursor || null;
  } catch (error) {
    if (sequence === invoiceProductSearchSequence && scope === invoiceProductScope()
        && input.value.trim() === query) {
      invoiceProductSearchLoadMoreError = 'Không tải thêm được sản phẩm. Hãy thử lại.';
    }
  } finally {
    if (sequence === invoiceProductSearchSequence && scope === invoiceProductScope()
        && input.value.trim() === query) {
      invoiceProductSearchLoadingMore = false;
      renderCurrentResults();
    }
  }
}

async function completeInvoiceProductFamily(family, preferredVariantId, exactVariantId, scope, sequence) {
  if (!isCloudActive) return family;
  const representativeId = family.variants.find(variant => variant.id === preferredVariantId)?.id
    || family.variants[0]?.id;
  if (!representativeId) return null;
  try {
    const result = await dbFetchInvoiceProductFamily(representativeId, { limit: 50 });
    if (scope !== invoiceProductScope() || sequence !== invoiceProductSearchSequence) return null;
    const rows = Array.isArray(result?.data) ? result.data : [];
    if (result?.hasMore) {
      const exactVariant = [...rows, ...family.variants].find(variant => variant.id === exactVariantId);
      if (exactVariant) {
        addVariantToInvoice(exactVariant);
      } else {
        showToast('Dòng sản phẩm có hơn 50 quy cách. Hãy nhập đúng mã SKU để chọn.', 'warning');
      }
      return null;
    }
    const complete = getInvoiceProductFamilies(rows).find(candidate =>
      candidate.variants.some(variant => variant.id === representativeId));
    if (complete) return complete;
    showToast('Không tải được quy cách của sản phẩm này. Hãy thử lại.', 'warning');
    return null;
  } catch (error) {
    if (scope !== invoiceProductScope() || sequence !== invoiceProductSearchSequence) return null;
    // A cached local catalog still supports offline order drafting. A product
    // seen only through server search needs the complete family to avoid
    // silently dropping other active variants from the picker.
    const localIds = new Set((state.products || []).map(product => product.id));
    if (family.variants.every(variant => localIds.has(variant.id))) return family;
    showToast('Không tải được các quy cách của sản phẩm. Hãy thử lại khi có mạng.', 'warning');
    return null;
  }
}

function closeVariantPicker() {
  document.getElementById('invoice-variant-modal')?.classList.remove('active');
  document.body.classList.remove('invoice-variant-open');
}

function addVariantToInvoice(variant) {
  if (warnIfInvoicePricingUnavailable()) return false;
  if (!variant?.id || !(variant.packageType || variant.packagingName) || variant.isLegacy || variant.isActive === false) {
    showToast('Quy cách này đã ngừng áp dụng hoặc không hợp lệ.', 'warning');
    return false;
  }

  const resolvedPrice = resolveProductPrice(variant);
  if (!isUsableResolvedPrice(resolvedPrice)) {
    showToast(`SKU "${variant.code}" chưa có giá trong bảng giá đang áp dụng.`, 'warning');
    return false;
  }

  const price = Number(resolvedPrice.price);
  const snapshot = buildVariantSnapshot(variant);
  state.invoiceItems.push({
    product: variant,
    ...snapshot,
    brand: variant.brand || 'Nano10*',
    package: snapshot.packagingName,
    packageWeight: snapshot.weightOrVolume,
    colorCode: '',
    colorPercent: 0,
    quantity: 1,
    discountPercent: getActiveInvoiceDiscount(variant.brand),
    price,
    unitPrice: price,
    listPrice: price,
    priceListId: resolvedPrice.priceListId,
    priceListName: resolvedPrice.priceListName,
    priceSource: resolvedPrice.source,
    notes: ''
  });

  showToast(`Đã thêm ${variant.code} - ${variantSpecification(variant)}.`);
  closeVariantPicker();
  const searchInput = document.getElementById('invoice-product-search');
  if (searchInput) {
    searchInput.value = '';
    searchInput.removeAttribute('data-selected-family-key');
    searchInput.removeAttribute('data-matched-variant-id');
    searchInput.removeAttribute('data-exact-variant-id');
  }
  resetInvoiceProductSearch();
  selectedProductFamilyKey = '';
  renderInvoiceTable();
  if (state.activeCustomerId || state.isQuickCustomerMode) warnInvoiceBrand();
  searchInput?.focus();
  return true;
}

async function openVariantPicker(family, preferredVariantId = '', exactVariantId = '') {
  if (!family) return;
  if (warnIfInvoicePricingUnavailable()) return;
  const scope = invoiceProductScope();
  const sequence = invoiceProductSearchSequence;
  const completeFamily = await completeInvoiceProductFamily(
    family, preferredVariantId, exactVariantId, scope, sequence
  );
  if (!completeFamily) return;
  family = completeFamily;
  if (shouldAutoSelectVariant(family)) {
    addVariantToInvoice(family.variants.find(variant => variant.isActive !== false));
    return;
  }

  const modal = document.getElementById('invoice-variant-modal');
  const options = document.getElementById('invoice-variant-options');
  if (!modal || !options) return;
  document.getElementById('invoice-variant-base-code').textContent = family.baseCode;
  document.getElementById('invoice-variant-modal-title').textContent = family.name;
  document.getElementById('invoice-variant-brand').textContent = `${family.brand} • Có ${family.variants.length} quy cách`;

  options.innerHTML = family.variants.map(variant => {
    const price = resolveProductPrice(variant);
    const hasPrice = isUsableResolvedPrice(price);
    return `
      <button
        type="button"
        class="variant-choice ${variant.id === preferredVariantId ? 'highlighted' : ''}"
        data-variant-id="${escapeInvoiceHtml(variant.id)}"
        ${hasPrice ? '' : 'disabled'}
      >
        <span class="variant-choice-main">
          <span class="variant-choice-spec">${escapeInvoiceHtml(variantSpecification(variant))}</span>
          <span class="variant-choice-code">Mã SKU: ${escapeInvoiceHtml(variant.code)}</span>
        </span>
        <span class="variant-choice-meta">
          <span class="variant-choice-price">${hasPrice ? formatCurrency(Number(price.price)) : 'Chưa có giá'}</span>
        </span>
      </button>
    `;
  }).join('');

  options.querySelectorAll('.variant-choice[data-variant-id]').forEach(button => {
    button.addEventListener('click', () => {
      const variant = family.variants.find(item => item.id === button.dataset.variantId);
      if (variant) addVariantToInvoice(variant);
    });
  });
  modal.classList.add('active');
  document.body.classList.add('invoice-variant-open');
  safeCreateIcons();
}

export function applyActivePriceListToInvoice() {
  const plSelect = document.getElementById('invoice-pricelist-select');
  if (!plSelect) return;
  const customer = state.activeCustomerId ? state.customers.find(item => item.id === state.activeCustomerId) : null;
  const requestedId = plSelect.value && plSelect.value !== 'retail' ? plSelect.value : '';
  const customerForPricing = isExplicitInvoicePriceListOverride() && requestedId ? null : customer;
  const visibleLists = customerForPricing
    ? (state.allPricelists.length ? state.allPricelists : state.pricelists)
    : filterPriceListsForUser(state.pricelists, state.currentUser);
  const applicable = getApplicablePriceList(customerForPricing, visibleLists, requestedId);
  const activePriceList = applicable.priceList;
  if (customer && activePriceList && plSelect.value !== 'retail' && !isExplicitInvoicePriceListOverride()) {
    plSelect.value = activePriceList.id;
  }
  
  state.invoiceItems.forEach((item, index) => {
    item.discountPercent = getActiveInvoiceDiscount(item.brand);
    if (!isTint(item) && item.priceSource === 'manual_override' && isManualInvoicePriceMode()) return;
    const resolved = resolveProductPrice(item.product);
    if (resolved.source === 'manual_override') {
      item.priceSource = 'manual_override';
      item.priceListId = null;
      item.priceListName = '';
      return;
    }
    if (isUsableResolvedPrice(resolved)) {
      item.unitPrice = Number(resolved.price);
      item.listPrice = Number(resolved.price);
      item.priceListId = resolved.priceListId;
      item.priceListName = resolved.priceListName;
      item.priceSource = resolved.source;
      recalculateItemPriceWithColorMarkup(index);
    } else {
      item.priceSource = 'missing';
    }
  });
  
  const label = document.getElementById('invoice-pricelist-source-lbl');
  if (label) {
    if (!activePriceList) {
      label.innerText = 'Chưa xác định';
      label.style.background = 'rgba(156, 163, 175, 0.1)';
      label.style.color = '#9ca3af';
    } else if (plSelect.value === 'retail') {
      label.innerText = 'Nhập tay';
      label.style.background = 'rgba(16, 185, 129, 0.1)';
      label.style.color = '#10b981';
    } else {
      const type = normalizePriceListType(activePriceList.type, activePriceList.customerId);
      label.innerText = type === PRICE_LIST_TYPES.DEALER_PRIVATE
        ? (state.currentUser?.role === 'sale' ? 'Bảng giá đang áp dụng' : `Giá riêng đại lý: ${activePriceList.name}`)
        : `Bảng giá đang áp dụng: ${activePriceList.name}`;
      label.style.background = 'rgba(245, 158, 11, 0.1)';
      label.style.color = '#f59e0b';
    }
  }
  
  renderInvoiceTable();
}

function southBaseControl(item, index, isReadOnly) {
  if (isTint(item)) {
    return `<label class="invoice-south-base">Kho xuất *
      <select class="item-tint-warehouse" required aria-label="Kho xuất tinh màu dòng ${index + 1}" ${isReadOnly ? 'disabled' : ''}>
        <option value="">Chọn kho</option>
        <option value="TN" ${item.tintWarehouse === 'TN' ? 'selected' : ''}>Thái Nguyên</option>
        <option value="MN" ${item.tintWarehouse === 'MN' ? 'selected' : ''}>Miền Nam</option>
      </select></label>`;
  }
  const base = southOrderBase(item);
  if (!base || (isReadOnly && !item.southBase)) return '';
  return `<label class="invoice-south-base" title="Bây trừ tồn Kho Miền Nam. Khi đổi mã màu, kiểm tra lại bây trước khi chốt đơn.">
    Bây kho
    <select class="item-south-base" aria-label="Bây Kho Miền Nam dòng ${index + 1}" ${isReadOnly ? 'disabled' : ''}>
      ${['P', 'T', 'D', 'A'].map(value => `<option value="${value}"${base === value ? ' selected' : ''}>${value}</option>`).join('')}
    </select>
  </label>`;
}

export function renderInvoiceTable() {
  if (isCloudActive) void refreshInvoiceServerClock().catch(() => {});
  const tableBody = document.getElementById('invoice-items-body');
  if (!tableBody) return;
  
  populateQuickCustomerManagerDropdown();
  const issue = invoiceBrandIssue();
  const conflicts = new Set(issue?.errors.map(line => line.index));
  syncInvoicePersistenceActions(issue);

  const manualPriceMode = isManualInvoicePriceMode();
  const showLineDiscount = activeInvoicePriceListSupportsDiscount();
  const discountColumn = document.getElementById('invoice-discount-col');
  const discountHeader = document.getElementById('invoice-discount-header');
  if (discountColumn) discountColumn.style.display = showLineDiscount ? '' : 'none';
  if (discountHeader) discountHeader.style.display = showLineDiscount ? '' : 'none';
  const adjustmentHeader = document.querySelector('.invoice-items-table thead th:nth-child(6)');
  if (adjustmentHeader) adjustmentHeader.innerText = showLineDiscount ? 'Giá thị trường' : 'Đơn giá';
  
  if (state.invoiceItems.length === 0) {
    tableBody.innerHTML = `
      <tr id="invoice-empty-row">
        <td colspan="${showLineDiscount ? 10 : 9}" style="text-align: center; color: var(--text-muted); padding: 3rem;">
          Chưa chọn sản phẩm nào. Tìm kiếm sản phẩm ở trên để thêm vào hóa đơn.
        </td>
      </tr>
    `;
    calculateInvoiceTotals();
    return;
  }
  
  // Read readonly mode
  const saveBtn = document.getElementById('btn-save-order');
  const isReadOnly = saveBtn && saveBtn.style.display === 'none';

  tableBody.innerHTML = state.invoiceItems.map((item, index) => {
    const p = item.product || {};
    const productName = String(p.name || `Sản phẩm ${index + 1}`);

    const subTotal = item.quantity * item.price * (1 - item.discountPercent / 100);
    
    const disabledAttr = isReadOnly ? 'disabled' : '';

    const effectiveUnitPrice = Math.round((item.price || 0) * (1 - (item.discountPercent || 0) / 100));
    const adjustmentCellHtml = manualPriceMode && !isTint(item)
      ? `<input type="text" class="form-control-inline item-manual-price" value="${formatNumber(item.unitPrice ?? item.listPrice ?? item.price ?? 0)}" title="Nhập đơn giá gốc; phụ thu màu được cộng tự động" style="width: 80px; text-align: right;" ${disabledAttr}>`
      : showLineDiscount
        ? `<span class="invoice-market-unit-price" title="Giá trước chiết khấu">${formatNumber(item.price || 0)}</span>`
        : `<span class="invoice-effective-unit-price" title="Đơn giá sau chiết khấu">${formatNumber(effectiveUnitPrice)}</span>`;

    // Kiểm tra sản phẩm sơn lót hoặc bột bả (loại trừ trường hợp sơn giả đá)
    const nameLower = productName.toLowerCase();
    const isPrimerOrPutty = isTint(item) || (nameLower.includes('lót') || nameLower.includes('bả')) && !nameLower.includes('giả đá');
    if (isPrimerOrPutty) {
      item.colorCode = '';
      item.colorPercent = 0;
    }

    return `
      <tr class="invoice-item-row" data-index="${index}" aria-invalid="${conflicts.has(index)}">
        <td style="font-weight: 600; color: #fff;">
          <div class="invoice-product-code-cell">
            <button type="button" class="invoice-item-drag-handle" data-index="${index}" title="Kéo để đổi vị trí sản phẩm" aria-label="Kéo để đổi vị trí sản phẩm ${productName}" ${isReadOnly ? 'disabled' : 'draggable="true"'}>
              <i data-lucide="grip-vertical"></i>
            </button>
            <span>${p.code}</span>
          </div>
        </td>
        <td>
          <div class="flex flex-col gap-1">
            <span style="font-weight: 500; font-size: 0.85rem;">${productName}</span>
            <div class="flex gap-2 items-center" style="margin-top: 2px; flex-wrap: wrap;">
              <span class="suggestion-brand-badge" style="font-size: 0.65rem; padding: 1px 6px; border-radius: 4px; background: rgba(34, 197, 94, 0.1); color: #22c55e; border: 1px solid rgba(34, 197, 94, 0.2);">${item.brand}</span>
              ${conflicts.has(index) ? '<strong class="invoice-brand-error">Kiểm tra nhãn</strong>' : ''}
              ${southBaseControl(item, index, isReadOnly)}
            </div>
          </div>
        </td>
        <td style="text-align: center; position: relative;">
          <input type="text" class="form-control-inline item-color-code" value="${isPrimerOrPutty ? '' : item.colorCode}" placeholder="${isPrimerOrPutty ? 'Không dùng' : 'Nhập mã'}" style="width: 100%; text-align: center;" ${isReadOnly || isPrimerOrPutty ? 'disabled' : ''}>
          <div style="position: absolute; bottom: 2px; left: 0; right: 0; font-size: 0.65rem; color: var(--text-muted); font-weight: 600; text-align: center; line-height: 1; pointer-events: none;">
            ${isPrimerOrPutty ? '<span style="color: var(--text-muted); font-weight: normal;">N/A</span>' : `+<span class="item-color-percent-lbl" style="color: var(--color-primary); font-weight: 700;">${item.colorPercent}</span>% màu`}
          </div>
        </td>
        <td>
          <span class="invoice-variant-display">
            ${variantSpecification(p) || item.package}
            <small>${item.variantCode || p.code}</small>
          </span>
        </td>
        <td style="text-align: right;">
          <input type="number" class="form-control-inline item-quantity" value="${item.quantity}" ${isTint(item) ? 'min="0.0001" step="0.0001"' : 'min="1"'} style="width: 70px; text-align: center; font-weight: 600;" ${disabledAttr}>
        </td>
        <td style="text-align: center;">
          ${adjustmentCellHtml}
        </td>
        ${showLineDiscount ? `
        <td style="text-align: center;">
          <input type="number" class="form-control-inline item-discount" value="${Number(item.discountPercent || 0)}" min="0" max="100" step="0.01" ${isTint(item) ? 'disabled' : ''} style="width: 72px; text-align: center; font-weight: 600;" ${disabledAttr}>
        </td>` : ''}
        <td>
          <input type="text" class="form-control-inline item-notes" value="${item.notes}" placeholder="VD: Màu pha đậm..." style="width: 100%; font-size: 0.75rem;" ${disabledAttr}>
        </td>
        <td class="invoice-line-total" style="text-align: right; font-weight: 600; color: #fff; font-size: 0.9rem;">
          ${formatCurrency(subTotal)}
        </td>
        <td style="text-align: center;">
          <button class="btn btn-danger btn-xs btn-circle btn-remove-invoice-item" data-index="${index}" title="Xóa dòng" ${disabledAttr}>
            <i data-lucide="x" style="width: 12px; height: 12px;"></i>
          </button>
        </td>
      </tr>
    `;
  }).join('');
  
  // Trình hỗ trợ cập nhật cục bộ Thành tiền của dòng để tránh vẽ lại toàn bộ bảng (gây mất focus và mất sự kiện click chốt đơn)
  const updateRowSubtotal = (row, idx) => {
    const item = state.invoiceItems[idx];
    const subTotal = Math.round(item.quantity * item.price * (1 - item.discountPercent / 100));
    const totalCell = row?.querySelector('.invoice-line-total');
    if (totalCell) totalCell.innerText = formatCurrency(subTotal);
  };

  const updateRowUnitPrice = (row, idx) => {
    const item = state.invoiceItems[idx];
    const manualPriceInput = row?.querySelector('.item-manual-price');
    if (manualPriceInput) {
      manualPriceInput.value = formatNumber(item.unitPrice ?? item.listPrice ?? item.price ?? 0);
    }
    const marketPrice = row?.querySelector('.invoice-market-unit-price');
    if (marketPrice) marketPrice.innerText = formatNumber(item.price || 0);
    const effectivePrice = row?.querySelector('.invoice-effective-unit-price');
    if (effectivePrice) {
      effectivePrice.innerText = formatNumber((item.price || 0) * (1 - (item.discountPercent || 0) / 100));
    }
  };

  // Gán sự kiện cho các ô nhập liệu trong bảng
  tableBody.querySelectorAll('.item-tint-warehouse').forEach(select => {
    const item = state.invoiceItems[Number(select.closest('tr').dataset.index)];
    select.addEventListener('change', () => { item.tintWarehouse = select.value; });
  });
  tableBody.querySelectorAll('.item-south-base').forEach(select => {
    const row = select.closest('tr');
    const item = state.invoiceItems[Number(row.dataset.index)];
    const color = row.querySelector('.item-color-code');
    select.addEventListener('change', () => { item.southBase = select.value; });
    const syncBase = () => {
      select.value = inferSouthBase(color.value);
      item.southBase = select.value;
    };
    color.addEventListener('input', syncBase);
    color.addEventListener('change', syncBase);
  });

  document.querySelectorAll('.item-color-code').forEach(input => {
    input.addEventListener('change', (e) => {
      const row = e.target.closest('tr');
      const idx = parseInt(row.getAttribute('data-index'));
      const colorCode = e.target.value.trim().toUpperCase();
      state.invoiceItems[idx].colorCode = colorCode;
      
      const colorPct = getColorPercentFromCode(colorCode);
      state.invoiceItems[idx].colorPercent = colorPct;
      
      // Cập nhật nhãn màu cộng thêm trên dòng
      const pctLbl = row.querySelector('.item-color-percent-lbl');
      if (pctLbl) pctLbl.innerText = colorPct;
      
      // Tính lại đơn giá có bao gồm tiền màu cộng thêm
      recalculateItemPriceWithColorMarkup(idx);
      updateRowUnitPrice(row, idx);
      updateRowSubtotal(row, idx);
      calculateInvoiceTotals();
    });
  });

  document.querySelectorAll('.item-quantity').forEach(input => {
    input.addEventListener('change', (e) => {
      const row = e.target.closest('tr');
      const idx = parseInt(row.getAttribute('data-index'));
      const tint = isTint(state.invoiceItems[idx]);
      let qty = tint ? Number(e.target.value) : parseInt(e.target.value);
      if (tint && (!(qty > 0) || Number(qty.toFixed(4)) !== qty)) {
        showToast('Nhập số lít lớn hơn 0, tối đa 4 chữ số thập phân.', 'warning');
        qty = state.invoiceItems[idx].quantity;
      } else if (!tint && (isNaN(qty) || qty < 1)) qty = 1;
      e.target.value = qty; // Cập nhật lại giá trị hiển thị trên ô nhập
      state.invoiceItems[idx].quantity = qty;
      
      updateRowSubtotal(row, idx);
      calculateInvoiceTotals();
    });
  });

  document.querySelectorAll('.item-discount').forEach(input => {
    input.addEventListener('input', (e) => {
      const row = e.target.closest('tr');
      const idx = parseInt(row.getAttribute('data-index'));
      let disc = parseFloat(e.target.value);
      if (isNaN(disc) || disc < 0) disc = 0;
      if (disc > 100) disc = 100;
      e.target.value = disc; // Cập nhật lại giá trị hiển thị trên ô nhập
      state.invoiceItems[idx].discountPercent = disc;
      
      updateRowUnitPrice(row, idx);
      updateRowSubtotal(row, idx);
      calculateInvoiceTotals();
    });
  });

  document.querySelectorAll('.item-manual-price').forEach(input => {
    input.addEventListener('change', (e) => {
      const row = e.target.closest('tr');
      const idx = parseInt(row.getAttribute('data-index'));
      const value = parseInt(String(e.target.value || '').replace(/\D/g, ''), 10) || 0;
      const price = Math.max(0, value);
      const item = state.invoiceItems[idx];
      item.unitPrice = price;
      item.listPrice = price;
      item.discountPercent = 0;
      item.priceSource = 'manual_override';
      item.priceListId = null;
      item.priceListName = '';
      recalculateItemPriceWithColorMarkup(idx);
      updateRowUnitPrice(row, idx);

      updateRowSubtotal(row, idx);
      calculateInvoiceTotals();
    });
  });

  document.querySelectorAll('.item-notes').forEach(input => {
    input.addEventListener('input', (e) => {
      const idx = parseInt(e.target.closest('tr').getAttribute('data-index'));
      state.invoiceItems[idx].notes = e.target.value;
    });
  });

  document.querySelectorAll('.btn-remove-invoice-item').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const idx = parseInt(btn.getAttribute('data-index'));
      state.invoiceItems.splice(idx, 1);
      renderInvoiceTable();
    });
  });

  let draggedItemIndex = null;
  const clearDragIndicators = () => {
    tableBody.querySelectorAll('.invoice-item-row').forEach(row => {
      row.classList.remove('is-dragging', 'drag-drop-before', 'drag-drop-after');
    });
  };

  tableBody.querySelectorAll('.invoice-item-drag-handle[draggable="true"]').forEach(handle => {
    handle.addEventListener('dragstart', event => {
      draggedItemIndex = Number(handle.dataset.index);
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', String(draggedItemIndex));
      handle.closest('.invoice-item-row')?.classList.add('is-dragging');
    });

    handle.addEventListener('dragend', () => {
      draggedItemIndex = null;
      clearDragIndicators();
    });
  });

  tableBody.querySelectorAll('.invoice-item-row').forEach(row => {
    row.addEventListener('dragover', event => {
      if (!Number.isInteger(draggedItemIndex)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      const targetIndex = Number(row.dataset.index);
      clearDragIndicators();
      row.classList.add(event.clientY >= row.getBoundingClientRect().top + row.offsetHeight / 2
        ? 'drag-drop-after'
        : 'drag-drop-before');
      tableBody.querySelector(`.invoice-item-row[data-index="${draggedItemIndex}"]`)?.classList.add('is-dragging');
    });

    row.addEventListener('drop', event => {
      if (!Number.isInteger(draggedItemIndex)) return;
      event.preventDefault();
      const targetIndex = Number(row.dataset.index);
      const placeAfter = row.classList.contains('drag-drop-after');
      let destinationIndex = targetIndex + (placeAfter ? 1 : 0);
      if (draggedItemIndex < destinationIndex) destinationIndex -= 1;
      destinationIndex = Math.max(0, Math.min(state.invoiceItems.length - 1, destinationIndex));

      const reordered = reorderOrderItems(state.invoiceItems, draggedItemIndex, destinationIndex);
      draggedItemIndex = null;
      clearDragIndicators();
      if (reordered !== state.invoiceItems) {
        state.invoiceItems = reordered;
        renderInvoiceTable();
      }
    });
  });

  calculateInvoiceTotals();
  safeCreateIcons();
}

function recalculateItemPriceWithColorMarkup(index) {
  const item = state.invoiceItems[index];
  const p = item.product || {};
  
  // unitPrice/listPrice luôn là giá gốc đang áp dụng. Giá catalog cũ chỉ là
  // phương án dự phòng cho dữ liệu legacy chưa có snapshot giá gốc.
  let basePrice = item.unitPrice ?? item.listPrice;
  if (basePrice === null || basePrice === undefined || !Number.isFinite(Number(basePrice))) {
    if (item.package === 'Bo') basePrice = p.priceLon || p.priceThung || p.price || 0;
    else if (item.package === 'Thung') basePrice = p.priceThung || p.price || 0;
    else if (item.package === 'Lon') basePrice = p.priceLon || 0;
    else if (item.package === 'Hop') basePrice = p.priceHop || 0;
    else if (item.package === 'Bao') basePrice = p.priceBao || 0;
    else if (item.package === 'Tui') basePrice = p.priceTui || 0;
    else basePrice = item.price ?? 0;
  }
  
  // Cộng thêm phần trăm tiền màu nếu có và làm tròn số nguyên cho công nợ/tiền hàng chuẩn VND
  item.price = calculateColorMarkedUpPrice(basePrice, item.colorPercent);
}

export function parseDiscountOrFeeInput(inputId, typeId) {
  const inputEl = document.getElementById(inputId);
  const typeSelectEl = document.getElementById(typeId);
  if (!inputEl) return { value: 0, type: 'amount' };
  
  const type = typeSelectEl ? typeSelectEl.value : 'amount';
  const valStr = inputEl.value || '0';
  
  if (type === 'percent') {
    return { value: parseInvoicePercent(valStr), type: 'percent' };
  } else {
    let num = parseInt(valStr.replace(/\D/g, ''), 10) || 0;
    if (num < 0) num = 0;
    return { value: num, type: 'amount' };
  }
}

function handleDiscountOrFeeInputChange(inputEl, typeSelectEl) {
  const isPercent = typeSelectEl.value === 'percent';
  let valStr = inputEl.value;

  if (isPercent) {
    // Keep a trailing comma while the user is typing (for example "15,") so
    // the next digit can form a Vietnamese decimal percentage such as 15,2%.
    inputEl.value = sanitizeInvoicePercentInput(valStr);
  } else {
    let rawDigits = valStr.replace(/\D/g, '');
    if (!rawDigits) {
      inputEl.value = '0';
    } else {
      let num = parseInt(rawDigits, 10);
      if (isNaN(num) || num < 0) num = 0;
      inputEl.value = formatNumber(num);
    }
  }
  calculateInvoiceTotals();
}

export function calculateInvoiceTotals() {
  let totalQty = 0;
  let totalMarket = 0;
  let totalProductSubtotal = 0;
  
  state.invoiceItems.forEach(item => {
    const originalPrice = item.price; 
    const qty = item.quantity;
    const disc = item.discountPercent;
    
    // Làm tròn các giá trị tiền tệ về số nguyên VND
    const originalSubtotal = Math.round(qty * originalPrice);
    const discountedSubtotal = Math.round(originalSubtotal * (1 - disc / 100));
    
    totalQty += qty;
    totalMarket += originalSubtotal;
    totalProductSubtotal += discountedSubtotal;
  });
  
  const totalDiscount = Math.round(totalMarket - totalProductSubtotal);
  const subtotal = totalProductSubtotal; // Tạm tính = Tổng giá trị sản phẩm sau chiết khấu sản phẩm

  // 1. Tính Giảm giá
  const discData = parseDiscountOrFeeInput('invoice-discount-value', 'invoice-discount-type');
  let discountAmount = 0;
  if (discData.type === 'percent') {
    discountAmount = Math.round(subtotal * (discData.value / 100));
  } else {
    discountAmount = discData.value;
  }
  discountAmount = Math.max(0, discountAmount);

  const shippingFeeData = parseDiscountOrFeeInput('invoice-shipping-fee-value', null);
  const shippingFeeAmount = Math.max(0, shippingFeeData.value || 0);

  // Tiền cước khách nhờ thanh toán được cộng vào số còn phải thu.
  const orderTotal = Math.max(0, subtotal - discountAmount);
  const amountDue = Math.max(0, orderTotal + shippingFeeAmount);

  // Cập nhật lên UI với đúng ID trong index.html
  const qtyEl = document.getElementById('summary-total-qty');
  const marketEl = document.getElementById('summary-market-total');
  const discountEl = document.getElementById('summary-discount-total');
  const subtotalEl = document.getElementById('summary-subtotal');
  const discActualEl = document.getElementById('summary-discount-actual');
  const shippingFeeActualEl = document.getElementById('summary-shipping-fee-actual');
  const payableEl = document.getElementById('summary-final-total');
  const savingBadge = document.getElementById('summary-saving-badge');
  const crossedMarket = document.getElementById('summary-final-market-crossed');

  if (qtyEl) qtyEl.innerText = totalQty;
  if (marketEl) marketEl.innerText = formatCurrency(totalMarket);
  if (discountEl) discountEl.innerText = `-${formatCurrency(totalDiscount)}`;
  if (subtotalEl) subtotalEl.innerText = formatCurrency(subtotal);
  if (discActualEl) discActualEl.innerText = `-${formatCurrency(discountAmount)}`;
  if (shippingFeeActualEl) shippingFeeActualEl.innerText = `+${formatCurrency(shippingFeeAmount)}`;
  if (payableEl) payableEl.innerText = formatCurrency(amountDue);

  const totalCombinedDiscount = totalDiscount + discountAmount;
  if (savingBadge && crossedMarket) {
    if (totalMarket > 0 && totalCombinedDiscount > 0) {
      const savingPercent = ((totalCombinedDiscount / totalMarket) * 100).toFixed(0);
      savingBadge.innerText = `Tiết kiệm được ${savingPercent}%`;
      savingBadge.style.display = 'inline-block';
      
      crossedMarket.innerText = formatCurrency(totalMarket);
      crossedMarket.style.display = 'inline';
    } else {
      savingBadge.style.display = 'none';
      crossedMarket.style.display = 'none';
    }
  }
}

export async function addProductToInvoice() {
  const searchInput = document.getElementById('invoice-product-search');
  const query = searchInput?.value.trim() || '';
  if (!query) return;
  const scope = invoiceProductScope();
  const sequence = invoiceProductSearchSequence;
  let fallbackProducts = null;
  clearTimeout(invoiceProductSearchTimer);
  if (isCloudActive && query.length >= 2
      && (selectedProductFamilyScope !== scope
        || !searchInput.getAttribute('data-selected-family-key'))
      && (invoiceProductSearchResolvedQuery !== query || invoiceProductSearchScope !== scope)) {
    try {
      const products = await lookupInvoiceProducts(query, scope);
      if (scope !== invoiceProductScope() || sequence !== invoiceProductSearchSequence
          || searchInput.value.trim() !== query) return;
      invoiceSearchProducts = Array.isArray(products) ? products : [];
      invoiceProductSearchHasMore = products?.hasMore === true;
      invoiceProductSearchNextCursor = products?.nextCursor || null;
      invoiceProductSearchLoadMoreError = '';
      invoiceProductSearchResolvedQuery = query;
      invoiceProductSearchScope = scope;
    } catch (error) {
      if (scope !== invoiceProductScope() || sequence !== invoiceProductSearchSequence) return;
      fallbackProducts = state.products || [];
      if (!getLocalInvoiceProductMatches(query).length) {
        showToast('Không tải được sản phẩm. Hãy thử lại khi có mạng.', 'warning');
        return;
      }
      invoiceProductSearchHasMore = false;
      invoiceProductSearchNextCursor = null;
    }
  }

  const families = getInvoiceProductFamilies(fallbackProducts);
  const selectedKey = selectedProductFamilyScope === scope
    ? searchInput.getAttribute('data-selected-family-key') || selectedProductFamilyKey
    : '';
  let family = selectedKey ? families.find(item => item.key === selectedKey) : null;
  let matchedVariantId = searchInput.getAttribute('data-matched-variant-id') || '';
  let exactVariantId = searchInput.getAttribute('data-exact-variant-id') || '';

  if (!family) {
    const matches = searchProductFamilies(families, query);
    if (matches.length === 1) {
      if (invoiceProductSearchHasMore && matches[0].matchRank !== 0) {
        showToast('Còn nhiều sản phẩm phù hợp. Hãy nhập thêm mã hoặc chọn trong danh sách.', 'warning');
        return;
      }
      family = matches[0];
      matchedVariantId = matches[0].matchedVariantId || '';
      exactVariantId = matches[0].matchRank === 0 ? matchedVariantId : '';
    } else if (matches.length > 1) {
      showToast('Có nhiều sản phẩm phù hợp. Vui lòng chọn một sản phẩm trong danh sách.', 'warning');
      return;
    }
  }

  if (!family) {
    if (invoiceProductSearchHasMore && invoiceProductSearchNextCursor) {
      const suggestions = document.getElementById('invoice-product-suggestions');
      renderInvoiceProductSuggestions(suggestions, searchInput, [], '', true);
      showToast('Chưa thấy sản phẩm trong trang kết quả đã tải. Hãy tải thêm kết quả để tiếp tục tìm.', 'warning');
      return;
    }
    showToast(`${invoiceProductEmptyMessage()} với "${query}".`, 'danger');
    return;
  }
  await openVariantPicker(family, matchedVariantId, exactVariantId);
}

export function compileActiveOrder(customerOverride = null) {
  if (state.invoiceItems.length === 0) {
    showToast('Vui lòng chọn ít nhất một sản phẩm vào hóa đơn!', 'danger');
    return null;
  }
  const missingWarehouse = state.invoiceItems.findIndex(item => isTint(item) && !['TN','MN'].includes(item.tintWarehouse));
  if (missingWarehouse >= 0) {
    showToast(`Hãy chọn kho xuất cho tinh màu ở dòng ${missingWarehouse + 1}.`, 'danger');
    document.querySelector(`tr[data-index="${missingWarehouse}"] .item-tint-warehouse`)?.focus();
    return null;
  }
  const missingPriceItem = state.invoiceItems.find(item => {
    const unitPrice = item.unitPrice ?? item.price;
    return item.priceSource === 'missing' || !Number.isFinite(Number(unitPrice)) || Number(unitPrice) < 0;
  });
  if (missingPriceItem) {
    showToast(`Sản phẩm "${missingPriceItem.product?.code || ''}" chưa có giá hợp lệ. Không thể chốt đơn.`, 'danger');
    return null;
  }
  
  let customerName = 'Khách hàng vãng lai';
  let phone = 'N/A';
  let address = 'N/A';
  let custId = null;
  let agencyBrand = 'Nano10*';
  let customerManagerId = '';
  
  if (customerOverride) {
    custId = customerOverride.id;
    customerName = customerOverride.name || 'Khách hàng';
    phone = customerOverride.phone || 'N/A';
    address = customerOverride.address || 'N/A';
    customerManagerId = customerOverride.managedBy || customerOverride.managed_by || '';
    if (customerOverride.assignedBrand && customerOverride.assignedBrand !== 'Tất cả') {
      agencyBrand = customerOverride.assignedBrand;
    }
  } else if (state.isQuickCustomerMode) {
    const qName = document.getElementById('quick-cust-name').value.trim();
    if (!qName) {
      void showQuickCustomerIssue({ message: 'Vui lòng nhập tên khách hàng mới.', field: 'name' });
      return null;
    }
    customerName = qName;
    phone = document.getElementById('quick-cust-phone').value.trim() || 'N/A';
    address = document.getElementById('quick-cust-address').value.trim() || 'N/A';
    custId = state.activeCustomerId || null;
    const qBrand = document.getElementById('quick-cust-assigned-brand');
    if (qBrand && qBrand.value && qBrand.value !== 'Tất cả') {
      agencyBrand = qBrand.value;
    }
    customerManagerId = document.getElementById('quick-cust-manager')?.value || '';
  } else if (state.activeCustomerId) {
    const cust = state.customers.find(c => c.id === state.activeCustomerId);
    if (cust) {
      custId = cust.id;
      customerName = cust.name;
      phone = cust.phone || 'N/A';
      address = cust.address || 'N/A';
      customerManagerId = cust.managedBy || cust.managed_by || '';
      if (cust.assignedBrand && cust.assignedBrand !== 'Tất cả') {
        agencyBrand = cust.assignedBrand;
      }
    }
  } else {
    const searchInput = document.getElementById('invoice-customer-search');
    if (searchInput && searchInput.value.trim() !== '') {
      customerName = searchInput.value.trim();
    } else {
      showToast('Vui lòng chọn khách hàng hoặc nhập thông tin chế độ "Khách lẻ" trước khi chốt đơn!', 'danger');
      return null;
    }
  }

  const companyId = getUserCompanyId(state.currentUser);

  // Tính các con số và làm tròn số nguyên VND để lưu trữ và hiển thị sạch sẽ
  let totalMarket = 0;
  let subtotal = 0;
  state.invoiceItems.forEach(item => {
    const originalSubtotal = Math.round(item.quantity * item.price);
    const discountedSubtotal = Math.round(originalSubtotal * (1 - item.discountPercent / 100));
    totalMarket += originalSubtotal;
    subtotal += discountedSubtotal;
  });
  
  const totalDiscount = Math.round(totalMarket - subtotal);
  
  const discData = parseDiscountOrFeeInput('invoice-discount-value', 'invoice-discount-type');
  let discountAmount = 0;
  if (discData.type === 'percent') {
    discountAmount = Math.round(subtotal * (discData.value / 100));
  } else {
    discountAmount = discData.value;
  }
  discountAmount = Math.max(0, discountAmount);

  const shippingFeeData = parseDiscountOrFeeInput('invoice-shipping-fee-value', null);
  const shippingFeeAmount = Math.max(0, shippingFeeData.value || 0);

  const totalPayable = Math.max(0, subtotal - discountAmount);
  const paidAmount = 0;
  const amountDue = Math.max(0, totalPayable + shippingFeeAmount);

  const plSelect = document.getElementById('invoice-pricelist-select');
  const pricelistId = plSelect ? plSelect.value : 'retail';
  if (state.currentUser?.role === 'sale') {
    const orderCustomer = custId ? state.customers.find(customer => customer.id === custId) : null;
    const authorizedPriceLists = [...(state.allPricelists || []), ...(state.pricelists || [])];
    const selectedPriceListIds = new Set(state.invoiceItems.map(item => item.priceListId).filter(Boolean));
    if (pricelistId && pricelistId !== 'retail') selectedPriceListIds.add(pricelistId);
    const forbiddenId = [...selectedPriceListIds].find(id => {
      const priceList = authorizedPriceLists.find(item => item.id === id);
      return !priceList || !canUserUsePriceListForCustomer(state.currentUser, priceList, orderCustomer);
    });
    if (forbiddenId) {
      showToast('403: Bảng giá không được cấp quyền cho kinh doanh.', 'danger');
      return null;
    }
  }

  // Lấy ID đơn hàng đang chỉnh sửa (nếu là sửa đơn nháp)
  const saveBtn = document.getElementById('btn-save-order');
  const editOrderId = saveBtn ? saveBtn.getAttribute('data-edit-order-id') : null;
  const originalOrderDate = saveBtn ? saveBtn.getAttribute('data-original-order-date') : null;
  const pendingOrderIdentity = getPendingOrderIdentity();
  
  // Keep both the request key and the temporary id stable across retries.
  // Final display numbers are still generated by the database.
  const orderId = editOrderId || pendingOrderIdentity.orderId;
  let orderDate = (getOrderServerTime() || new Date()).toISOString();
  let useServerTime = !editOrderId && !originalOrderDate;
  if (originalOrderDate && !Number.isNaN(new Date(originalOrderDate).getTime())
      && !canAdjustOrderBusinessDate(state.currentUser)) {
    orderDate = originalOrderDate;
  } else if (canAdjustOrderBusinessDate(state.currentUser)) {
    const businessDateInput = document.getElementById('invoice-business-date');
    // A new invoice may stay open for hours. Refresh only its untouched default;
    // edits, drafts and finalized-order amendments must keep their chosen time.
    const useCurrentTime = businessDateInput?.dataset.autoRefreshOnSave === 'true'
      && !editOrderId
      && !originalOrderDate;
    useServerTime = useCurrentTime;
    const parsedOrderDate = resolveOrderBusinessDateTimeForSave(
      businessDateInput?.value,
      { useCurrentTime }
    );
    if (!parsedOrderDate.ok) {
      showToast(parsedOrderDate.message, 'danger');
      return null;
    }
    if (useCurrentTime && businessDateInput) {
      businessDateInput.value = parsedOrderDate.inputValue;
      businessDateInput.max = parsedOrderDate.inputValue;
    }
    orderDate = parsedOrderDate.value;
  }

  // Đóng gói các dòng hoá đơn để lưu cùng với thuộc tính doanh thu Multi-Company
  const itemsToSave = state.invoiceItems.map(item => {
    const southBase = southOrderBase(item);
    const productBrand = item.brand || (item.product && item.product.brand) || 'Nano10*';
    const revAttrs = getRevenueAttributes(productBrand, agencyBrand, companyId, state.brands);
    const variantSnapshot = buildVariantSnapshot(item.product);
    const snapshot = {
      ...variantSnapshot,
      productGroupId: item.productGroupId || variantSnapshot.productGroupId,
      variantId: item.variantId || variantSnapshot.variantId,
      variantCode: item.variantCode || variantSnapshot.variantCode,
      baseCode: item.baseCode || variantSnapshot.baseCode,
      packagingName: item.packagingName || item.package || variantSnapshot.packagingName,
      weightOrVolume: item.weightOrVolume ?? item.packageWeight ?? variantSnapshot.weightOrVolume,
      unitName: item.unitName || variantSnapshot.unitName,
      specificationSnapshot: item.specificationSnapshot || variantSnapshot.specificationSnapshot
    };

    return {
      brand: productBrand,
      productId: snapshot.variantId || getProductId(item.product),
      productGroupId: snapshot.productGroupId,
      variantId: snapshot.variantId || getProductId(item.product),
      variantCode: snapshot.variantCode || item.product.code,
      baseCode: snapshot.baseCode,
      productCode: snapshot.variantCode || item.product.code,
      productName: item.product.name,
      package: snapshot.packagingName,
      packagingName: snapshot.packagingName,
      packageWeight: snapshot.weightOrVolume,
      packageWeightUnit: snapshot.unitName,
      unitName: snapshot.unitName,
      weightOrVolume: snapshot.weightOrVolume,
      weightOrVolumeSnapshot: [snapshot.weightOrVolume, snapshot.unitName]
        .filter(value => value !== null && value !== undefined && value !== '')
        .join(' '),
      specificationSnapshot: snapshot.specificationSnapshot,
      colorCode: item.colorCode || '',
      ...(southBase ? { southBase } : {}),
      ...(isTint(item) ? { tintWarehouse: item.tintWarehouse } : {}),
      colorPercent: item.colorPercent || 0,
      quantity: item.quantity,
      discountPercent: item.discountPercent,
      price: item.price,
      unitPrice: item.unitPrice ?? item.price,
      listPrice: item.listPrice ?? item.price,
      priceListId: item.priceListId || pricelistId || '',
      priceListNameSnapshot: item.priceListName || state.pricelists.find(priceList => priceList.id === item.priceListId)?.name || '',
      priceSource: item.priceSource || 'manual',
      finalUnitPrice: Math.round(Number(item.price) * (1 - Number(item.discountPercent || 0) / 100)),
      priceSelectedBy: state.currentUser?.username || 'admin',
      notes: item.notes || '',
      companyId: companyId,
      productBrand: revAttrs.productBrand,
      agencyBrand: revAttrs.agencyBrand,
      revenueBrand: revAttrs.revenueBrand,
      revenueCompany: revAttrs.revenueCompany
    };
  });

  const order = {
    id: orderId,
    draftId: editOrderId || null,
    idempotencyKey: pendingOrderIdentity.key,
    companyId: companyId,
    customerId: custId,
    customerName,
    notes: document.getElementById('invoice-notes').value.trim(),
    items: itemsToSave,
    date: orderDate,
    useServerTime,
    totalMarket,
    totalDiscount,
    subtotal,
    discountValue: discData.value,
    discountType: discData.type,
    discountAmount: discountAmount,
    otherFeeValue: 0,
    otherFeeType: 'amount',
    otherFeeAmount: 0,
    shippingFeeValue: shippingFeeAmount,
    shippingFeeAmount,
    paidAmount,
    amountDue,
    totalPayable,
    pricelistId,
    priceListOverride: shouldRequestAuthoritativePriceListOverride(),
    priceListNameSnapshot: state.pricelists.find(priceList => priceList.id === pricelistId)?.name || '',
    priceSelectedBy: state.currentUser ? state.currentUser.username : 'admin',
    customerManagerId,
    createdBy: state.currentUser ? state.currentUser.username : 'admin'
  };

  return order;
}

export async function saveActiveOrder(status = 'settled') {
  if (warnInvoiceBrand()) return null;
  if (isPrintOnlyInvoiceMode()) {
    showToast('Bảng giá này chỉ dùng để in và chưa được Kế toán cho phép lưu. Không thể lưu nháp, chốt đơn hoặc phát sinh công nợ.', 'warning');
    return null;
  }
  if (isSavingOrder || (state.isQuickCustomerMode && document.getElementById('btn-quick-customer-confirm')?.disabled)) {
    console.warn("Lưu đơn hàng đang được thực hiện...");
    return null;
  }

  const saveBtn = document.getElementById('btn-save-order');
  const draftBtn = document.getElementById('btn-draft-order');

  const disableButtons = () => {
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.style.opacity = '0.5';
      saveBtn.style.cursor = 'not-allowed';
    }
    if (draftBtn) {
      draftBtn.disabled = true;
      draftBtn.style.opacity = '0.5';
      draftBtn.style.cursor = 'not-allowed';
    }
  };

  const enableButtons = () => {
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.style.opacity = '1';
      saveBtn.style.cursor = 'pointer';
    }
    if (draftBtn) {
      draftBtn.disabled = false;
      draftBtn.style.opacity = '1';
      draftBtn.style.cursor = 'pointer';
    }
  };

  isSavingOrder = true;
  disableButtons();
  let persistedOrderAfterCommit = null;

  try {
    await refreshInvoiceServerClock(true);
    let manualPricingApproved = false;
    if (isManualInvoicePriceMode() && canApproveManualInvoicePricing()) {
      const actionLabel = status === 'draft' ? 'lưu đơn nháp' : 'chốt đơn';
      manualPricingApproved = window.confirm(
        `Xác nhận ${actionLabel} với đơn giá nhập tay?\n\n`
        + 'Giá trị đơn hàng và công nợ (nếu chốt đơn) sẽ được tính theo các đơn giá này.'
      );
      if (!manualPricingApproved) return null;
    }

    if (warnInvoiceBrand()) return null;
    let resolvedQuickCustomer = null;
    
    // Xử lý tạo nhanh khách hàng mới nếu ở chế độ thêm nhanh
    if (state.isQuickCustomerMode) {
      const qName = document.getElementById('quick-cust-name').value.trim();
      const qPhone = document.getElementById('quick-cust-phone').value.trim();
      if (!qName) {
        void showQuickCustomerIssue({ message: 'Vui lòng nhập tên khách hàng mới.', field: 'name' });
        return null;
      }
      const qProvinceSelect = document.getElementById('quick-cust-province');
      const qProvince = qProvinceSelect ? qProvinceSelect.value : '';
      if (!qProvince) {
        void showQuickCustomerIssue({ message: 'Vui lòng chọn Tỉnh/Thành phố cho khách hàng mới.', field: 'province' });
        return null;
      }

      const qCode = generateUniqueCustomerCode(qProvince);
      const qAddress = document.getElementById('quick-cust-address').value.trim();
      const qAssignedBrand = document.getElementById('quick-cust-assigned-brand').value;
      if (!qAssignedBrand) {
        void showQuickCustomerIssue({ message: 'Vui lòng chọn nhãn đại lý độc quyền.', field: 'assigned-brand' });
        return null;
      }

      const qManagerSelect = document.getElementById('quick-cust-manager');
      const qManager = qManagerSelect ? qManagerSelect.value : '';
      if (!qManager) {
        void showQuickCustomerIssue({ message: 'Vui lòng chọn nhân viên quản lý cho khách hàng mới.', field: 'manager' });
        return null;
      }

      const plSelect = document.getElementById('invoice-pricelist-select');
      const qPricelistId = plSelect && plSelect.value ? plSelect.value : 'custom';
      const newCustomer = {
        id: `cust-${Date.now()}`,
        code: qCode,
        name: qName,
        phone: qPhone,
        address: qAddress,
        assignedBrand: qAssignedBrand,
        brandDiscounts: { province: qProvince },
        debt: 0,
        totalTransaction: 0,
        notes: 'Thêm nhanh từ màn hình lên đơn',
        pricelistId: qPricelistId,
        managedBy: qManager
      };

      const session = quickCustomerSession;
      const scope = invoiceSearchScope();
      let custSaved;
      try {
        custSaved = await dbCreateQuickCustomer(newCustomer);
      } catch (error) {
        if (!quickPhoneRequestIsCurrent(session, scope, qPhone)) return null;
        const issue = customerSaveIssue(error);
        if (issue.field === 'phone') await checkQuickCustomerPhone(qPhone, issue);
        else showQuickCustomerIssue(issue);
        return null;
      }
      if (!custSaved || !quickPhoneRequestIsCurrent(session, scope, qPhone)) return null;
      const savedCustomer = custSaved === true
        ? newCustomer
        : { ...newCustomer, ...custSaved };
      resolvedQuickCustomer = savedCustomer;
      state.activeCustomerId = savedCustomer.id;
      const existing = state.customers.find(c => c.id === savedCustomer.id);
      if (existing) Object.assign(existing, savedCustomer);
      else state.customers.push(savedCustomer);
      cacheCustomersLocally();
    }

    if (resolvedQuickCustomer && warnInvoiceBrand(resolvedQuickCustomer)) return null;
    const order = compileActiveOrder(resolvedQuickCustomer);
    if (!order) return null;

    if (!canPersistCurrentInvoicePricing()) {
      showToast('Chỉ Bảng giá chung được phép ghi đè bảng giá mặc định của khách hàng.', 'warning');
      return null;
    }

    if (manualPricingApproved) order.manualPriceConfirmed = true;
    
    order.status = status;

    // Lấy ID đơn sửa nếu có
    const saveBtnEl = document.getElementById('btn-save-order');
    const editOrderId = saveBtnEl ? saveBtnEl.getAttribute('data-edit-order-id') : null;
    const amendOrderId = saveBtnEl ? saveBtnEl.getAttribute('data-amend-order-id') : null;

    if (amendOrderId && status !== 'settled') {
      showToast('Đơn đã chốt chỉ có thể được cập nhật ở trạng thái đã chốt.', 'warning');
      return null;
    }

    let amendmentReason = '';
    if (amendOrderId) {
      amendmentReason = window.prompt('Nhập lý do sửa đơn đã chốt (ít nhất 3 ký tự):', 'Điều chỉnh thông tin đơn hàng')?.trim() || '';
      if (!amendmentReason) return null;
      if (amendmentReason.length < 3) {
        showToast('Lý do sửa đơn phải có ít nhất 3 ký tự.', 'warning');
        return null;
      }
    }

    showToast('Đang lưu hóa đơn...', 'info');

    const priorCustomerId = amendOrderId && state.savedOrders.find(item => item.id === amendOrderId)?.customerId;
    const saved = amendOrderId
      ? await dbAmendOrder(amendOrderId, order, amendmentReason)
      : (status === 'settled' ? await dbConfirmOrder(order) : await dbSaveOrder(order));
    if (saved) {
      // Finalized IDs, snapshots, prices and totals come back from the database.
      const persistedOrder = status === 'settled' && saved.order ? saved.order : order;
      // From this point the database transaction has completed. Any later
      // exception is a local refresh problem and must never be reported as a
      // failed save, otherwise users may retry an order that is already final.
      if (isCloudActive && (status === 'draft' || (status === 'settled' && typeof saved === 'object'))) {
        persistedOrderAfterCommit = persistedOrder;
      }
      if (amendOrderId) {
        // A print started before the amendment committed must not reuse the earlier balance.
        printRequest++;
        lastFinalizedOrder = persistedOrder;
        const affectedCustomers = new Set([priorCustomerId, persistedOrder.customerId || order.customerId].filter(Boolean));
        await Promise.all([
          dbRefreshOrderById(amendOrderId),
          persistedOrder.id && String(persistedOrder.id) !== String(amendOrderId)
            ? dbRefreshOrderById(persistedOrder.id)
            : Promise.resolve(true),
          ...Array.from(affectedCustomers, id => dbRefreshCustomerFinancialState(id, {
            includeHistory: !!state.customers.find(customer => customer.id === id)?.debtHistory?.length
          }))
        ]);
        resetInvoiceBuilder();
        renderAll();
        showToast(`Đã cập nhật trực tiếp đơn ${persistedOrder.id}, gồm cả ngày giờ lên đơn.`, 'success');
        return persistedOrder;
      }
      if (status === 'draft') {
        // Show success only after local state and the screen are refreshed.
      } else {
        // Cập nhật state in-memory của khách hàng sau khi DB đã chốt thành công
        if (persistedOrder.customerId) {
          const cust = state.customers.find(c => c.id === persistedOrder.customerId);
          if (cust) {
            const recoveredCustomer = saved.customer_state;
            if (recoveredCustomer) {
              cust.debt = Number(recoveredCustomer.debt || 0);
              cust.totalTransaction = Number(recoveredCustomer.total_transaction || 0);
              cust.netRevenue = Number(recoveredCustomer.net_revenue || 0);
              cust.lastOrderAt = recoveredCustomer.last_order_at || cust.lastOrderAt || '';
            } else {
              const debtBefore = Number(cust.debt) || 0;
              const debtAmount = getOrderOutstandingAmount(persistedOrder);
              const rpcDebt = Number(saved.new_debt);
              cust.debt = Number.isFinite(rpcDebt)
                ? rpcDebt
                : chargeCustomerDebt(debtBefore, debtAmount);
            }
            if (!saved.already_finalized && !recoveredCustomer) {
              cust.totalTransaction = Math.round((cust.totalTransaction || 0) + persistedOrder.totalPayable);
              cust.netRevenue = Math.round((cust.netRevenue || 0) + persistedOrder.totalPayable);
              cust.lastOrderAt = persistedOrder.date || new Date().toISOString();
            }
            cacheCustomersLocally();
          }
        }
      }
      
      // Lưu local
      if (editOrderId) {
        state.savedOrders = state.savedOrders.filter(o => o.id !== editOrderId);
      }
      state.savedOrders = state.savedOrders.filter(o => o.id !== persistedOrder.id);
      state.savedOrders.unshift(persistedOrder);
      cacheOrdersLocally(state.savedOrders);
      if (status === 'settled') lastFinalizedOrder = persistedOrder;

      resetInvoiceBuilder();
      renderAll();

      if (status === 'draft') {
        showToast(`Đã lưu đơn nháp ${persistedOrder.id} thành công!`, 'success');
      } else {
        showToast(`Đã chốt và lưu đơn hàng ${persistedOrder.id} thành công!`, 'success');
      }
      
      return persistedOrder;
    } else {
      showToast('Lưu đơn hàng không thành công. Vui lòng kiểm tra kết nối và thử lại!', 'danger');
      return null;
    }
  } catch (error) {
    if (persistedOrderAfterCommit) {
      console.error('Lỗi làm mới giao diện sau khi máy chủ đã lưu đơn:', error);
      const completedAction = status === 'draft' ? 'lưu nháp' : 'chốt và lưu';
      showToast(`Đơn ${persistedOrderAfterCommit.id} đã được ${completedAction} thành công trên máy chủ. Giao diện chưa tự làm mới; mở Lịch sử đơn để xem trạng thái chính xác.`, 'warning');
      return persistedOrderAfterCommit;
    }
    console.error("Lỗi khi lưu đơn hàng:", error);
    if (/^Kho Miền Nam\b|Nhãn đơn hàng\./i.test(error.message || '')) {
      void showCustomerNotice({ title: 'Chưa thể lưu đơn hàng', message: error.message });
      return null;
    }
    showToast('Có lỗi xảy ra khi lưu đơn hàng: ' + (error.message || 'Lỗi hệ thống'), 'danger');
    return null;
  } finally {
    isSavingOrder = false;
    enableButtons();
    syncInvoicePersistenceActions();
  }
}

export function resetInvoiceCustomer() {
  resetInvoiceCustomerSearch();
  resetInvoiceProductSearch();
  state.activeCustomerId = '';
  state.activeCustomerBrand = 'Tất cả';
  
  const idInput = document.getElementById('invoice-customer-id');
  if (idInput) idInput.value = '';
  
  const searchInput = document.getElementById('invoice-customer-search');
  if (searchInput) {
    searchInput.value = '';
    searchInput.removeAttribute('disabled');
  }
  
  // Khôi phục ô ghi chú hóa đơn
  const notesInput = document.getElementById('invoice-notes');
  if (notesInput) notesInput.value = '';
  
  const infoCard = document.getElementById('invoice-customer-info-card');
  if (infoCard) infoCard.style.display = 'none';
  
  const clearCustBtn = document.getElementById('btn-clear-invoice-customer');
  if (clearCustBtn) clearCustBtn.style.display = 'none';
  
  const discVal = document.getElementById('invoice-discount-value');
  if (discVal) discVal.value = '0';
  const discType = document.getElementById('invoice-discount-type');
  if (discType) discType.value = 'percent';
  const shippingFeeVal = document.getElementById('invoice-shipping-fee-value');
  if (shippingFeeVal) shippingFeeVal.value = '0';
  
  const plSelect = document.getElementById('invoice-pricelist-select');
  if (plSelect) {
    plSelect.querySelectorAll('option[data-customer-assigned="true"]').forEach(option => option.remove());
    plSelect.value = '';
    plSelect.dataset.explicitOverride = 'false';
    plSelect.disabled = false;
  }
  
  const plGroup = document.getElementById('invoice-pricelist-group');
  if (plGroup) plGroup.style.display = 'block';
  
  applyActivePriceListToInvoice();
}

export function prepareInvoiceCustomerReselection(searchValue = '', shouldFocus = true) {
  resetInvoiceCustomerSearch();
  resetInvoiceProductSearch();
  state.activeCustomerId = '';
  state.activeCustomerBrand = 'Tất cả';

  const idInput = document.getElementById('invoice-customer-id');
  if (idInput) idInput.value = '';

  const searchInput = document.getElementById('invoice-customer-search');
  if (searchInput) {
    searchInput.value = searchValue;
    searchInput.removeAttribute('disabled');
    searchInput.removeAttribute('data-selected-customer-name');
    if (shouldFocus) searchInput.focus();
  }

  const infoCard = document.getElementById('invoice-customer-info-card');
  if (infoCard) infoCard.style.display = 'none';

  const clearCustBtn = document.getElementById('btn-clear-invoice-customer');
  if (clearCustBtn) clearCustBtn.style.display = 'none';

  const plSelect = document.getElementById('invoice-pricelist-select');
  if (plSelect) {
    plSelect.querySelectorAll('option[data-customer-assigned="true"]').forEach(option => option.remove());
    plSelect.value = '';
    plSelect.dataset.explicitOverride = 'false';
    plSelect.disabled = false;
  }

  applyActivePriceListToInvoice();
}

export function resetInvoiceBuilder() {
  readOnlyInvoice = null;
  clearPendingOrderIdempotencyKey();
  state.invoiceItems = [];
  const notesInput = document.getElementById('invoice-notes');
  if (notesInput) notesInput.value = '';
  const productSearch = document.getElementById('invoice-product-search');
  if (productSearch) {
    productSearch.value = '';
    productSearch.removeAttribute('data-selected-family-key');
    productSearch.removeAttribute('data-matched-variant-id');
    productSearch.removeAttribute('data-exact-variant-id');
  }
  resetInvoiceProductSearch();
  selectedProductFamilyKey = '';
  selectedProductFamilyScope = '';
  syncInvoiceBusinessDateControl(currentBusinessDateTimeInputValue(), false, true);
  closeVariantPicker();
  
  // Khôi phục nút và tiêu đề panel về trạng thái Tạo hóa đơn mới
  const saveBtn = document.getElementById('btn-save-order');
  const draftBtn = document.getElementById('btn-draft-order');
  const panelTitle = document.querySelector('#invoice-panel .panel-title');
  
  if (saveBtn) {
    saveBtn.style.display = 'inline-flex';
    saveBtn.innerHTML = `<i data-lucide="check-square"></i> Thanh toán & Chốt đơn`;
    saveBtn.removeAttribute('data-edit-order-id');
    saveBtn.removeAttribute('data-amend-order-id');
    saveBtn.removeAttribute('data-original-order-date');
  }
  if (draftBtn) {
    draftBtn.style.display = 'inline-flex';
    draftBtn.innerHTML = `<i data-lucide="file-text"></i> Lưu đơn nháp`;
  }
  if (panelTitle) panelTitle.innerHTML = `<i data-lucide="shopping-bag"></i> Chọn sản phẩm vào hóa đơn`;

  if (state.isQuickCustomerMode) {
    disableQuickCustomerMode();
  } else {
    resetInvoiceCustomer();
  }
  renderInvoiceTable();
}

function openQuickCustomerDialog() {
  const quickFields = document.getElementById('invoice-quick-customer-fields');
  if (!quickFields) return;
  quickFields.style.display = 'flex';
  document.body.classList.add('quick-customer-modal-open');
  setTimeout(() => {
    if (quickFields.style.display !== 'flex' || document.getElementById('customer-notice')?.open) return;
    const preferredField = document.getElementById('quick-cust-name');
    if (preferredField) preferredField.focus();
  }, 0);
}

function closeQuickCustomerDialog() {
  const quickFields = document.getElementById('invoice-quick-customer-fields');
  if (quickFields) quickFields.style.display = 'none';
  document.body.classList.remove('quick-customer-modal-open');
}

function showQuickCustomerIssue(issue) {
  if (issue.field === 'pricelist') {
    closeQuickCustomerDialog();
    return showCustomerNotice({ ...issue, focus: document.getElementById('invoice-pricelist-select') });
  }
  openQuickCustomerDialog();
  const control = document.getElementById('quick-cust-' + (issue.field || 'name'));
  const focus = control?.closest('.searchable-select-wrapper')?.querySelector('.searchable-select-trigger') || control;
  return showCustomerNotice({ ...issue, focus });
}

function showQuickPhoneError(message, title = 'Kiểm tra số điện thoại') {
  const error = document.getElementById('quick-cust-phone-error');
  if (error) error.textContent = message;
  if (message) return showQuickCustomerIssue({ title, message, field: 'phone' });
}

function quickPhoneRequestIsCurrent(session, scope, phone) {
  return state.isQuickCustomerMode && session === quickCustomerSession
    && scope === invoiceSearchScope() && document.getElementById('quick-cust-phone').value.trim() === phone;
}

// The create RPC is authoritative. A failed optional lookup must never
// hide a conflict returned by the server or select a customer on its own.
async function checkQuickCustomerPhone(phone, conflict = null) {
  const session = quickCustomerSession;
  const scope = invoiceSearchScope();
  const current = () => quickPhoneRequestIsCurrent(session, scope, phone);
  if (!normalizeCustomerPhone(phone)) {
    if (!phone && !conflict) return true;
    showQuickPhoneError('Vui lòng kiểm tra lại số điện thoại.');
    return false;
  }
  let matches;
  try {
    matches = await dbFindCustomersByPhone(phone);
  } catch {
    if (!current()) return false;
    if (!conflict && isCloudActive) return true;
    await showQuickPhoneError(conflict?.message || 'Chưa kiểm tra được số điện thoại. Hãy thử lại khi có mạng.', conflict?.title);
    return false;
  }
  if (!current()) return false;
  if (!matches.length) {
    if (!conflict) return true;
    await showQuickPhoneError(conflict.message, conflict.title);
    return false;
  }
  if (matches.length > 1) {
    showQuickPhoneError('Nhiều hồ sơ có cùng số điện thoại. Hãy chọn khách theo mã trong ô tìm kiếm.');
    return false;
  }
  const match = matches[0];
  if (match.status && match.status !== 'active') {
    showQuickPhoneError('Số này thuộc khách hàng đã ngừng hoạt động. Hãy liên hệ quản trị viên để kiểm tra.');
    return false;
  }
  const accepted = await showQuickCustomerIssue({
    title: 'Số điện thoại đã được sử dụng',
    message: 'Số này thuộc khách hàng ' + match.name + ' (' + match.code
      + '). Bạn có muốn dùng hồ sơ và bảng giá của khách hàng này cho đơn hiện tại không?',
    field: 'phone',
    confirmLabel: 'Dùng khách hàng này'
  });
  if (!accepted || !current()) return false;
  let detail;
  try {
    detail = isCloudActive ? await dbFetchInvoiceCustomerDetail(match.id) : match;
  } catch {
    if (current()) {
      await showQuickPhoneError('Hãy kiểm tra kết nối mạng hoặc tìm lại khách hàng theo mã.', 'Chưa tải được hồ sơ khách hàng');
    }
    return false;
  }
  if (!current()) return false;
  if (!detail || detail.id !== match.id || detail.name !== match.name || detail.code !== match.code
      || detail.deletedAt || (detail.status && detail.status !== 'active')
      || normalizeCustomerPhone(detail.phone) !== normalizeCustomerPhone(phone)) {
    showQuickPhoneError('Hồ sơ đã thay đổi hoặc bạn không còn quyền xem. Hãy kiểm tra lại số điện thoại.');
    return false;
  }
  exitQuickCustomerMode();
  try {
    await applyInvoiceCustomer(detail, scope, invoiceCustomerSearchSequence);
  } catch {
    if (scope === invoiceSearchScope()) {
      void showCustomerNotice({ title: 'Chưa chọn được khách hàng', message: 'Hãy tìm lại khách hàng theo mã và kiểm tra bảng giá.' });
    }
    return false;
  }
  if (conflict && state.activeCustomerId === detail.id) {
    showToast('Đã chọn khách hàng có sẵn. Kiểm tra lại giá rồi bấm lưu đơn.', 'warning');
  }
  return false;
}

async function confirmQuickCustomerForInvoice() {
  const requiredFields = [
    { id: 'quick-cust-name', message: 'Vui lòng nhập tên khách hàng mới!' },
    { id: 'quick-cust-province', message: 'Vui lòng chọn Tỉnh/Thành phố!' },
    { id: 'quick-cust-manager', message: 'Vui lòng chọn nhân viên quản lý!' }
  ];

  for (const field of requiredFields) {
    const control = document.getElementById(field.id);
    if (!control || !String(control.value || '').trim()) {
      void showQuickCustomerIssue({ title: 'Thiếu thông tin khách hàng', message: field.message, field: field.id.slice('quick-cust-'.length) });
      return;
    }
  }

  const button = document.getElementById('btn-quick-customer-confirm');
  if (button.disabled || !state.isQuickCustomerMode) return;
  button.disabled = true;
  try {
    if (!await checkQuickCustomerPhone(document.getElementById('quick-cust-phone').value.trim())) return;
  } finally {
    button.disabled = false;
  }
  const quickName = document.getElementById('quick-cust-name').value.trim();
  const searchGroup = document.getElementById('invoice-customer-search-group');
  const searchInput = document.getElementById('invoice-customer-search');
  const clearBtn = document.getElementById('btn-clear-invoice-customer');

  if (searchGroup) searchGroup.style.display = 'block';
  if (searchInput) {
    searchInput.value = quickName;
    searchInput.disabled = true;
    searchInput.dataset.selectedCustomerName = quickName;
  }
  if (clearBtn) clearBtn.style.display = 'inline-flex';

  closeQuickCustomerDialog();
  showToast('Đã thêm thông tin khách hàng vào đơn.', 'success');
}

export function enableQuickCustomerMode() {
  if (state.isQuickCustomerMode) {
    openQuickCustomerDialog();
    return;
  }

  quickCustomerSession++;
  resetInvoiceCustomerSearch();
  state.isQuickCustomerMode = true;
  
  // Hide search and show quick add fields
  const searchGroup = document.getElementById('invoice-customer-search-group');
  if (searchGroup) searchGroup.style.display = 'none';
  
  const toggleContainer = document.getElementById('invoice-quick-customer-toggle-container');
  if (toggleContainer) toggleContainer.style.display = 'none';
  
  const quickFields = document.getElementById('invoice-quick-customer-fields');
  if (quickFields) {
    // Pre-fill name with whatever is in search input
    const searchInput = document.getElementById('invoice-customer-search');
    const quickNameInput = document.getElementById('quick-cust-name');
    if (searchInput && quickNameInput) {
      quickNameInput.value = searchInput.value.trim();
    }
  }
  
  const quickBrandSelect = document.getElementById('quick-cust-assigned-brand');
  if (quickBrandSelect) {
    const brands = state.brands && state.brands.length > 0
      ? state.brands.map(b => b.name)
      : ['Nano10*', 'Hatacco nano', 'mutsutec', 'tdkaw', 'cova', 'festivanano'];
    quickBrandSelect.innerHTML = `
      <option value="Tất cả">Chọn nhãn sơn</option>
      ${brands.map(b => `<option value="${b}">${b}</option>`).join('')}
    `;
    quickBrandSelect.value = 'Tất cả';
    makeSelectSearchable('quick-cust-assigned-brand', 'Chọn nhãn sơn', false);
  }
  
  // Hide info card
  const infoCard = document.getElementById('invoice-customer-info-card');
  if (infoCard) infoCard.style.display = 'none';
  
  // Update state active customer to represent quick customer
  state.activeCustomerId = '';
  state.activeCustomerBrand = quickBrandSelect ? quickBrandSelect.value : 'Tất cả';
  
  // Reset invoice item discounts to 0 since new customer has no predefined discounts
  state.invoiceItems.forEach(item => {
    item.discountPercent = 0;
  });
  
  openQuickCustomerDialog();
  renderInvoiceTable();
}

export function disableQuickCustomerMode() {
  exitQuickCustomerMode();
  resetInvoiceCustomer();
}

function exitQuickCustomerMode() {
  quickCustomerSession++;
  resetInvoiceCustomerSearch();
  showQuickPhoneError('');
  state.isQuickCustomerMode = false;
  
  // Show search and hide quick add fields
  const searchGroup = document.getElementById('invoice-customer-search-group');
  if (searchGroup) searchGroup.style.display = 'block';
  
  const toggleContainer = document.getElementById('invoice-quick-customer-toggle-container');
  if (toggleContainer) toggleContainer.style.display = 'block';
  
  closeQuickCustomerDialog();
  
  // Clear inputs
  const qName = document.getElementById('quick-cust-name');
  if (qName) qName.value = '';
  const qPhone = document.getElementById('quick-cust-phone');
  if (qPhone) qPhone.value = '';
  const qProvince = document.getElementById('quick-cust-province');
  if (qProvince) qProvince.value = '';
  const qAddr = document.getElementById('quick-cust-address');
  if (qAddr) qAddr.value = '';
  const qBrand = document.getElementById('quick-cust-assigned-brand');
  if (qBrand) {
    qBrand.value = 'Tất cả';
    makeSelectSearchable('quick-cust-assigned-brand', 'Chọn nhãn sơn', false);
  }
  const qManager = document.getElementById('quick-cust-manager');
  if (qManager) {
    if (state.currentUser) {
      qManager.value = state.currentUser.username;
    } else {
      qManager.value = '';
    }
  }
  
  // Restore the price list selector back to the placeholder
  const placeholder = document.getElementById('invoice-pricelist-placeholder');
  const plGroup = document.getElementById('invoice-pricelist-group');
  if (placeholder && plGroup) {
    placeholder.appendChild(plGroup);
  }
}

export function handleQuickCustomerBrandChange(newBrand) {
  state.activeCustomerBrand = newBrand;
  resetInvoiceProductSearch();
  
  // For quick customer, they have no preset brandDiscounts, so brand discounts default to 0.
  state.invoiceItems.forEach(item => {
    item.discountPercent = 0;
  });
  
  renderInvoiceTable();
  warnInvoiceBrand();
}

function canPrintProcessingInvoice(user = state.currentUser) {
  return ['admin', 'accounting'].includes(String(user?.role || '').toLowerCase());
}

export async function renderAndPrintOrder(order, type = 'retail') {
  if (type === 'processing' && !canPrintProcessingInvoice()) {
    showToast('Chỉ Admin hoặc Kế toán được in hóa đơn bên gia công.', 'danger');
    return false;
  }

  const request = ++printRequest;
  const user = state.currentUser;
  const epoch = state.retentionEpoch;
  const current = () => request === printRequest && user === state.currentUser && epoch === state.retentionEpoch;
  const posted = ['settled', 'partially_returned', 'returned'].includes(order?.status);
  const orderDebtSnapshot = type === 'agent' && posted && order.customerId
    ? await dbFetchOrderDebtSnapshot(order.id, order.customerId)
    : null;
  if (!current()) return false;
  if (type === 'agent' && posted && order.customerId) {
    if (!orderDebtSnapshot) {
      void showCustomerNotice({ title: 'Đã dừng in để tránh sai công nợ',
        message: 'Chưa đối chiếu được hóa đơn với sổ công nợ. Hãy tải lại lịch sử đơn và thử in lại. Nếu vẫn gặp lỗi, hãy báo kế toán kiểm tra.' });
      return false;
    }
    const total = Math.round(Number(order.totalPayable) + Number(order.shippingFeeAmount ?? order.shippingFeeValue ?? 0));
    if (orderDebtSnapshot.orderId !== order.id || orderDebtSnapshot.customerId !== order.customerId
        || orderDebtSnapshot.amount !== total || orderDebtSnapshot.paid !== Math.round(Number(order.paidAmount ?? order.otherFeeAmount ?? 0))) {
      void showCustomerNotice({ title: 'Thông tin hóa đơn đã thay đổi',
        message: 'Hãy tải lại lịch sử đơn và mở bản mới nhất trước khi in để số tiền khớp với công nợ.' });
      return false;
    }
  }
  // Cập nhật tiêu đề hóa đơn và kích thước logo theo loại bản in
  const titleEl = document.querySelector('#print-invoice-template h1');
  const printLogoImg = document.querySelector('.print-logo-container img');
  const printLogoSvg = document.getElementById('print-logo-svg');
  const printLogoContainer = document.querySelector('.print-logo-container');
  const printHeader = document.querySelector('.print-header');
  if (printHeader) {
    printHeader.style.display = type === 'warehouse' ? 'flex' : 'none';
  }
  
  if (titleEl) {
    if (type === 'warehouse' || type === 'processing') {
      titleEl.innerText = 'PHIẾU XUẤT KHO';
      titleEl.style.fontSize = '17.6pt'; // Giảm 20% từ 22pt
    } else if (type === 'retail') {
      titleEl.innerText = 'HÓA ĐƠN';
      titleEl.style.fontSize = '22pt';
    } else {
      titleEl.innerText = 'HÓA ĐƠN BÁN HÀNG';
      titleEl.style.fontSize = '22pt';
    }
  }

  if (type === 'warehouse') {
    if (printLogoImg) {
      printLogoImg.style.maxHeight = '164px'; // Giảm 20% từ 205px
      printLogoImg.style.maxWidth = '360px'; // Giảm 20% từ 450px
    }
    if (printLogoSvg) {
      printLogoSvg.setAttribute('width', '136'); // Giảm 20% từ 170
      printLogoSvg.setAttribute('height', '136'); // Giảm 20% từ 170
    }
    if (printLogoContainer) {
      printLogoContainer.style.minWidth = '152px'; // Giảm 20% từ 190px
    }
  } else {
    if (printLogoImg) {
      printLogoImg.style.maxHeight = '55px';
      printLogoImg.style.maxWidth = '150px';
    }
    if (printLogoSvg) {
      printLogoSvg.setAttribute('width', '45');
      printLogoSvg.setAttribute('height', '45');
    }
    if (printLogoContainer) {
      printLogoContainer.style.minWidth = '150px';
    }
  }

  document.getElementById('print-invoice-id').innerText = getOrderDisplayCode(order);
  document.getElementById('print-invoice-date').innerText = formatOrderBusinessDateTime(order.date);
  const invoiceIdRowEl = document.getElementById('print-invoice-id-row');
  const invoiceDateLabelEl = document.getElementById('print-invoice-date-label');
  if (invoiceIdRowEl) invoiceIdRowEl.style.display = type === 'processing' ? 'none' : '';
  if (invoiceDateLabelEl) invoiceDateLabelEl.innerText = type === 'processing' ? 'Ngày:' : 'Ngày lập:';
  const customerNameEl = document.getElementById('print-customer-name');
  if (customerNameEl) {
    customerNameEl.innerText = order.customerName;
    customerNameEl.style.fontSize = type === 'warehouse' ? 'calc(1em + 4px)' : '';
    if (type === 'processing') customerNameEl.style.fontSize = 'calc(1em + 4px)';
  }
  
  // Tổng hợp ghi chú đơn hàng và ghi chú mặc định của khách hàng
  let combinedNotes = order.notes || '';
  if (order.customerId) {
    const cust = state.customers.find(c => c.id === order.customerId);
    if (cust && cust.notes) {
      if (combinedNotes) {
        if (!combinedNotes.includes(cust.notes)) {
          combinedNotes = `${cust.notes} | ${combinedNotes}`;
        }
      } else {
        combinedNotes = cust.notes;
      }
    }
  }
  const notesEl = document.getElementById('print-invoice-notes');
  if (notesEl) notesEl.innerText = combinedNotes || 'N/A';
  
  // Điền nhãn sơn và cập nhật thông tin nhà phân phối / công ty tương ứng
  const firstItem = order.items[0];
  let brandName = 'N/A';
  if (firstItem) {
    brandName = firstItem.brand || (firstItem.product && firstItem.product.brand) || 'N/A';
  }
  // 1. Tìm cấu hình hãng sơn tương ứng trong danh sách state.brands
  let brandConfig = state.brands ? state.brands.find(b => b.name.toLowerCase() === brandName.toLowerCase()) : null;
  if (!brandConfig && state.brands) {
    brandConfig = state.brands.find(b => brandName.toLowerCase().includes(b.name.toLowerCase()) || b.name.toLowerCase().includes(brandName.toLowerCase()));
  }

  // Cấu hình mặc định (fallback) nếu hoàn toàn không tìm thấy hãng sơn trong bảng dữ liệu
  const defaultBrandConfig = {
    name: brandName,
    companyName: 'CÔNG TY CỔ PHẦN ABS JAPAN',
    logoFilename: 'absjapan.png',
    hotline: '088.603.7878 - 0961.030.923',
    cskh: '0868.055.866',
    email: 'nhamaysonnano@gmail.com',
    addressMain: 'Tiên Kha - Phúc Thịnh - Hà Nội',
    addressFactory: 'TDP Cầu Giao - P.Phúc Thuận - T.Thái Nguyên',
    addressBusiness: '228 Hoàng Hữu Nam - P.Long Bình - Hồ Chí Minh',
    invoiceWarehouseText: 'Xuất Tại kho số 03 Chi nhánh Thái Nguyên',
    salesPhone: ''
  };

  const config = brandConfig || defaultBrandConfig;
  const logoSrc = config.logoFilename;

  let logoPromise = Promise.resolve();
  if (printLogoImg) {
    logoPromise = new Promise((resolve) => {
      let resolved = false;
      const done = () => {
        if (!resolved) {
          resolved = true;
          resolve();
        }
      };

      printLogoImg.onload = () => {
        printLogoImg.style.display = 'block';
        if (printLogoSvg) printLogoSvg.style.display = 'none';
        done();
      };

      printLogoImg.onerror = () => {
        printLogoImg.style.display = 'none';
        if (printLogoSvg) printLogoSvg.style.display = 'block';
        done();
      };

      printLogoImg.src = logoSrc;

      // Nếu ảnh đã được cache và load xong từ trước
      if (printLogoImg.complete && printLogoImg.naturalWidth !== 0) {
        printLogoImg.style.display = 'block';
        if (printLogoSvg) printLogoSvg.style.display = 'none';
        done();
      }

      // Giới hạn thời gian tối đa 800ms để in luôn nếu mạng quá chậm
      setTimeout(done, 800);
    });
  }

  await logoPromise;
  if (!current()) return false;

  // Điền các trường thông tin chi tiết của công ty lên hóa đơn
  const companyAddressMainEl = document.getElementById('print-company-address-main');
  if (companyAddressMainEl) companyAddressMainEl.innerText = config.addressMain;

  const companyAddressFactoryEl = document.getElementById('print-company-address-factory');
  if (companyAddressFactoryEl) companyAddressFactoryEl.innerText = config.addressFactory;

  const companyCskhEl = document.getElementById('print-company-cskh');
  if (companyCskhEl) companyCskhEl.innerText = config.cskh;

  const companyEmailEl = document.getElementById('print-company-email');
  if (companyEmailEl) companyEmailEl.innerText = config.email;

  const companyLargeEl = document.getElementById('print-company-name-large');
  if (companyLargeEl) {
    companyLargeEl.innerText = config.companyName;
    companyLargeEl.style.display = type === 'retail' ? 'none' : '';
    if (type === 'processing') companyLargeEl.style.display = 'none';
  }

  const sellerNameEl = document.getElementById('print-seller-name');
  if (sellerNameEl) sellerNameEl.innerText = config.companyName;

  const hotlineEl = document.getElementById('print-company-hotline');
  if (hotlineEl) hotlineEl.innerText = config.hotline;

  const sellerHotlineEl = document.getElementById('print-seller-hotline');
  if (sellerHotlineEl) sellerHotlineEl.innerText = config.hotline;

  const ddkdEl = document.getElementById('print-company-ddkd');
  if (ddkdEl) {
    if (config.addressBusiness && config.addressBusiness.trim() !== '') {
      ddkdEl.style.display = 'block';
      const companyAddressBusinessEl = document.getElementById('print-company-address-business');
      if (companyAddressBusinessEl) companyAddressBusinessEl.innerText = config.addressBusiness;
    } else {
      ddkdEl.style.display = 'none';
    }
  }

  const addressEl = document.getElementById('print-customer-address');
  const phoneEl = document.getElementById('print-customer-phone');
  const groupEl = document.getElementById('print-customer-group');
  const managerEl = document.getElementById('print-customer-manager');
  const creatorEl = document.getElementById('print-creator-name');
  const salesPhoneEl = document.getElementById('print-sales-phone');
  const salesPhoneGroupEl = document.getElementById('print-sales-phone-group');
  const warehouseTextEl = document.getElementById('print-warehouse-text');
  const warehouseRowEl = document.getElementById('print-warehouse-row');
  const processingReasonRowEl = document.getElementById('print-processing-reason-row');
  const processingReasonEl = document.getElementById('print-processing-reason');
  const paymentMethodWrapEl = document.getElementById('print-payment-method-wrap');
  const paymentMethodEl = document.getElementById('print-payment-method');

  const salespersonId = order.salespersonId || order.salesperson_id || order.createdBy;
  const creatorName = getUserDisplayName(salespersonId, 'Không xác định', state.users);

  if (creatorEl) creatorEl.innerText = creatorName || 'admin';
  if (salesPhoneEl) salesPhoneEl.innerText = config.salesPhone || config.hotline || 'N/A';
  if (salesPhoneGroupEl) salesPhoneGroupEl.style.display = type === 'warehouse' ? '' : 'none';
  if (warehouseTextEl) warehouseTextEl.innerText = config.invoiceWarehouseText || 'Xuất Tại kho số 03 Chi nhánh Thái Nguyên';
  if (warehouseRowEl) {
    warehouseRowEl.style.display = type === 'retail' ? 'none' : '';
    if (type === 'processing') warehouseRowEl.style.display = 'none';
  }
  if (processingReasonRowEl) processingReasonRowEl.style.display = type === 'processing' ? '' : 'none';
  if (processingReasonEl) processingReasonEl.innerText = order.processingReason || order.exportReason || order.reason || order.notes || '';
  if (paymentMethodWrapEl) paymentMethodWrapEl.style.display = type === 'processing' ? '' : 'none';
  if (paymentMethodEl) {
    const paymentMethod = String(order.paymentMethod || order.payment_method || '').trim();
    const normalizedPaymentMethod = paymentMethod.toLowerCase();
    const paymentMethodLabels = {
      cash: 'Tiền mặt',
      tien_mat: 'Tiền mặt',
      bank_transfer: 'Chuyển khoản',
      transfer: 'Chuyển khoản',
      chuyen_khoan: 'Chuyển khoản',
      card: 'Thẻ',
      e_wallet: 'Ví điện tử'
    };
    paymentMethodEl.innerText = paymentMethodLabels[normalizedPaymentMethod] || paymentMethod;
  }

  const orderCustomer = order.customerId
    ? state.customers.find(c => String(c.id) === String(order.customerId))
    : null;
  const managerId = orderCustomer?.managedBy
    || orderCustomer?.managed_by
    || order.customerManagerId
    || order.customer_manager_id
    || order.managedBy
    || '';
  if (managerEl) {
    managerEl.innerText = formatSalesManagerPrintLabel(managerId);
    managerEl.style.display = type === 'processing' ? 'none' : '';
  }

  if (order.customerId) {
    const cust = orderCustomer;
    if (cust) {
      if (addressEl) addressEl.innerText = cust.address || 'N/A';
      if (phoneEl) phoneEl.innerText = formatPhoneNumber(cust.phone) || 'N/A';
      if (groupEl) groupEl.innerText = cust.managedBy || 'N/A';
    } else {
      if (addressEl) addressEl.innerText = 'N/A';
      if (phoneEl) phoneEl.innerText = 'N/A';
      if (groupEl) groupEl.innerText = 'N/A';
    }
  } else {
    if (addressEl) addressEl.innerText = 'N/A';
    if (phoneEl) phoneEl.innerText = 'N/A';
    if (groupEl) groupEl.innerText = 'N/A';
  }

  const table = document.getElementById('print-invoice-table');
  
  if (type === 'warehouse') {
    // Tính tổng số lượng quy cách
    const totals = {};
    let totalQty = 0;
    order.items.forEach(item => {
      let pkg = item.packagingName || item.packagingNameSnapshot || item.package;
      if (pkg === 'Thung') pkg = 'Thùng';
      else if (pkg === 'Lon') pkg = 'Lon';
      else if (pkg === 'Hop') pkg = 'Hộp';
      else if (pkg === 'Bao') pkg = 'Bao';
      else if (pkg === 'Tui') pkg = 'Túi';
      else if (pkg === 'Bo') pkg = 'Bộ';
      
      const qty = Number(item.quantity) || 0;
      totalQty += qty;
      if (qty > 0) {
        totals[pkg] = (totals[pkg] || 0) + qty;
      }
    });
    
    const totalParts = Object.entries(totals).map(([pkg, qty]) => `${qty} ${pkg}`);
    const totalsText = totalParts.length > 0 ? totalParts.join(', ') : '0';

    // Hoá đơn cho nhân viên kho (Ẩn giá tiền, thêm Mã màu, thu nhỏ Tên SP/Khối lượng/SL, tăng kích thước Mã hàng và Ghi chú)
    table.innerHTML = `
      <thead>
        <tr>
          <th style="width: 5%;">STT</th>
          <th style="width: 30%;">Tên sản phẩm</th>
          <th style="width: 14%;">Mã hàng</th>
          <th style="width: 10%; text-align: center;">Mã màu</th>
          <th style="width: 10%; text-align: center;">Khối lượng</th>
          <th style="width: 6%; text-align: center;">SL</th>
          <th style="width: 25%;">Ghi chú</th>
        </tr>
      </thead>
      <tbody>
        ${order.items.map((item, idx) => {
          const specification = getOrderItemSpecification(item);
          const variantCode = getOrderItemVariantCode(item);
          
          return `
            <tr>
              <td style="text-align: center;">${idx + 1}</td>
              <td>${item.productName}</td>
              <td style="font-weight: bold; font-size: 14pt;">${variantCode}</td>
              <td style="text-align: center; font-weight: bold; font-size: 14pt;">${item.colorCode || ''}</td>
              <td style="text-align: center;">${specification}</td>
              <td style="text-align: center; font-weight: bold; font-size: 14pt;">${item.quantity}</td>
              <td style="font-size: 13pt; font-weight: 500;">${item.tintWarehouse ? '<b>Kho ' + (item.tintWarehouse === 'MN' ? 'Miền Nam' : 'Thái Nguyên') + '</b><br>' : ''}${item.notes || ''}</td>
            </tr>
          `;
        }).join('')}
        <tr style="background-color: #f5f5f5; font-weight: bold;">
          <td colspan="5" style="text-align: right; padding-right: 15px; font-size: 13pt;">Tổng cộng:</td>
          <td style="text-align: center; font-size: 14pt; color: #000;">${totalQty}</td>
          <td style="font-size: 13pt; color: #000;">${totalsText}</td>
        </tr>
      </tbody>
    `;
    
    // Ẩn tổng tiền thanh toán trên hóa đơn kho
    document.querySelector('.print-summary').style.display = 'none';
  } else if (type === 'processing') {
    let totalQty = 0;
    const itemRowsHtml = order.items.map((item, idx) => {
      const quantity = Number(item.quantity) || 0;
      totalQty += quantity;
      const specification = getOrderItemSpecification(item);
      const colorPercentText = Number(item.colorPercent) > 0 ? ` (+${item.colorPercent}% màu)` : '';
      const colorCodeDisplay = item.colorCode ? `${item.colorCode}${colorPercentText}` : '';

      return `
        <tr>
          <td style="text-align: center;">${idx + 1}</td>
          <td>${item.productName}</td>
          <td style="text-align: center; font-weight: bold;">${colorCodeDisplay}</td>
          <td style="text-align: center;">${specification}</td>
          <td style="text-align: center; font-weight: bold;">${item.quantity}</td>
        </tr>
      `;
    }).join('');

    table.innerHTML = `
      <thead>
        <tr>
          <th style="width: 7%;">STT</th>
          <th style="width: 55%;">Tên, nhãn hiệu, sản phẩm</th>
          <th style="width: 16%; text-align: center;">Mã màu/ % Màu</th>
          <th style="width: 14%;">ĐVT</th>
          <th style="width: 8%; text-align: center;">SL</th>
        </tr>
      </thead>
      <tbody>
        ${itemRowsHtml}
        <tr style="background-color: #f5f5f5; font-weight: bold;">
          <td colspan="4" style="text-align: center; font-size: 13pt;">Tổng số lượng:</td>
          <td style="text-align: center; font-size: 13pt;">${totalQty}</td>
        </tr>
      </tbody>
    `;

    const processingSummary = document.querySelector('.print-summary');
    if (processingSummary) processingSummary.style.display = 'none';
  } else {
    // Hóa đơn bán hàng (Đại lý & Bán lẻ) dùng chung mẫu in chuẩn như yêu cầu
    const isRetail = type === 'retail';
    const summaryLabelColspan = 7;
    // Reprints do not depend on whether the customer is on a cached list page.
    // A draft has no posting yet, so it cannot claim a balance after posting.
    let debtRowsHtml = '';
    if (orderDebtSnapshot) {
      const { debtBefore: oldDebt, debtAfter: newDebt } = orderDebtSnapshot;
      debtRowsHtml = `
        <tr>
          <td colspan="${summaryLabelColspan}" style="font-weight: bold; text-align: left; padding: 4px 8px;">Nợ cũ</td>
          <td style="text-align: right; font-weight: bold; padding: 4px 8px;">${formatNumber(oldDebt)}</td>
        </tr>
        <tr>
          <td colspan="${summaryLabelColspan}" style="font-weight: bold; text-align: left; padding: 4px 8px;">Nợ sau hóa đơn</td>
          <td style="text-align: right; font-weight: bold; padding: 4px 8px;">${formatNumber(newDebt)}</td>
        </tr>
      `;
    }

    let sumSubTotal = 0;
    const headerPriceText = isRetail ? 'Giá bán x % màu' : 'Giá nhập';
    const headerSubtotalText = isRetail ? 'Thành tiền X % màu' : 'Thành tiền';

    const itemRowsHtml = order.items.map((item, idx) => {
      const discountMultiplier = 1 - (item.discountPercent || 0) / 100;
      const displayPrice = isRetail ? item.price : Math.round(item.price * discountMultiplier);
      const subTotal = isRetail ?
        Math.round(item.quantity * item.price) :
        Math.round(Math.round(item.quantity * item.price) * discountMultiplier);
      sumSubTotal += subTotal;
      
      const packageDisplay = getOrderItemSpecification(item);
      const colorPercentText = item.colorPercent > 0 ? ` (+${item.colorPercent}% màu)` : '';
      const colorCodeDisplay = item.colorCode ? `${item.colorCode}${colorPercentText}` : '';
      
      return `
        <tr>
          <td style="text-align: center;">${idx + 1}</td>
          <td>${item.productName}</td>
          <td style="font-weight: bold; text-align: center;">${getOrderItemVariantCode(item)}</td>
          <td style="text-align: center; font-weight: bold;">${colorCodeDisplay}</td>
          <td style="text-align: center;">${packageDisplay}</td>
          <td style="text-align: center;">${item.quantity}</td>
          <td style="text-align: right;">${formatNumber(displayPrice)}</td>
          <td style="text-align: right; font-weight: bold;">${formatNumber(subTotal)}</td>
        </tr>
      `;
    }).join('');

    const printSubtotal = order.subtotal !== undefined ? order.subtotal : (isRetail ? sumSubTotal - order.totalDiscount : sumSubTotal);
    const printDiscount = order.discountAmount || 0;
    const printOtherFee = order.otherFeeAmount || 0;
    const printShippingFee = order.shippingFeeAmount ?? order.shippingFeeValue ?? 0;
    const printPaidAmount = Math.max(0, Number(order.paidAmount ?? printOtherFee ?? 0));
    const printTotalAfterDiscount = Math.max(
      0,
      Number(order.totalPayable ?? Math.max(0, printSubtotal - printDiscount)) + Number(printShippingFee)
    );

    table.innerHTML = `
      <thead>
        <tr>
          <th style="width: 5%;">STT</th>
          <th style="width: 35%;">Tên, nhãn hiệu, sản phẩm</th>
          <th style="width: 10%;">Mã SP</th>
          <th style="width: 12%; text-align: center;">Mã màu/ % Màu</th>
          <th style="width: 10%;">ĐVT</th>
          <th style="width: 6%; text-align: center;">SL</th>
          <th style="width: 12%; text-align: right;">${headerPriceText}</th>
          <th style="width: 16%; text-align: right;">${headerSubtotalText}</th>
        </tr>
      </thead>
      <tbody>
        ${itemRowsHtml}
        <tr>
          <td colspan="${summaryLabelColspan}" style="font-weight: bold; text-align: left; padding: 4px 8px;">Cộng:</td>
          <td style="text-align: right; font-weight: bold; padding: 4px 8px;">${formatNumber(printSubtotal)}</td>
        </tr>
        
        <tr>
          <td colspan="${summaryLabelColspan}" style="font-weight: bold; text-align: left; padding: 4px 8px;">Chiết khấu bán hàng${order.discountType === 'percent' && order.discountValue > 0 ? ` (${order.discountValue}%)` : ''}</td>
          <td style="text-align: right; font-weight: bold; padding: 4px 8px;">${formatNumber(printDiscount)}</td>
        </tr>

        <tr>
          <td colspan="${summaryLabelColspan}" style="font-weight: bold; text-align: left; padding: 4px 8px;">Cước Vận Chuyển</td>
          <td style="text-align: right; font-weight: bold; padding: 4px 8px;">${formatNumber(printShippingFee)}</td>
        </tr>

        <tr>
          <td colspan="${summaryLabelColspan}" style="font-weight: bold; text-align: left; padding: 4px 8px;">Tổng tiền sau chiết khấu</td>
          <td style="text-align: right; font-weight: bold; padding: 4px 8px;">${formatNumber(printTotalAfterDiscount)}</td>
        </tr>

        <tr>
          <td colspan="${summaryLabelColspan}" style="font-weight: bold; text-align: left; padding: 4px 8px;">Thanh toán</td>
          <td style="text-align: right; font-weight: bold; padding: 4px 8px;">${formatNumber(printPaidAmount)}</td>
        </tr>
        
        ${debtRowsHtml}
      </tbody>
    `;

    // Ẩn bảng tổng tiền dạng nổi ở bên phải vì đã tích hợp thẳng vào bảng
    const oldSummary = document.querySelector('.print-summary');
    if (oldSummary) oldSummary.style.display = 'none';
  }

  // Tổng số tiền viết bằng chữ
  const wordsContainer = document.getElementById('print-amount-in-words-container');
  if (wordsContainer) {
    if (type === 'warehouse' || type === 'processing') {
      wordsContainer.style.display = 'none';
    } else {
      wordsContainer.style.display = 'block';
      const amountInWords = docSoTienBangChu(getOrderOutstandingAmount(order));
      const wordsTextEl = document.getElementById('print-amount-in-words');
      if (wordsTextEl) {
        wordsTextEl.innerText = amountInWords;
      }
    }
  }

  // Gán nhãn ký tên khách hàng và dựng các cột chữ ký
  const sigsEl = document.querySelector('.print-signatures');
  if (sigsEl) {
    if (type === 'warehouse' || type === 'processing') {
      sigsEl.innerHTML = `
        <div class="print-sig-col" style="width: 30%;">
          <p><strong>Người lập phiếu</strong></p>
          <p style="font-size: 11pt; color: #555; font-style: italic; margin: 0; margin-top: 2px;">(Ký, ghi rõ họ tên)</p>
          <div class="print-sig-space"></div>
        </div>
        <div class="print-sig-col" style="width: 30%;">
          <p><strong>Thủ kho</strong></p>
          <p style="font-size: 11pt; color: #555; font-style: italic; margin: 0; margin-top: 2px;">(Ký, đóng dấu xuất kho)</p>
          <div class="print-sig-space"></div>
        </div>
        <div class="print-sig-col" style="width: 30%;">
          <p><strong>Người nhận hàng</strong></p>
          <p style="font-size: 11pt; color: #555; font-style: italic; margin: 0; margin-top: 2px;">(Ký, ghi rõ họ tên)</p>
          <div class="print-sig-space"></div>
        </div>
      `;
    } else if (type === 'retail') {
      // Hóa đơn bán lẻ gồm 2 chữ ký thông dụng
      sigsEl.innerHTML = `
        <div class="print-sig-col" style="width: 45%;">
          <p style="margin: 0; font-size: 12pt; font-weight: bold; color: #000;">Người bán hàng</p>
          <p style="font-size: 10pt; color: #555; font-style: italic; margin: 0; margin-top: 2px;">(Ký, ghi rõ họ tên)</p>
          <div class="print-sig-space"></div>
        </div>
        <div class="print-sig-col" style="width: 45%;">
          <p style="margin: 0; font-size: 12pt; font-weight: bold; color: #000;">Người mua hàng</p>
          <p style="font-size: 10pt; color: #555; font-style: italic; margin: 0; margin-top: 2px;">(Ký, ghi rõ họ tên)</p>
          <div class="print-sig-space"></div>
        </div>
      `;
    } else {
      // Hóa đơn bán hàng đại lý gồm 5 chữ ký như yêu cầu
      sigsEl.innerHTML = `
        <div class="print-sig-col" style="width: 18%;">
          <p style="margin: 0; font-size: 12pt; font-weight: bold; color: #000;">Người lập phiếu</p>
          <p style="font-size: 10pt; color: #555; font-style: italic; margin: 0; margin-top: 2px;">(Ký, họ tên)</p>
          <div class="print-sig-space"></div>
        </div>
        <div class="print-sig-col" style="width: 18%;">
          <p style="margin: 0; font-size: 12pt; font-weight: bold; color: #000;">Người nhận</p>
          <p style="font-size: 10pt; color: #555; font-style: italic; margin: 0; margin-top: 2px;">(Ký, họ tên)</p>
          <div class="print-sig-space"></div>
        </div>
        <div class="print-sig-col" style="width: 18%;">
          <p style="margin: 0; font-size: 12pt; font-weight: bold; color: #000;">Thủ kho</p>
          <p style="font-size: 10pt; color: #555; font-style: italic; margin: 0; margin-top: 2px;">(Ký, họ tên)</p>
          <div class="print-sig-space"></div>
        </div>
        <div class="print-sig-col" style="width: 18%;">
          <p style="margin: 0; font-size: 12pt; font-weight: bold; color: #000;">KT. Trưởng</p>
          <p style="font-size: 10pt; color: #555; font-style: italic; margin: 0; margin-top: 2px;">(Ký, họ tên)</p>
          <div class="print-sig-space"></div>
        </div>
        <div class="print-sig-col" style="width: 18%;">
          <p style="margin: 0; font-size: 12pt; font-weight: bold; color: #000;">Giám đốc</p>
          <p style="font-size: 10pt; color: #555; font-style: italic; margin: 0; margin-top: 2px;">(Ký, họ tên)</p>
          <div class="print-sig-space"></div>
        </div>
      `;
    }
  }

  // Ctrl+P must never reuse a previous customer's template after a failed lookup.
  document.body.classList.add('printing-invoice');
  try {
    window.print();
  } finally {
    document.body.classList.remove('printing-invoice');
  }
}

export function openPrintTypeModal(order) {
  printRequest++;
  currentOrderToPrint = order;
  const modal = document.getElementById('print-type-modal');
  if (modal) modal.classList.add('active');
}

export function setupPrintTypeModal() {
  const modal = document.getElementById('print-type-modal');
  if (!modal) return;
  
  const closeBtn = document.getElementById('btn-close-print-type-modal');
  if (closeBtn) {
    const newCloseBtn = closeBtn.cloneNode(true);
    closeBtn.parentNode.replaceChild(newCloseBtn, closeBtn);
    newCloseBtn.addEventListener('click', () => {
      modal.classList.remove('active');
    });
  }

  const retailBtn = document.getElementById('btn-print-type-retail');
  if (retailBtn) {
    const newRetailBtn = retailBtn.cloneNode(true);
    retailBtn.parentNode.replaceChild(newRetailBtn, retailBtn);
    newRetailBtn.addEventListener('click', () => {
      if (currentOrderToPrint) {
        renderAndPrintOrder(currentOrderToPrint, 'retail');
        modal.classList.remove('active');
      }
    });
  }
  
  const agentBtn = document.getElementById('btn-print-type-agent');
  if (agentBtn) {
    const newAgentBtn = agentBtn.cloneNode(true);
    agentBtn.parentNode.replaceChild(newAgentBtn, agentBtn);
    newAgentBtn.addEventListener('click', () => {
      if (currentOrderToPrint) {
        renderAndPrintOrder(currentOrderToPrint, 'agent');
        modal.classList.remove('active');
      }
    });
  }

  const processingBtn = document.getElementById('btn-print-type-processing');
  if (processingBtn) {
    const newProcessingBtn = processingBtn.cloneNode(true);
    processingBtn.parentNode.replaceChild(newProcessingBtn, processingBtn);
    newProcessingBtn.addEventListener('click', () => {
      if (!currentOrderToPrint) return;
      if (!canPrintProcessingInvoice()) {
        showToast('Chỉ Admin hoặc Kế toán được in hóa đơn bên gia công.', 'danger');
        return;
      }
      renderAndPrintOrder(currentOrderToPrint, 'processing');
      modal.classList.remove('active');
    });
  }
  
  const warehouseBtn = document.getElementById('btn-print-type-warehouse');
  if (warehouseBtn) {
    const newWarehouseBtn = warehouseBtn.cloneNode(true);
    warehouseBtn.parentNode.replaceChild(newWarehouseBtn, warehouseBtn);
    newWarehouseBtn.addEventListener('click', () => {
      if (currentOrderToPrint) {
        if (state.currentUser && state.currentUser.role === 'sale') {
          showToast('Nhân viên kinh doanh không có quyền in hóa đơn kho!', 'danger');
          return;
        }
        renderAndPrintOrder(currentOrderToPrint, 'warehouse');
        modal.classList.remove('active');
      }
    });
  }
}

export function setupInvoiceCreator() {
  populateQuickCustomerManagerDropdown();
  syncInvoiceBusinessDateControl(currentBusinessDateTimeInputValue(), false, true);

  const businessDateInput = document.getElementById('invoice-business-date');
  businessDateInput?.addEventListener('input', () => {
    businessDateInput.dataset.autoRefreshOnSave = 'false';
  });
  businessDateInput?.addEventListener('blur', () => paintInvoiceClock(getOrderServerTime()));
  window.addEventListener('focus', () => {
    if (state.currentUser && isCloudActive) void refreshInvoiceServerClock().catch(() => {});
  });

  const quickProvinceSelect = document.getElementById('quick-cust-province');
  if (quickProvinceSelect) {
    quickProvinceSelect.innerHTML = `
      <option value="">-- Chọn Tỉnh/Thành --</option>
      ${Object.entries(PROVINCES).map(([code, name]) => {
        if (code === 'OTHER') return '';
        return `<option value="${code}">${name}</option>`;
      }).join('')}
      <option value="OTHER">Khác</option>
    `;
    makeSelectSearchable('quick-cust-province', '-- Chọn Tỉnh/Thành --');
  }
  
  makeSelectSearchable('quick-cust-assigned-brand', 'Chọn nhãn sơn', false);

  const searchInput = document.getElementById('invoice-product-search');
  const suggestionsList = document.getElementById('invoice-product-suggestions');
  const addBtn = document.getElementById('btn-add-to-invoice-table');
  const resetBtn = document.getElementById('btn-reset-order');
  const saveBtn = document.getElementById('btn-save-order');
  const draftBtn = document.getElementById('btn-draft-order');
  const printBtn = document.getElementById('btn-print-order');

  if (searchInput) {
    searchInput.addEventListener('input', () => {
      searchInput.removeAttribute('data-selected-family-key');
      searchInput.removeAttribute('data-matched-variant-id');
      searchInput.removeAttribute('data-exact-variant-id');
      selectedProductFamilyKey = '';
      selectedProductFamilyScope = '';
      resetInvoiceProductSearch();
      const query = searchInput.value.trim();
      if (!query) {
        suggestionsList.style.display = 'none';
        return;
      }
      const localMatches = searchProductFamilies(getInvoiceProductFamilies(state.products || []), query).slice(0, 30);
      renderInvoiceProductSuggestions(suggestionsList, searchInput, localMatches,
        isCloudActive && query.length < 2 ? 'Nhập ít nhất 2 ký tự để tìm trên máy chủ.'
          : isCloudActive ? 'Đang tìm sản phẩm…' : invoiceProductEmptyMessage());
      if (isCloudActive && query.length >= 2) {
        const sequence = invoiceProductSearchSequence;
        invoiceProductSearchTimer = setTimeout(() => {
          void refreshInvoiceProductSuggestions(query, sequence, searchInput, suggestionsList);
        }, INVOICE_SEARCH_DELAY_MS);
      }
    });

    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addProductToInvoice();
      }
    });
  }

  document.addEventListener('click', (e) => {
    // Load more redraws the list before this click bubbles to document. The
    // original target may already be detached, but its event path is stable.
    const eventPath = e.composedPath();
    if (searchInput && suggestionsList && !eventPath.includes(searchInput) && !eventPath.includes(suggestionsList)) {
      suggestionsList.style.display = 'none';
    }
  });

  if (addBtn) addBtn.addEventListener('click', addProductToInvoice);
  document.getElementById('btn-close-invoice-variant-modal')?.addEventListener('click', closeVariantPicker);
  document.getElementById('invoice-variant-modal')?.addEventListener('click', event => {
    if (event.target.id === 'invoice-variant-modal') closeVariantPicker();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && document.getElementById('invoice-variant-modal')?.classList.contains('active')) {
      closeVariantPicker();
    }
  });

  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      const hasItems = state.invoiceItems.length > 0;
      const hasCustomer = state.activeCustomerId !== '' || state.isQuickCustomerMode;
      const hasNotes = document.getElementById('invoice-notes') && document.getElementById('invoice-notes').value.trim() !== '';
      
      if (hasItems || hasCustomer || hasNotes) {
        if (confirm('Bạn có chắc chắn muốn làm mới toàn bộ đơn hàng đang lập không?')) {
          resetInvoiceBuilder();
        }
      } else {
        showToast('Đơn hàng hiện tại đã trống!', 'info');
      }
    });
  }

  if (saveBtn) {
    saveBtn.addEventListener('click', async () => {
      const order = await saveActiveOrder('settled');
      if (order) {
        switchTab('history-panel');
      }
    });
  }

  if (draftBtn) {
    draftBtn.addEventListener('click', async () => {
      const order = await saveActiveOrder('draft');
      if (order) {
        switchTab('history-panel');
      }
    });
  }

  if (printBtn) {
    printBtn.addEventListener('click', () => {
      // Saving resets the builder, but the user must still be able to print
      // the order that was just finalized without opening History first.
      if (readOnlyInvoice) return openPrintTypeModal(readOnlyInvoice);
      const order = state.invoiceItems.length > 0 ? compileActiveOrder() : lastFinalizedOrder;
      if (order) {
        openPrintTypeModal(order);
      } else {
        showToast('Chưa có đơn hàng để in. Vui lòng lập đơn hoặc mở đơn trong lịch sử.', 'warning');
      }
    });
  }

  const discValInput = document.getElementById('invoice-discount-value');
  const discTypeSelect = document.getElementById('invoice-discount-type');
  if (discValInput && discTypeSelect) {
    discValInput.addEventListener('input', () => handleDiscountOrFeeInputChange(discValInput, discTypeSelect));
    discValInput.addEventListener('blur', () => {
      if (discValInput.value.trim() === '') discValInput.value = '0';
      calculateInvoiceTotals();
    });
    discTypeSelect.addEventListener('change', () => handleDiscountOrFeeInputChange(discValInput, discTypeSelect));
  }

  const shippingFeeValInput = document.getElementById('invoice-shipping-fee-value');
  if (shippingFeeValInput) {
    shippingFeeValInput.addEventListener('input', () => {
      let rawDigits = shippingFeeValInput.value.replace(/\D/g, '');
      shippingFeeValInput.value = rawDigits ? formatNumber(parseInt(rawDigits, 10) || 0) : '0';
      calculateInvoiceTotals();
    });
    shippingFeeValInput.addEventListener('blur', () => {
      if (shippingFeeValInput.value.trim() === '') shippingFeeValInput.value = '0';
      calculateInvoiceTotals();
    });
  }

  // Sự kiện tìm kiếm khách hàng trong invoice panel
  setupInvoiceCustomerSearch();

  // Quick Customer Mode Listeners
  const quickToggleBtn = document.getElementById('btn-quick-customer-toggle');
  if (quickToggleBtn) {
    quickToggleBtn.addEventListener('click', enableQuickCustomerMode);
  }

  const quickCancelBtn = document.getElementById('btn-quick-customer-cancel');
  if (quickCancelBtn) {
    quickCancelBtn.addEventListener('click', disableQuickCustomerMode);
  }

  const quickCancelFooterBtn = document.getElementById('btn-quick-customer-cancel-footer');
  if (quickCancelFooterBtn) {
    quickCancelFooterBtn.addEventListener('click', disableQuickCustomerMode);
  }

  document.getElementById('quick-cust-phone')?.addEventListener('input', () => showQuickPhoneError(''));
  const quickConfirmBtn = document.getElementById('btn-quick-customer-confirm');
  if (quickConfirmBtn) {
    quickConfirmBtn.addEventListener('click', confirmQuickCustomerForInvoice);
  }

  const quickCustomerDialog = document.getElementById('invoice-quick-customer-fields');
  quickCustomerDialog?.addEventListener('click', event => {
    if (event.target === quickCustomerDialog) disableQuickCustomerMode();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !document.getElementById('customer-notice')?.open && quickCustomerDialog?.style.display === 'flex') {
      disableQuickCustomerMode();
    }
  });

  const quickBrandSelect = document.getElementById('quick-cust-assigned-brand');
  if (quickBrandSelect) {
    quickBrandSelect.addEventListener('change', () => {
      handleQuickCustomerBrandChange(quickBrandSelect.value);
    });
  }

  const invoicePlSelect = document.getElementById('invoice-pricelist-select');
  if (invoicePlSelect) {
    invoicePlSelect.addEventListener('change', () => {
      const isCustomerAssigned = invoicePlSelect.selectedOptions[0]?.dataset.customerAssigned === 'true';
      invoicePlSelect.dataset.explicitOverride = String(
        Boolean(invoicePlSelect.value) && invoicePlSelect.value !== 'retail' && !isCustomerAssigned
      );
      syncInvoicePersistenceActions();
      applyActivePriceListToInvoice();
    });
  }
}

function setupInvoiceCustomerSearch() {
  const custSearchInput = document.getElementById('invoice-customer-search');
  const clearBtn = document.getElementById('btn-clear-invoice-customer');

  if (!custSearchInput) return;

  clearBtn?.addEventListener('click', () => {
    if (state.isQuickCustomerMode) {
      disableQuickCustomerMode();
      return;
    }
    prepareInvoiceCustomerReselection();
  });

  const suggestions = document.createElement('ul');
  suggestions.className = 'suggestions-list';
  suggestions.id = 'invoice-customer-suggestions';
  suggestions.style.display = 'none';
  custSearchInput.parentNode.appendChild(suggestions);

  const visibleToActor = c => {
    if (state.currentUser && state.currentUser.role === 'sale') {
      if (!isSameUser(c.managedBy, state.currentUser.username)) return false;
    }
    return true;
  };
  const localMatches = query => (state.customers || []).filter(customer =>
    visibleToActor(customer)
    && ([customer.code, customer.name, customer.phone].some(value =>
      String(value || '').toLocaleLowerCase('vi').includes(query.toLocaleLowerCase('vi')))
      || (/^[+\d\s()./-]+$/.test(query) && normalizeCustomerPhone(query).length >= 3
        && normalizeCustomerPhone(customer.phone).includes(normalizeCustomerPhone(query))))
  ).slice(0, 30);
  const renderSuggestions = (matches, message, sequence, scope, hasMore = false) => {
    if (!custSearchInput.value.trim() || state.isQuickCustomerMode) {
      suggestions.style.display = 'none';
      return;
    }
    if (!matches.length) {
      suggestions.innerHTML = `<li class="suggestion-item" style="color: var(--text-muted); cursor: default;">${escapeInvoiceHtml(message || 'Không tìm thấy khách hàng')}</li>`;
    } else {
      suggestions.innerHTML = matches.map((customer, index) => `
        <li class="suggestion-item select-cust-suggestion" data-customer-index="${index}" style="text-align: left; display: flex; justify-content: space-between; align-items: center; width: 100%;">
          <div class="suggestion-info">
            <span style="font-weight: 600; color: var(--text-primary);">${escapeInvoiceHtml(customer.name)} (${escapeInvoiceHtml(customer.code)})</span>
            <span style="font-size: 0.75rem; color: var(--text-secondary); display: block; margin-top: 2px;">SĐT: ${escapeInvoiceHtml(customer.phone || 'N/A')} • Nợ: ${escapeInvoiceHtml(formatCurrency(customer.debt))}</span>
          </div>
        </li>`).join('');
      if (hasMore) {
        suggestions.insertAdjacentHTML('beforeend', '<li class="suggestion-item" style="color: var(--text-muted); cursor: default;">Còn kết quả khác. Nhập thêm tên, mã hoặc số điện thoại.</li>');
      }
    }
    suggestions.style.display = 'block';
    suggestions.querySelectorAll('.select-cust-suggestion').forEach(item => {
      item.addEventListener('click', async () => {
        if (sequence !== invoiceCustomerSearchSequence || scope !== invoiceSearchScope()
            || state.isQuickCustomerMode) return;
        const customer = matches[Number(item.dataset.customerIndex)];
        if (!customer) return;
        suggestions.style.display = 'none';
        await selectInvoiceCustomer(customer);
      });
    });
  };

  custSearchInput.addEventListener('input', () => {
    resetInvoiceCustomerSearch();
    if (state.isQuickCustomerMode) return;

    const selectedName = custSearchInput.dataset.selectedCustomerName || '';
    if (state.activeCustomerId && custSearchInput.value.trim() !== selectedName) {
      const typedValue = custSearchInput.value;
      prepareInvoiceCustomerReselection(typedValue, false);
    }

    const query = custSearchInput.value.trim();
    if (!query) {
      suggestions.style.display = 'none';
      return;
    }
    const sequence = invoiceCustomerSearchSequence;
    const scope = invoiceSearchScope();
    renderSuggestions(localMatches(query),
      isCloudActive && query.length < 2 ? 'Nhập ít nhất 2 ký tự để tìm trên máy chủ.'
        : isCloudActive ? 'Đang tìm khách hàng…' : 'Không tìm thấy khách hàng',
      sequence, scope);
    if (isCloudActive && query.length >= 2) {
      invoiceCustomerSearchTimer = setTimeout(async () => {
        try {
          const customers = await dbSearchInvoiceCustomers(query, { limit: 30 });
          if (sequence !== invoiceCustomerSearchSequence || scope !== invoiceSearchScope()
              || custSearchInput.value.trim() !== query || state.isQuickCustomerMode) return;
          renderSuggestions(Array.isArray(customers) ? customers : [],
            'Không tìm thấy khách hàng', sequence, scope, customers?.hasMore === true);
        } catch (error) {
          if (sequence !== invoiceCustomerSearchSequence || scope !== invoiceSearchScope()
              || custSearchInput.value.trim() !== query || state.isQuickCustomerMode) return;
          renderSuggestions(localMatches(query), 'Không tải được khách hàng. Hãy thử lại.', sequence, scope);
        }
      }, INVOICE_SEARCH_DELAY_MS);
    }
  });

  document.addEventListener('click', (e) => {
    if (!custSearchInput.contains(e.target) && !suggestions.contains(e.target)) {
      suggestions.style.display = 'none';
    }
  });

  setupPrintTypeModal();
}

async function selectInvoiceCustomer(customer) {
  if (!customer?.id) return;
  const scope = invoiceSearchScope();
  resetInvoiceCustomerSearch();
  const sequence = invoiceCustomerSearchSequence;
  if (isCloudActive) {
    try {
      const current = await dbFetchInvoiceCustomerDetail(customer.id);
      if (scope !== invoiceSearchScope() || sequence !== invoiceCustomerSearchSequence) return;
      if (!current) {
        void showCustomerNotice({ title: 'Không thể chọn khách hàng', message: 'Hãy tìm lại khách hàng hoặc nhờ quản trị viên kiểm tra người phụ trách.' });
        return;
      }
      customer = current;
    } catch (error) {
      if (scope !== invoiceSearchScope() || sequence !== invoiceCustomerSearchSequence) return;
      const locallyKnown = (state.customers || []).find(item => item.id === customer.id);
      if (!locallyKnown || (state.currentUser?.role === 'sale'
          && !isSameUser(locallyKnown.managedBy, state.currentUser.username))) {
        void showCustomerNotice({ title: 'Chưa xác minh được quyền chọn khách hàng', message: 'Hãy kiểm tra kết nối mạng rồi thử lại.' });
        return;
      }
      customer = locallyKnown;
    }
  } else if (state.currentUser?.role === 'sale'
      && !isSameUser(customer.managedBy, state.currentUser.username)) {
    return;
  }
  return applyInvoiceCustomer(customer, scope, sequence);
}

async function applyInvoiceCustomer(customer, scope, sequence) {
  const existingIndex = (state.customers || []).findIndex(item => item.id === customer.id);
  customer = existingIndex >= 0 ? { ...state.customers[existingIndex], ...customer } : customer;
  if (existingIndex >= 0) state.customers[existingIndex] = customer;
  else state.customers.push(customer);
  state.activeCustomerId = customer.id;
  state.activeCustomerBrand = customer.assignedBrand;
  resetInvoiceProductSearch();

  const assignedReference = customer.pricelistId || customer.defaultPriceListId || '';
  let applicablePricing = getApplicablePriceList(
    customer,
    state.allPricelists.length ? state.allPricelists : state.pricelists
  );
  const hasDatabaseAssignedPriceList = assignedReference && !['custom', 'retail'].includes(assignedReference);
  const assignedListNeedsScopedItems = Boolean(
    applicablePricing.priceList
    && !canUserViewPriceList(state.currentUser, applicablePricing.priceList)
    && !(state.allPriceListItems || []).some(item => item.priceListId === applicablePricing.priceList.id)
  );
  if (hasDatabaseAssignedPriceList
      && (applicablePricing.selectionSource !== 'customer_default' || assignedListNeedsScopedItems)) {
    const retry = await dbLoadCustomerAssignedPricing(customer);
    applicablePricing = getApplicablePriceList(
      customer,
      state.allPricelists.length ? state.allPricelists : state.pricelists
    );
    if (!retry.loaded || applicablePricing.selectionSource !== 'customer_default') {
      // Never disguise the global fallback as the price list assigned to this
      // dealer. An unresolved assignment must fail closed until its exact list
      // is authorized and loaded.
      applicablePricing = { priceList: null, selectionSource: 'missing_customer_default' };
    }
    if (!applicablePricing.priceList && state.currentUser?.role === 'sale'
        && scope === invoiceSearchScope() && sequence === invoiceCustomerSearchSequence && state.activeCustomerId === customer.id) {
      void showCustomerNotice({ title: 'Chưa tải được bảng giá của khách hàng', message: 'Hãy thử chọn lại khách hàng hoặc nhờ kế toán kiểm tra bảng giá đã gán.' });
    }
  }
  if (scope !== invoiceSearchScope() || sequence !== invoiceCustomerSearchSequence
      || state.activeCustomerId !== customer.id) return;
  
  document.getElementById('invoice-customer-id').value = customer.id;
  document.getElementById('invoice-customer-search').value = customer.name;
  document.getElementById('invoice-customer-search').removeAttribute('disabled');
  document.getElementById('invoice-customer-search').dataset.selectedCustomerName = customer.name;
  
  const clearBtn = document.getElementById('btn-clear-invoice-customer');
  if (clearBtn) clearBtn.style.display = 'inline-flex';
  
  const infoCard = document.getElementById('invoice-customer-info-card');
  if (infoCard) {
    infoCard.style.display = 'block';
    document.getElementById('selected-customer-name-lbl').innerText = customer.name;
    document.getElementById('selected-customer-phone-lbl').innerText = customer.phone || 'N/A';
    const provinceName = getProvinceNameByCode(customer.brandDiscounts && customer.brandDiscounts.province);
    const detailAddress = customer.address || 'N/A';
    document.getElementById('selected-customer-address-lbl').innerText = provinceName ? `[${provinceName}] ${detailAddress}` : detailAddress;
    const customerNotesLbl = document.getElementById('selected-customer-notes-lbl');
    if (customerNotesLbl) customerNotesLbl.innerText = customer.notes || 'Không có';
    document.getElementById('selected-customer-brand-lbl').innerText = customer.assignedBrand;
    
    const applicable = applicablePricing;
    const pl = applicable.priceList;
    const plName = pl
      ? (isDealerPrivatePriceList(pl) ? (state.currentUser?.role === 'sale' ? 'Theo danh sách được cấp' : `Giá riêng đại lý - ${pl.name}`) : pl.name)
      : 'Chưa xác định';
    const plLbl = document.getElementById('selected-customer-pricelist-lbl');
    if (plLbl) plLbl.innerText = plName;
    
    const debtLbl = document.getElementById('selected-customer-debt-lbl');
    if (debtLbl) {
      debtLbl.innerText = formatCurrency(customer.debt);
      debtLbl.style.color = (customer.debt > 0) ? 'var(--color-danger)' : ((customer.debt < 0) ? 'var(--color-success)' : 'var(--text-muted)');
    }
  }


  // Tự động gán bảng giá mặc định của đại lý
  const plSelect = document.getElementById('invoice-pricelist-select');
  if (plSelect) {
    const applicable = applicablePricing;
    plSelect.querySelectorAll('option[data-customer-assigned="true"]').forEach(option => option.remove());
    if (applicable.selectionSource === 'customer_default'
        && applicable.priceList
        && ![...plSelect.options].some(option => option.value === applicable.priceList.id)) {
      const assignedOption = document.createElement('option');
      assignedOption.value = applicable.priceList.id;
      assignedOption.textContent = `${applicable.priceList.name} (theo đại lý)`;
      assignedOption.dataset.customerAssigned = 'true';
      const retailOption = [...plSelect.options].find(option => option.value === 'retail');
      plSelect.insertBefore(assignedOption, retailOption || null);
    }
    plSelect.value = applicable.priceList?.id || '';
    plSelect.dataset.explicitOverride = 'false';
    plSelect.disabled = false;
  }
  
  const plGroup = document.getElementById('invoice-pricelist-group');
  if (plGroup) {
    plGroup.style.display = 'block';
  }
  
  applyActivePriceListToInvoice();
  if (!warnInvoiceBrand(customer) && applicablePricing.priceList) {
    showToast('Đã chọn khách hàng và áp dụng bảng giá.');
  }
}

// Lắng nghe sự kiện để đồng bộ render bảng khi load đơn nháp từ module history
document.addEventListener('loadDraftOrder', (e) => {
  const { order, isReadOnly } = e.detail;
  readOnlyInvoice = isReadOnly ? order : null;
  if (isReadOnly) {
    // A finalized read-only order keeps its immutable historical snapshots.
    renderInvoiceTable();
    return;
  }

  // Editable drafts/copies/amendments must be recalculated from the currently
  // applicable database price list. Otherwise the lines and source badge keep
  // stale prices from the previously viewed order while confirmation resolves
  // the customer's current price list on the server.
  applyActivePriceListToInvoice();
  warnInvoiceBrand();
});

// Tải danh sách nhân viên quản lý chữ đỏ cho Thêm nhanh khách mới
export function populateQuickCustomerManagerDropdown() {
  const select = document.getElementById('quick-cust-manager');
  if (!select) return;
  
  const currentUser = state.currentUser;
  
  if (currentUser && currentUser.role === 'sale') {
    select.innerHTML = `
      <option value="${currentUser.username}">${currentUser.displayName} (${currentUser.isExternal ? 'Kinh doanh ngoài' : 'Sale'})</option>
    `;
    select.value = currentUser.username;
    select.setAttribute('disabled', 'true');
  } else {
    select.removeAttribute('disabled');
    select.innerHTML = `
      <option value="">-- Chọn nhân viên quản lý --</option>
      ${(state.users || []).filter(isActiveUser).map(u => `
        <option value="${u.username}">${u.displayName} (${u.isExternal ? 'Kinh doanh ngoài' : (u.role === 'admin' ? 'Admin' : u.role === 'accounting' ? 'Kế toán' : 'Sale')})</option>
      `).join('')}
    `;
    
    if (currentUser) {
      select.value = currentUser.username;
    } else {
      select.value = '';
    }
  }

  makeSelectSearchable('quick-cust-manager', 'Tìm nhân viên quản lý...');
}
