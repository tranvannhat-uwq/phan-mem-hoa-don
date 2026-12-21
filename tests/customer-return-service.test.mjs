import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const source=readFileSync(new URL('../js/services/supabase.js',import.meta.url),'utf8');

test('new return clients require the credit-policy RPC and never fall back to automatic cash refund',async()=>{
  const calls=[],messages=[];
  const start=source.indexOf('export async function dbRecordSalesReturn(');
  const end=source.indexOf('export async function dbCancelSalesReturn(',start);
  const context=vm.createContext({ isCloudActive:true,
    supabaseClient:{rpc:async(...args)=>{calls.push(args);return {error:{code:'PGRST202'}};}},
    showToast:message=>messages.push(message),console:{warn(){}} });
  vm.runInContext(source.slice(start,end).replace('export async function','async function'),context);
  assert.equal(await context.dbRecordSalesReturn({saleId:'HD-01',idempotencyKey:'stable-key'},[{saleItemId:'i1',quantity:1}]),false);
  assert.equal(calls.length,1);
  assert.equal(calls[0][0],'rpc_record_sales_return_credit');
  assert.match(messages[0],/0103/);
});

test('the selected customer statement includes scoped return summaries and maps historic totals', async () => {
  const sql=readFileSync(new URL('../migrations/0146_customer_debt_statement.sql',import.meta.url),'utf8');
  assert.match(sql, /FROM public.sales_returns WHERE customer_id = p_customer_id/);
  assert.doesNotMatch(sql, /SELECT \* FROM public.sales_returns/);
  const start=source.indexOf('function mapCustomerReturnDocument(');
  const end=source.indexOf('export async function dbRefreshCustomerFinancialState(',start);
  const map=vm.runInNewContext(source.slice(start,end)+'; mapCustomerReturnDocument');
  const result=map({id:'RET-1',customer_id:'c1',sale_id:'HD-1',total_refund:0,total_return_amount:2166592,
    debt_reduction_amount:2166592,refund_amount:0,status:'completed'});
  assert.equal(result.customerId,'c1');
  assert.equal(result.totalRefund,2166592);
  assert.equal(result.debtReductionAmount,2166592);
  assert.equal(result.refundAmount,0);
});
