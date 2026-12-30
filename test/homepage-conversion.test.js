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
