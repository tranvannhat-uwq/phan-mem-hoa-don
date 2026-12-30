import { state } from '../state.js';
import { formatCurrency as money, safeCreateIcons } from '../utils.js';
import { formatOrderBusinessDateTime as formatDateTime } from '../domain/order-business-date.js?v=20261230-purchase-tn-v1';
import { buildLinkedReturnLines, previewLinkedReturn } from '../domain/linked-order-return.js?v=20261230-purchase-tn-v1';
import {
  dbGetLinkedReturnContext, dbSubmitLinkedReturn, dbVoidLinkedReturn, dbRefreshLinkedReturnState
} from '../services/supabase.js?v=20261230-purchase-tn-v1';

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[char]));
const qty = value => value.toLocaleString('vi-VN', { maximumFractionDigits: 6 });
const closeButton = '<button type="button" class="btn btn-secondary" data-close>Đóng</button>';
const backButton = '<button type="button" class="btn btn-secondary" data-back>Quay lại</button>';
const balance = amount => amount < 0 ? 'Dư có ' + money(-amount) : money(amount);

function product(line) {
  const spec = [line.code, line.specification, line.colorCode].filter(Boolean).join(' · ');
  return `<div class="lr-product">
    <strong>${esc(line.name || line.code)}</strong>
    <small>${esc(spec)} ${line.southBase ? `<b>Bây ${line.southBase}</b>` : ''}</small>
  </div>`;
}

function stock(line, item) {
  if (line.tintWarehouse === 'TN') return '<small class="lr-stock">Kho Thái Nguyên · lít</small>';
  if (line.tintWarehouse === 'MN') return line.tintTracked
    ? `<small class="lr-stock">Kho Miền Nam · ${item ? '+'+qty(item.quantity)+' lít' : 'lít'}</small>`
    : '<small class="lr-warning">Đơn trước kiểm kê đầu kỳ · Không cộng Kho Miền Nam</small>';
  if (!line.packs.length) return line.brand === 'NANO10 MN'
    ? '<small class="lr-warning">Chưa có định mức · Không cộng Kho Miền Nam</small>' : '';
  const packs = item?.packs || line.packs;
  return packs.map(pack => `<small class="lr-stock">${esc(pack.groupName || pack.groupCode)}
    · ${item ? '+' + qty(pack.kg) + ' kg' : qty(pack.factor) + ' kg/đơn vị'}</small>`).join('');
}

function row(line, index, guest) {
  const label = esc([line.code || line.name, line.southBase && 'bây ' + line.southBase].filter(Boolean).join(' '));
  return `<div class="lr-row" data-line="${index}">
    <div>${product(line)}
      <small>Đã bán ${qty(line.sold)} · Đã trả ${qty(line.returned)} · Còn <strong>${qty(line.remaining)}</strong></small>
      <div data-stock>${stock(line)}</div>
    </div>
    <div class="lr-unit"><span>Đơn giá</span>${money(line.unitPrice)}</div>
    ${line.remaining ? `<label><span>SL trả</span><input class="form-control" inputmode="decimal" data-qty
        aria-label="Số lượng trả ${label}" placeholder="0" autocomplete="off" maxlength="18"></label>
      <label><span>Khấu trừ (%)</span><input class="form-control" data-percent inputmode="decimal"
        aria-label="Khấu trừ (%) ${label}" value="${guest ? 100 : 0}" maxlength="9" ${guest ? 'readonly' : ''}></label>
      <div class="lr-value"><span>Giảm nợ</span><strong data-amount>—</strong></div>`
      : '<div class="lr-complete">Đã trả hết</div>'}
  </div>`;
}

