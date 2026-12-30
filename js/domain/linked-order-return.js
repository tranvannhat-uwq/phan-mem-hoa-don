import { isSalesReturnActive } from './order-financials.js';
import { southOrderBase } from './south-order-base.js';

const text = value => String(value ?? '').trim();
const invalidOrder = error => ({ lines: [], error });
const invalidPreview = error => ({ items: [], total: 0, totalKg: 0, error });
const missingLink = 'Phiếu trả cũ chưa liên kết đúng dòng hàng của đơn này. Vui lòng kiểm tra lại trước khi nhận thêm hàng.';

// Match the decimal precision of rpc_record_sales_return. Never round an
// invalid quantity up to a sellable unit or silently drop a nonzero amount.
function decimal(value, places) {
  if (typeof value !== 'number' && typeof value !== 'string') return NaN;
  const input = text(value).replace(',', '.');
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(input)) return NaN;
  const fraction = (input.split('.')[1] || '').replace(/0+$/, '');
  const number = Number(input);
  return fraction.length <= places && Number.isSafeInteger(Math.trunc(number)) ? number : NaN;
}

const micros = value => Math.round(value * 1e6);
const roundRatio = (value, divisor) => (value + divisor / 2n) / divisor;

function activeQuantities(orderId, salesReturns, ids) {
  const prior = new Map();
  const seen = new Set();
  for (const ret of salesReturns) {
    if (!isSalesReturnActive(ret) || (ret.sourceKind ?? ret.source_kind) === 'independent') continue;
    const linkedId = text(ret.saleId || ret.orderId || ret.sale_id || ret.order_id);
    if (linkedId !== orderId) continue;
    if (!Array.isArray(ret.items) || !ret.items.length || (ret.id && seen.has(ret.id))) return null;
    seen.add(ret.id);
    for (const item of ret.items) {
      const id = text(item?.saleItemId ?? item?.sale_item_id);
      const qty = micros(decimal(item?.quantity, 6));
      if (!ids.has(id) || !Number.isSafeInteger(qty) || qty <= 0) return null;
      prior.set(id, (prior.get(id) || 0) + qty);
    }
  }
  return prior;
}

// Never match by SKU or line position. Two lines can sell the same SKU in
// different bases, colours or prices. Only the persisted line ID is stable.
export function buildLinkedReturnLines(order, salesReturns = []) {
  if (!text(order?.id) || !Array.isArray(order.items) || !order.items.length) {
    return invalidOrder('Không tìm thấy chi tiết đơn bán. Vui lòng tải lại đơn.');
  }
  const ids = order.items.map(item => text(item?.id ?? item?.saleItemId ?? item?.sale_item_id));
  const unique = new Set(ids);
  if (unique.has('') || unique.size !== ids.length) {
    return invalidOrder('Mã dòng hàng của đơn gốc bị thiếu hoặc trùng. Vui lòng kiểm tra lại đơn.');
  }
  const prior = Array.isArray(salesReturns) && activeQuantities(text(order.id), salesReturns, unique);
  if (!prior) return invalidOrder(missingLink);
  const lines = [];
  for (const [index, item] of order.items.entries()) {
    const saleItemId = ids[index];
    const code = text(item.variantCode || item.variant_code_snapshot || item.code || item.productCode || item.product_code_snapshot);
    const name = text(item.productName || item.name || item.product_name_snapshot);
    const label = code || name || `Dòng ${index + 1}`;
    const sold = micros(decimal(item.quantity, 6));
    const snapshot = item.returnedQuantity ?? item.returned_quantity;
    const history = prior.get(saleItemId) || 0;
    const returned = snapshot == null ? history : micros(decimal(snapshot, 6));
    const unitPrice = decimal(item.unitPrice ?? item.unit_price ?? item.price, 6);
    if (!Number.isSafeInteger(sold) || sold <= 0 || !Number.isFinite(unitPrice)) {
      return invalidOrder(`${label} thiếu số lượng bán hoặc đơn giá hợp lệ. Vui lòng kiểm tra đơn gốc.`);
    }
    if (!Number.isSafeInteger(returned) || returned > sold || returned < history) {
      return invalidOrder(`Số lượng đã trả của ${label} không khớp với đơn gốc. Vui lòng tải lại đơn.`);
    }
    const brand = text(item.brand || item.productBrand);
    const colorCode = text(item.colorCode ?? item.color_code);
    const southBase = southOrderBase({ variantCode: code, brand, colorCode, southBase: item.southBase ?? item.south_base });
    const packs = [];
    if (item.packs != null && !Array.isArray(item.packs)) return invalidOrder(`Định mức kho của ${label} không hợp lệ.`);
    for (const pack of item.packs || []) {
      const factor = decimal(pack?.factor, 4);
      const groupCode = text(pack?.groupCode ?? pack?.group_code);
      if (!(factor > 0) || factor > 1e8 || !text(pack?.code) || !groupCode) {
        return invalidOrder(`Thiếu nhóm kho hoặc hệ số quy đổi của ${label}.`);
      }
      packs.push({ code: text(pack.code), groupCode, groupName: text(pack.groupName ?? pack.group_name), factor });
    }
    lines.push({
      saleItemId, variantId: text(item.variantId || item.variant_id || item.productId || item.product_id),
      code, name, brand, colorCode, southBase, packs,
      ...(item.tintWarehouse ? {tintWarehouse:item.tintWarehouse, tintTracked:item.tintTracked===true} : {}),
      specification: text(item.specification || item.specificationSnapshot || item.specification_snapshot || item.packagingName || item.package),
      sold: sold / 1e6, returned: returned / 1e6, remaining: (sold - returned) / 1e6, unitPrice
    });
  }
  if ((order.status === 'partially_returned' || Number(order.returnedAmount ?? order.returned_amount) > 0)
      && !lines.some(line => line.returned > 0)) return invalidOrder(missingLink);
  return { lines, error: '' };
}

