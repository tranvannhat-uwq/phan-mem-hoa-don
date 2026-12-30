import { setupInputPicker } from './input-picker.js?v=20261230-purchase-tn-v1';
import { state } from '../state.js';
import { canManageSouth, canReadSouthMode } from '../domain/south-access.js';
import { safeCreateIcons, showToast } from '../utils.js';
import { currentBusinessDateTimeInputValue } from '../domain/order-business-date.js?v=20261230-purchase-tn-v1';
import { southAccess, readSouth, saveSouth, saveSouthMinimums } from '../services/south-inventory.js?v=20261230-purchase-tn-v1';
import { southCatalog, southPages, southPreview, southStockStatus, parseSouthMinimum } from '../domain/south-statement.js?v=20261230-purchase-tn-v1';
import { validateSouthItems, parseSouthWorkbook, downloadSouthTemplate, exportSouthReport } from '../domain/south-inventory.js?v=20261230-purchase-tn-v1';

const kinds = {receipt:'Nhập kho', issue:'Xuất kho', count:'Kiểm kê', opening:'Tồn ban đầu'};
const help = {
  receipt:'Cộng vào tồn hiện có. Tinh màu tính theo lít, cần kiểm kê lần đầu trước khi nhập.',
  issue:'Trừ khỏi tồn hiện có. Sơn tính theo kg, tinh màu theo lít.',
  count:'Đặt tồn thực tế theo kg hoặc lít. Kiểm kê lần đầu sẽ bật trừ tồn tinh màu theo mã cho đơn mới. Chỉ những nhóm có trong phiếu được cập nhật.'
};
const modes = {stock:'Tồn kho', catalog:'Quy cách', history:'Lịch sử', report:'Báo cáo nhập xuất tồn'};
const headings = {
  stock:['Mã nhóm','Tên nhóm','Tồn','Tối thiểu','Trạng thái','Cập nhật','Lập phiếu'],
  catalog:['Mã sản phẩm','Tên sản phẩm','Đơn vị','Kg / đơn vị','Nhóm tồn kho','Lập phiếu'],
  history:['Ngày ghi sổ','Loại phiếu','Nhóm hàng / Quy cách','Trước','Thay đổi','Sau','Người ghi / Ghi chú'],
  report:['Mã nhóm','Tên nhóm','Đầu kỳ','Nhập','Xuất','Điều chỉnh','Cuối kỳ']
};
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[c]);
const icon = id => `<i data-lucide="${id}" aria-hidden="true"></i>`;
const button = (action, label, symbol, style='secondary', attrs='') =>
  `<button type="button" data-do="${action}" class="btn btn-${style}" ${attrs}>${symbol ? icon(symbol) : ''}${label}</button>`;
const fmt = new Intl.NumberFormat('vi-VN', {maximumFractionDigits:4});
const kg = n => fmt.format(n);
const stockLabels = {negative:'Tồn âm',empty:'Hết hàng',low:'Sắp hết',ok:'Đủ hàng',unset:'Chưa đặt mức'};
function stockBadge(row) {
  if (row.ready === false) return '<span class="mn-badge">Chưa kiểm kê đầu kỳ</span>';
  const status = southStockStatus(row);
  return `<span class="mn-badge mn-badge-${status}">${stockLabels[status]}</span>`;
}
function packDetail(group, pack, measure = pack) {
  if (pack.code === group) return `<small>${kg(pack.quantity)} ${esc(measure.unit || 'kg')}</small>`;
  return `<small>${esc(pack.code)} · ${kg(pack.quantity)} ${esc(measure.unit)} × ${kg(measure.factor)} kg = ${kg(pack.quantity * measure.factor)} kg</small>`;
}
function reportTotal(rows, total) {
  const title = rows.length === total ? 'Tổng cộng' : 'Tổng trang này';
  return '<tfoot>' + [...new Set(rows.map(r=>r.unit))].map(unit =>
    reportUnit(rows.filter(row=>row.unit===unit), title+' ('+esc(unit)+')')
  ).join('') + '</tfoot>';
}
function reportUnit(rows, label) {
  const cells = ['opening', 'receipts', 'issues', 'adjustment', 'closing'].map((key, index) => {
    const sum = rows.reduce((value, row) => value + Math.round(row[key] * 10000), 0);
    return amount(sum / 10000, index === 3);
  });
  return `<tr><td colspan="2">${label}</td>${cells.join('')}</tr>`;
}
const time = new Intl.DateTimeFormat('vi-VN', {dateStyle:'short', timeStyle:'short', timeZone:'Asia/Ho_Chi_Minh'});
const amount = (n, signed=false) => `<td class="mn-n ${n < 0 ? 'mn-minus' : signed ? 'mn-plus' : ''}">${signed && n>0 ? '+' : ''}${kg(n)}</td>`;
const header = cells => `<thead><tr>${cells.map(label=>`<th>${label}</th>`).join('')}</tr></thead>`;
const textError = error => error instanceof Error && /[^\x00-\x7F]/.test(error.message)
  ? error.message : 'Chưa thể xử lý. Hãy kiểm tra kết nối rồi thử lại.';
