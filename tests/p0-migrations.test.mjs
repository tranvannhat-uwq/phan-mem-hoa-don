import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationDir = path.join(root, 'migrations');
const migrationNames = [
  '0001_core_schema_and_migration_registry.sql',
  '0002_auth_profiles_and_rls.sql',
  '0003_secure_rpc_boundary.sql',
  '0004_lock_down_legacy_objects.sql',
  '0005_profile_identity_integrity.sql',
  '0006_authoritative_order_pricing_and_idempotency.sql',
  '0007_payments_debt_cashbook_and_order_reversals.sql',
  '0008_authoritative_sales_returns_and_reversals.sql',
  '0009_supplier_purchases_debt_and_payments.sql',
  '0010_supplier_updated_at_compatibility.sql',
  '0011_confirm_order_variable_conflict_fix.sql',
  '0012_phase5_reporting_kpi_payroll.sql',
  '0013_legacy_cashbook_customer_and_order_compatibility.sql',
  '0014_sales_return_variable_conflict_fix.sql',
  '0015_customer_opening_financial_import.sql',
  '0016_customer_import_rpc_variable_conflict_fix.sql',
  '0017_privileged_order_business_date.sql',
  '0018_quick_customer_creation_rpc.sql',
  '0019_order_amendment_and_customer_advance.sql',
  '0020_customer_debt_adjustment_credit.sql',
  '0021_enable_scoped_realtime.sql',
  '0022_dot_color_surcharge.sql',
  '0023_authoritative_color_surcharges.sql',
  '0024_sale_managed_customer_debt_history.sql',
  '0025_global_price_list_order_override.sql',
  '0026_sale_managed_customer_order_history.sql',
  '0027_market_price_lists_are_print_only.sql',
  '0028_tt_20072026_requires_accounting_approval.sql',
  '0029_order_notes_annotation.sql',
  '0030_cashbook_manual_transaction_edit.sql',
  '0031_customer_pricelist_priority_alignment.sql',
  '0032_reconcile_legacy_customer_receipts.sql',
  '0033_dashboard_revenue_attribution.sql',
  '0034_cashbook_customer_history_backfill.sql',
  '0035_deterministic_sku_price_fallback.sql',
  '0036_activity_log.sql',
  '0037_draft_order_activity.sql',
  '0038_activity_history_bridge.sql',
  '0039_admin_maintenance_mode.sql',
  '0040_customer_assigned_price_list_exception.sql',
  '0041_customer_assigned_pricing_rpc.sql',
  '0042_order_business_date_clock_skew.sql',
  '0043_sale_pricing_snapshot_rpc.sql',
  '0044_cashbook_voucher_amendment.sql',
  '0045_cashbook_amendment_lineage.sql',
  '0046_non_sales_customer_receipt_history.sql',
  '0047_brand_invoice_print_settings.sql',
  '0048_privileged_manual_order_pricing.sql',
  '0049_initialize_manual_price_record.sql',
  '0050_cancel_amended_customer_receipt.sql',
  '0051_cashbook_window_egress.sql',
  '0052_short_compact_audit_retention.sql',
  '0053_customer_assigned_price_list_trigger_repair.sql',
  '0054_quick_customer_manager_identity.sql',
  '0055_sales_return_deduction_percent.sql',
  '0056_preserve_order_time_on_amendment.sql',
  '0057_in_place_order_amendment.sql',
  '0058_customer_debt_business_date_backfill.sql',
  '0059_allow_order_date_amendment.sql',
  '0060_customer_receipt_category.sql',
  '0061_repair_customer_receipt_categories.sql',
  '0062_fix_draft_timestamp_trigger_auth_helper.sql',
  '0063_align_customer_receipt_ledger_dates.sql',
  '0064_employee_business_report.sql',
  '0065_fix_employee_business_report_employee_id.sql',
  '0066_attribute_employee_report_to_customer_manager.sql',
  '0067_employee_business_report_egress_optimization.sql',
  '0068_preserve_customer_receipt_transaction_time.sql',
  '0069_authoritative_invoice_debt_snapshots.sql',
  '0070_sales_return_order_unit_price.sql',
  '0071_guard_customer_debt_chain_before_order.sql',
  '0072_defer_customer_debt_chain_guard.sql',
  '0073_manual_payroll_product_groups.sql',
  '0074_customer_debt_full_invariant_and_reconciliation.sql',
  '0075_dashboard_filter_scope_consistency.sql',
  '0076_admin_only_activity_log.sql',
  '0077_activity_log_15_day_retention.sql',
  '0078_track_customer_manager_changes.sql',
  '0079_detailed_customer_activity_changes.sql',
  '0080_sale_managed_customer_order_history_pricing_independence.sql',
  '0081_sale_managed_customer_draft_order_history.sql',
  '0082_conditional_pricing_snapshot.sql',
  '0083_cancel_amended_order_full_debt.sql',
  '0084_guard_cancelled_order_debt.sql',
  '0085_warehouse_inventory_outbox.sql',
  '0086_inventory_sync_fail_open_pause.sql',
  '0087_inventory_sync_control.sql',
  '0088_integrated_inventory_free_budget.sql',
  '0089_inventory_sync_toggle.sql',
  '0090_bounded_customer_product_lookup.sql',
  '0091_inventory_page_limit.sql',
  '0092_bom_two_stage.sql',
  '0093_bom_item_unit_edit.sql',
  '0094_repair_bom_item_unit_edit.sql',
  '0095_product_name_token_search.sql',
  '0096_invoice_product_packaging_fallback.sql',
  '0097_invoice_product_brand_search.sql',
  '0098_revert_latest_order_amendment.sql',
  '0099_customer_debt_order_event_snapshot.sql',
  '0100_customer_debt_history_correction.sql',
  '0101_product_packaging_items.sql',
  '0102_purchase_vat.sql',
  '0103_sales_returns_credit_balance.sql',
  '0104_bg04m_return_credit_correction.sql',
  '0105_purchase_existing_product_shells.sql',
  '0106_independent_customer_returns.sql',
  '0107_monthly_data_retention.sql',
  '0108_retention_reports_and_return_compatibility.sql',
  '0109_retention_read_only_rpc_locks.sql',
  '0110_retention_backup_and_lookup_bounds.sql',
  '0111_private_sales_return_response.sql',
  '0112_retention_legacy_report_patch_guards.sql',
  '0113_retention_cross_period_commission_guard.sql',
  '0114_dealer_support_history.sql',
  '0115_customer_baseline_blank_field_safety.sql',
  '0116_cashbook_amendment_unicode_and_trigger_acl.sql',
  '0117_employee_report_pagination_retention_merge.sql',
  '0118_retention_reconciliation_holds.sql',
  '0119_retention_lookup_key_performance.sql',
  '0120_retention_backup_assembly_performance.sql',
  '0121_retention_staged_recovery_download.sql',
  '0122_retention_scoped_transport_cleanup.sql',
  '0123_dealer_support_order_notes.sql',
  '0124_statement_scoped_rls_checks.sql',
  '0125_non_retryable_retention_conflicts.sql',
  '0126_supplier_directory_dates.sql',
  '0127_supplier_debt_report_import.sql',
  '0128_supplier_debt_period_report.sql',
  '0129_accounting_dashboard_access.sql',
  '0130_inventory_product_sync.sql',
  '0131_quick_customer_and_order_filter_fix.sql',
  '0132_admin_system_status.sql',
  '0133_purchase_discount.sql',
  '0134_purchase_payment_advances.sql',
  '0135_cashbook_display_numbers.sql',
  '0136_purchase_discount_vat_timing.sql',
  '0137_cashbook_supplier_debt_payments.sql',
  '0138_seed_default_companies.sql',
  '0139_bg03m_return_credit_correction.sql',
  '0140_cashbook_supplier_advances.sql',
  '0141_hide_cancelled_dealer_support.sql',
  '0142_edit_purchase.sql',
  '0143_retire_external_inventory_sync.sql',
  '0144_purchase_inventory_product_catalog.sql',
  '0145_order_server_time.sql',
  '0146_customer_debt_statement.sql',
  '0147_south_inventory.sql',
  '0148_nano10_south_routing.sql',
  '0149_south_inventory_orders.sql',
  '0150_linked_order_returns.sql',
  '0151_south_inventory_view_access.sql',
  '0152_conditional_lists.sql',
  '0153_indexable_history_windows.sql',
  '0154_admin_order_alerts.sql',
  '0155_order_alert_customer_manager.sql',
  '0156_order_brand_guard.sql',
  '0157_allow_unassigned_multi_brand.sql',
  '0158_south_stock_minimum.sql',
  '0159_profile_login_sync.sql',
  '0160_dashboard_top_skus.sql',
  '0161_invoice_running_debt.sql',
  '0162_thai_nguyen_inventory_views.sql',
  '0163_bom_accounting_edit.sql',
  '0164_production_search.sql',
  '0165_inventory_document_labels.sql',
  '0166_thai_nguyen_delete_unused_item.sql',
  '0167_thai_nguyen_create_material.sql',
  '0168_thai_nguyen_remove_stocked_material.sql',
  '0169_purchase_group_matching_items.sql',
  '0170_shared_tint_catalog.sql',
  '0171_tn_purchase_materials.sql'
];
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');
const standaloneWarehouseMigrations = new Set(['0085', '0086', '0087']);

