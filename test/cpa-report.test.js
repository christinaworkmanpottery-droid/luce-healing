const test=require('node:test');
const assert=require('node:assert/strict');
const {chargeReport}=require('../lib/cpa-report');
const charge={id:'ch_1',livemode:true,paid:true,captured:true,status:'succeeded',created:100,currency:'usd',amount_captured:1100,amount_refunded:100,payment_intent:'pi_1',billing_details:{name:'private'}};
const session={livemode:true,payment_status:'paid',currency:'usd',amount_total:1100,total_details:{amount_tax:100}};
function mock(c,s){return {charges:{list:async function*(){yield c;}},checkout:{sessions:{list:async()=>({data:[s],has_more:false})}}};}
test('reconciles exact paid checkout without PII',async()=>{const [r]=await chargeReport(mock(charge,session),{start:0,end:200});assert.equal(r.tax,100);assert.equal(r.refunded,100);assert.equal(r.billing_details,undefined);});
test('mismatched totals remain unknown',async()=>{const [r]=await chargeReport(mock(charge,{...session,amount_total:1200}),{start:0,end:200});assert.equal(r.tax,null);});
test('test charges excluded',async()=>assert.deepEqual(await chargeReport(mock({...charge,livemode:false},session),{start:0,end:200}),[]));
test('invalid dates rejected',async()=>assert.rejects(chargeReport(mock(charge,session),{start:200,end:0})));