function receipts(context, lines) {
  if (!context.returns.length) return '';
  return `<section class="lr-receipts"><h3>Phiếu trả của đơn này</h3>
    ${context.returns.map((receipt, index) => {
      const active = receipt.status === 'completed';
      const canVoid = active && Number(receipt.refundAmount || 0) === 0;
      const contents = (receipt.items || []).map(item => {
        const line = lines.find(l => l.saleItemId === item.saleItemId);
        const base = line?.southBase ? ' · Bây ' + line.southBase : '';
        return `<small>${qty(item.quantity)} × ${esc(line?.code || item.variantCode || item.productName)}${base} · ${money(item.subtotal)}</small>`;
      }).join('');
      return `<div class="lr-receipt">
        <div><strong>${esc(receipt.id)}</strong> · ${money(receipt.totalRefund)} · ${active ? 'Đã nhận' : 'Đã hủy'}
          <small>${formatDateTime(receipt.returnDate || receipt.createdAt)} · ${esc(receipt.reason)}</small>
          ${contents ? `<details><summary>Chi tiết hàng trả</summary>${contents}</details>` : ''}
          ${receipt.cancellationReason ? `<small>Lý do hủy · ${esc(receipt.cancellationReason)}</small>` : ''}
        </div>
        ${canVoid ? `<button type="button" class="btn btn-secondary" data-void="${index}">Hủy phiếu</button>` : ''}
      </div>`;
    }).join('')}</section>`;
}

function summary(context, preview) {
  const litres = preview.items.reduce((sum,item)=>sum+Math.round((item.litres||0)*10000),0)/10000;
  return `<div class="lr-summary">
    <div>Hoàn Kho Miền Nam<strong>+${qty(preview.totalKg)} kg${litres ? ' · +'+qty(litres)+' lít' : ''}</strong></div>
    <div>Giảm công nợ<strong>${money(preview.total)}</strong></div>
    ${context.customerId ? `<div>Nợ sau trả<strong>${balance(context.debt - preview.total)}</strong></div>` : ''}
  </div>`;
}

function notice(context, preview) {
  if (!context.customerId) return 'Đơn khách lẻ chưa gắn khách hàng. Chỉ nhận hàng về kho, khấu trừ 100% và không giảm công nợ.';
  if (context.returnedAmount + preview.total > context.totalPayable) {
    return `Tổng tiền trả vượt số phải thanh toán của đơn (${money(context.totalPayable)}). Kiểm tra lại khấu trừ trước khi xác nhận.`;
  }
  if (context.totalDiscount > 0) return `Đơn có giảm giá ${money(context.totalDiscount)}. Giá nhận lại chưa trừ chiết khấu bán hàng. Nhập khấu trừ nếu cần.`;
  return '';
}