const pageSize = 30;
let session;

export function resetSouthInventory() {
  if (!session) return;
  session.dispose();
  session = null;
}

export function renderSouthInventory() {
  const root = document.getElementById('south-inventory-panel');
  if (!southAccess() || !root?.classList.contains('active')) return resetSouthInventory();
  if (session?.active()) return;
  resetSouthInventory();
  session = mount(root);
  void session.load();
}

function mount(root) {
  const user = state.currentUser;
  const manager = canManageSouth(user);
  const role = user.role;
  const epoch = state.retentionEpoch;
  const active = () => !disposed && user === state.currentUser && role === user.role && epoch === state.retentionEpoch && southAccess();
  const $ = selector => root.querySelector(selector);
  let disposed = false, request = 0, timer, page = 0, mode = 'stock', rows = [], dialog, exporting = false;
  const today = currentBusinessDateTimeInputValue().slice(0,10);
  root.innerHTML = `
    <div class="mn-card">
      <div class="mn-bar mn-intro">
        <div class="mn-title">${icon('warehouse')}<div><h2>Kho Miền Nam</h2><p data-stock-help>${manager
          ? 'Đơn NANO10 MN tự trừ theo quy cách của kho. Không xuất lại bằng tay cho cùng đơn.'
          : 'Chỉ xem · Tìm theo mã hoặc tên hàng để kiểm tra số tồn còn lại của từng nhóm.'}</p></div></div>
        ${manager ? `<div class="mn-actions">
          ${button('excel','Nhập Excel','file-spreadsheet')}
          ${button('count','Kiểm kê','clipboard-check')}
          ${button('issue','Xuất kho','arrow-up-right')}
          ${button('receipt','Nhập kho','plus','primary')}
        </div>` : ''}
      </div>
      <div class="mn-stats" aria-live="polite"></div>
      <div class="mn-tabs" role="group" aria-label="Nội dung Kho Miền Nam">
        ${Object.entries(modes).filter(([id])=>canReadSouthMode(user,id)).map(([id,name])=>`<button type="button" data-do="mode" data-tab="${id}">${name}</button>`).join('')}
      </div>
      <div class="mn-filters mn-bar">
        <label class="mn-search">${icon('search')}<input class="form-control" type="search" maxlength="160" aria-label="Tìm mã hoặc tên hàng" placeholder="Tìm mã hoặc tên hàng"></label>
        <select class="mn-status-filter form-control" aria-label="Lọc theo tình trạng tồn kho">
          <option value="all">Tất cả trạng thái</option>
          <option value="attention">Cần bổ sung</option>
          <option value="low">Sắp hết</option>
          <option value="empty">Hết hàng</option>
          <option value="negative">Tồn âm</option>
        </select>
        <div class="mn-dates">
          <label>Từ ngày<input class="form-control" type="date" name="from" value="${today.slice(0,8)}01"></label>
          <label>Đến ngày<input class="form-control" type="date" name="to" value="${today}"></label>
        </div>
        <div class="mn-actions">${manager ? button('minimums','Mức tồn tối thiểu','sliders-horizontal') : ''}${button('refresh','Làm mới','refresh-cw')}${manager ? button('export','Xuất Excel','download','primary','hidden') : ''}</div>
      </div>
      <div class="mn-alert-summary" role="status" hidden></div>
      <p class="mn-report-note">Sơn tính theo kg, tinh màu theo lít. Tồn đầu kỳ bao gồm số dư khởi tạo. Điều chỉnh là chênh lệch khi kiểm kê.</p>
      <div class="mn-error" role="alert" hidden></div>
      <div class="mn-scroll" aria-live="polite"></div>
      <div class="mn-bar mn-pages"></div>
    </div>`;

  const clearError = () => { $('.mn-error').hidden = true; };
  const exportButton = $('[data-do="export"]');
  const minimumButton = $('[data-do="minimums"]');
  const statusFilter = $('.mn-status-filter');
  const alertSummary = $('.mn-alert-summary');
  const fail = e => { $('.mn-error').textContent = textError(e); $('.mn-error').hidden = false; };
  const filters = () => {
    const f = {mode, search:$('.mn-search input').value.trim()};
    if (mode==='stock') f.stockStatus = statusFilter.value;
    if (['report','history'].includes(mode)) {
      f.from = $('[name="from"]').value;
      f.to = $('[name="to"]').value;
      if (!f.from || !f.to || f.from > f.to) throw new Error('Hãy chọn đủ hai ngày, ngày bắt đầu không được sau ngày kết thúc.');
    }
    return f;
  };
  const quick = i => !manager ? '' : rows[i]?.ready===false
    ? `<td>${button('count','Nhập tồn đầu',null,'secondary',`data-index="${i}"`)}</td>`
    : `<td><div class="mn-quick">${button('receipt','Nhập',null,'secondary',`data-index="${i}"`)}${button('issue','Xuất',null,'secondary',`data-index="${i}"`)}${mode==='stock'?button('count','Kiểm kê',null,'secondary',`data-index="${i}"`):''}</div></td>`;
  function tableRow(r,i) {
    const product = `<td><strong>${esc(r.code)}</strong></td><td>${esc(r.name)}${mode==='catalog'?'':' · '+esc(r.unit)}</td>`;
    if (mode === 'stock') return `<tr>${product}${r.ready===false?'<td class="mn-n">—</td>':amount(r.quantity)}
      ${r.minimum ? amount(r.minimum) : '<td class="mn-n">—</td>'}
      <td>${stockBadge(r)}</td><td>${time.format(new Date(r.updatedAt))}</td>${quick(i)}</tr>`;
    if (mode === 'catalog') return `<tr>${product}<td>${esc(r.unit)}</td>${amount(r.factor)}<td>${esc(r.groupCode)}<small>${esc(r.groupName)}</small></td>${quick(i)}</tr>`;
    if (mode === 'report') return `<tr>${product}${[r.opening,r.receipts,r.issues,r.adjustment,r.closing].map((n,j)=>amount(n,j===3)).join('')}</tr>`;
    return `<tr><td>${time.format(new Date(r.createdAt))}<small title="${esc(r.documentId)}">#${esc(r.documentId.slice(0,8))}</small></td>
      <td><strong>${kinds[r.kind]}</strong><small>${r.source==='order'?'Theo đơn hàng':r.source==='excel'?'Excel':'Trực tiếp'}</small></td>
      <td>${esc(r.code)} — ${esc(r.name)} · ${esc(r.unit)}${(r.packs||[]).map(p=>packDetail(r.code,p)).join('')}</td>
      ${amount(r.before)}${amount(r.delta,true)}${amount(r.after)}
      <td>${esc(r.actor)}<small>${esc(r.note)}</small></td></tr>`;
  }
  async function load() {
    clearTimeout(timer);
    const id = ++request;
    clearError();
    root.querySelectorAll('[data-tab]').forEach(b=>b.setAttribute('aria-pressed',b.dataset.tab===mode));
    $('.mn-dates').hidden = !['history','report'].includes(mode);
    $('.mn-search input').placeholder = mode==='history' ? 'Tìm mã đơn, mã hàng hoặc tên hàng' : 'Tìm mã hoặc tên hàng';
    $('.mn-report-note').hidden = mode !== 'report';
    statusFilter.hidden = mode !== 'stock';
    if (minimumButton) minimumButton.hidden = mode !== 'stock';
    alertSummary.hidden = true;
    if (exportButton) {
      exportButton.hidden = mode !== 'report';
      exportButton.disabled = true;
    }
    $('.mn-scroll').innerHTML = '<p class="mn-empty">Đang tải dữ liệu kho…</p>';
    $('.mn-pages').replaceChildren();
    try {
      const data = await readSouth({...filters(),offset:page*pageSize,limit:pageSize});
      if (!active() || request !== id) return;
      if (page && !data.rows.length) { page=0; return load(); }
      if (data.summary) {
        const {products,variants,totalKg,totalLitres,unopened=0,outOfStock,negativeGroups=0,lowStock=0,configured=0} = data.summary;
        const hasTintStock = Number.isFinite(totalLitres);
        if (manager && hasTintStock) {
          $('[data-stock-help]').textContent = 'NANO10 MN trừ theo kg. Tinh màu chọn Miền Nam trừ theo lít sau kiểm kê đầu kỳ từng mã. Không xuất lại bằng tay cho cùng đơn.';
        }
        const tintStat = hasTintStock
          ? ['Tinh màu', kg(totalLitres)+' lít', totalLitres<0]
          : ['Nhóm hàng', kg(products)];
        const attention = lowStock + outOfStock + negativeGroups;
        $('.mn-stats').innerHTML = [['Tổng tồn theo kg',kg(totalKg)+' kg',totalKg<0],tintStat,['Mã quy cách',kg(variants)],['Sắp hết',kg(lowStock),lowStock>0],['Hết hàng / Tồn âm',kg(outOfStock)+' / '+kg(negativeGroups),outOfStock+negativeGroups>0]]
          .map(([label,num,warning])=>`<div><span>${label}</span><strong class="${warning?'mn-minus':''}">${num}</strong></div>`).join('');
        if (mode==='stock' && products && (attention || unopened || (manager && configured<products))) {
          const setup = manager && configured<products ? `${kg(products-configured)} nhóm chưa đặt mức tối thiểu.` : '';
          alertSummary.hidden = false;
          alertSummary.classList.toggle('mn-needs-stock',attention>0);
          alertSummary.innerHTML = `<span>${attention ? `<strong>${kg(attention)} nhóm cần bổ sung trong toàn kho.</strong> ` : ''}${setup} ${unopened ? kg(unopened)+' mã tinh màu chưa kiểm kê tồn đầu, chưa tự trừ khi bán.' : ''}</span>
            ${attention ? button('attention','Xem nhóm cần bổ sung','list-filter') : manager ? button('minimums','Đặt mức','sliders-horizontal') : ''}`;
        }
      }
      rows = data.rows;
      $('.mn-scroll').innerHTML = rows.length
        ? `<table class="mn-table mn-${mode}">${header(manager ? headings[mode] : headings[mode].slice(0,-1))}<tbody>${rows.map(tableRow).join('')}</tbody>${mode==='report'?reportTotal(rows,data.total):''}</table>`
        : `<p class="mn-empty">${manager && mode==='stock' && data.summary?.products===0 ? 'Kho chưa có hàng. Chọn Nhập kho hoặc Nhập Excel để bắt đầu.' : 'Không có dữ liệu phù hợp.'}</p>`;
      const totalPages = Math.max(1,Math.ceil(data.total/pageSize));
      $('.mn-pages').innerHTML = `<span>${kg(data.total)} ${mode==='history'?'dòng':mode==='catalog'?'quy cách':'nhóm hàng'}</span>
        <div class="mn-actions">${button('prev','Trước',null,'secondary',page===0?'disabled':'')} Trang ${page+1} / ${totalPages} ${button('next','Sau',null,'secondary',page+1>=totalPages?'disabled':'')}</div>`;
      if (exportButton) exportButton.disabled = exporting || !rows.length;
    } catch(e) {
      if (active() && request===id) {
        rows = [];
        $('.mn-stats').replaceChildren();
        $('.mn-scroll').replaceChildren();
        fail(e);
      }
    }
  }

  async function onClick(event) {
    const b = event.target.closest('[data-do]');
    if (!b || !active() || dialog) return;
    const action = b.dataset.do;
    if (!manager && !['mode','prev','next','refresh','attention'].includes(action)) return;
    if (action === 'mode' && !canReadSouthMode(user, b.dataset.tab)) return;
    if (action==='minimums') {
      dialog = openMinimums(active, saved=>{
        dialog=null;
        if (active() && saved) { page=0; void load(); }
      });
      return;
    }
    if (action==='attention') { statusFilter.value='attention'; $('.mn-search input').value=''; }
    if (action==='export') {
      if (exporting) return;
      exporting = b.disabled = true;
      const id = request;
      try {
        const query = filters();
        const result = await southPages(readSouth,query);
        if (!active() || request!==id) return;
        exportSouthReport(window.XLSX,result.rows,query.from,query.to);
      } catch (e) { if (active()) fail(e); }
      finally { exporting=false; if (active()) b.disabled = !rows.length; }
      return;
    }
    if (action==='excel' || kinds[action]) {
      dialog = openDocument(action,rows[b.dataset.index],active,success=>{
        dialog = null;
        if (success && active()) {
          $('.mn-search input').value = '';
          mode='stock'; statusFilter.value='all'; page=0; void load();
        }
      });
      return;
    }
    if (action==='mode') { mode=b.dataset.tab; statusFilter.value='all'; $('.mn-search input').value=''; }
    page = action==='prev' ? page-1 : action==='next' ? page+1 : 0;
    void load();
  }
  root.addEventListener('click', onClick);
  statusFilter.onchange = () => { page=0; void load(); };
  $('.mn-search input').oninput = () => {
    clearTimeout(timer); request++; page=0;
    if (exportButton) exportButton.disabled=true;
    timer = setTimeout(load,260);
  };
  $('.mn-dates').onchange = () => { page=0; void load(); };
  return {active, load, dispose() {
    disposed = true;
    clearTimeout(timer);
    dialog?.remove();
    root.removeEventListener('click',onClick);
    root.replaceChildren();
  }};
}