test('P0 migrations are ordered and tracked', () => {
  const actual = fs.readdirSync(migrationDir)
    .filter(name => /^\d{4}_.+\.sql$/.test(name))
    .sort();
  assert.deepEqual(actual, migrationNames);
  migrationNames.forEach((name, index) => {
    const sql = read(path.join('migrations', name));
    const version = String(index + 1).padStart(4, '0');
    if (standaloneWarehouseMigrations.has(version)) {
      assert.doesNotMatch(sql, /INSERT INTO public\.schema_migrations\s*\(/i);
      return;
    }
    assert.match(sql, new RegExp(`VALUES\\s*\\('${version}'`));
    if (/^\s*DO \$migration\$/s.test(sql)) {
      assert.match(sql, /^DO \$migration\$[\s\S]*\$migration\$;\s*$/);
    } else {
      assert.match(sql, /BEGIN;/);
      assert.match(sql, /COMMIT;/);
    }
  });
});

test('new migration chain never grants anon business access', () => {
  const sql = migrationNames.map(name => read(path.join('migrations', name))).join('\n');
  assert.doesNotMatch(sql, /GRANT\s+(?:SELECT|INSERT|UPDATE|DELETE|ALL|EXECUTE)[\s\S]{0,120}\bTO\s+anon\b/i);
  assert.doesNotMatch(sql, /CREATE\s+POLICY[\s\S]{0,240}(?:USING|WITH\s+CHECK)\s*\(true\)[\s\S]{0,80}\bTO\s+anon\b/i);
  assert.match(sql, /REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon, authenticated/i);
  assert.match(sql, /REVOKE ALL ON TABLE public\.%I FROM PUBLIC, anon, authenticated/i);
});

test('roles and financial actors come from auth-linked profiles', () => {
  const authSql = read('migrations/0002_auth_profiles_and_rls.sql');
  const rpcSql = read('migrations/0003_secure_rpc_boundary.sql');
  assert.match(authSql, /auth_user_id\s*=\s*auth\.uid\(\)/);
  assert.match(authSql, /'sale', false, true/);
  assert.doesNotMatch(authSql, /raw_user_meta_data->>'role'/);
  assert.doesNotMatch(authSql, /lower\(auth_user\.email\)\s*=\s*lower\(legacy\.username\)/);
  assert.match(authSql, /NULL::uuid/);
  assert.match(rpcSql, /actor\s*:=\s*public\.require_authenticated_profile\(\)/);
  assert.match(rpcSql, /actor\.auth_user_id/);
  assert.match(rpcSql, /NOT public\.can_use_price_list/);
});

test('profile identity integrity is enforced by migration 0005', () => {
  const sql = read('migrations/0005_profile_identity_integrity.sql');
  assert.match(sql, /FOREIGN KEY \(auth_user_id\) REFERENCES auth\.users\(id\)/);
  assert.match(sql, /UNIQUE \(auth_user_id\)/);
  assert.match(sql, /role IN \('admin', 'accounting', 'sale'\)/);
  assert.match(sql, /auth_user_id = auth\.uid\(\)/);
  assert.match(sql, /rpc_my_profile_link_status/);
  assert.doesNotMatch(sql, /email[^\n]{0,80}(?:admin|role)/i);
});

test('admin bootstrap requires explicit staging and elevation confirmations', () => {
  const sql = read('scripts/p0-bootstrap-admin-staging.sql');
  assert.match(sql, /environment_confirmation.*STAGING_ONLY/s);
  assert.match(sql, /I_UNDERSTAND_GRANT_ADMIN/);
  assert.match(sql, /Expected exactly one existing Auth user/);
  assert.match(sql, /Expected exactly one legacy profile/);
  assert.match(sql, /already linked to a different Auth user/);
  assert.match(sql, /Auth user is already linked to a different profile/);
  assert.match(sql, /GET DIAGNOSTICS changed_count = ROW_COUNT/);
  assert.match(sql, /INSERT INTO public\.audit_logs/);
  assert.doesNotMatch(sql, /@[a-z0-9.-]+\.[a-z]{2,}/i);
});

test('frontend contains no local or session authorization fallback', () => {
  const users = read('js/components/users.js');
  const main = read('js/main.js');
  const service = read('js/services/supabase.js');
  const combined = `${users}\n${main}\n${service}`;
  assert.doesNotMatch(combined, /password\s*:\s*['"][^'"]+['"]/);
  assert.doesNotMatch(combined, /sessionStorage\.getItem\('billing_system_auth'\)/);
  assert.doesNotMatch(combined, /localStorage\.getItem\('billing_system_users'\)/);
  assert.doesNotMatch(combined, /\.auth\.signUp\(/);
  assert.doesNotMatch(combined, /localStorage\.setItem\('billing_system_(?:pricelists|price_list_items)'/);
  assert.doesNotMatch(combined, /localStorage\.getItem\('billing_system_(?:pricelists|price_list_items)'/);
  assert.match(service, /tableUsersName = 'profiles'/);
});

test('frontend profile bootstrap uses the Auth session UUID and clears rejected sessions', () => {
  const users = read('js/components/users.js');
  const main = read('js/main.js');
  assert.match(users, /data\?\.session\?\.user/);
  assert.match(users, /\.eq\('auth_user_id', authUserId\)/);
  assert.match(users, /validateProfileRows/);
  assert.match(users, /rpc_my_profile_link_status/);
  assert.match(users, /await supabaseClient\.auth\.signOut\(\)/);
  assert.match(users, /clearAuthenticatedSessionState\(\)/);
  assert.doesNotMatch(users, /\.eq\('is_active', true\)\s*\.single\(\)/);
  assert.doesNotMatch(users, /from\(['"]users['"]\)/);
  assert.match(main, /loadAuthenticatedProfile\(session\.user\.id\)/);
});

test('SQL integration fixtures tolerate automatic auth profile triggers', () => {
  const suites = [
    'phase1_order_pricing_integration.sql',
    'phase2_financial_reversals_integration.sql',
    'phase3_sales_returns_integration.sql',
    'phase4_supplier_purchases_integration.sql'
  ];
  for (const suite of suites) {
    const sql = read(path.join('migrations', 'tests', suite));
    assert.doesNotMatch(sql, /ON CONFLICT \(id\) DO UPDATE SET auth_user_id/i);
    assert.match(sql, /ON CONFLICT DO NOTHING;[\s\S]*UPDATE public\.profiles/);
  }
});
