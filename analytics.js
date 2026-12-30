// Forward-only analytics. Existing blog_posts.view_count and page_views are never written here.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {classifySource,groupSources} = require('./traffic-sources');
const WINDOW_MS = 30 * 60 * 1000;
const publicPages = new Set(['/', '/blog', '/reading', '/forecast', '/subscribe', '/gift', '/pricing', '/astrology-membership', '/memes-gallery', '/about', '/contact', '/faq', '/readings', '/sessions', '/personalized-monthly-reading']);
function publicPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return null;
  let url; try { url = new URL(value, 'https://analytics.invalid'); } catch { return null; }
  if ([...url.searchParams.keys()].some(k => /preview|admin|password|edit|token|session_id|internal/i.test(k)) || /admin|preview|edit/i.test(url.hash)) return null;
  const p = url.pathname.replace(/\.html$/, '').replace(/\/$/, '') || '/';
  if (p === '/index') return '/';
  return publicPages.has(p) || /^\/blog\/[a-z0-9][a-z0-9-]*$/i.test(p) ? p : null;
}
function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map(x => x.trim().split('=')));
}
function excluded(req) {
  const ua = req.headers['user-agent'] || '';
  return !/Mozilla\/5\.0/.test(ua) || /bot|crawl|spider|preview|slurp|scanner|headless|lighthouse|uptime|monitor|pingdom|facebookexternalhit|facebot|whatsapp|telegram|discord|slack|curl|wget|python|httpclient|selenium|playwright|puppeteer/i.test(ua) ||
    /prefetch|prerender/i.test((req.headers.purpose || '') + (req.headers['sec-purpose'] || '')) ||
    req.headers['sec-gpc'] === '1' || req.headers.dnt === '1' || (cookies(req).luce_analytics_admin === '1' || cookies(req).luce_analytics_internal === '1') || /\/(admin|api\/admin)(?:[/.?#]|$)/i.test(req.headers.referer || '') ||
    Object.keys(req.query || {}).some(k => /preview|admin|password|edit|token|session_id|internal/i.test(k));
}
function markAdmin(req, res) {
  res.cookie('luce_analytics_admin', '1', {httpOnly:true, sameSite:'lax', secure:req.secure || req.headers['x-forwarded-proto'] === 'https', maxAge:365*86400000, path:'/'});
}
function createAnalytics({pool, clock = () => Date.now()}) {
  let secret;
  const sign = value => crypto.createHmac('sha256', secret).update(value).digest('hex');
  async function initialize() {
    await pool.query(`CREATE TABLE IF NOT EXISTS filtered_analytics_meta (id INTEGER PRIMARY KEY, secret TEXT NOT NULL, started_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await pool.query('INSERT INTO filtered_analytics_meta (id,secret) VALUES (1,$1) ON CONFLICT DO NOTHING', [crypto.randomBytes(32).toString('hex')]);
    secret = (await pool.query('SELECT secret FROM filtered_analytics_meta WHERE id=1')).rows[0].secret;
    await pool.query(`CREATE TABLE IF NOT EXISTS filtered_analytics_dedup (visitor TEXT NOT NULL, path TEXT NOT NULL, last_seen TIMESTAMPTZ NOT NULL, PRIMARY KEY(visitor,path))`);
    await pool.query(`CREATE TABLE IF NOT EXISTS filtered_page_views (id BIGSERIAL PRIMARY KEY, visitor TEXT NOT NULL, path TEXT NOT NULL, referrer TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL)`);
    await pool.query("ALTER TABLE filtered_page_views ADD COLUMN IF NOT EXISTS traffic_source TEXT NOT NULL DEFAULT '', ADD COLUMN IF NOT EXISTS traffic_medium TEXT NOT NULL DEFAULT ''");
    await pool.query('CREATE TABLE IF NOT EXISTS filtered_analytics_sources (visitor TEXT PRIMARY KEY, traffic_source TEXT NOT NULL, traffic_medium TEXT NOT NULL, last_seen TIMESTAMPTZ NOT NULL)');
    await pool.query('CREATE INDEX IF NOT EXISTS filtered_views_path_date ON filtered_page_views(path,created_at)');
    await pool.query('CREATE INDEX IF NOT EXISTS filtered_views_date ON filtered_page_views(created_at)');
    await pool.query('ALTER TABLE filtered_page_views ADD COLUMN IF NOT EXISTS journey_token TEXT');
    await pool.query(`CREATE TABLE IF NOT EXISTS analytics_journey_pages (
      token TEXT PRIMARY KEY, visitor TEXT NOT NULL, path TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL,
      source TEXT NOT NULL, medium TEXT NOT NULL, explicit BOOLEAN NOT NULL, visible_seconds INTEGER
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS analytics_journey_clicks (
      token TEXT NOT NULL REFERENCES analytics_journey_pages(token), target TEXT NOT NULL,
      position INTEGER NOT NULL, PRIMARY KEY(token,target,position)
    )`);
    await pool.query('CREATE INDEX IF NOT EXISTS analytics_journey_date ON analytics_journey_pages(created_at)');

  }
  function middleware(req,res,next) {
    // Explicit, browser-local analytics opt-out for owner and voluntary testers.
    if (req.method === 'GET' && req.path === '/' && ['1','0'].includes(req.query?.internal)) {
      const options={httpOnly:true,sameSite:'lax',secure:req.secure || req.headers['x-forwarded-proto'] === 'https',path:'/'};
      if(req.query.internal==='1') res.cookie('luce_analytics_internal','1',{...options,maxAge:365*86400000});
      else res.clearCookie('luce_analytics_internal',options);
      return res.redirect(303,'/');
    }
    if (/^\/admin(?:[/.]|$)/.test(req.path)) markAdmin(req,res);
    const send = res.send.bind(res);
    res.send = body => {
      const p = publicPath(req.path);
      if (secret && req.method === 'GET' && res.statusCode === 200 && p && !excluded(req) && typeof body === 'string' && /<body\b/i.test(body)) {
        let visitor = cookies(req).luce_reader;
        if (!/^[a-f0-9]{32}$/.test(visitor || '')) visitor = crypto.randomBytes(16).toString('hex');
        res.cookie('luce_reader', visitor, {httpOnly:true, sameSite:'lax', secure:req.secure || req.headers['x-forwarded-proto'] === 'https', maxAge:365*86400000, path:'/'});
        // The per-browser challenge must never enter a shared cache.
        res.set('Cache-Control','private, no-store');
        let ref = ''; try { const u = new URL(req.headers.referer); if (/^https?:$/.test(u.protocol) && u.host !== req.get('host')) ref=u.origin; } catch {}
        const payload = Buffer.from(JSON.stringify({p,v:visitor,t:clock(),n:crypto.randomBytes(16).toString('hex'),r:ref})).toString('base64url');
        body = body.replace(/<\/body>/i, `<script src="/reader-tracking.js" data-token="${payload}.${sign(payload)}" defer></script></body>`);
      }
      return send(body);
    };
    next();
  }
  async function record(req,res) {
    res.set('Cache-Control','no-store');
    if (!secret || req.method !== 'POST' || excluded(req)) return res.json({ok:true,counted:false});
    try {
      const origin = new URL(req.headers.origin || req.headers.referer || '');
      if (origin.host !== req.get('host') || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) return res.json({ok:true,counted:false});
      const [payload,signature] = String(req.body?.token || '').split('.');
      if (!payload || !/^[a-f0-9]{64}$/.test(signature || '') || !crypto.timingSafeEqual(Buffer.from(signature),Buffer.from(sign(payload)))) return res.json({ok:true,counted:false});
      const {p,v,t,r} = JSON.parse(Buffer.from(payload,'base64url').toString());
      const now = clock();
      const eventToken = sign(payload);
      if (v !== cookies(req).luce_reader || now-t > WINDOW_MS || now-t < 0 || publicPath(req.body.path) !== p || req.body.visible !== true) return res.json({ok:true,counted:false});
      if (p.startsWith('/blog/')) {
        const post = await pool.query('SELECT id FROM blog_posts WHERE slug=$1 AND published=1',[p.slice(6)]);
        if (!post.rows.length) return res.json({ok:true,counted:false});
      }
      let referrer = '';
      try { const ref = new URL(req.body.referrer); if (/^https?:$/.test(ref.protocol) && ref.host !== origin.host) referrer=ref.origin; } catch {}
      if (!referrer && typeof r==='string') referrer=r;
      const attribution = classifySource(req.body.path, referrer, origin.host);
      const seconds = Number.isInteger(req.body.seconds) && req.body.seconds >= 0 && req.body.seconds <= 1800 ? req.body.seconds : null;
      const homeAnchors = ['/#blog','/#newsletter','/#offerings'];
      const target = p === '/' && homeAnchors.includes(req.body.target) ? req.body.target : publicPath(req.body.target);
      const blogTargets = ['/subscribe','/reading','/forecast','/personalized-monthly-reading','/astrology-membership'];
      const homeTargets = [...blogTargets,'/gift','/readings','/pricing','/sessions','/about','/blog',...homeAnchors];
      const cta = ((p === '/' && homeTargets.includes(target)) || (p.startsWith('/blog/') && blogTargets.includes(target)))
        && Number.isInteger(req.body.position) && req.body.position >= 1 && req.body.position <= 100;

      // Atomic rolling-window gate handles concurrent refreshes/tabs and survives deployments.
      const result = await pool.query(`WITH journey AS (
        INSERT INTO analytics_journey_pages(token,visitor,path,created_at,source,medium,explicit)
        VALUES($8,$1,$2,$3,$5,$6,$7)
        ON CONFLICT(token) DO NOTHING RETURNING visitor,path
      ), accepted AS (
        INSERT INTO filtered_analytics_dedup(visitor,path,last_seen) SELECT visitor,path,$3 FROM journey
        ON CONFLICT(visitor,path) DO UPDATE SET last_seen=EXCLUDED.last_seen
        WHERE filtered_analytics_dedup.last_seen <= $3::timestamptz - INTERVAL '30 minutes'
        RETURNING visitor,path
      ), attributed AS (
        INSERT INTO filtered_analytics_sources(visitor,traffic_source,traffic_medium,last_seen)
        SELECT visitor,$5,$6,$3 FROM accepted
        ON CONFLICT(visitor) DO UPDATE SET
          traffic_source=CASE WHEN $7 OR filtered_analytics_sources.last_seen <= $3::timestamptz - INTERVAL '30 minutes' THEN EXCLUDED.traffic_source ELSE filtered_analytics_sources.traffic_source END,
          traffic_medium=CASE WHEN $7 OR filtered_analytics_sources.last_seen <= $3::timestamptz - INTERVAL '30 minutes' THEN EXCLUDED.traffic_medium ELSE filtered_analytics_sources.traffic_medium END,
          last_seen=EXCLUDED.last_seen
        RETURNING visitor,traffic_source,traffic_medium
      ) INSERT INTO filtered_page_views(visitor,path,referrer,created_at,traffic_source,traffic_medium,journey_token)
        SELECT accepted.visitor,path,$4,$3,traffic_source,traffic_medium,$8 FROM accepted JOIN attributed USING(visitor) RETURNING id`,[sign(v),p,new Date(now),referrer,attribution.source,attribution.medium,attribution.explicit,eventToken]);
      if (seconds !== null) await pool.query('UPDATE analytics_journey_pages SET visible_seconds=GREATEST(COALESCE(visible_seconds,0),$2) WHERE token=$1',[eventToken,seconds]);
      if (cta) await pool.query('INSERT INTO analytics_journey_clicks(token,target,position) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[eventToken,target,req.body.position]);
      res.json({ok:true,counted:result.rows.length === 1});
    } catch (error) { console.error('Filtered analytics event failed:', error.message); res.json({ok:true,counted:false}); }
  }
  async function summary() {
    const totals = (await pool.query(`SELECT COUNT(*)::int AS total, COUNT(DISTINCT visitor)::int AS unique_total,
      COUNT(*) FILTER(WHERE (created_at AT TIME ZONE 'America/Los_Angeles')::date = (NOW() AT TIME ZONE 'America/Los_Angeles')::date)::int AS today,
      COUNT(*) FILTER(WHERE created_at >= NOW()-INTERVAL '7 days')::int AS week,
      COUNT(*) FILTER(WHERE created_at >= NOW()-INTERVAL '30 days')::int AS month,
      COUNT(DISTINCT visitor) FILTER(WHERE created_at >= NOW()-INTERVAL '30 days')::int AS unique_month
      FROM filtered_page_views`)).rows[0];
    const topPages = (await pool.query('SELECT path,COUNT(*)::int AS views FROM filtered_page_views GROUP BY path ORDER BY views DESC LIMIT 10')).rows;
    const dailyViews = (await pool.query(`SELECT (created_at AT TIME ZONE 'America/Los_Angeles')::date::text AS date, COUNT(*)::int AS views FROM filtered_page_views WHERE created_at >= NOW()-INTERVAL '30 days' GROUP BY 1 ORDER BY 1 DESC`)).rows;
    const topReferrers = (await pool.query("SELECT referrer,COUNT(*)::int AS views FROM filtered_page_views WHERE referrer != '' GROUP BY referrer ORDER BY views DESC LIMIT 10")).rows;
    const trafficSources = groupSources((await pool.query("SELECT traffic_source,traffic_medium,referrer,COUNT(*)::int AS views FROM filtered_page_views WHERE created_at >= NOW()-INTERVAL '30 days' GROUP BY traffic_source,traffic_medium,referrer")).rows);
    const startedAt = (await pool.query('SELECT started_at FROM filtered_analytics_meta WHERE id=1')).rows[0].started_at;
    const legacyTotal = (await pool.query('SELECT COUNT(*)::int AS count FROM page_views')).rows[0].count;
    const periods = (await pool.query(`WITH bounds AS (
      SELECT 'Today' AS label, (date_trunc('day',NOW() AT TIME ZONE 'America/Los_Angeles') AT TIME ZONE 'America/Los_Angeles') AS start_at,
        (date_trunc('day',NOW() AT TIME ZONE 'America/Los_Angeles') - INTERVAL '1 day') AT TIME ZONE 'America/Los_Angeles' AS previous_at
      UNION ALL SELECT 'Last 7 days', NOW()-INTERVAL '7 days', NOW()-INTERVAL '14 days'
      UNION ALL SELECT 'Last 30 days', NOW()-INTERVAL '30 days', NOW()-INTERVAL '60 days'
    ) SELECT label,start_at,previous_at,
      COUNT(v.id) FILTER(WHERE v.created_at>=start_at)::int AS views,
      COUNT(DISTINCT visitor) FILTER(WHERE v.created_at>=start_at)::int AS visitors,
      COUNT(v.id) FILTER(WHERE v.created_at<start_at)::int AS previous_views,
      COUNT(DISTINCT visitor) FILTER(WHERE v.created_at<start_at)::int AS previous_visitors
      FROM bounds LEFT JOIN filtered_page_views v ON v.created_at>=previous_at AND v.created_at<=NOW()
      GROUP BY label,start_at,previous_at ORDER BY start_at DESC`)).rows;
    const topArticles = (await pool.query(`SELECT path, COUNT(*)::int AS views, COUNT(DISTINCT visitor)::int AS visitors
      FROM filtered_page_views WHERE path LIKE '/blog/%' AND created_at>=NOW()-INTERVAL '30 days'
      GROUP BY path ORDER BY visitors DESC,views DESC,path LIMIT 10`)).rows;
    const dailyTrend = (await pool.query(`WITH days AS (
      SELECT generate_series((NOW() AT TIME ZONE 'America/Los_Angeles')::date-29,(NOW() AT TIME ZONE 'America/Los_Angeles')::date,INTERVAL '1 day')::date AS day
    ) SELECT day::text AS date,COUNT(v.id)::int AS views,COUNT(DISTINCT visitor)::int AS visitors
      FROM days LEFT JOIN filtered_page_views v ON (v.created_at AT TIME ZONE 'America/Los_Angeles')::date=day
      GROUP BY day ORDER BY day DESC`)).rows;
    const weeklyTrend = (await pool.query(`WITH weeks AS (
      SELECT generate_series(date_trunc('week',NOW() AT TIME ZONE 'America/Los_Angeles')-INTERVAL '7 weeks',date_trunc('week',NOW() AT TIME ZONE 'America/Los_Angeles'),INTERVAL '1 week')::date AS week
    ) SELECT week::text AS date,COUNT(v.id)::int AS views,COUNT(DISTINCT visitor)::int AS visitors
      FROM weeks LEFT JOIN filtered_page_views v ON (v.created_at AT TIME ZONE 'America/Los_Angeles')::date>=week
        AND (v.created_at AT TIME ZONE 'America/Los_Angeles')::date<week+7
      GROUP BY week ORDER BY week DESC`)).rows;
    return {...totals,topPages,dailyViews,topReferrers,trafficSources,startedAt,legacyTotal,periods,topArticles,dailyTrend,weeklyTrend};
  }
  async function daily(date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !Number.isFinite(Date.parse(date+'T00:00:00Z')) ||
        new Date(date+'T00:00:00Z').toISOString().slice(0,10)!==date) throw Object.assign(new Error('Choose a valid date.'), {status:400});
    const bounds = `created_at >= ($1::date::timestamp AT TIME ZONE 'America/Los_Angeles')
      AND created_at < (($1::date + 1)::timestamp AT TIME ZONE 'America/Los_Angeles')`;
    const rows = (await pool.query(`SELECT * FROM (
      SELECT token,visitor,path,created_at,source,medium,explicit,visible_seconds,false AS historical,'' AS referrer
      FROM analytics_journey_pages WHERE ${bounds}
      UNION ALL
      SELECT NULL AS token,visitor,path,created_at,traffic_source AS source,traffic_medium AS medium,false,NULL,true,referrer
      FROM filtered_page_views WHERE journey_token IS NULL AND ${bounds}
    ) visits ORDER BY created_at,token,visitor,path LIMIT 5001`,[date])).rows;
    const clicks = (await pool.query(`SELECT c.token,c.target,c.position FROM analytics_journey_clicks c
      JOIN analytics_journey_pages j ON j.token=c.token WHERE ${bounds}
      ORDER BY c.position LIMIT 10000`,[date])).rows;
    return buildDaily(date,rows,clicks);
  }
  // Aggregate only: no payment operations, customer identities, or production writes.
  async function conversionSummary() {
    const [orders,funnel,booking] = await Promise.all([
      pool.query(`WITH recent_orders AS (
 SELECT 'Ask One Question' AS service,stripe_session_id AS checkout_id,stripe_payment_status AS payment_state FROM astrology_reading_orders WHERE created_at>=NOW()-INTERVAL '30 days' AND stripe_session_id IS NOT NULL AND stripe_session_id<>''
 UNION ALL SELECT 'Forecast',stripe_session_id,stripe_payment_status FROM forecast_orders WHERE created_at>=NOW()-INTERVAL '30 days' AND stripe_session_id IS NOT NULL AND stripe_session_id<>''
 UNION ALL SELECT 'Gift reading',stripe_session_id,payment_status FROM reading_gifts WHERE created_at>=NOW()-INTERVAL '30 days' AND stripe_session_id IS NOT NULL AND stripe_session_id<>''
 UNION ALL SELECT 'Monthly reading',r.checkout_id,CASE WHEN r.paid_at IS NOT NULL AND r.payment_id IS NOT NULL AND r.amount>0 THEN 'paid' ELSE 'pending' END FROM luce_purchased_readings r JOIN luce_members m ON m.id=r.purchaser_id WHERE r.created_at>=NOW()-INTERVAL '30 days' AND COALESCE(m.is_test,false)=false AND r.checkout_id IS NOT NULL AND r.checkout_id<>''
 ), services AS (SELECT unnest(ARRAY['Ask One Question','Forecast','Gift reading','Monthly reading']) AS service)
 SELECT s.service,COUNT(DISTINCT o.checkout_id)::int AS checkout_records,COUNT(DISTINCT o.checkout_id) FILTER(WHERE o.payment_state='paid')::int AS paid_records
 FROM services s LEFT JOIN recent_orders o USING(service) GROUP BY s.service ORDER BY s.service`),
      pool.query(`SELECT COUNT(DISTINCT visitor) FILTER(WHERE path='/')::int AS home_browsers,COUNT(DISTINCT visitor) FILTER(WHERE path IN ('/personalized-monthly-reading','/reading','/forecast','/gift','/astrology-membership','/sessions','/readings'))::int AS service_browsers,COUNT(DISTINCT visitor) FILTER(WHERE EXISTS(SELECT 1 FROM analytics_journey_clicks c WHERE c.token=j.token AND c.target IN ('/personalized-monthly-reading','/reading','/forecast','/gift','/astrology-membership','/sessions','/readings')))::int AS service_click_browsers,COUNT(DISTINCT visitor) FILTER(WHERE lower(source) IN ('chatgpt','openai','chatgpt.com','chat.openai.com'))::int AS ai_tagged_browsers FROM analytics_journey_pages j WHERE created_at>=NOW()-INTERVAL '30 days'`),
      pool.query(`SELECT COUNT(DISTINCT stripe_session_id)::int AS paid_records FROM bookings WHERE created_at>=NOW()-INTERVAL '30 days' AND stripe_payment_status='paid' AND stripe_session_id IS NOT NULL AND stripe_session_id<>''`)
    ]);
    return {orders:orders.rows,journey:funnel.rows[0],booking:booking.rows[0]};
  }
  function register(app) {
    app.get('/reader-tracking.js',(req,res)=>res.type('js').send(fs.readFileSync(path.join(__dirname,'reader-tracking.js'),'utf8')));
    app.post('/api/track',record);
  }
  return {initialize,middleware,register,summary,daily,conversionSummary};
}
function buildDaily(date,rows,clicks) {
  const clickMap = new Map(), latest = new Map(), visitors = new Set(), sessions = [], pages = new Map(), sources = new Map(), ctas = new Map();
  for (const c of clicks) { const list=clickMap.get(c.token)||[];list.push({target:c.target,position:c.position});clickMap.set(c.token,list); }
  for (const r of rows.slice(0,5000)) {
    visitors.add(r.visitor);
    const time = new Date(r.created_at).getTime(), fallback = classifySource('/',r.referrer), source = r.source || fallback.source;
    let session = latest.get(r.visitor);
    if (!session || time-session.last > WINDOW_MS || (r.explicit && session.source!==source)) {
      session={number:sessions.length+1,source,medium:r.medium||fallback.medium,last:time,entries:[]};
      latest.set(r.visitor,session);sessions.push(session);
      sources.set(source,(sources.get(source)||0)+1);
    }
    session.last=time;
    const actions=clickMap.get(r.token)||[];
    session.entries.push({path:r.path,at:r.created_at,seconds:r.visible_seconds??null,historical:r.historical,actions});
    const page=pages.get(r.path)||{path:r.path,views:0,browsers:new Set()};page.views++;page.browsers.add(r.visitor);pages.set(r.path,page);
    for (const c of actions) { const key=JSON.stringify([r.path,c.target,c.position]);const item=ctas.get(key)||{article:r.path,target:c.target,position:c.position,clicks:0};item.clicks++;ctas.set(key,item); }
  }
  return {date,visitors:visitors.size,views:Math.min(rows.length,5000),limited:rows.length>5000,
    sessions:sessions.reverse().map(({last,...s})=>s),
    pages:[...pages.values()].map(({browsers,...p})=>({...p,visitors:browsers.size})).sort((a,b)=>b.views-a.views),
    sources:[...sources].map(([source,sessions])=>({source,sessions})).sort((a,b)=>b.sessions-a.sessions),
    ctas:[...ctas.values()].sort((a,b)=>b.clicks-a.clicks)};
}
module.exports = {createAnalytics,publicPath,excluded,markAdmin,buildDaily};