// 0070 uses the original unit price. Round each cumulative amount first,
// then deduct the percentage only from this return's incremental value.
function refundAmount(line, quantity, deductionPercent) {
  const sold = BigInt(micros(line.sold));
  const returned = BigInt(micros(line.returned));
  const price = BigInt(line.unitPrice.toFixed(6).replace('.', ''));
  const cap = roundRatio(price * sold, 1_000_000n ** 2n);
  const cumulative = units => roundRatio(cap * units, sold);
  const gross = cumulative(returned + BigInt(micros(quantity))) - cumulative(returned);
  return Number(roundRatio(gross * BigInt(1_000_000 - Math.round(deductionPercent * 10_000)), 1_000_000n));
}

export function previewLinkedReturn(lines, selections) {
  if (!Array.isArray(lines) || !Array.isArray(selections)) return invalidPreview('Vui lòng mở lại đơn để chọn hàng trả.');
  const byId = new Map(lines.map(line => [line.saleItemId, line]));
  if (byId.size !== lines.length) return invalidPreview('Mã dòng hàng bị trùng. Vui lòng tải lại đơn.');
  const items = [];
  const seen = new Set();
  let total = 0;
  let kgUnits = 0;
  for (const selection of selections) {
    const saleItemId = text(selection?.saleItemId);
    const line = byId.get(saleItemId);
    if (!line || seen.has(saleItemId)) return invalidPreview('Dòng hàng trả bị trùng hoặc không thuộc đơn gốc.');
    seen.add(saleItemId);
    const label = line.code || line.name || 'Sản phẩm';
    const quantity = decimal(selection.quantity === '' ? 0 : selection.quantity, 6);
    if (!Number.isFinite(quantity)) return invalidPreview(`Số lượng trả của ${label} phải từ 0 trở lên và có tối đa 6 chữ số thập phân.`);
    if (!quantity) continue;
    if (line.tintWarehouse && Number(quantity.toFixed(4)) !== quantity) return invalidPreview('Tinh màu chỉ nhận số lít có tối đa 4 chữ số thập phân.');
    if (quantity > line.remaining) return invalidPreview(`${label} chỉ còn ${line.remaining.toLocaleString('vi-VN', { maximumFractionDigits: 6 })} được phép trả.`);
    const deductionPercent = decimal(selection.deductionPercent === '' ? 0 : selection.deductionPercent ?? 0, 4);
    if (!(deductionPercent >= 0 && deductionPercent <= 100)) {
      return invalidPreview(`Khấu trừ của ${label} phải từ 0 đến 100% và có tối đa 4 chữ số thập phân.`);
    }
    const packs = [];
    let lineKgUnits = 0;
    for (const pack of line.packs || []) {
      const product = BigInt(micros(quantity)) * BigInt(Math.round(pack.factor * 10000));
      if (micros(quantity) % 100 || product % 1_000_000n) {
        return invalidPreview(`Số lượng hoặc số kg quy đổi của ${label} vượt 4 chữ số thập phân. Vui lòng kiểm tra lại số lượng trả.`);
      }
      const units = Number(product / 1_000_000n);
      lineKgUnits += units;
      packs.push({ ...pack, kg: units / 10000 });
    }
    const amount = refundAmount(line, quantity, deductionPercent);
    total += amount;
    kgUnits += lineKgUnits;
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(kgUnits)) return invalidPreview('Giá trị hoặc khối lượng hàng trả quá lớn. Vui lòng chia nhỏ phiếu.');
    items.push({ saleItemId, quantity, deductionPercent, amount, packs, ...(line.tintTracked ? {litres:quantity} : {}), kg: lineKgUnits / 10000 });
  }
  if (!items.length) return invalidPreview('Vui lòng nhập số lượng trả cho ít nhất một sản phẩm.');
  return { items, total, totalKg: kgUnits / 10000, error: '' };
}