function openMinimums(active, done) {
  const d = document.createElement('dialog');
  d.className = 'mn-dialog mn-minimums';
  d.setAttribute('aria-labelledby','mn-min-title');
  d.innerHTML = `
    <header class="mn-bar"><div class="mn-title">${icon('sliders-horizontal')}
      <div><h2 id="mn-min-title">Mức tồn tối thiểu</h2><p>Kho Miền Nam · Mức chung chỉ áp dụng cho nhóm kg. Đặt từng mã tinh màu theo lít.</p></div>
    </div>${button('close','Đóng','x')}</header>
    <div class="mn-body">
      <p class="mn-hint">Cảnh báo khi tồn kho bằng hoặc thấp hơn mức đã đặt. Nhập 0 để tắt cảnh báo sắp hết. Tồn âm và hết hàng luôn được hiển thị.</p>
      <div class="mn-actions mn-bulk" hidden>
        <label>Mức chung (kg)<input class="form-control" name="bulk" inputmode="decimal" placeholder="Ví dụ 50"></label>
        ${button('fill','Điền cho nhóm kg','copy')}
      </div>
      <div class="mn-min-list">Đang tải danh sách nhóm hàng…</div>
    </div>
    <footer class="mn-bar"><div class="mn-error" role="alert" hidden></div>
      <span class="mn-hint" role="status"></span>${button('save','Lưu mức tối thiểu','check','primary','disabled')}
    </footer>`;
  document.body.append(d);
  const alive = () => active() && d.isConnected;
  const $ = s => d.querySelector(s);
  const save = $('[data-do="save"]'), error = $('.mn-error');
  const notice = $('footer span');
  let groups = [], inputs = [], busy = false;
  function close(saved) {
    d.close();
    d.remove();
    done(saved);
  }
  function showError(e) { error.hidden=false; error.textContent=textError(e); }
  function changes() {
    const items = [];
    inputs.forEach((input,i)=>{
      const {code,minimum:expected} = groups[i];
      const minimum = parseSouthMinimum(input.value);
      if (minimum!==expected) items.push({code,expected,minimum});
    });
    return items;
  }
  function update() {
    error.hidden=true;
    let invalid = false;
    inputs.forEach((input,i)=>{
      const cell=input.closest('tr').lastElementChild;
      try {
        const minimum=parseSouthMinimum(input.value);
        input.removeAttribute('aria-invalid');
        cell.innerHTML=stockBadge({...groups[i],minimum});
      } catch {
        invalid=true;
        input.setAttribute('aria-invalid','true');
        cell.textContent='Kiểm tra số lượng';
      }
    });
    const count = invalid ? 0 : changes().length;
    save.disabled=!count;
    notice.textContent=invalid ? 'Nhập số lượng không âm, tối đa 4 chữ số thập phân.' :
      count ? `Đã thay đổi ${count} / ${groups.length} nhóm` : 'Chỉnh mức cảnh báo không làm thay đổi số tồn.';
  }
  async function init() {
    try {
      const data = await southPages(readSouth,{mode:'stock'});
      if (!alive()) return;
      groups=data.rows;
      if (!groups.length) { $('.mn-min-list').textContent='Kho chưa có nhóm hàng.'; return; }
      if (groups.some(r=>!Number.isFinite(r.minimum))) throw new Error('Máy chủ chưa trả về mức tối thiểu. Hãy tải lại trang.');
      $('.mn-min-list').innerHTML=`<table class="mn-table">${header(['Nhóm hàng','Tồn','Tối thiểu','Trạng thái'])}
        <tbody>${groups.map(r=>`<tr><td><strong>${esc(r.code)}</strong><small>${esc(r.name)} · ${esc(r.unit)}</small></td>
          ${amount(r.quantity)}<td><input class="form-control" inputmode="decimal" aria-label="Mức tối thiểu ${esc(r.code)} (${esc(r.unit)})" value="${String(r.minimum).replace('.',',')}"></td>
          <td>${stockBadge(r)}</td></tr>`).join('')}</tbody></table>`;
      inputs=[...d.querySelectorAll('tbody input')];
      $('.mn-bulk').hidden=false;
      $('.mn-min-list').oninput=update;
      update();
    } catch(e) { if (alive()) { $('.mn-min-list').textContent=''; showError(e); } }
  }
  d.oncancel=e=>{ e.preventDefault(); if (!busy) close(false); };
  $('[data-do="close"]').onclick=()=>{ if (!busy) close(false); };
  $('[data-do="fill"]').onclick=()=>{
    const field=$('[name="bulk"]');
    try {
      const value=String(parseSouthMinimum(field.value)).replace('.',',');
      inputs.forEach((input,i)=>{if(groups[i].unit!=='lít') input.value=value;});
      update();
    } catch(e) { showError(e); field.focus(); }
  };
  save.onclick=async()=>{
    if (busy || !alive()) return;
    busy=true;
    error.hidden=true;
    d.querySelectorAll('button,input').forEach(node=>{node.disabled=true;});
    try {
      await saveSouthMinimums(changes());
      if (!alive()) return;
      close(true);
      showToast('Đã lưu mức tồn tối thiểu cho Kho Miền Nam.');
    } catch(e) {
      if (alive()) {
        busy=false;
        d.querySelectorAll('button,input').forEach(node=>{node.disabled=false;});
        showError(e);
      }
    }
  };
  safeCreateIcons();
  d.showModal();
  void init();
  return d;
}