export async function openLinkedOrderReturn(orderId, onSaved) {
  const user = state.currentUser;
  const epoch = state.retentionEpoch;
  if (!['admin', 'accounting'].includes(user?.role) || document.getElementById('linked-return')) return;
  const dialog = document.createElement('dialog');
  dialog.id = 'linked-return';
  dialog.className = 'lr-dialog';
  dialog.setAttribute('aria-labelledby', 'lr-title');
  dialog.innerHTML = `<header><div><h2 id="lr-title">Trả hàng theo đơn</h2><p></p></div>
    <button type="button" aria-label="Đóng" data-close>×</button></header>
    <div class="lr-body"><div data-editor>Đang tải các dòng hàng và công nợ…</div><div data-review hidden></div></div>
    <div class="lr-error" role="alert"></div><footer>${closeButton}</footer>`;
  const $ = selector => dialog.querySelector(selector);
  const editor = $('[data-editor]');
  const review = $('[data-review]');
  const footer = $('footer');
  const error = $('.lr-error');
  const active = () => dialog.open && state.currentUser === user && state.retentionEpoch === epoch
    && ['admin', 'accounting'].includes(user.role);
  let busy = false;
  let pending = null;
  let context, lines, originalFooter;
  const layout = document.getElementById('app-layout');
  const observer = new MutationObserver(() => {
    if (layout.classList.contains('auth-hidden') || !active()) dialog.close();
  });
  if (layout) observer.observe(layout, { attributes: true, attributeFilter: ['class'] });
  dialog.addEventListener('close', () => { observer.disconnect(); dialog.remove(); }, { once: true });
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('click', handleClick);
  document.body.append(dialog);
  dialog.showModal();

  try {
    context = await dbGetLinkedReturnContext(orderId);
    if (!active()) return dialog.close();
    $('header p').textContent = [context.id, context.customerName || 'Khách lẻ',
      context.customerId && 'Nợ hiện tại ' + balance(context.debt)].filter(Boolean).join(' · ');
    const model = buildLinkedReturnLines(context, context.returns);
    lines = model.lines;
    const full = context.status === 'returned' || !lines.some(line => line.remaining > 0);
    editor.innerHTML = `${receipts(context, lines)}
      ${model.error || full ? `<p class="lr-note">${esc(model.error || 'Đơn đã trả toàn bộ hàng.')}</p>` : `
        <p>Nhập số lượng cho sản phẩm nhận lại. Để trống các dòng không trả.</p>
        <div class="lr-table">
          <div class="lr-row lr-head"><span>Sản phẩm</span><span>Đơn giá gốc</span><span>SL trả</span><span>Khấu trừ (%)</span><span>Giảm nợ</span></div>
          ${lines.map((line, index) => row(line, index, !context.customerId)).join('')}
        </div>
        <p class="lr-note lr-warning" data-note></p>
        <label class="lr-reason">Lý do trả hàng
          <input class="form-control" data-reason maxlength="500" placeholder="Nhập ít nhất 3 ký tự" autocomplete="off">
        </label>
        <small>Giá nhận lại tính theo đơn giá gốc trước chiết khấu và tỷ lệ khấu trừ đã nhập. Không lập thêm phiếu trả độc lập cho cùng số hàng.</small>
      `}`;
    if (!full && !model.error) {
      footer.innerHTML = `<div data-summary></div><div class="lr-actions">${closeButton}
        <button type="button" class="btn btn-primary" data-next>Kiểm tra phiếu <i data-lucide="arrow-right"></i></button></div>`;
      editor.addEventListener('input', recalculate);
      recalculate();
      safeCreateIcons();
    }
  } catch (err) {
    editor.textContent = '';
    error.textContent = err.message;
  }

  function recalculate() {
    const rows = [...editor.querySelectorAll('[data-line]')];
    const selections = rows.map((row, index) => ({
      saleItemId: lines[index].saleItemId,
      quantity: row.querySelector('[data-qty]')?.value || '',
      deductionPercent: row.querySelector('[data-percent]')?.value || ''
    }));
    const preview = previewLinkedReturn(lines, selections);
    const selected = new Map(preview.items.map(item => [item.saleItemId, item]));
    rows.forEach((row, index) => {
      const item = selected.get(lines[index].saleItemId);
      const amount = row.querySelector('[data-amount]');
      if (amount) amount.textContent = item ? money(item.amount) : '—';
      row.querySelector('[data-stock]').innerHTML = stock(lines[index], item);
      row.classList.toggle('lr-selected', Boolean(item));
    });
    error.textContent = selections.some(item => item.quantity) ? preview.error : '';
    $('[data-summary]').innerHTML = summary(context, preview);
    $('[data-note]').textContent = notice(context, preview);
    return preview;
  }

  function handleClick(event) {
    const btn = event.target.closest('button');
    if (busy || !btn) return;
    if (!active() || btn.hasAttribute('data-close')) return dialog.close();
    if (btn.hasAttribute('data-submit')) return void save();
    if (btn.hasAttribute('data-back')) {
      pending = null;
      error.textContent = '';
      review.hidden = true;
      review.innerHTML = '';
      editor.hidden = false;
      footer.innerHTML = originalFooter;
      if ($('[data-next]')) recalculate();
      return;
    }
    if (btn.hasAttribute('data-next')) {
      const preview = recalculate();
      if (preview.error) { error.textContent = preview.error; return; }
      const reason = $('[data-reason]').value.trim();
      if (reason.length < 3) {
        error.textContent = 'Vui lòng nhập lý do trả hàng ít nhất 3 ký tự.';
        $('[data-reason]').focus();
        return;
      }
      pending = { orderId, revision: context.revision, expectedTotal: preview.total,
        idempotencyKey: crypto.randomUUID(), reason, items: preview.items };
      const warning = notice(context, preview);
      showReview(`<h3>Kiểm tra hàng nhận lại</h3>
        ${preview.items.map(item => {
          const line = lines.find(l => l.saleItemId === item.saleItemId);
          return `<div class="lr-receipt"><div>${product(line)}
            <small>Nhận ${qty(item.quantity)} × ${money(line.unitPrice)} · Khấu trừ ${qty(item.deductionPercent)}%</small>
            ${stock(line, item)}</div><strong>${money(item.amount)}</strong></div>`;
        }).join('')}
        <p class="lr-note">Lý do · ${esc(reason)}</p>
        ${summary(context, preview)}
        ${warning ? `<p class="lr-note lr-warning">${esc(warning)}</p>` : ''}
        ${context.customerId ? '<p class="lr-note">Giá trị nhận lại sẽ giảm công nợ. Phần vượt số nợ được giữ làm dư có của khách, không chi tiền mặt.</p>' : ''}
        <label class="lr-confirm"><input type="checkbox" data-seal> Đã kiểm tra hàng, tem niêm phong và duyệt giá nhận lại.</label>`, 'Ghi nhận phiếu trả');
    } else if (btn.hasAttribute('data-void')) {
      const receipt = context.returns[Number(btn.dataset.void)];
      pending = { returnId: receipt.id };
      showReview(`<h3>Hủy phiếu ${esc(receipt.id)}</h3>
        ${(receipt.items || []).map(item => {
          const line = lines.find(l => l.saleItemId === item.saleItemId);
          return `<div class="lr-receipt">${line ? product(line) : esc(item.productName)}<strong>× ${qty(item.quantity)}</strong></div>`;
        }).join('')}
        <p class="lr-note">Hệ thống sẽ đảo các biến động kho của phiếu này và cộng lại ${money(receipt.debtReductionAmount)} vào công nợ.</p>
        <label class="lr-reason">Lý do hủy phiếu<input class="form-control" data-void-reason maxlength="500" placeholder="Nhập ít nhất 3 ký tự"></label>`, 'Xác nhận hủy phiếu');
    }
  }

  function showReview(html, action) {
    originalFooter = footer.innerHTML;
    editor.hidden = true;
    review.innerHTML = html;
    review.hidden = false;
    error.textContent = '';
    footer.innerHTML = `<div class="lr-actions">${backButton}<button type="button" class="btn ${pending.returnId ? 'btn-danger' : 'btn-primary'}" data-submit>${action}</button></div>`;
    $('.lr-body').scrollTop = 0;
    $('[data-back]').focus();
  }

  async function save() {
    if (!pending || busy) return;
    const voiding = Boolean(pending.returnId);
    if (voiding) {
      pending.reason = $('[data-void-reason]').value.trim();
      if (pending.reason.length < 3) {
        error.textContent = 'Vui lòng nhập lý do hủy phiếu ít nhất 3 ký tự.';
        $('[data-void-reason]').focus();
        return;
      }
    } else if (!$('[data-seal]').checked) {
      error.textContent = 'Vui lòng xác nhận đã kiểm tra hàng và giá nhận lại.';
      $('[data-seal]').focus();
      return;
    }
    busy = true;
    error.textContent = '';
    const button = $('[data-submit]');
    const action = button.textContent;
    dialog.querySelectorAll('button, [data-seal], [data-void-reason]').forEach(el => { el.disabled = true; });
    button.textContent = 'Đang lưu…';
    let result;
    try {
      result = voiding ? await dbVoidLinkedReturn(pending.returnId, pending.reason) : await dbSubmitLinkedReturn(pending);
    } catch (err) {
      busy = false;
      if (!active()) return dialog.close();
      // A response can be lost after commit. Only allow a retry of this
      // exact request until the database confirms whether it was recorded.
      error.textContent = err.message;
      if (err.rejected) {
        dialog.querySelectorAll('button, [data-seal], [data-void-reason]').forEach(el => { el.disabled = false; });
        button.textContent = action;
      } else {
        button.textContent = 'Kiểm tra lại yêu cầu';
        button.disabled = false;
        $('header [data-close]').disabled = false;
      }
      return;
    }
    if (!active()) return dialog.close();
    review.innerHTML = `<h3>${voiding ? 'Đã hủy phiếu' : 'Đã ghi nhận phiếu trả'} ${esc(result.return_id)}</h3>
      ${context.customerId ? `<p class="lr-note">Công nợ hiện tại · ${balance(result.new_debt)}</p>` : ''}`;
    footer.innerHTML = '';
    try {
      await dbRefreshLinkedReturnState(orderId, context.customerId);
      if (active()) await onSaved();
    } catch {
      error.textContent = 'Phiếu đã lưu. Chưa tải được dữ liệu mới, vui lòng tải lại trang và không ghi lại phiếu.';
    } finally {
      busy = false;
      $('header [data-close]').disabled = false;
      footer.innerHTML = closeButton;
      $('footer [data-close]').focus();
    }
  }
}
