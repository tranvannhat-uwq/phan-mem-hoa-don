export function canManageSouth(user) {
  return ['admin', 'accounting'].includes(user?.role) && user.isActive !== false;
}

export function canViewSouth(user) {
  return canManageSouth(user) || (user?.role === 'sale' && user.isActive !== false
    && !user.isExternal && user.canViewSouthInventory === true);
}

export function canReadSouthMode(user, mode = 'stock') {
  return canManageSouth(user) || (canViewSouth(user) && ['stock', 'catalog'].includes(mode));
}