function openDocument(action, product, active, done) {
  const d = document.createElement('dialog');
  d.className = 'mn-dialog';
  d.setAttribute('aria-labelledby','mn-document-heading');
  const excel = action === 'excel';
  const $ = selector => d.querySelector(selector);
  let kind = excel ? 'receipt' : action;
  let catalog = [], pending, busy = false, uncertain = false;
  const alive = () => active() && d.isConnected;
  d.innerHTML = `
    <header class="mn-bar">
      <div class="mn-title">${icon(excel?'file-spreadsheet':'clipboard-list')}
        <div><h2 id="mn-document-heading">${excel?'Nhập Excel':kinds[kind]} — Kho Miền Nam</h2><p>Kiểm tra số lượng trước khi ghi sổ.</p></div>
      </div>${button('close','Đóng','x')}
    </header>
    <div class="mn-body">
      <fieldset disabled>
        <div class="mn-edit">
          ${excel ? `<label>Loại phiếu<select class="form-control" name="kind">
            ${['receipt','issue','count'].map(k=>`<option value="${k}">${kinds[k]}</option>`).join('')}
          </select></label>` : ''}
          <p class="mn-help">${help[kind]}</p>
          ${excel ? `<div class="mn-upload">
            <label>Tệp Excel (.xlsx, .xls)<input type="file" class="form-control" accept=".xlsx,.xls"></label>
            ${button('template','Tải mẫu Excel','download')}</div>
            <p class="mn-hint">Tối đa 2.000 dòng và 5 MB. Để cập nhật theo bảng TỒN trong báo cáo cũ, chọn Kiểm kê. Không dùng lại số tồn để nhập thêm.</p>`
            : `<div class="mn-lines"></div>${button('add','Thêm dòng','plus')}`}
          <label>Ghi chú<input class="form-control" name="note" maxlength="240" placeholder="Số phiếu, người giao nhận hoặc lý do điều chỉnh"></label>
        </div>
        <div class="mn-check" hidden></div>
      </fieldset>
      <p class="mn-progress" role="status">Đang tải danh mục…</p>
      <p class="mn-error" role="alert" hidden></p>
    </div>
    <footer class="mn-bar">
      ${button('back','Sửa phiếu','arrow-left','secondary','hidden')}
      ${button('review','Xem trước','arrow-right','primary','disabled')}
      ${button('save','Xác nhận ghi sổ','check','primary','hidden')}
    </footer>`;
  document.body.append(d);
  const err = e => { $('.mn-error').textContent=textError(e); $('.mn-error').hidden=false; };
  function block(message) {
    busy = !!message;
    $('.mn-progress').textContent = message;
    $('fieldset').disabled = busy;
    for (const node of d.querySelectorAll('footer button')) node.disabled = busy;
    $('[data-do="close"]').disabled = busy && !!pending;
    $('[data-do="back"]').disabled = busy || uncertain;
  }
  function finish(success) {
    d.close();
    d.remove();
    done(success);
  }
  function chooseLine(init) {
    const line = document.createElement('div');
    line.className = 'mn-line';
    line.innerHTML = `
      <label>${kind==='count'?'Mã nhóm':'Mã nhóm / quy cách'}<input name="code" maxlength="64" class="form-control" placeholder="Tìm mã hàng" autocomplete="off"></label>
      <label>Tên sản phẩm<input class="form-control" name="name" maxlength="160" placeholder="Tên nhóm mới"></label>
      <label>Đơn vị<input class="form-control" readonly name="unit" value="kg"></label>
      <label>Số lượng<input class="form-control" inputmode="decimal" name="quantity" placeholder="0"></label>
      ${button('remove','','trash-2','secondary','aria-label="Xóa dòng"')}
      <small class="mn-conversion"></small>`;
    const field = name => line.querySelector(`[name="${name}"]`);
    const code = field('code'), name = field('name'), quantity = field('quantity');
    const hint = line.querySelector('small');
    function update() {
      const row = catalog.find(item=>item.code===code.value.trim().toUpperCase());
      if (row || name.readOnly) name.value = row?.name ?? '';
      name.readOnly = !!row || kind==='issue';
      field('unit').value = row?.unit ?? 'kg';
      const amount = Number(quantity.value.replace(',','.'));
      hint.textContent = row
        ? `${row.groupName} · ${row.ready===false?'Chưa kiểm kê tồn đầu':'Còn '+kg(row.quantity)+' '+(row.unit==='lít'?'lít':'kg')}` + (row.code===row.groupCode ? '' :
          ` · ${kg(row.factor)} kg/${row.unit}${amount>0?' · '+kg(row.factor*amount)+' kg':''}`)
        : !code.value ? '' : kind==='issue' ? 'Hãy chọn mã đã có trong kho.' : 'Mã mới sẽ tạo nhóm tồn theo kg.';
    }
    code.oninput = quantity.oninput = update;
    code.value = init?.code || '';
    update();
    $('.mn-lines').append(line);
    setupInputPicker(code, {
      label: 'Danh mục miền Nam',
      getOptions: () => catalog.filter(row=>kind!=='count'||row.groupCode===row.code).map(row=>({
        value:row.code, label:row.code+' — '+row.name,
        description:row.groupCode+' · '+(row.code===row.groupCode?(row.unit==='lít'?'Tinh màu':'Cân trực tiếp'):kg(row.factor)+' kg/'+row.unit)+(row.ready===false?' · Chưa kiểm kê tồn đầu':' · Còn '+kg(row.quantity)+(row.unit==='lít'?' lít':' kg')),
        searchText:row.groupName+' '+row.groupCode
      }))
    });
    safeCreateIcons();
    return line;
  }
  function stage(review) {
    $('.mn-check').hidden = $('[data-do="save"]').hidden = $('[data-do="back"]').hidden = !review;
    $('.mn-edit').hidden = $('[data-do="review"]').hidden = review;
    $('.mn-body').scrollTop = 0;
  }
  async function review() {
    let items;
    if (excel) {
      const file = $('input[type="file"]').files[0];
      if (!file || !/\.xlsx?$/i.test(file.name)) throw new Error('Hãy chọn tệp Excel .xlsx hoặc .xls.');
      if (file.size>5*1024*1024) throw new Error('Tệp Excel vượt quá 5 MB.');
      const buffer = await file.arrayBuffer();
      if (!alive()) return;
      items = parseSouthWorkbook(window.XLSX,buffer,kind,catalog);
    } else {
      items = validateSouthItems([...d.querySelectorAll('.mn-line')].map(line =>
        Object.fromEntries([...line.querySelectorAll('input')].map(e=>[e.name,e.value]))),kind);
    }
    const changes = southPreview(items,catalog,kind);
    const net = [...new Set(changes.map(r=>r.unit))].map(unit=>{
      const change = changes.filter(r=>r.unit===unit).reduce((s,r)=>s+Math.round(r.delta*10000),0)/10000;
      return (change>0?'+':'')+kg(change)+' '+esc(unit);
    }).join(' · ');
    const fresh = changes.filter(r=>r.expectedQuantity===null).length;
    const byCode = new Map(catalog.map(row=>[row.code,row]));
    const note = $('[name="note"]').value.trim();
    $('.mn-check').innerHTML = `
      <h3>${kinds[kind]} · ${changes.length} nhóm · ${net}</h3>
      <p class="mn-help">${kind==='count'?'Ghi tồn thực tế của các nhóm dưới đây. Mã tinh màu kiểm kê lần đầu sẽ tự trừ khi chốt đơn mới.':help[kind]}${fresh?' Sẽ tạo '+fresh+' nhóm mới.':''}</p>
      ${note?`<p>${esc(note)}</p>`:''}
      <div class="mn-scroll"><table class="mn-table mn-preview">${header(['Nhóm hàng','Tồn cũ','Thay đổi','Tồn mới'])}
      <tbody>${changes.map(r=>`<tr><td><strong>${esc(r.code)}</strong> — ${esc(r.name)} · ${esc(r.unit)}
        ${(r.packs||[]).map(p=>packDetail(r.code,p,byCode.get(p.code))).join('')}</td>
        ${r.expectedQuantity===null?'<td class="mn-n">Mới</td>':amount(r.expectedQuantity)}${amount(r.delta,true)}${amount(r.after)}</tr>`).join('')}</tbody></table></div>`;
    pending = {kind, source:excel?'excel':'manual', requestKey:crypto.randomUUID(), note,
      items:changes.map(({after,delta,...row})=>row)};
    $('[data-do="save"]').textContent = kind==='count' ? 'Xác nhận cập nhật tồn thực tế' : 'Xác nhận ghi sổ';
    stage(true);
  }
  async function populate() {
    catalog = await southCatalog(readSouth);
    if (!alive()) return;
  }
  async function init() {
    block('Đang tải danh mục…');
    try {
      await populate();
      if (!alive()) return;
      if (!excel) chooseLine(product);
      block('');
      if (!excel) $(product?'[name="quantity"]':'[name="code"]').focus();
    } catch(e) {
      if (alive()) {
        block(''); $('fieldset').disabled = true;
        $('[data-do="review"]').disabled = true;
        err(e);
      }
    }
  }
  d.oncancel = e => {e.preventDefault(); if (!busy || !pending) finish(false);};
  if (excel) $('[name="kind"]').onchange = e => { kind=e.target.value; $('.mn-help').textContent=help[kind]; $('.mn-error').hidden=true; };
  d.onclick = async event => {
    const b = event.target.closest('button[data-do]');
    if (!b || !alive()) return;
    const act = b.dataset.do;
    if (act==='close' && !(busy && pending)) return finish(false);
    if (busy) return;
    $('.mn-error').hidden=true;
    try {
      if (act==='add') return chooseLine().querySelector('input').focus();
      if (act==='remove') {
        b.closest('.mn-line').remove();
        if (!$('.mn-line')) chooseLine();
        return;
      }
      if (act==='template') return downloadSouthTemplate(window.XLSX,kind,catalog);
      if (act==='back' && !uncertain) { pending=null; stage(false); return; }
      if (act==='review') {
        block('Đang đối chiếu số lượng…');
        await populate();
        if (alive()) await review();
      }
      if (act==='save' && pending) {
        block('Đang ghi sổ…');
        await saveSouth(pending);
        if (!alive()) return;
        finish(true);
        showToast('Đã cập nhật Kho Miền Nam.');
      }
    } catch(e) {
      if (!alive()) return;
      if (act==='save') {
        uncertain = !e.rejected;
        if (!uncertain) {pending=null; stage(false);}
        else {
          $('[data-do="save"]').textContent = 'Thử lại cùng phiếu';
          return err(new Error('Chưa xác định phiếu đã được lưu hay chưa. Hãy thử lại cùng phiếu để tránh ghi hai lần. Nếu đóng, cần kiểm tra lịch sử trước khi lập phiếu mới.'));
        }
      }
      err(e);
    } finally {
      if (alive() && (act==='review' || act==='save')) block('');
    }
  };
  safeCreateIcons();
  d.showModal();
  void init();
  return d;
}
