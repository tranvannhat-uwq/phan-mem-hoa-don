// Only these six NANO10 MN families draw from different stock groups by colour.
// The packaging on the invoice and the colour surcharge are independent of this choice.
const splitSku = /^(?:(?:NT-B2|SM-G2|ĐN-H2|BM-H2)-(?:THUNG|LON)|(?:NX-999|NX-B2)-(?:THUNG|LON|HOP))$/;

export function inferSouthBase(colorCode) {
  const code = String(colorCode ?? '').trim().toUpperCase();
  return code.match(/(?:^|[0-9\s])([PTDA])(?:\s*[(.,].*)?$/)?.[1] || 'P';
}

export function southOrderBase(item) {
  const product = item.product || {};
  const brand = String(product.brand || item.brand || '').trim().toUpperCase();
  const code = String(item.variantCode || product.variantCode || product.code || item.productCode || '').trim().toUpperCase();
  if (brand !== 'NANO10 MN' || product.isActive === false || !splitSku.test(code)) return '';
  return /^[PTDA]$/.test(item.southBase) ? item.southBase : inferSouthBase(item.colorCode);
}
