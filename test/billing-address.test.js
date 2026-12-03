const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
test('all four Luce checkout creation paths require full billing address',()=>{
 const sources=['server.js','private-membership/service.js'].map(p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8'));
 const calls=sources.flatMap(s=>s.split('stripe.checkout.sessions.create({').slice(1));
 assert.equal(calls.length,4);
 for(const call of calls)assert.match(call.slice(0,160),/billing_address_collection:\s*['"]required['"]/);
});
