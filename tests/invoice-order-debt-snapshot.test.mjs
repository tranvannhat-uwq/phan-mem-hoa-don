import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');

test('agent invoice reads only the server-owned statement and fails closed when it is unavailable', () => {
  const invoice = read('js/components/invoice.js');
  const service = read('js/services/supabase.js');

  assert.match(invoice, /type === 'agent'[\s\S]{0,180}dbFetchOrderDebtSnapshot\(order\.id, order\.customerId\)/);
  assert.match(invoice, /!orderDebtSnapshot\)[\s\S]{0,220}dừng in[\s\S]*?return false;/i);
  assert.match(invoice, /const { debtBefore: oldDebt, debtAfter: newDebt } = orderDebtSnapshot/);
  assert.doesNotMatch(invoice, /oldDebt = cust\.debt/);
  assert.match(invoice, /Nợ sau hóa đơn/);
  assert.doesNotMatch(invoice, /oldDebt\s*=\s*newDebt\s*-\s*getOrderOutstandingAmount\(order\)/);
  assert.match(service, /export async function dbFetchOrderDebtSnapshot/);
  assert.match(service, /rpc\('rpc_customer_debt_statement',[\s\S]{0,180}p_customer_id: customerId,[\s\S]{0,100}p_order_id: orderId/);
  const rpc = read('migrations/0161_invoice_running_debt.sql');
  assert.match(rpc,/public\.rpc_customer_debt_statement\(p_customer_id,p_order_id\)/);
  assert.doesNotMatch(rpc,/debt_before_snapshot|debt_after_snapshot|SECURITY DEFINER/i);
  assert.match(service, /client\.rpc\('rpc_get_order_debt_snapshot'/);
  assert.match(service, /data\?\.basis !== 'statement_v2'/);
  assert.doesNotMatch(service, /export async function dbFetchOrderDebtSnapshot[\s\S]{0,1800}\.from\(tableCustomerDebtTransactionsName\)/);
  assert.doesNotMatch(service, /export async function dbFetchOrderDebtSnapshot[\s\S]{0,1800}rebuildOrderDebtSnapshot/);
});

test('browser print only exposes the invoice template during the requested print', () => {
  const style = read('style.css');
  const invoice = read('js/components/invoice.js');
  assert.match(style, /body\.printing-invoice #print-invoice-template\s*\{\s*display: block/);
  assert.doesNotMatch(style, /^\s*#print-invoice-template\s*\{\s*display: block/m);
  assert.match(invoice, /classList\.add\('printing-invoice'\);\s*try \{\s*window\.print\(\);\s*\} finally \{\s*document.body.classList.remove\('printing-invoice'\)/);
});
