// A group owns one physical balance. A pack is a way of measuring that balance.
const scale = value => Math.round(Number(value) * 10000);
const same = (a, b) => a.trim().toUpperCase() === b.trim().toUpperCase();

export function southStockStatus({quantity, minimum = 0}) {
  if (quantity < 0) return 'negative';
  if (quantity === 0) return 'empty';
  if (minimum === 0) return 'unset';
  return quantity <= minimum ? 'low' : 'ok';
}

export function parseSouthMinimum(value) {
  const raw = String(value ?? '').trim();
  const n = /^\d+(?:[.,]\d{1,4})?$/.test(raw) ? Number(raw.replace(',', '.')) : NaN;
  if (!Number.isFinite(n) || n > 100000000) {
    throw new Error('Nhập từ 0 đến 100.000.000, tối đa 4 chữ số thập phân và không dùng dấu phân cách hàng nghìn.');
  }
  return n;
}

export function southPreview(items, catalog, kind) {
  const products = new Map(catalog.map(row => [row.code, row]));
  const groups = new Map();
  for (const item of items) {
    const current = products.get(item.code);
    if (!current && (kind === 'issue' || !item.name || !same(item.unit, 'kg'))) {
      throw new Error(`Không tìm thấy mã ${item.code}. Nhóm mới cần tên và đơn vị kg. Chỉ xuất hàng đã có trong kho.`);
    }
    if (current && ((item.name && !same(current.name, item.name)) || (item.unit && !same(current.unit, item.unit)))) {
      throw new Error(`Mã ${item.code} trong kho có tên “${current.name}”, đơn vị “${current.unit}”. Hãy kiểm tra lại tên và đơn vị.`);
    }
    if (current?.ready === false && kind !== 'count') {
      throw new Error(`Hãy kiểm kê tồn đầu mã ${item.code} trước khi nhập hoặc xuất.`);
    }
    const code = current?.groupCode ?? item.code;
    if (kind === 'count' && (code !== item.code || groups.has(code))) {
      throw new Error(`Kiểm kê theo kg, mỗi nhóm một dòng. Hãy dùng mã nhóm ${code}.`);
    }
    const group = groups.get(code) || {
      code, name: current?.groupName ?? item.name, unit: current?.unit === 'lít' && current.code === code ? 'lít' : 'kg', expectedQuantity: current?.quantity ?? null,
      packs: new Map(), quantity: 0
    };
    if (!current && !same(group.name, item.name)) {
      throw new Error(`Mã nhóm mới ${code} có nhiều tên khác nhau. Hãy kiểm tra lại các dòng trùng mã.`);
    }
    const factor = current?.factor ?? 1;
    const product = BigInt(scale(item.quantity)) * BigInt(scale(factor));
    if (product % 10000n) throw new Error(`Quy đổi ${item.code} vượt 4 chữ số thập phân. Hãy nhập trực tiếp bằng kg.`);
    group.quantity += Number(product / 10000n);
    if (group.quantity > 1e12) throw new Error(`Số lượng mã ${code} quá lớn, hãy chia nhỏ phiếu.`);
    group.packs.set(item.code, (group.packs.get(item.code) || 0) + scale(item.quantity));
    groups.set(code, group);
  }
  return [...groups.values()].map(group => {
    const { code, name, expectedQuantity, packs, quantity } = group;
    const before = scale(expectedQuantity ?? 0);
    const after = kind === 'count' ? quantity : before + (kind === 'issue' ? -quantity : quantity);
    if (!Number.isSafeInteger(after)) throw new Error(`Số lượng mã ${code} vượt giới hạn cho phép.`);
    if (kind === 'issue' && after < 0) throw new Error(`Nhóm ${name} chỉ còn ${expectedQuantity} ${group.unit}. Số lượng xuất sau quy đổi là ${quantity / 10000} ${group.unit}.`);
    const packed = [...packs].some(([key]) => key !== code);
    return { code, name, unit: group.unit, expectedQuantity, quantity: quantity / 10000,
      ...(packed ? { packs: [...packs].map(([key, value]) => ({code: key, quantity: value / 10000})) } : {}),
      after: after / 10000, delta: (after - before) / 10000 };
  });
}

// Abort an export or a preview if another document was posted between reads.
export async function southPages(read, filters) {
  const limit = 200;
  let first;
  const rows = [];
  do {
    const page = await read({ ...filters, offset: rows.length, limit });
    first ??= page;
    if (page.revision == null || page.revision !== first.revision || page.total !== first.total
        || !Number.isSafeInteger(page.total) || page.total < 0
        || page.rows.length !== Math.min(limit, page.total - rows.length)) {
      throw new Error('Dữ liệu kho đã thay đổi hoặc chưa tải đủ. Hãy làm mới và thử lại.');
    }
    rows.push(...page.rows);
  } while (rows.length < first.total);
  return {rows, revision:first.revision};
}

export async function southCatalog(read) {
  const stock = await southPages(read, {mode:'stock'});
  const variants = await southPages(read, {mode:'catalog'});
  if (stock.revision !== variants.revision) throw new Error('Kho vừa thay đổi. Hãy mở lại phiếu.');
  return [...stock.rows.map(row => ({...row, groupCode:row.code, groupName:row.name, factor:1})), ...variants.rows];
}
