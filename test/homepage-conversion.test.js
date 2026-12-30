const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const read=p=>fs.readFileSync(require('node:path').join(__dirname,'..',p),'utf8');
test('homepage leads with paid offers and preserves the original sections',()=>{
 const html=read('index.html');
 const hero=html.match(/<section class="hero"[^>]*>[\s\S]*?<\/section>/)[0];
 assert.match(hero,/href="\/personalized-monthly-reading"[^>]*>Personalized monthly reading · \$12\.95/);
 assert.match(hero,/href="\/reading"[^>]*>Ask one question · \$33/);
 assert.match(hero,/AI-assisted/);
 assert.ok(html.indexOf('id="offerings"')<html.indexOf('id="blog"'));
 assert.ok(html.includes('id="newsletter-form"')&&html.includes('href="/gift"'));
 assert.ok(!html.includes('A Thoughtful Holiday Gift'));
});
function browser(path,links,options={}){
 const url=new URL(path,'https://lucehealing.com');const hrefs=links.map(l=>({href:new URL(l,url).href}));
 const handlers={},calls=[];
 const document={currentScript:{dataset:{token:'test'}},visibilityState:'visible',referrer:'',
  querySelector:()=>null,querySelectorAll:()=>hrefs,addEventListener:(e,f)=>handlers[e]=f};
 vm.runInNewContext(read('reader-tracking.js'),{URL,document,location:url,navigator:options.navigator||{},
 sessionStorage:{getItem:()=>null},window:{addEventListener:()=>{}},setTimeout:()=>1,clearTimeout:()=>{},fetch:(p,o)=>{calls.push(JSON.parse(o.body));return Promise.resolve();}});
 return {calls,click:i=>handlers.click({target:{closest:()=>hrefs[i]}})};
}
test('home tracks paid links, newsletter anchors, and correct duplicate position',()=>{
 const b=browser('/', ['/reading','/personalized-monthly-reading','/#newsletter','/reading','https://evil.example/reading','/admin']);
 [0,1,2,3,4,5].forEach(b.click);
 assert.deepEqual(b.calls.map(c=>[c.target,c.position]),[['/reading',1],['/personalized-monthly-reading',1],['/#newsletter',1],['/reading',2]]);
});
test('blog capture is preserved; preview, administrative hash and privacy preferences stop capture',()=>{
 const b=browser('/blog/sample',['/reading','/gift']);b.click(0);b.click(1);assert.equal(b.calls.length,1);
 for(const [path,navigator] of [['/?preview=1',{}],['/#admin',{}],['/',{globalPrivacyControl:true}],['/',{webdriver:true}]]){
  const x=browser(path,['/reading'],{navigator});x.click(0);assert.equal(x.calls.length,0);
 }
});

test('internal-browser exclusion persists and does not change admin authentication',()=>{
 const {createAnalytics,excluded,publicPath}=require('../analytics');
 const analytics=createAnalytics({pool:{}});
 let actions=[];
 const req={method:'GET',path:'/',query:{internal:'1'},headers:{'user-agent':'Mozilla/5.0','x-forwarded-proto':'https'},secure:true};
 const res={send(){},cookie:(...args)=>actions.push(['cookie',...args]),clearCookie:(...args)=>actions.push(['clear',...args]),redirect:(...args)=>actions.push(['redirect',...args])};
 analytics.middleware(req,res,()=>assert.fail('should redirect'));
 assert.equal(actions[0][1],'luce_analytics_internal');assert.equal(actions[0][2],'1');assert.equal(actions[0][3].httpOnly,true);assert.equal(actions[0][3].secure,true);assert.deepEqual(actions[1],['redirect',303,'/']);
 assert.equal(excluded({...req,query:{},headers:{...req.headers,cookie:'luce_analytics_internal=1'}}),true);
 assert.equal(excluded({...req,query:{},headers:{...req.headers,cookie:'luce_analytics_admin=1'}}),true);
 assert.equal(excluded({...req,query:{},headers:req.headers}),false);
 assert.equal(publicPath('/?internal=1'),null);
 actions=[];analytics.middleware({...req,query:{internal:'0'}},res,()=>assert.fail('should redirect'));assert.equal(actions[0][0],'clear');assert.equal(actions[0][1],'luce_analytics_internal');
});
test('conversion reporting is aggregate-only, independent of payment or customer writes',async()=>{
 const {createAnalytics}=require('../analytics');
 const sqls=[];
 const analytics=createAnalytics({pool:{query:async sql=>{sqls.push(sql);if(sql.includes('recent_orders'))return {rows:[{service:'Forecast',checkout_records:2,paid_records:1}]};if(sql.includes('home_browsers'))return {rows:[{home_browsers:4,service_browsers:2,service_click_browsers:1,ai_tagged_browsers:1}]};return{rows:[{paid_records:0}]};}}});
 const data=await analytics.conversionSummary();
 assert.equal(data.orders[0].checkout_records,2);assert.equal(data.journey.home_browsers,4);assert.equal(data.booking.paid_records,0);assert.equal(sqls.length,3);
 for(const sql of sqls){assert.match(sql,/^(SELECT|WITH)/);assert.doesNotMatch(sql,/\b(INSERT|UPDATE|DELETE|ALTER|DROP)\b/i);}
 assert.ok(sqls[0].includes('COALESCE(m.is_test,false)=false'));
});
