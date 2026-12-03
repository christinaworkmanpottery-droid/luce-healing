'use strict';
async function chargeReport(stripe,{start,end}){
 if(!stripe)throw Error('Payment reporting unavailable');
 if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||end<=start||end-start>366*86400)throw Error('Invalid reporting period');
 const rows=[];
 for await(const c of stripe.charges.list({created:{gte:start,lt:end},limit:100})){
 if(c.livemode!==true||!c.paid||!c.captured||c.status!=='succeeded')continue;
 rows.push({id:c.id,date:new Date(c.created*1000).toISOString(),currency:c.currency,gross:c.amount_captured,refunded:c.amount_refunded,tax:null,taxStatus:'requires_invoice_reconciliation'});
 if(rows.length>20000)throw Error('Select a shorter reporting period');
 }
 return rows;
}
module.exports={chargeReport};
