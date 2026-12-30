const MAX_ITEMS = 2000;
const kinds = {
  receipt: ['Nhập kho', 'Cộng số lượng nhập sau quy đổi vào tồn của nhóm hàng (kg hoặc lít).'],
  issue: ['Xuất kho', 'Trừ số lượng xuất sau quy đổi khỏi tồn của nhóm hàng (kg hoặc lít). Chỉ dùng mã đã có trong Kho Miền Nam.'],
  count: ['Kiểm kê', 'Ghi khối lượng thực tế của sơn (kg) hoặc thể tích tinh màu (lít), kể cả 0. Nhóm không có trong phiếu giữ nguyên tồn.']
};
const headers = ['Mã hàng', 'Tên sản phẩm', 'Đơn vị tính', 'Số lượng'];
const fields = ['code', 'name', 'unit', 'quantity'];
const headerAliases = [
  ['ma hang', 'ma sp', 'ma san pham', 'ma sku', 'sku', 'ma hang hoa', 'ma nhom'],
  ['ten san pham', 'ten sp', 'ten hang', 'ten hang hoa', 'ten nhom'],
  ['don vi tinh', 'don vi', 'dvt'],
  ['so luong', 'sl']
];

function checkKind(kind) {
  if (!Object.hasOwn(kinds, kind)) throw new Error('Loại phiếu Kho Miền Nam không hợp lệ.');
}

function normalizeItems(items, kind, rowNumbers) {
  checkKind(kind);
  if (!Array.isArray(items) || !items.length) throw new Error('Phiếu chưa có dòng hàng nào.');
  if (items.length > MAX_ITEMS) throw new Error('Mỗi phiếu có tối đa 2.000 dòng hàng. Hãy chia thành nhiều phiếu.');
  const seen = new Map();
  return items.map((item, index) => {
    const line = rowNumbers ? rowNumbers[index] : index + 1;
    const fail = reason => { throw new Error(`Dòng ${line} bị lỗi. ${reason}`); };
    const text = (column, max) => {
      const raw = item?.[fields[column]];
      // The preview resolves omitted metadata against the current server catalog.
      if (column !== 0 && (raw == null || (typeof raw === 'string' && !raw.trim()))) return '';
      const value = typeof raw === 'string' ? raw.trim() : '';
      const normalized = column === 0 ? value.toUpperCase() : value;
      if (!normalized || [...normalized].length > max || /[\x00-\x1f\x7f]/.test(normalized)) {
        fail(`${headers[column]} phải là văn bản từ 1 đến ${max} ký tự, không chứa tab hoặc xuống dòng.`);
      }
      return normalized;
    };
    const code = text(0, 64);
    if (kind === 'count') {
      if (seen.has(code)) fail(`Mã nhóm trùng với dòng ${seen.get(code)}. Mỗi nhóm chỉ kiểm kê một lần trong phiếu.`);
      seen.set(code, line);
    }
    const name = text(1, 160);
    const unit = text(2, 32);
    if (kind === 'count' && unit && !['kg','lít'].includes(unit.toLowerCase())) fail('Kiểm kê chỉ dùng mã nhóm và đơn vị kg hoặc lít.');
    let quantity = item.quantity;
    if (typeof quantity === 'string') {
      const input = quantity.trim();
      if (rowNumbers && /^[1-9]\d{0,2}[.,]\d{3}$/.test(input)) {
        fail('Số lượng dạng chữ dễ nhầm dấu thập phân với dấu hàng nghìn. Hãy nhập bằng ô số trong Excel.');
      }
      quantity = /^\d+(?:[.,]\d{1,4})?$/.test(input) ? Number(input.replace(',', '.')) : NaN;
    }
    if (!Number.isFinite(quantity) || quantity < 0 || (kind !== 'count' && quantity === 0)
        || quantity > 1e8 || Number(quantity.toFixed(4)) !== quantity) {
      fail(`Số lượng phải ${kind === 'count' ? 'từ 0' : 'lớn hơn 0'} và không quá 100.000.000. Dùng tối đa 4 chữ số thập phân, không ghi dấu phân cách hàng nghìn.`);
    }
    return { code, name, unit, quantity };
  });
}

export function validateSouthItems(items, kind) {
  return normalizeItems(items, kind);
}

