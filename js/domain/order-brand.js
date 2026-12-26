// Only a product's actual brand counts. Never infer the warehouse from revenue or staff.
const key = value => String(value ?? '').toLowerCase().replace(/\s+/g, '');
const unrestricted = new Set(['', 'tatca', 'tấtcả', 'all']);
const companion = new Set(['festiva', 'festivanano']);

export function checkOrderBrands(items, assigned, brands = []) {
  const byId = new Map(brands.filter(b => b.id).map(b => [b.id, b.name]));
  const label = byId.get(assigned) || assigned;
  const required = unrestricted.has(key(label)) ? '' : key(label);
  const lines = items.map((item, index) => {
    const p = item.product || {};
    const brand = byId.get(p.brandId || item.brandId) || p.brand || item.brand || item.productBrand || '';
    return { index, code: item.variantCode || p.code || item.productCode || '', brand, key: key(brand) };
  });
  const main = lines.filter(line => !companion.has(line.key));
  const mixed = !required && new Set(main.filter(line => line.key).map(line => line.key)).size > 1;
  const errors = main.filter(line => !line.key || mixed || (required && line.key !== required));
  if (!errors.length) return null;
  const reason = errors.some(line => !line.key)
    ? 'Có sản phẩm chưa xác định được nhãn. Hãy chọn lại sản phẩm.'
    : mixed ? 'Mỗi đơn chỉ được có một nhãn chính. Bạn có thể bán kèm FESTIVA.'
    : 'Đại lý chỉ được lấy hàng nhãn ' + label + ' và có thể mua kèm FESTIVA.';
  return { errors, reason };
}
