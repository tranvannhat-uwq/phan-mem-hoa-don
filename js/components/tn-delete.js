import { state } from '../state.js';
import { showToast } from '../utils.js';
import { dbDeleteThaiNguyenItem } from '../services/supabase.js?v=20261230-purchase-group-v1';

const labels = { sku:'sản phẩm', raw:'nguyên liệu', packaging:'bao bì', semi:'bán thành phẩm' };
const manager = () => ['admin','accounting'].includes(state.currentUser?.role);
export function closeDeleteDialog() {
  document.getElementById('tn-delete-dialog')?.close();
}

export function confirmWarehouseDelete(row, refresh) {
  if (!manager() || row.southern || document.getElementById('tn-delete-dialog')) return;
  const user = state.currentUser;
  const product = Boolean(row.product_id);
  const kind = product ? 'sku' : row.kind;
  const id = product ? row.product_id : row.id;
  const code = product ? row.sku : row.code;
  const inInvoice = () => product && state.invoiceItems.some(item =>
    [item.product?.id,item.variantId,item.productId].includes(id));
  const quantity = Number(row.quantity);
  const unit = row.base_unit;
  const stockedMaterial = !product && quantity !== 0;
  const message = product && quantity !== 0 ? 'Chỉ có thể xóa mã sản phẩm chưa sử dụng khi tồn kho bằng 0.'
    : !product && (!Number.isFinite(quantity) || row.quantity == null || quantity < 0 || (stockedMaterial && !unit))
      ? 'Chưa xác định được tồn kho. Hãy tải lại danh sách.'
    : inInvoice() ? 'Mã đang có trong đơn bạn đang soạn. Hãy bỏ dòng sản phẩm khỏi đơn trước khi xóa.' : '';
  const dialog = document.createElement('dialog');
  dialog.id = 'tn-delete-dialog';
  dialog.setAttribute('aria-labelledby','tn-delete-title');
  dialog.setAttribute('aria-describedby','tn-delete-info tn-delete-effect');
  dialog.innerHTML = `<h3 id="tn-delete-title"></h3><p id="tn-delete-info"></p>
    <p id="tn-delete-effect"></p><p role="alert" class="inventory-error" hidden></p>
    <div class="inventory-actions"><button type="button" class="btn btn-secondary" autofocus>Quay lại</button>
    <button type="button" class="btn btn-danger">Xác nhận xóa</button></div>`;
  const [cancel,confirm] = dialog.querySelectorAll('button');
  const error = dialog.querySelector('[role="alert"]');
  dialog.querySelector('h3').textContent = message ? 'Chưa thể xóa mã này' : `Xóa ${labels[kind]}?`;
  const stock = product && !row.recorded ? 'Chưa ghi nhận tồn kho' :
    `Tồn kho ${Number(row.quantity).toLocaleString('vi-VN',{maximumFractionDigits:4})} ${row.unit || row.base_unit || ''}`;
  dialog.querySelector('#tn-delete-info').textContent = [code,row.name,row.brand,stock].filter(Boolean).join(' · ');
  dialog.querySelector('#tn-delete-effect').textContent = message || (product
    ? 'Mã này sẽ bị xóa khỏi kho, danh mục bán hàng và các bảng giá. Chỉ xóa được mã chưa sử dụng. Không thể hoàn tác.'
    : (stockedMaterial ? 'Hệ thống sẽ lập phiếu kiểm kê đưa toàn bộ số tồn trên về 0, sau đó xóa mã khỏi Kho nguyên liệu. '
      : 'Mã này sẽ bị xóa khỏi Kho nguyên liệu. ') + 'Lịch sử và các phiếu đã lưu vẫn được giữ lại. Không thể hoàn tác.');
  if (stockedMaterial) confirm.textContent = 'Đưa tồn về 0 và xóa';
  if (message) {
    cancel.textContent = 'Đóng';
    confirm.remove();
  }
  dialog.onclose = () => dialog.remove();
  dialog.oncancel = event => { if (cancel.disabled) event.preventDefault(); };
  cancel.onclick = () => dialog.close();
  confirm.onclick = async () => {
    if (message || confirm.disabled || !dialog.open) return;
    if (state.currentUser !== user || !manager()) return dialog.close();
    cancel.disabled = confirm.disabled = true;
    confirm.textContent = 'Đang kiểm tra…';
    try {
      if (inInvoice()) throw new Error('Mã đang có trong đơn bạn đang soạn.');
      await dbDeleteThaiNguyenItem({id,kind,code,name:row.name,brand:row.brand || '',
        ...(!product ? {expectedQuantity:quantity,baseUnit:unit} : {})});
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      confirm.remove();
      cancel.disabled = false;
      cancel.textContent = 'Đóng';
      cancel.focus();
      return;
    }
    if (!dialog.open || state.currentUser !== user) return;
    dialog.close();
    refresh();
    showToast(`Đã xóa ${labels[kind]} khỏi danh mục.`, 'success');
  };
  document.body.append(dialog);
  dialog.showModal();
}