function requireExcel(XLSX) {
  if (!XLSX?.utils) throw new Error('Thư viện Excel chưa tải xong. Vui lòng thử lại.');
}

function headerKey(value) {
  return String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/đ/g, 'd').trim().replace(/\s+/g, ' ');
}

// This workbook uses merged cells in A, B and H. Match each pack against
// the live catalog, never infer a group code from row order or a sheet label.
function legacySouthCount(XLSX, workbook, kind, catalog) {
  if (kind !== 'count') throw new Error('Tệp XNT chứa số tồn cuối. Hãy chọn Kiểm kê để cập nhật tồn theo nhóm (kg).');
  const sheet = workbook.Sheets['TỒN'];
  const legacyHeaders = {
    XNT: ['Mã sản phẩm', 'Tên sản phẩm', 'Đơn vị tính', 'Số lượng tồn đầu', 'Số lượng nhập', 'Số lượng xuất', 'Tồn cuối'],
    'TỒN': ['Tên sản phẩm', 'Nhập hàng: số kg', 'Nhập kho: số kg', 'Mã sản phẩm',
      'Xuất hàng: số thùng / lon / kg', 'QĐ', 'Tổng số kg xuất', 'Tồn cuối']
  };
  const label = value => headerKey(value).replace(/\s+/g, '');
  for (const [title, names] of Object.entries(legacyHeaders)) {
    if (names.some((name, i) => label(workbook.Sheets[title]?.[XLSX.utils.encode_col(i) + '2']?.v) !== label(name))) {
      throw new Error(`Tiêu đề dòng 2 của trang ${title} không đúng mẫu bảng tồn cũ.`);
    }
  }
  const range = XLSX.utils.decode_range(sheet['!fullref'] || sheet['!ref']);
  if (range.e.r > MAX_ITEMS + 1) throw new Error('Trang TỒN vượt quá 2.000 dòng hàng.');
  const codes = new Map(catalog.map(item => [item.code, item]));
  const variants = catalog.filter(item => item.code !== item.groupCode);
  if (codes.size !== catalog.length || !variants.length) {
    throw new Error('Chưa có danh mục quy đổi hợp lệ để đối chiếu bảng TỒN. Hãy tải lại kho.');
  }
  const seen = new Set();
  const groups = new Map();
  const key = value => String(value ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
  const blank = cell => !cell || (!cell.f && (cell.t === 'z' || cell.v == null || cell.v === ''));
  const fail = (line, reason) => { throw new Error(`Trang TỒN, dòng ${line}. ${reason}`); };
  const number = (line, column) => {
    const cell = sheet[column + line];
    if (cell?.t !== 'n' || !Number.isFinite(cell.v) || cell.v < 0) {
      fail(line, `Ô ${column}${line} cần số hợp lệ. Hãy tính lại và lưu tệp bằng Excel.`);
    }
    return cell.v;
  };
  let current;
  for (let line = 3; line <= range.e.r + 1; line++) {
    const cells = [...'ABCDEFGH'].map(column => sheet[column + line]);
    if (cells.every(blank)) continue;
    const [groupName, total, , codeCell, , , , closing] = cells;
    const code = codeCell?.t === 's' && !codeCell.f ? codeCell.v.trim().toUpperCase() : '';
    const pack = codes.get(code);
    if (!pack || pack.code === pack.groupCode) fail(line, 'Thiếu mã quy cách hoặc mã ở cột D chưa có trong danh mục.');
    if (seen.has(code)) fail(line, 'Mã quy cách ở cột D bị lặp.');
    seen.add(code);
    if (!blank(groupName)) {
      const group = codes.get(pack.groupCode);
      if (!group || group.code !== group.groupCode || groupName.t !== 's' || groupName.f
          || key(groupName.v) !== key(group.name)) fail(line, 'Tên nhóm và mã quy cách không khớp danh mục.');
      if (groups.has(group.code)) fail(line, 'Nhóm hàng xuất hiện nhiều lần.');
      current = { line, group, total: number(line, 'B'), closing: number(line, 'H'), issued: 0 };
      groups.set(group.code, current);
    } else if (!blank(total) || !blank(closing)) {
      fail(line, 'Thiếu tên nhóm hàng tại cột A.');
    }
    if (current?.group.code !== pack.groupCode) fail(line, 'Mã quy cách không thuộc nhóm đang kiểm kê.');
    const factor = number(line, 'F');
    if (factor <= 0 || factor !== pack.factor) fail(line, 'Hệ số kg tại cột F khác với danh mục quy đổi.');
    number(line, 'C');
    const issued = number(line, 'E') * factor;
    if (Math.abs(issued - number(line, 'G')) > 1e-7) fail(line, 'Tổng kg xuất ở cột G không khớp số lượng nhân hệ số.');
    current.issued += issued;
  }
  if (seen.size !== variants.length) throw new Error('Trang TỒN thiếu mã quy cách so với danh mục kho. Hãy kiểm tra lại cột D.');
  const items = [...groups.values()].map(({ line, group, total, closing, issued }) => {
    if (Math.abs(total - issued - closing) > 1e-7 || Math.abs(closing - Number(closing.toFixed(4))) > 1e-7) {
      fail(line, 'Tồn cuối ở cột H không khớp số kg cột B trừ tổng xuất quy đổi. Hãy tính lại và lưu tệp bằng Excel.');
    }
    return { code: group.code, name: group.name, unit: 'kg', quantity: Number(closing.toFixed(4)) };
  });
  return normalizeItems(items, kind, [...groups.values()].map(entry => entry.line));
}

export function parseSouthWorkbook(XLSX, arrayBuffer, kind, catalog = []) {
  requireExcel(XLSX);
  checkKind(kind);
  if (arrayBuffer?.byteLength > 5 * 1024 * 1024) throw new Error('Tệp Excel không được vượt quá 5 MB.');
  const bytes = new Uint8Array(arrayBuffer);
  if (!((bytes[0] === 0x50 && bytes[1] === 0x4b) || (bytes[0] === 0xd0 && bytes[1] === 0xcf))) {
    throw new Error('Hãy chọn tệp Excel .xlsx hoặc .xls hợp lệ.');
  }
  let workbook;
  try {
    // Read an extra row and retain the actual range to detect truncation.
    workbook = XLSX.read(bytes, { type: 'array', sheets: [0, 'XNT', 'TỒN'], sheetRows: MAX_ITEMS + 3,
      cellDates: true, cellFormula: true, sheetStubs: true, cellHTML: false });
  } catch {
    throw new Error('Không đọc được tệp Excel. Hãy kiểm tra định dạng tệp và bỏ mật khẩu nếu có.');
  }
  if (workbook.SheetNames.includes('XNT') && workbook.SheetNames.includes('TỒN')) {
    return legacySouthCount(XLSX, workbook, kind, catalog);
  }
  const first = workbook.SheetNames[0];
  const sheet = workbook.Sheets[first];
  if (!sheet?.['!ref']) throw new Error('Trang đầu của tệp Excel chưa có dữ liệu.');
  if (Object.values(kinds).some(([title]) => title === first) && first !== kinds[kind][0]) {
    throw new Error(`Bạn đang dùng mẫu ${first}. Hãy chọn đúng mẫu ${kinds[kind][0]}.`);
  }
  const range = XLSX.utils.decode_range(sheet['!fullref'] || sheet['!ref']);
  if (range.e.r > MAX_ITEMS || range.e.c > 49) throw new Error('Trang đầu chỉ được có 1 dòng tiêu đề, tối đa 2.000 dòng hàng và 50 cột.');
  const columns = [];
  for (let c = 0; c <= range.e.c; c++) {
    const cell = sheet[XLSX.utils.encode_cell({ r: 0, c })];
    const key = headerKey(cell?.v);
    const index = headerAliases.findIndex(group => group.includes(key));
    if (index < 0) continue;
    if (cell.f || columns[index]) throw new Error(`Dòng 1 có cột ${headers[index]} bị lặp hoặc chứa công thức.`);
    columns[index] = XLSX.utils.encode_col(c);
  }
  const missing = headers.filter((_, i) => (i === 0 || i === 3) && !columns[i]);
  if (missing.length) throw new Error(`Dòng 1 của trang đầu thiếu cột ${missing.join(', ')}. Hãy dùng mẫu ${kinds[kind][0]}.`);
  const items = [];
  const rowNumbers = [];
  for (let line = 2; line <= range.e.r + 1; line++) {
    const item = {};
    columns.forEach((column, index) => {
      const cell = sheet[column + line];
      if (cell?.f != null || cell?.F || (cell && !['s', 'n', 'z'].includes(cell.t))) {
        throw new Error(`Dòng ${line}, ô ${column}${line} không hợp lệ. Hãy dán giá trị, bỏ công thức, lỗi hoặc định dạng ngày.`);
      }
      if (index === 0 && cell?.t === 'n') {
        throw new Error(`Dòng ${line}, mã hàng phải ở dạng văn bản (Text) để giữ nguyên mã và các số 0 đầu.`);
      }
      item[fields[index]] = cell?.t === 'z' ? '' : cell?.v ?? '';
    });
    if (Object.values(item).every(value => String(value).trim() === '')) continue;
    items.push(item);
    rowNumbers.push(line);
  }
  return normalizeItems(items, kind, rowNumbers);
}

const headerStyle = {
  fill: { fgColor: { rgb: '184A78' } }, font: { bold: true, color: { rgb: 'FFFFFF' } },
  alignment: { vertical: 'center', horizontal: 'center' }
};

function appendTable(XLSX, book, title, matrix, widths) {
  const sheet = XLSX.utils.aoa_to_sheet(matrix);
  sheet['!cols'] = widths.map(wch => ({ wch }));
  sheet['!rows'] = [{ hpt: 24 }];
  matrix[0].forEach((_, i) => { sheet[XLSX.utils.encode_col(i) + '1'].s = headerStyle; });
  if (matrix.length > 1) sheet['!autofilter'] = { ref: sheet['!ref'] };
  XLSX.utils.book_append_sheet(book, sheet, title);
  return sheet;
}

export function downloadSouthTemplate(XLSX, kind, catalog = []) {
  requireExcel(XLSX);
  checkKind(kind);
  const book = XLSX.utils.book_new();
  const [title, action] = kinds[kind];
  const sheet = appendTable(XLSX, book, title, [headers], [26, 54, 20, 18]);
  // Preserve leading zeros and codes that Excel would otherwise parse as dates.
  for (let row = 2; row <= MAX_ITEMS + 1; row++) sheet['A' + row] = { t: 's', v: '', z: '@' };
  sheet['!ref'] = 'A1:D' + (MAX_ITEMS + 1);
  appendTable(XLSX, book, 'Hướng dẫn', [
    [`KHO MIỀN NAM • ${title.toUpperCase()}`], [action],
    ['Nhập trên trang đầu, từ dòng 2. Mỗi phiếu tối đa 2.000 dòng. Giữ mã ở dạng văn bản (Text).'],
    ['Với mã đã có, chỉ cần nhập Mã hàng và Số lượng. Có thể bỏ trống tên và đơn vị tính.'],
    ...(kind === 'issue' ? [] : [['Để tạo nhóm mới, nhập mã nhóm mới, tên nhóm, đơn vị kg và số lượng tính bằng kg.']]),
    ...(kind === 'count' ? [
      ['Chỉ nhập mã nhóm và số kg hoặc lít đã kiểm. Mỗi nhóm một dòng. Không dùng mã quy cách đóng gói.']
    ] : [
      ['Nhập số thùng, lon hoặc hộp theo mã quy cách. Nếu nhập trực tiếp bằng kg, dùng mã nhóm.'],
      ['Phần mềm nhân số lượng với hệ số kg của mã. Các dòng cùng nhóm sẽ được cộng sau quy đổi.'],
      ['Một mã có thể lặp lại. Kiểm tra các dòng để tránh cộng trùng cùng một lô.']
    ]),
    ...(catalog.length ? [['Tra mã và hệ số ở trang Danh mục. Phần mềm dùng hệ số đã đăng ký trong kho khi lập phiếu.']] : []),
    [`Nhập số lượng ${kind === 'count' ? 'từ 0' : 'lớn hơn 0'}, tối đa 100.000.000 và 4 chữ số thập phân. Dán giá trị thay cho công thức.`],
    ['Kiểm tra loại phiếu, mã hàng và số lượng trong ứng dụng trước khi xác nhận.']
  ], [121]);
  if (catalog.length) {
    const reference = appendTable(XLSX, book, 'Danh mục', [
      ['Mã hàng', 'Tên sản phẩm', 'Đơn vị tính', 'Kg mỗi đơn vị', 'Mã nhóm', 'Tên nhóm', 'Dùng để kiểm kê'],
      ...catalog.map(item => [String(item.code), String(item.name), String(item.unit), item.unit === 'lít' ? '' : Number(item.factor),
        String(item.groupCode), String(item.groupName), item.code === item.groupCode ? 'Có' : ''])
    ], [24, 45, 18, 18, 26, 48, 22]);
    for (let i = 2; i <= catalog.length + 1; i++) {
      reference['A' + i].z = '@';
      reference['E' + i].z = '@';
    }
  }
  XLSX.writeFile(book, `Mau_Kho_Mien_Nam_${{receipt:'Nhap',issue:'Xuat',count:'Kiem_Ke'}[kind]}.xlsx`, { cellStyles: true });
}

export function exportSouthReport(XLSX, rows, from, to) {
  requireExcel(XLSX);
  if (!Array.isArray(rows) || !rows.length) throw new Error('Không có dữ liệu để xuất báo cáo Kho Miền Nam.');
  const book = XLSX.utils.book_new();
  const measures = ['opening', 'receipts', 'issues', 'adjustment', 'closing'];
  const titles = ['Tồn đầu (kg)', 'Nhập (kg)', 'Xuất (kg)', 'Điều chỉnh (kg)', 'Tồn cuối (kg)'];
  const totalsByUnit = new Map();
  if (rows.some(row => row.unit === 'lít')) titles.forEach((title,i) => { titles[i] = title.replace(' (kg)', ''); });
  const matrix = [['Mã nhóm', 'Tên nhóm', 'Đơn vị tính', ...titles]];
  for (const row of rows) {
    const unit = row.unit?.trim().toLowerCase();
    if (!['kg','lít'].includes(unit)) throw new Error('Báo cáo Kho Miền Nam chỉ tổng hợp theo nhóm hàng tính bằng kg hoặc lít.');
    const totals = totalsByUnit.get(unit) || measures.map(() => 0);
    totalsByUnit.set(unit, totals);
    const values = measures.map((key, index) => {
      const value = row[key];
      if (!Number.isFinite(value)) throw new Error('Số liệu báo cáo chưa đầy đủ. Hãy tải lại trước khi xuất.');
      totals[index] += Math.round(value * 10000);
      return value;
    });
    matrix.push([String(row.code), String(row.name), unit, ...values]);
  }
  const sheet = appendTable(XLSX, book, 'Nhập xuất tồn', matrix, [24, 48, 18, 18, 18, 18, 18, 18]);
  XLSX.utils.sheet_add_aoa(sheet, [...totalsByUnit].map(([unit, totals]) =>
    ['TỔNG CỘNG', '', unit, ...totals.map(value => value / 10000)]), { origin: -1 });
  for (let offset = 0; offset < totalsByUnit.size; offset++) {
    for (let col = 0; col < matrix[0].length; col++) {
      sheet[XLSX.utils.encode_cell({ r: matrix.length + offset, c: col })].s = { font: { bold: true }, fill: { fgColor: { rgb: 'D9EBFA' } } };
    }
  }
  for (const cell of Object.values(sheet)) {
    if (cell.t === 'n') cell.z = Number.isInteger(cell.v) ? '#,##0;[Red]-#,##0;0' : '#,##0.####;[Red]-#,##0.####;0';
    if (cell.t === 's') cell.z = '@';
  }
  const date = value => value.split('-').reverse().join('/');
  appendTable(XLSX, book, 'Kỳ báo cáo', [
    ['Kho Miền Nam', 'Báo cáo nhập xuất tồn theo đơn vị'], ['Từ ngày', date(from)], ['Đến ngày', date(to)],
    ['Múi giờ', 'Việt Nam (UTC+7)'], ['Số nhóm hàng', rows.length],
    ['Tồn cuối', 'Tồn đầu + Nhập − Xuất + Điều chỉnh kiểm kê']
  ], [24, 52]);
  XLSX.writeFile(book, `Nhap_Xuat_Ton_Mien_Nam_${from}_${to}.xlsx`, { cellStyles: true });
}
