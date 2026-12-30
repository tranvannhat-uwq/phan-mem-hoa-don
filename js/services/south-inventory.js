import { state } from '../state.js';
import { canManageSouth, canViewSouth, canReadSouthMode } from '../domain/south-access.js';
import { isCloudActive, supabaseClient } from './supabase.js?v=20261230-purchase-group-v1';

export function southAccess() {
  return canViewSouth(state.currentUser);
}

export async function southRpc(name, args) {
  const allowed = () => name === 'rpc_south_inventory_window'
    ? canReadSouthMode(state.currentUser, args?.p_filters?.mode)
    : ['rpc_south_inventory_post','rpc_south_set_minimums'].includes(name) && canManageSouth(state.currentUser);
  if (!allowed()) throw new Error('Tài khoản này không có quyền thực hiện thao tác trong Kho Miền Nam.');
  const client = supabaseClient;
  const actor = state.currentUser;
  const epoch = state.retentionEpoch;
  if (!isCloudActive || !client) throw new Error('Hãy kết nối lại để sử dụng Kho Miền Nam.');
  const { data, error } = await client.rpc(name, args);
  if (!allowed() || client !== supabaseClient || actor !== state.currentUser || epoch !== state.retentionEpoch) {
    throw new Error('Phiên đăng nhập đã thay đổi. Hãy mở lại Kho Miền Nam.');
  }
  if (error) {
    if (error.code === '42501' && actor.role === 'sale') {
      window.dispatchEvent(new Event('south-access-denied'));
    }
    const message = error.code === 'PGRST202' || error.code === '42883'
      ? 'Kho Miền Nam chưa được cài trên máy chủ. Cần cập nhật phiên bản 0147.'
      : error.code === '42501' ? 'Tài khoản này không có quyền sử dụng Kho Miền Nam.'
      : error.code === 'P0001' && /[^\x00-\x7F]/.test(error.message) ? error.message
      : 'Không thể xử lý yêu cầu. Hãy kiểm tra kết nối và thử lại.';
    const issue = new Error(message);
    issue.rejected = /^(?:PGRST202|[A-Z0-9]{5})$/.test(error.code || '');
    throw issue;
  }
  if (!data) throw new Error('Chưa nhận được phản hồi từ máy chủ.');
  return data;
}

export async function readSouth(filters) {
  const data = await southRpc('rpc_south_inventory_window', { p_filters: filters });
  if (!Array.isArray(data.rows) || !Number.isSafeInteger(data.total) || data.total < data.rows.length
      || (filters.mode === 'preview' && data.total !== data.rows.length)) {
    throw new Error('Máy chủ chưa trả đủ dữ liệu kho. Hãy tải lại.');
  }
  return data;
}

export async function saveSouth(input) {
  const data = await southRpc('rpc_south_inventory_post', { p_input: input });
  if (!data.id || data.lines !== input.items.length) throw new Error('Chưa xác minh được phiếu đã lưu.');
  return data;
}

export async function saveSouthMinimums(items) {
  const data = await southRpc('rpc_south_set_minimums', { p_items: items });
  if (data.saved !== items.length) throw new Error('Chưa xác minh được mức đã lưu. Hãy làm mới kho để kiểm tra.');
}
