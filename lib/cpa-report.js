'use strict';
async function chargeReport(stripe,{start,end}){
 if(!stripe)throw Error('Payment reporting unavailable');
 if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||end<=start||end-start>366*86400)throw Error('Invalid reporting period');
 const rows=[];
 for await(const c of stripe.charges.list({created:{gte:start,lt:end},limit:100})){
 if(c.livemode!==true||!c.paid||!c.captured||c.status!=='succeeded')continue;
 let tax=null;
 if(c.payment_intent){
 const sessions=await stripe.checkout.sessions.list({payment_intent:typeof c.payment_intent==='string'?c.payment_intent:c.payment_intent.id,limit:2});
 const s=sessions.data[0];
 if(!sessions.has_more&&sessions.data.length===1&&s.livemode===true&&s.payment_status==='paid'&&s.currency===c.currency&&s.amount_total===c.amount_captured&&Number.isSafeInteger(s.total_details?.amount_tax)&&s.total_details.amount_tax>=0&&s.total_details.amount_tax<=c.amount_captured)tax=s.total_details.amount_tax;
 }
 if(tax===null&&c.invoice){
 const invoice=await stripe.invoices.retrieve(typeof c.invoice==='string'?c.invoice:c.invoice.id);
 const amounts=invoice.total_taxes??invoice.total_tax_amounts;
 const value=Array.isArray(amounts)&&amounts.every(t=>Number.isSafeInteger(t.amount)&&t.amount>=0)?amounts.reduce((sum,t)=>sum+t.amount,0):invoice.tax;
 if(invoice.livemode===true&&invoice.status==='paid'&&invoice.currency===c.currency&&invoice.total===c.amount_captured&&invoice.amount_paid===c.amount_captured&&Number.isSafeInteger(value)&&value>=0&&value<=c.amount_captured)tax=value;
 }
 rows.push({id:c.id,date:new Date(c.created*1000).toISOString(),currency:c.currency,gross:c.amount_captured,refunded:c.amount_refunded,tax,taxStatus:tax===null?'requires_invoice_reconciliation':'reconciled_gross_tax_refunds_unallocated'});
 if(rows.length>20000)throw Error('Select a shorter reporting period');
 }
 return rows;
}
module.exports={chargeReport};
