(() => {
  const token = document.currentScript?.dataset.token;
  let sent = false, timer, activeSince = null, elapsed = 0;
  const originalPath = location.pathname + location.search;
  const blogTargets = new Set(['/subscribe','/reading','/forecast','/personalized-monthly-reading','/astrology-membership']);
  const home = ['/', '/index.html'].includes(location.pathname);
  const homeAnchors = new Set(['#blog','#newsletter','#offerings']);
  const targets = home ? new Set([...blogTargets,'/gift','/readings','/pricing','/sessions','/about','/blog',...Array.from(homeAnchors,h=>'/'+h)]) : blogTargets;
  function isAdmin() {
    if (/admin|preview|edit/i.test(location.hash) || /preview|admin|password|edit|token|session_id/i.test(location.search)) return true;
    if (navigator.globalPrivacyControl || navigator.doNotTrack === '1') return true;
    try { if (sessionStorage.getItem('luce-admin-pw')) return true; } catch {}
    return Boolean(document.querySelector('#admin-panel.active, #admin-modal.active'));
  }
  function send(extra={}) {
    if (!token || navigator.webdriver || isAdmin()) return;
    sent = true;
    fetch('/api/track', {method:'POST',credentials:'same-origin',keepalive:true,headers:{'Content-Type':'application/json'},
      body:JSON.stringify({token,path:originalPath+location.hash,visible:true,referrer:document.referrer,...extra})}).catch(() => {});
  }
  function schedule() {
    clearTimeout(timer);
    if (!token || navigator.webdriver || isAdmin() || document.visibilityState !== 'visible') return;
    if (activeSince===null) activeSince=Date.now();
    if (!sent) timer = setTimeout(() => {
      if (isAdmin() || document.visibilityState !== 'visible') return;
      send();
    }, 1000);
  }
  function finish() {
    clearTimeout(timer);
    if (activeSince===null) return;
    elapsed+=Date.now()-activeSince;activeSince=null;
    if (sent) send({seconds:Math.min(1800,Math.floor(elapsed/1000))});
  }
  document.addEventListener('visibilitychange',()=>document.visibilityState==='visible'?schedule():finish());
  window.addEventListener('pagehide',finish);
  window.addEventListener('hashchange',schedule);
  document.addEventListener('click',event=>{
    if ((!home && !originalPath.startsWith('/blog/')) || isAdmin() || document.visibilityState !== 'visible') return;
    const a=event.target.closest?.('a[href]');
    if (!a) return;
    const targetOf=link=>{try{const u=new URL(link.href,location.href);if (u.origin!==location.origin && !['lucehealing.com','www.lucehealing.com'].includes(u.hostname)) return ''; const p=u.pathname.replace(/\.html$/,'').replace(/\/$/,'')||'/'; if(home && (p==='/'||p==='/index') && homeAnchors.has(u.hash))return '/'+u.hash;return p;}catch{return ''}};
    const target=targetOf(a);
    if (!targets.has(target)) return;
    const matching=[...document.querySelectorAll('a[href]')].filter(link=>targetOf(link)===target);
    send({target,position:matching.indexOf(a)+1});
  });
  schedule();
})();
