// Only these explanations reach the form. Database messages can contain
// internal identifiers, constraint names or information about another user.
export function customerSaveIssue(error) {
  const text = String(error?.message || '');
  const code = String(error?.code || '');
  if (/Phone number already belongs to another customer/i.test(text)
      || (code === '23505' && /phone/i.test(text))) {
    return {
      title: 'Số điện thoại đã được sử dụng',
      message: 'Hãy kiểm tra lại số hoặc tìm khách hàng theo số điện thoại. Nếu không thấy hồ sơ, hãy nhờ quản trị viên kiểm tra người phụ trách.',
      field: 'phone'
    };
  }
  if (code === 'CUSTOMER_CODE_EXISTS' || /Customer code already exists/i.test(text) || (code === '23505' && /code/i.test(text))) {
    return { title: 'Mã khách hàng đã tồn tại', message: 'Hãy kiểm tra hồ sơ đã có hoặc chọn mã khác. Nếu mã được tạo tự động, hãy chọn lại tỉnh, thành phố để tạo mã mới.', field: 'code' };
  }
  if (/Customer id already exists/i.test(text) || code === '23505') {
    return { title: 'Hồ sơ bị trùng', message: 'Hãy tìm lại khách hàng trong danh sách trước khi thử tạo mới.' };
  }
  if (/Customer id, code and name are required/i.test(text) || code === '23502') {
    return { title: 'Thiếu thông tin khách hàng', message: 'Hãy kiểm tra mã, tên khách hàng và các ô có dấu sao.', field: 'name' };
  }
  if (/Customer name or code is too long/i.test(text)) {
    return { title: 'Tên hoặc mã khách hàng quá dài', message: 'Tên khách hàng được nhập tối đa 240 ký tự và mã tối đa 120 ký tự.', field: 'name' };
  }
  if (/Customer manager (is required|was not found)/i.test(text)) {
    return { title: 'Chưa xác định được người phụ trách', message: 'Hãy chọn nhân viên đang hoạt động. Nếu không thể chọn, hãy nhờ quản trị viên kiểm tra tài khoản.', field: 'manager' };
  }
  if (/price list is not available/i.test(text)) {
    return { title: 'Không thể dùng bảng giá đã chọn', message: 'Hãy chọn bảng giá được cấp cho tài khoản của bạn hoặc nhờ kế toán kiểm tra quyền sử dụng.', field: 'pricelist' };
  }
  if (/authentication required|jwt|invalid token|session expired/i.test(text) || code === 'PGRST301') {
    return { title: 'Phiên đăng nhập không còn hợp lệ', message: 'Hãy đăng nhập lại rồi kiểm tra danh sách khách hàng trước khi lưu lại.' };
  }
  if (/active profile required/i.test(text)) {
    return { title: 'Tài khoản chưa hoạt động', message: 'Hãy nhờ quản trị viên kiểm tra trạng thái tài khoản của bạn.' };
  }
  if (code === '42501' || /permission denied|row-level security|role cannot create|^403/i.test(text)) {
    return { title: 'Không có quyền lưu khách hàng', message: 'Hãy nhờ quản trị viên kiểm tra quyền của tài khoản và người phụ trách khách hàng.' };
  }
  if (/failed to fetch|network|fetch failed|timeout|timed out|load failed|offline/i.test(text) || code === '57014') {
    return { title: 'Chưa xác nhận được kết quả lưu', message: 'Kết nối với máy chủ bị gián đoạn. Hãy kiểm tra mạng và tìm lại khách hàng trước khi thử lưu lần nữa.' };
  }
  return { title: 'Chưa xác nhận được kết quả lưu khách hàng', message: 'Máy chủ chưa trả về kết quả hợp lệ. Hãy kiểm tra lại danh sách khách hàng. Nếu lỗi lặp lại, hãy báo quản trị viên.' };
}

export function showCustomerNotice({ title = 'Kiểm tra thông tin khách hàng', message, focus, confirmLabel }) {
  const dialog = document.getElementById('customer-notice');
  if (!dialog?.showModal) {
    const text = title + '\n\n' + message;
    if (confirmLabel) return Promise.resolve(window.confirm(text));
    window.alert(text);
    focus?.focus();
    return Promise.resolve(false);
  }
  if (dialog.open) return Promise.resolve(false);
  dialog.querySelector('h2').textContent = title;
  dialog.querySelector('p').textContent = message;
  const cancel = dialog.querySelector('[value="cancel"]');
  const accept = dialog.querySelector('[value="accept"]');
  cancel.hidden = !confirmLabel;
  accept.textContent = confirmLabel || 'Đã hiểu';
  dialog.returnValue = '';
  dialog.onkeydown = event => event.stopPropagation();
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      const accepted = dialog.returnValue === 'accept';
      if (!confirmLabel || !accepted) focus?.focus();
      resolve(accepted);
    }, { once: true });
    dialog.showModal();
    (confirmLabel ? cancel : accept).focus();
  });
}
