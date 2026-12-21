const express = require('express');
const path = require('path');
const cors = require('cors');
const crypto = require('crypto');
const { Pool } = require('pg');
const nodemailer = require('nodemailer');

const stripeKey = process.env.STRIPE_SECRET_KEY;
if (!stripeKey) {
  console.warn('WARNING: STRIPE_SECRET_KEY not set. Payment features will not work.');
}
const stripe = stripeKey ? require('stripe')(stripeKey) : null;

const seo = require('./seo');
const app = express();
const PORT = process.env.PORT || 3000;

// SMTP transporter for newsletters
let smtpTransporter = null;
function setupSmtp(user, pass) {
  if (user && pass) {
    smtpTransporter = nodemailer.createTransport({ service: 'gmail', connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000, auth: { user, pass } });
    smtpTransporter.verify(err => {
      if (err) console.error('SMTP verification failed', { code: 'SMTP_VERIFY_FAILED' });
      else console.log('SMTP connection verified');
    });
  }
}

// PostgreSQL connection
if (!process.env.DATABASE_URL) {
  console.error('FATAL: DATABASE_URL environment variable is not set!');
  console.error('Set it in Render dashboard → Environment → Add DATABASE_URL');
}
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
  connectionTimeoutMillis: 15000,
  idleTimeoutMillis: 30000,
  max: 5
});

// Middleware
app.use(cors());
// Webhook raw body MUST come before express.json() — Stripe signature verification
// requires the original raw bytes, not a parsed object
app.use('/api/stripe/webhook', express.raw({ type: 'application/json' }));
app.use('/api/membership/stripe/webhook', express.raw({ type: 'application/json' }));
app.use('/api/admin/membership', express.json({ limit: '512kb' }));
app.use('/api/admin/customer-readings', express.json({ limit: '12mb' }));
app.use(express.json());
// NOTE: express.static moved after SEO routes to allow server-rendering blog links

// SEO headers precede every route, including gift redemption and static files.
app.use((req, res, next) => {
  if (/^\/(?:api(?:\/|$)|admin(?:\.|\/|$)|account(?:\/|$)|members?(?:\/|$)|login(?:\/|$)|unsubscribe(?:\.|\/|$)|(?:booking|reading|forecast)-(?:success|cancel)(?:\.|\/|$))/.test(req.path) ||
      (req.path.replace(/\.html$/, '') === '/gift' && (req.query.token || req.query.session_id))) {
    res.set('X-Robots-Tag', 'noindex, nofollow');
  }
  // These are source/draft artifacts, not published articles.
  if (/^\/(?:seo\.js|blog-draft-[^/]*|blog-post-[^/]*|images\/luce-one-question-card\.html)$/.test(req.path)) {
    return res.status(404).set('X-Robots-Tag', 'noindex').send('Not found');
  }
  const aliases = {'/index.html':'/', '/blog.html':'/blog', '/reading.html':'/reading', '/forecast.html':'/forecast', '/subscribe.html':'/subscribe', '/gift.html':'/gift'};
  if ((req.method === 'GET' || req.method === 'HEAD') && aliases[req.path]) {
    const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    return res.redirect(301, aliases[req.path] + query);
  }
  next();
});

const analytics = require('./analytics').createAnalytics({pool});
const {orderBy: blogOrderBy, createBlogOrder} = require('./blog-order');
const blogOrder = createBlogOrder(pool);
app.use(analytics.middleware);
analytics.register(app);

// Shared public navigation covers rendered articles, clean page routes, and HTML aliases.
require('./public-navigation').install(app, __dirname);

// ============================================================================
// DATABASE HELPER FUNCTIONS (PostgreSQL)
// ============================================================================

async function dbRun(sql, params = []) {
  await pool.query(sql, params);
}

async function dbGet(sql, params = []) {
  const result = await pool.query(sql, params);
  return result.rows[0] || null;
}

async function dbAll(sql, params = []) {
  const result = await pool.query(sql, params);
  return result.rows;
}

// ============================================================================
// CRYPTO HELPERS
// ============================================================================

function hashPassword(password) {
  return crypto.scryptSync(password, 'luce-salt', 64).toString('hex');
}

function verifyPassword(password, hash) {
  if (!password || !hash) return false;
  return crypto.scryptSync(password, 'luce-salt', 64).toString('hex') === hash;
}

function generateToken(userId) {
  const data = `${userId}:${Date.now()}`;
  return Buffer.from(data).toString('base64');
}

function verifyToken(token) {
  try {
    const data = Buffer.from(token, 'base64').toString('utf-8');
    const [userId] = data.split(':');
    return parseInt(userId);
  } catch {
    return null;
  }
}

const adminSessions = require('./admin-sessions').createAdminSessions({ dbGet, dbRun, verifyPassword });
adminSessions.register(app);

const gifts = require('./gifts')({app,pool,stripe,checkAdminPassword,getMailer:()=>smtpTransporter,domain:process.env.DOMAIN || 'https://lucehealing.com'});
const readingNotifications = require('./reading-notifications').createReadingNotifications({pool, getTransporter:()=>smtpTransporter, stripe});
const newsletterService = require('./newsletter').createNewsletterService({pool,getTransporter:()=>smtpTransporter});
newsletterService.register(app,checkAdminPassword);
const membershipService = require('./private-membership/service').createMembership({pool,getMailer:()=>smtpTransporter,stripeClient:stripe});
membershipService.register(app,checkAdminPassword);
const customerLibrary = require('./customer-library').createCustomerLibrary({ pool, session: membershipService.customerSession, getMailer: () => smtpTransporter, origin: process.env.DOMAIN || 'https://lucehealing.com' });
customerLibrary.register(app, checkAdminPassword);
async function purchaseAccountId(req) {
  const customer = await membershipService.customerSession(req);
  return customer?.verified_at && !customer.is_test ? customer.id : null;
}

// ============================================================================
// DATABASE INITIALIZATION
// ============================================================================

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      full_name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      phone TEXT NOT NULL,
      date_of_birth TEXT,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS bookings (
      id SERIAL PRIMARY KEY,
      client_name TEXT NOT NULL,
      email TEXT NOT NULL,
      phone TEXT NOT NULL,
      date_of_birth TEXT,
      session_type TEXT NOT NULL,
      duration INTEGER NOT NULL,
      date TEXT NOT NULL,
      time TEXT NOT NULL,
      session_format TEXT,
      is_pack INTEGER DEFAULT 0,
      status TEXT DEFAULT 'pending',
      stripe_session_id TEXT,
      stripe_payment_status TEXT,
      notes TEXT,
      original_booking_id INTEGER,
      cancelled INTEGER DEFAULT 0,
      cancelled_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS birth_time TEXT, ADD COLUMN IF NOT EXISTS birth_location TEXT, ADD COLUMN IF NOT EXISTS amount_paid INTEGER');
  await pool.query('ALTER TABLE bookings ALTER COLUMN date DROP NOT NULL, ALTER COLUMN time DROP NOT NULL');
  await gifts.initialize();

  await pool.query(`
    CREATE TABLE IF NOT EXISTS availability (
      id SERIAL PRIMARY KEY,
      day_of_week INTEGER NOT NULL UNIQUE,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      is_available INTEGER DEFAULT 1
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS blocked_times (
      id SERIAL PRIMARY KEY,
      date TEXT NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      reason TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS clients (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      phone TEXT NOT NULL,
      date_of_birth TEXT,
      notes TEXT,
      sessions_remaining INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS blog_posts (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      content TEXT NOT NULL,
      excerpt TEXT,
      published INTEGER DEFAULT 1,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS newsletter_subscribers (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT,
      subscribed_at TIMESTAMP DEFAULT NOW(),
      active INTEGER DEFAULT 1
    )
  `);

  await pool.query('ALTER TABLE newsletter_subscribers ADD COLUMN IF NOT EXISTS unsubscribe_token TEXT');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS reviews (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      rating INTEGER NOT NULL,
      review_text TEXT NOT NULL,
      session_type TEXT,
      approved INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS page_views (
      id SERIAL PRIMARY KEY,
      path TEXT NOT NULL,
      referrer TEXT,
      user_agent TEXT,
      ip TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS recurring_blocks (
      id SERIAL PRIMARY KEY,
      day_of_week INTEGER NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      reason TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_settings (
      id SERIAL PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      value TEXT NOT NULL
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS promo_codes (
      id SERIAL PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      discount_percent INTEGER NOT NULL CHECK (discount_percent BETWEEN 1 AND 100),
      description TEXT,
      max_uses INTEGER,
      times_used INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1,
      expires_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS contact_messages (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      phone TEXT,
      subject TEXT,
      message TEXT NOT NULL,
      read BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  // Newsletter sends and tracking tables
  await pool.query(`
    CREATE TABLE IF NOT EXISTS newsletter_sends (
      id SERIAL PRIMARY KEY,
      send_id TEXT NOT NULL UNIQUE,
      blog_post_id INTEGER,
      subject TEXT NOT NULL,
      sent_at TIMESTAMP DEFAULT NOW(),
      recipients_count INTEGER DEFAULT 0
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS newsletter_tracking (
      id SERIAL PRIMARY KEY,
      send_id TEXT NOT NULL,
      recipient_email TEXT NOT NULL,
      event_type TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS forecast_orders (
      id SERIAL PRIMARY KEY,
      client_name TEXT NOT NULL,
      email TEXT NOT NULL,
      birth_date TEXT NOT NULL,
      birth_time TEXT NOT NULL,
      birth_location TEXT NOT NULL,
      forecast_type TEXT NOT NULL,
      price INTEGER NOT NULL,
      stripe_session_id TEXT,
      stripe_payment_status TEXT DEFAULT 'pending',
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS astrology_reading_orders (
      id SERIAL PRIMARY KEY,
      client_name TEXT NOT NULL,
      email TEXT NOT NULL,
      birth_date TEXT NOT NULL,
      birth_time TEXT,
      birth_location TEXT NOT NULL,
      question TEXT NOT NULL,
      price INTEGER DEFAULT 3300,
      stripe_session_id TEXT,
      stripe_payment_status TEXT DEFAULT 'pending',
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  // Add promo_code column to bookings if it doesn't exist
  await pool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'bookings' AND column_name = 'promo_code'
      ) THEN
        ALTER TABLE bookings ADD COLUMN promo_code TEXT;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'newsletter_subscribers' AND column_name = 'source'
      ) THEN
        ALTER TABLE newsletter_subscribers ADD COLUMN source TEXT DEFAULT 'luce-healing';
      END IF;
    END $$;
  `);

  // Add view_count to blog_posts if missing
  await pool.query(`
    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'blog_posts' AND column_name = 'view_count'
      ) THEN
        ALTER TABLE blog_posts ADD COLUMN view_count INTEGER DEFAULT 0;
      END IF;
    END $$;
  `);

  // Add category to blog_posts if missing
  await pool.query(`
    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'blog_posts' AND column_name = 'category'
      ) THEN
        ALTER TABLE blog_posts ADD COLUMN category TEXT DEFAULT 'Astrology';
      END IF;
    END $$;
  `);

  // Forecast updates table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS forecast_updates (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      published BOOLEAN DEFAULT true,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  // Seed default availability if empty
  const availCount = await dbGet('SELECT COUNT(*) as count FROM availability');
  if (parseInt(availCount.count) === 0) {
    const defaults = [
      [0, '09:00', '18:00'], // Monday
      [1, '09:00', '18:00'], // Tuesday
      [2, '09:00', '18:00'], // Wednesday
      [3, '09:00', '18:00'], // Thursday
      [4, '09:00', '18:00'], // Friday
      [5, '10:00', '14:00'], // Saturday
    ];
    for (const [day, start, end] of defaults) {
      await dbRun('INSERT INTO availability (day_of_week, start_time, end_time, is_available) VALUES ($1, $2, $3, 1)', [day, start, end]);
    }
  }

  // Seed blog posts if empty
  const blogCount = await dbGet('SELECT COUNT(*) as count FROM blog_posts');
  if (parseInt(blogCount.count) === 0) {
    const posts = [
      {
        title: "You Are Your Own Healer",
        slug: "you-are-your-own-healer",
        excerpt: "Understanding that no one can heal you but yourself — and why that's empowering.",
        content: '<p>One of the most important truths I\'ve learned through decades of energy work is this: <strong>I don\'t heal you. You heal yourself.</strong></p><p>No one else can do it for you. Not me, not another healer, not a doctor, not anyone.</p><p>What I do is move energy. I clear what\'s blocking you. I give you tools. I hold space while you remember your own power. But the actual healing work? That happens inside you.</p><h3>Why This Matters</h3><p>When you understand this, everything shifts. You stop waiting for someone to fix you. You stop giving away your power to an external source. Instead, you step into the truth: <strong>you were never broken in the first place.</strong></p><p>You\'re simply stuck. Blocked. Full of energy that isn\'t flowing, emotions that aren\'t moving, old stories that are taking up space.</p><h3>My Role</h3><p>What I do is help you unstick. I work with the energy around you and within you. I show you where things are congested. I move the stagnant energy. I give you practices and tools to continue that work on your own.</p><p>But the transformation? That\'s all you.</p><p>Every shift you feel after our session — that clarity, that lightness, that sense of possibility — that\'s you doing your own healing work.</p><h3>This Is Empowering</h3><p>It might sound like I\'m saying "I can\'t help you," but it\'s actually the opposite. I\'m saying you\'re more powerful than you think. You don\'t need rescuing. You need remembering.</p><p>When you own your own healing, you own your own power. And that changes everything.</p>'
      },
      {
        title: "What to Expect in an Energy Healing Session",
        slug: "what-to-expect-in-energy-healing",
        excerpt: "Demystifying the process so you feel safe, grounded, and empowered.",
        content: '<p>If you\'ve never had an energy healing session before, it\'s natural to wonder what\'s going to happen.</p><h3>Before Your Session</h3><p>Come as you are. No special preparation needed. You might want to wear something comfortable and avoid heavy meals right before.</p><h3>The Beginning</h3><p>We start with a conversation. I want to know what brought you here. What are you hoping for? What\'s weighing on you?</p><h3>The Work</h3><p>Depending on whether you\'re in-person or distance, you\'ll either lie on a table or settle into a comfortable position. I\'ll guide you into a relaxed state.</p><p>What happens next varies. Some people feel warmth, tingling, movement of energy. Some feel deeply relaxed. Some see colors or images. All of this is normal and valuable.</p><h3>After the Session</h3><p>The real work often happens after we\'re done. Insights emerge. Emotions move. You might sleep deeply or feel unusually awake.</p>'
      },
      {
        title: "Why Your Space Holds Energy (And How to Clear It)",
        slug: "why-space-holds-energy",
        excerpt: "Understanding how environments absorb energy — and why clearing them matters.",
        content: '<p>Your home is alive with energy. Not metaphorically — literally.</p><p>Every space absorbs the energy of everyone who\'s been in it. The emotions. The conflicts. The grief. The joy. It all gets stored.</p><h3>How It Affects You</h3><p>When you live or work in a space full of stuck energy, you absorb it. It drains you. Makes it harder to sleep. Creates subtle anxiety or sadness you can\'t quite explain.</p><h3>How to Clear It</h3><ul><li><strong>Intentional cleansing:</strong> Open windows. Let sunlight and fresh air move through.</li><li><strong>Sound:</strong> Ring bells, play certain music, clap your hands in corners.</li><li><strong>Smoke or incense:</strong> Sage, palo santo, or other sacred plants.</li><li><strong>Salt:</strong> Place salt in corners or around doorways.</li></ul><p>Your space is an extension of you. When it\'s clear and light, you feel clear and light too.</p>'
      }
    ];
    for (const post of posts) {
      await dbRun('INSERT INTO blog_posts (title, slug, content, excerpt, published) VALUES ($1, $2, $3, $4, 1)', 
        [post.title, post.slug, post.content, post.excerpt]);
    }
  }

  // Seed admin password if not set
  const adminPw = await dbGet('SELECT value FROM admin_settings WHERE key = $1', ['admin_password']);
  if (!adminPw) {
    const initialPassword = process.env.ADMIN_INITIAL_PASSWORD;
    if (!initialPassword || initialPassword.length < 16) throw new Error('A strong ADMIN_INITIAL_PASSWORD is required when creating the first admin account');
    await dbRun('INSERT INTO admin_settings (key, value) VALUES ($1, $2)', ['admin_password', hashPassword(initialPassword)]);
  }
  await newsletterService.initialize();
  await blogOrder.initialize();
  await membershipService.initialize();
  await customerLibrary.initialize();
  await readingNotifications.initialize();
  await analytics.initialize();
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

function timeToMinutes(timeStr) {
  const match=String(timeStr).match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
  if(!match)return NaN;
  let hours=Number(match[1]);if(match[3])hours=hours%12+(match[3].toUpperCase()==='PM'?12:0);
  return hours*60+Number(match[2]);
}

function appointmentTime(date,time) {
  const utc=Date.parse(date+'T'+minutesToTime(timeToMinutes(time))+':00Z');
  const zone=new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',timeZoneName:'shortOffset'}).formatToParts(new Date(utc)).find(p=>p.type==='timeZoneName').value;
  const match=zone.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  const offset=match?(match[1]==='-'?-1:1)*(Number(match[2])*60+Number(match[3]||0)):0;
  return new Date(utc-offset*60000);
}

function minutesToTime(mins) {
  const hours = Math.floor(mins / 60);
  const minutes = mins % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

function to12HourFormat(timeStr) {
  const [hours, mins] = timeStr.split(':').map(Number);
  const ampm = hours >= 12 ? 'PM' : 'AM';
  const displayHours = hours % 12 === 0 ? 12 : hours % 12;
  return `${displayHours}:${String(mins).padStart(2, '0')} ${ampm}`;
}

function dateToJS(dateStr) {
  return new Date(dateStr + 'T00:00:00Z');
}

function getDayOfWeek(dateStr) {
  const date = dateToJS(dateStr);
  return (date.getUTCDay() + 6) % 7; // Mon=0, Tue=1, ..., Sun=6
}

function isDatePassed(dateStr) {
  const today = new Date();
  const date = dateToJS(dateStr);
  date.setUTCHours(0, 0, 0, 0);
  today.setHours(0, 0, 0, 0);
  return date < today;
}

async function getAvailableSlots(dateStr, duration) {
  if (isDatePassed(dateStr)) return [];

  const dayOfWeek = getDayOfWeek(dateStr);
  const dayAvail = await dbGet('SELECT * FROM availability WHERE day_of_week = $1', [dayOfWeek]);
  if (!dayAvail || !dayAvail.is_available) return [];

  const startMins = timeToMinutes(dayAvail.start_time);
  const endMins = timeToMinutes(dayAvail.end_time);

  const blocked = await dbAll('SELECT * FROM blocked_times WHERE date = $1', [dateStr]);
  const blockedRanges = blocked.map(b => ({ start: timeToMinutes(b.start_time), end: timeToMinutes(b.end_time) }));

  const recurringBlocks = await dbAll('SELECT * FROM recurring_blocks WHERE day_of_week = $1', [dayOfWeek]);
  const recurringRanges = recurringBlocks.map(b => ({ start: timeToMinutes(b.start_time), end: timeToMinutes(b.end_time) }));

  const allBlockedRanges = blockedRanges.concat(recurringRanges);

  const bookings = await dbAll('SELECT time, duration FROM bookings WHERE date = $1 AND status IN ($2,$3) AND cancelled = 0', [dateStr, 'completed', 'confirmed']);
  const bookedRanges = bookings.map(b => {
    const bookStart = timeToMinutes(b.time);
    // 30-min buffer before AND after each session (for energy/space clearing)
    return { start: bookStart - 30, end: bookStart + b.duration + 30 };
  });

  const slots = [];
  // Step in 30-min increments for more flexible booking options
  for (let slotStart = startMins; slotStart + duration <= endMins; slotStart += 30) {
    const slotEnd = slotStart + duration;
    const isBlocked = allBlockedRanges.some(r => slotStart < r.end && slotEnd > r.start);
    const isBooked = bookedRanges.some(r => slotStart < r.end && slotEnd > r.start);
    if (!isBlocked && !isBooked) slots.push(minutesToTime(slotStart));
  }
  return slots;
}

function getPricingInfo() {
  return {
    15: { single: 4500, pack: 12500, inPersonSingle: 5500, inPersonPack: 15000 },
    30: { single: 6000, pack: 15000, inPersonSingle: 7500, inPersonPack: 18000 },
    45: { single: 7500, pack: 17500, inPersonSingle: 9000, inPersonPack: 21000 },
    60: { single: 10000, pack: 25000, inPersonSingle: 12000, inPersonPack: 30000 },
    90: { single: 14500, pack: 37500, inPersonSingle: 17500, inPersonPack: 45000 },
    120: { single: 20000, pack: 52500, inPersonSingle: 24000, inPersonPack: 63000 },
    // Astrology Chart Readings
    'chart-written': { single: 7500 },
    'chart-30min': { single: 12500 },
    'chart-60min': { single: 17500 }
  };
}

// ============================================================================
// AVAILABILITY ENDPOINTS
// ============================================================================

app.get('/api/availability', async (req, res) => {
  try {
    const { date, duration } = req.query;
    if (!date || !duration) return res.status(400).json({ error: 'date and duration required' });
    const slots = await getAvailableSlots(date, parseInt(duration));
    const formattedSlots = slots.map(slot => to12HourFormat(slot));
    res.json({ date, duration: parseInt(duration), slots: formattedSlots });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/availability/week', async (req, res) => {
  try {
    const { start } = req.query;
    if (!start) return res.status(400).json({ error: 'start date required' });
    const startDate = dateToJS(start);
    const weekData = {};
    for (let i = 0; i < 7; i++) {
      const date = new Date(startDate);
      date.setUTCDate(date.getUTCDate() + i);
      const dateStr = date.toISOString().split('T')[0];
      const dayOfWeek = getDayOfWeek(dateStr);
      const dayAvail = await dbGet('SELECT * FROM availability WHERE day_of_week = $1', [dayOfWeek]);
      weekData[dateStr] = dayAvail ? { available: dayAvail.is_available, start: dayAvail.start_time, end: dayAvail.end_time } : { available: false };
    }
    res.json({ start, week: weekData });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================================================
// AUTH ENDPOINTS
// ============================================================================

app.post('/api/auth/register', async (req, res) => {
  try {
    const { full_name, email, phone, date_of_birth, password } = req.body;
    if (!full_name || !email || !phone || !password) return res.status(400).json({ error: 'Missing required fields' });
    const existing = await dbGet('SELECT id FROM users WHERE email = $1', [email]);
    if (existing) return res.status(400).json({ error: 'Email already registered' });
    const passwordHash = hashPassword(password);
    await dbRun('INSERT INTO users (full_name, email, phone, date_of_birth, password_hash) VALUES ($1, $2, $3, $4, $5)', [full_name, email, phone, date_of_birth || null, passwordHash]);
    const user = await dbGet('SELECT id, full_name, email, phone, date_of_birth FROM users WHERE email = $1', [email]);
    const token = generateToken(user.id);
    res.json({ success: true, token, user });
  } catch (error) {
    console.error('Registration error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
    const user = await dbGet('SELECT * FROM users WHERE email = $1', [email]);
    if (!user || !verifyPassword(password, user.password_hash)) return res.status(401).json({ error: 'Invalid email or password' });
    const token = generateToken(user.id);
    res.json({ success: true, token, user: { id: user.id, full_name: user.full_name, email: user.email, phone: user.phone, date_of_birth: user.date_of_birth } });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/auth/me', async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'No token provided' });
    const userId = verifyToken(token);
    if (!userId) return res.status(401).json({ error: 'Invalid token' });
    const user = await dbGet('SELECT id, full_name, email, phone, date_of_birth FROM users WHERE id = $1', [userId]);
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(user);
  } catch (error) {
    console.error('Auth error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================================
// BOOKING CHECKOUT ENDPOINT
// ============================================================================

app.post('/api/booking/checkout', async (req, res) => {
  try {
    if (!stripe) return res.status(500).json({ error: 'Payment system not configured' });
    const { name, email, phone, date_of_birth, session_type, date, time, duration, is_pack, session_format, promo_code, birth_time, birth_location, notes } = req.body;
    const purchaserId = await purchaseAccountId(req);
    if (!name || !email || !phone || !session_type || !session_format) return res.status(400).json({ error: 'Missing required fields' });

    // Skip availability check for chart readings (they don't need a specific time slot)
    const isChartReading = session_type && session_type.startsWith('chart-');
    if (!isChartReading) {
      if (!duration || !date || !time) return res.status(400).json({ error: 'Missing required fields' });
      const slots = await getAvailableSlots(date, parseInt(duration));
      const slotsFormatted = slots.map(slot => to12HourFormat(slot));
      if (!slotsFormatted.includes(time)) return res.status(400).json({ error: 'Selected time slot is no longer available' });
    }

    if (isChartReading && (!date_of_birth || !birth_time || !birth_location)) return res.status(400).json({error:'Please supply your birth date, time and place.'});
    const pricing = getPricingInfo();
    const durationInt = parseInt(duration) || 0;
    if (!isChartReading && !pricing[durationInt]) return res.status(400).json({error:'Invalid session duration'});
    const isInPerson = session_format === 'in-person';
    let priceAmount;
    let packLabel = is_pack ? ' (3-Pack)' : '';

    // Check if this is an astrology chart reading
    if (session_type && session_type.startsWith('chart-')) {
      const chartPricing = pricing[session_type];
      if (!chartPricing) return res.status(400).json({ error: 'Invalid chart reading type' });
      priceAmount = chartPricing.single;
      packLabel = '';
    } else {
      if (isInPerson) {
        priceAmount = is_pack ? pricing[durationInt].inPersonPack : pricing[durationInt].inPersonSingle;
      } else {
        priceAmount = is_pack ? pricing[durationInt].pack : pricing[durationInt].single;
      }
    }

    // Apply promo code discount if provided
    let validPromoCode = null;
    let discountPercent = 0;
    if (promo_code) {
      const promo = await dbGet('SELECT * FROM promo_codes WHERE code = $1', [promo_code.toUpperCase().trim()]);
      if (promo && promo.active) {
        const notExpired = !promo.expires_at || new Date(promo.expires_at) >= new Date();
        const notMaxed = promo.max_uses === null || promo.times_used < promo.max_uses;
        if (notExpired && notMaxed) {
          discountPercent = promo.discount_percent;
          validPromoCode = promo.code;
          priceAmount = Math.round(priceAmount * (1 - discountPercent / 100));
        }
      }
    }

    const discountLabel = validPromoCode ? ` (${discountPercent}% off with ${validPromoCode})` : '';

    // Build product name
    let productName;
    const chartNames = {
      'chart-written': 'Written Birth Chart Report',
      'chart-30min': 'Birth Chart + 30-Min Personal Reading',
      'chart-60min': 'Birth Chart + 60-Min Deep Dive Reading'
    };
    if (session_type && session_type.startsWith('chart-')) {
      productName = `${chartNames[session_type] || 'Astrology Chart Reading'}${discountLabel}`;
    } else {
      const formatLabel = isInPerson ? ' (In-Person)' : ' (Distance)';
      productName = `${durationInt}-Minute Energy Healing Session${packLabel}${formatLabel}${discountLabel}`;
    }

    const taxEnabled=process.env.STRIPE_AUTOMATIC_TAX_ENABLED==='true'&&Date.now()>=Date.parse('2027-01-01T08:00:00Z');
    const taxCode=process.env[isChartReading ? 'STRIPE_CHART_TAX_CODE' : 'STRIPE_HEALING_TAX_CODE'];
    if(taxEnabled&&!/^txcd_\d+$/.test(taxCode||''))return res.status(503).json({error:'Tax configuration requires review.'});
    const session = await stripe.checkout.sessions.create({
      billing_address_collection: 'required',
      ...(taxEnabled?{automatic_tax:{enabled:true}}:{}),
      payment_method_types: ['card'],
      mode: 'payment',
      line_items: [{
        price_data: {
          currency: 'usd',
          ...(taxEnabled?{tax_behavior:'exclusive'}:{}),
          product_data: { ...(taxEnabled?{tax_code:taxCode}:{}), name: productName, description: isChartReading ? 'Written reading delivered by email. Included consultations are arranged separately.' : `Date: ${date}, Time: ${time} PT, Format: ${session_format}` },
          unit_amount: priceAmount
        },
        quantity: 1
      }],
      customer_email: email,
      metadata: { luce_customer_id: purchaserId ? String(purchaserId) : '', client_name: name, email, phone, date_of_birth: date_of_birth || '', birth_time: String(birth_time || '').slice(0,100), birth_location: String(birth_location || '').slice(0,500), notes: String(notes || '').slice(0,500), session_type, date: isChartReading ? '' : date, time: isChartReading ? '' : time, duration: durationInt, is_pack: is_pack ? 'true' : 'false', session_format, promo_code: validPromoCode || '' },
      success_url: `${process.env.DOMAIN || 'http://localhost:3000'}/booking-success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${process.env.DOMAIN || 'http://localhost:3000'}/booking-cancel.html`
    });

    // Increment promo usage if valid code was applied
    if (validPromoCode) {
      await dbRun('UPDATE promo_codes SET times_used = times_used + 1 WHERE code = $1', [validPromoCode]);
    }

    res.json({ sessionId: session.id, url: session.url });
  } catch (error) {
    console.error('Checkout error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================================
// STRIPE WEBHOOK ENDPOINT
// ============================================================================

app.post('/api/stripe/webhook', async (req, res) => {
  const sig = req.headers['stripe-signature'];
  const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!stripe || !endpointSecret) return res.status(503).json({error:'Webhook not configured'});
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, endpointSecret);
  } catch (error) {
    console.error('Webhook signature verification failed');
    return res.status(400).json({ error: 'Invalid webhook signature' });
  }

  try {
  if (await membershipService.handleLiveEvent(event)) return res.json({received:true});
  if (['checkout.session.completed','checkout.session.async_payment_succeeded','checkout.session.expired','checkout.session.async_payment_failed'].includes(event.type) && event.data.object.metadata?.type === 'astrology_reading') {
    await readingNotifications.handleSession(event.data.object);
    return res.json({received:true});
  }
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const m = session.metadata || {};
    if (session.payment_status !== 'paid') return res.json({received:true});
    if (await gifts.handleWebhook(session)) return res.json({received:true});

    // One-question reading events are handled by the durable outbox above.
    if (m.type === 'forecast') {
      await dbRun(
        "UPDATE forecast_orders SET stripe_payment_status = 'paid' WHERE stripe_session_id = $1",
        [session.id]
      );
      console.log(`Forecast order paid: ${m.forecast_type} for ${m.client_name}`);
    } else {
      // Handle booking payments (existing logic)
      if (await dbGet('SELECT id FROM bookings WHERE stripe_session_id=$1',[session.id])) return res.json({received:true});
      const customerEmail=session.customer_email || m.email;
      if(!customerEmail) throw new Error('Paid session has no customer email');
      let client = await dbGet('SELECT * FROM clients WHERE email = $1', [customerEmail]);
    if (!client) {
      await dbRun('INSERT INTO clients (name, email, phone, date_of_birth, sessions_remaining) VALUES ($1, $2, $3, $4, $5)', [m.client_name, customerEmail, m.phone, m.date_of_birth || null, m.is_pack === 'true' ? 3 : 0]);
    } else if (m.is_pack === 'true') {
      await dbRun('UPDATE clients SET sessions_remaining = sessions_remaining + 3 WHERE id = $1', [client.id]);
    }
    await dbRun('INSERT INTO bookings (client_name, email, phone, date_of_birth, session_type, duration, date, time, session_format, is_pack, status, stripe_session_id, stripe_payment_status, promo_code, birth_time, birth_location, notes, amount_paid, luce_customer_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)',
      [m.client_name, customerEmail, m.phone, m.date_of_birth || null, m.session_type, m.duration, m.date || null, m.time || null, m.session_format || 'in-person', m.is_pack === 'true' ? 1 : 0, m.session_type.startsWith('chart-') ? 'awaiting-reading' : 'confirmed', session.id, 'paid', m.promo_code || null, m.birth_time || null, m.birth_location || null, m.notes || null, session.amount_total, m.luce_customer_id || null]);
    console.log(`Booking created for ${m.client_name} on ${m.date} at ${m.time}`);
    }
  }
  res.json({ received: true });
  } catch(error) { console.error('Payment recording failed', {code:'PAYMENT_RECORDING_ERROR'});res.status(500).json({error:'Payment recording failed; webhook will retry.'}); }
});

// ============================================================================
// ADMIN ENDPOINTS (PASSWORD PROTECTED)
// ============================================================================

async function checkAdminPassword(req, res, next) {
  try {
    const password = req.query.password || req.body.password;
    const record = await dbGet('SELECT value FROM admin_settings WHERE key = $1', ['admin_password']);
    if (!record) return res.status(500).json({ error: 'Admin password not initialized' });
    if (!(await adminSessions.valid(req, record.value)) && !verifyPassword(password, record.value)) return res.status(401).json({ error: 'Unauthorized' });
    require('./analytics').markAdmin(req, res);
    next();
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
}

app.get('/api/admin/calendar', checkAdminPassword, async (req, res) => {
  try {
    const { week_start } = req.query;
    if (!week_start) return res.status(400).json({ error: 'week_start required (YYYY-MM-DD)' });
    const startDate = dateToJS(week_start);
    const endDate = new Date(startDate);
    endDate.setUTCDate(endDate.getUTCDate() + 6);
    const endStr = endDate.toISOString().split('T')[0];

    const availability = await dbAll('SELECT * FROM availability ORDER BY day_of_week');
    const bookings = await dbAll('SELECT * FROM bookings WHERE date >= $1 AND date <= $2 AND cancelled = 0 ORDER BY date, time', [week_start, endStr]);
    const blocked_times = await dbAll('SELECT * FROM blocked_times WHERE date >= $1 AND date <= $2 ORDER BY date, start_time', [week_start, endStr]);
    const recurring_blocks = await dbAll('SELECT * FROM recurring_blocks ORDER BY day_of_week, start_time');
    res.json({ availability, bookings, blocked_times, recurring_blocks });
  } catch (error) {
    console.error('Calendar endpoint error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/admin/bookings', checkAdminPassword, async (req, res) => {
  try {
    const { date } = req.query;
    let query = 'SELECT * FROM bookings';
    let params = [];
    if (date) { query += ' WHERE date = $1'; params.push(date); }
    query += ' ORDER BY date ASC, time ASC';
    const bookings = await dbAll(query, params);
    res.json(bookings);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/admin/clients', checkAdminPassword, async (req, res) => {
  try {
    const clients = await dbAll(`
      SELECT c.*, COUNT(DISTINCT b.id) as total_bookings,
        COUNT(DISTINCT CASE WHEN b.status = 'completed' THEN b.id END) as completed_bookings,
        SUM(CASE WHEN b.status = 'completed' AND b.is_pack = 0 THEN 1 ELSE 0 END) as single_sessions_used,
        COUNT(DISTINCT CASE WHEN b.status = 'pending' THEN b.id END) as pending_bookings
      FROM clients c LEFT JOIN bookings b ON c.email = b.email
      GROUP BY c.id, c.name, c.email, c.phone, c.date_of_birth, c.notes, c.sessions_remaining, c.created_at
      ORDER BY c.created_at DESC
    `);
    res.json(clients);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/admin/cpa-report', checkAdminPassword, async (req,res)=>{
  res.set('Cache-Control','no-store');
  try {
    const start=Date.parse(String(req.query.start||''));
    const end=Date.parse(String(req.query.end||''));
    const {chargeReport}=require('./lib/cpa-report');
    const period={start:start/1000,end:end/1000};
    const key=process.env.MEMBERSHIP_STRIPE_LIVE_KEY;
    if(!key?.startsWith('sk_live_')||!stripeKey?.startsWith('sk_live_'))throw Error('Live account configuration incomplete');
    const memberStripe=require('stripe')(key);
    const primaryAccount=await stripe.accounts.retrieve();
    const memberAccount=await memberStripe.accounts.retrieve();
    const rows=(await chargeReport(stripe,period)).map(r=>({...r,account:'primary'}));
    if(primaryAccount.id!==memberAccount.id)rows.push(...(await chargeReport(memberStripe,period)).map(r=>({...r,account:'membership'})));
    res.json({scope:'primary and membership Stripe accounts',amountUnit:'minor currency units',rows});
  } catch(e){res.status(400).json({error:'Report unavailable or invalid reporting period'});}
});
app.get('/api/admin/dashboard', checkAdminPassword, async (req, res) => {
  try {
    const stats = {};
    const revenue = await dbGet(`SELECT
      COALESCE((SELECT SUM(amount_paid) FROM bookings WHERE stripe_payment_status='paid'),0) +
      COALESCE((SELECT SUM(COALESCE(amount_paid,price)) FROM astrology_reading_orders WHERE stripe_payment_status='paid'),0) +
      COALESCE((SELECT SUM(price) FROM forecast_orders WHERE stripe_payment_status='paid'),0) +
      COALESCE((SELECT SUM(price) FROM reading_gifts WHERE payment_status='paid'),0) AS total`);
    stats.total_revenue = (Number(revenue.total)||0)/100;
    const today = new Date().toISOString().split('T')[0];
    const upcoming = await dbGet('SELECT COUNT(*) as count FROM bookings WHERE date >= $1 AND status = $2 AND cancelled=0', [today, 'confirmed']);
    stats.upcoming_bookings = parseInt(upcoming.count);
    const totalClients = await dbGet('SELECT COUNT(*) as count FROM clients');
    stats.total_clients = parseInt(totalClients.count);
    const completedBookings = await dbGet('SELECT COUNT(*) as count FROM bookings WHERE status = $1', ['completed']);
    stats.completed_bookings = parseInt(completedBookings.count);
    res.json(stats);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/admin/availability', checkAdminPassword, async (req, res) => {
  try {
    const { availability } = req.body;
    await dbRun('DELETE FROM availability');
    for (const slot of availability) {
      await dbRun('INSERT INTO availability (day_of_week, start_time, end_time, is_available) VALUES ($1, $2, $3, $4)', [slot.day_of_week, slot.start_time, slot.end_time, slot.is_available ? 1 : 0]);
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/admin/availability', checkAdminPassword, async (req, res) => {
  try {
    const availability = await dbAll('SELECT * FROM availability ORDER BY day_of_week');
    res.json(availability);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================================================
// RECURRING BLOCKS ENDPOINTS
// ============================================================================

app.get('/api/admin/recurring-blocks', checkAdminPassword, async (req, res) => {
  try {
    const blocks = await dbAll('SELECT * FROM recurring_blocks ORDER BY day_of_week, start_time');
    res.json(blocks);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/recurring-blocks', checkAdminPassword, async (req, res) => {
  try {
    const { day_of_week, start_time, end_time, reason } = req.body;
    if (day_of_week === undefined || day_of_week === null || !start_time || !end_time) return res.status(400).json({ error: 'day_of_week, start_time, and end_time required' });
    if (day_of_week < 0 || day_of_week > 6) return res.status(400).json({ error: 'day_of_week must be 0-6' });
    await dbRun('INSERT INTO recurring_blocks (day_of_week, start_time, end_time, reason) VALUES ($1, $2, $3, $4)', [day_of_week, start_time, end_time, reason || '']);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/admin/recurring-blocks/:id', checkAdminPassword, async (req, res) => {
  try {
    await dbRun('DELETE FROM recurring_blocks WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/admin/blocks', checkAdminPassword, async (req, res) => {
  try {
    const blocks = await dbAll('SELECT * FROM blocked_times ORDER BY date, start_time');
    res.json(blocks);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/block', checkAdminPassword, async (req, res) => {
  try {
    const { date, start_time, end_time, reason } = req.body;
    if (!date || !start_time || !end_time) return res.status(400).json({ error: 'date, start_time, and end_time required' });
    await dbRun('INSERT INTO blocked_times (date, start_time, end_time, reason) VALUES ($1, $2, $3, $4)', [date, start_time, end_time, reason || '']);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/admin/block/:id', checkAdminPassword, async (req, res) => {
  try {
    await dbRun('DELETE FROM blocked_times WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================================================
// BLOG ENDPOINTS
// ============================================================================

app.get('/api/blog', async (req, res) => {
  try {
    const posts = await dbAll(`SELECT id, title, slug, excerpt, created_at FROM blog_posts WHERE published = 1 ORDER BY ${blogOrderBy()}`);
    res.json(posts);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/api/blog/latest', async (req, res) => {
  try {
    const posts = await dbAll(`SELECT id, title, slug, excerpt, created_at FROM blog_posts WHERE published = 1 ORDER BY ${blogOrderBy()} LIMIT 1`);
    res.json(posts);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/api/blog/:slug', async (req, res) => {
  try {
    const post = await dbGet('SELECT * FROM blog_posts WHERE slug = $1 AND published = 1', [req.params.slug]);
    if (!post) return res.status(404).json({ error: 'Post not found' });
    res.json(post);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/api/admin/blog', checkAdminPassword, async (req, res) => {
  try {
    const post = await newsletterService.saveBlog(req.body);
    res.json(post);
  } catch (error) { res.status(error.status || 500).json({ error: error.message }); }
});

// ============================================================================
// FORECAST UPDATES API
// ============================================================================

// Public: get latest forecast update
app.get('/api/forecast-updates/latest', async (req, res) => {
  try {
    const update = await dbGet('SELECT * FROM forecast_updates WHERE published = true ORDER BY created_at DESC LIMIT 1');
    res.json(update || null);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Public: get all forecast updates
app.get('/api/forecast-updates', async (req, res) => {
  try {
    const updates = await dbAll('SELECT * FROM forecast_updates WHERE published = true ORDER BY created_at DESC LIMIT 10');
    res.json(updates);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Admin: create forecast update
app.post('/api/admin/forecast-updates', checkAdminPassword, async (req, res) => {
  try {
    const { title, content } = req.body;
    if (!title || !content) return res.status(400).json({ error: 'Title and content are required' });
    await dbRun('INSERT INTO forecast_updates (title, content) VALUES ($1, $2)', [title, content]);
    const update = await dbGet('SELECT * FROM forecast_updates ORDER BY created_at DESC LIMIT 1');
    res.json(update);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Admin: delete forecast update
app.delete('/api/admin/forecast-updates/:id', checkAdminPassword, async (req, res) => {
  try {
    await dbRun('DELETE FROM forecast_updates WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.put('/api/admin/blog-order', checkAdminPassword, async (req, res) => {
  try { res.json(await blogOrder.save(req.body.ids, req.body.previous)); }
  catch (e) { res.status(e.status || 500).json({error:e.status ? e.message : 'Unable to save blog order. Please retry.'}); }
});

app.put('/api/admin/blog/:id', checkAdminPassword, async (req, res) => {
  try {
    const post = await newsletterService.saveBlog(req.body, req.params.id);
    res.json(post);
  } catch (error) { res.status(error.status || 500).json({ error: error.message }); }
});

app.delete('/api/admin/blog/:id', checkAdminPassword, async (req, res) => {
  try {
    await newsletterService.deleteBlog(req.params.id);
    res.json({ success: true });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/api/admin/blog', checkAdminPassword, async (req, res) => {
  try {
    const posts = await dbAll(`SELECT b.*, (SELECT COUNT(*)::int FROM filtered_page_views f WHERE f.path = '/blog/' || b.slug) AS filtered_reader_views FROM blog_posts b ORDER BY b.published DESC, ${blogOrderBy('b')}`);
    res.json(posts);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ============================================================================
// CONTACT FORM ENDPOINTS
// ============================================================================

app.post('/api/contact', async (req, res) => {
  try {
    const { name, email, subject, message, website } = req.body;
    // Honeypot: if 'website' field is filled, it's a bot (field is hidden from humans)
    if (website) return res.json({ success: true, message: 'Thank you for reaching out!' });
    if (!name || !email || !message) return res.status(400).json({ error: 'Name, email, and message are required' });
    // Spam detection: reject if name/email/message look like random strings
    const looksRandom = (str) => /^[a-zA-Z]{15,}$/.test(str.replace(/[^a-zA-Z]/g, '')) && !/[aeiou]{2,}/i.test(str);
    if (looksRandom(name) || looksRandom(message)) return res.json({ success: true, message: 'Thank you for reaching out!' });
    // Rate limit: max 3 messages per email per day
    const today = new Date().toISOString().split('T')[0];
    const recentCount = await dbGet("SELECT COUNT(*) as c FROM contact_messages WHERE email = $1 AND created_at::date = $2::date", [email, today]);
    if (recentCount && recentCount.c >= 3) return res.json({ success: true, message: 'Thank you for reaching out!' });
    await dbRun('INSERT INTO contact_messages (name, email, phone, subject, message) VALUES ($1, $2, $3, $4, $5)',
      [name, email, null, subject || null, message]);
    // Send email notification to Christina
    try {
      if (smtpTransporter) {
        await smtpTransporter.sendMail({
          from: '"Luce Healing" <lucehealing13@gmail.com>',
          to: 'lucehealing13@gmail.com',
          subject: `New contact: ${name} - ${subject || 'No subject'}`,
          html: `<p><strong>From:</strong> ${name} (${email})</p><p><strong>Subject:</strong> ${subject || 'None'}</p><p><strong>Message:</strong></p><p>${message}</p>`
        });
      }
    } catch(emailErr) { console.error('[CONTACT EMAIL ERROR]', emailErr.message); }
    res.json({ success: true, message: 'Thank you for reaching out! Christina will get back to you soon.' });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/api/admin/contact-messages', checkAdminPassword, async (req, res) => {
  try {
    const messages = await dbAll('SELECT * FROM contact_messages ORDER BY created_at DESC');
    res.json(messages);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.patch('/api/admin/contact-messages/:id/read', checkAdminPassword, async (req, res) => {
  try {
    await dbRun('UPDATE contact_messages SET read = TRUE WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.delete('/api/admin/contact-messages/:id', checkAdminPassword, async (req, res) => {
  try {
    await dbRun('DELETE FROM contact_messages WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// NEWSLETTER ENDPOINTS
// ============================================================================

// ---- Newsletter Email Settings ----
app.get('/api/admin/email-settings', checkAdminPassword, async (req, res) => {
  try {
    const user = await dbGet("SELECT value FROM admin_settings WHERE key = 'smtp_user'");
    res.json({ configured: !!(user && user.value), email: user ? user.value : null });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/email-settings', checkAdminPassword, async (req, res) => {
  try {
    const { smtp_user, smtp_pass } = req.body;
    if (!smtp_user || !smtp_pass) return res.status(400).json({ error: 'Email and app password required' });
    await dbRun("INSERT INTO admin_settings (key, value) VALUES ('smtp_user', $1) ON CONFLICT (key) DO UPDATE SET value = $1", [smtp_user]);
    await dbRun("INSERT INTO admin_settings (key, value) VALUES ('smtp_pass', $1) ON CONFLICT (key) DO UPDATE SET value = $1", [smtp_pass]);
    setupSmtp(smtp_user, smtp_pass);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/email-settings/test', checkAdminPassword, async (req, res) => {
  if (!smtpTransporter) return res.json({ success: false, error: 'No email configured' });
  try {
    await smtpTransporter.verify();
    res.json({ success: true, message: 'Email connection working!' });
  } catch(e) { res.json({ success: false, error: e.message }); }
});

// ---- Newsletter Send ----
// Campaign sending is registered by newsletterService; legacy broadcasts are disabled.

// Newsletter send history
app.get('/api/admin/newsletter/history', checkAdminPassword, async (req, res) => {
  try {
    const sends = await dbAll('SELECT ns.*, bp.title, bp.slug FROM newsletter_sends ns LEFT JOIN blog_posts bp ON ns.blog_post_id = bp.id WHERE NOT EXISTS (SELECT 1 FROM newsletter_campaigns c WHERE c.send_id=ns.send_id AND c.test_only=true) ORDER BY ns.sent_at DESC LIMIT 20');
    res.json(sends);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Newsletter stats
app.get('/api/admin/newsletter/stats/:sendId', checkAdminPassword, async (req, res) => {
  try {
    const { sendId } = req.params;
    const send = await dbGet('SELECT * FROM newsletter_sends WHERE send_id = $1', [sendId]);
    if (!send) return res.status(404).json({ error: 'Not found' });
    const opens = await dbGet('SELECT COUNT(DISTINCT recipient_email) as count FROM newsletter_tracking WHERE send_id = $1 AND event_type = $2', [sendId, 'open']);
    const clicks = await dbGet('SELECT COUNT(DISTINCT recipient_email) as count FROM newsletter_tracking WHERE send_id = $1 AND event_type = $2', [sendId, 'click']);
    res.json({
      send,
      opens: parseInt(opens.count),
      clicks: parseInt(clicks.count),
      recipients: send.recipients_count,
      openRate: send.recipients_count > 0 ? Math.round((parseInt(opens.count) / send.recipients_count) * 100) : 0,
      clickRate: send.recipients_count > 0 ? Math.round((parseInt(clicks.count) / send.recipients_count) * 100) : 0
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Newsletter tracking: open pixel
app.get('/api/newsletter/open/:sendId/:email', async (req, res) => {
  try {
    const { sendId, email } = req.params;
    const decoded = Buffer.from(email, 'base64').toString();
    const existing = await dbGet('SELECT id FROM newsletter_tracking WHERE send_id = $1 AND recipient_email = $2 AND event_type = $3', [sendId, decoded, 'open']);
    if (!existing) await dbRun('INSERT INTO newsletter_tracking (send_id, recipient_email, event_type) VALUES ($1, $2, $3)', [sendId, decoded, 'open']);
  } catch(e) { /* silent */ }
  const pixel = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store' });
  res.send(pixel);
});

// Newsletter tracking: click
app.get('/api/newsletter/click/:sendId/:email', async (req, res) => {
  try {
    const { sendId, email } = req.params;
    const decoded = Buffer.from(email, 'base64').toString();
    const existing = await dbGet('SELECT id FROM newsletter_tracking WHERE send_id = $1 AND recipient_email = $2 AND event_type = $3', [sendId, decoded, 'click']);
    if (!existing) await dbRun('INSERT INTO newsletter_tracking (send_id, recipient_email, event_type) VALUES ($1, $2, $3)', [sendId, decoded, 'click']);
  } catch(e) { /* silent */ }
  res.redirect(302, req.query.url || 'https://lucehealing.com');
});

// ============================================================================
// REVIEWS/TESTIMONIALS ENDPOINTS
// ============================================================================

app.post('/api/reviews/submit', async (req, res) => {
  try {
    const { name, rating, review_text, session_type } = req.body;
    if (!name || !rating || !review_text) return res.status(400).json({ error: 'Missing required fields' });
    if (rating < 1 || rating > 5) return res.status(400).json({ error: 'Rating must be between 1 and 5' });
    await dbRun('INSERT INTO reviews (name, rating, review_text, session_type, approved) VALUES ($1, $2, $3, $4, 0)', [name, rating, review_text, session_type || '']);
    res.json({ success: true, message: 'Thank you for your review! It will appear on our site after approval.' });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/api/reviews', async (req, res) => {
  try {
    const reviews = await dbAll('SELECT * FROM reviews WHERE approved = 1 ORDER BY created_at DESC');
    res.json(reviews);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/api/admin/reviews', checkAdminPassword, async (req, res) => {
  try {
    const reviews = await dbAll('SELECT * FROM reviews ORDER BY created_at DESC');
    res.json(reviews);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.put('/api/admin/reviews/:id', checkAdminPassword, async (req, res) => {
  try {
    const { approved } = req.body;
    if (typeof approved !== 'number' || (approved !== 0 && approved !== 1)) return res.status(400).json({ error: 'approved must be 0 or 1' });
    await dbRun('UPDATE reviews SET approved = $1 WHERE id = $2', [approved, req.params.id]);
    const review = await dbGet('SELECT * FROM reviews WHERE id = $1', [req.params.id]);
    res.json(review);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.delete('/api/admin/reviews/:id', checkAdminPassword, async (req, res) => {
  try {
    await dbRun('DELETE FROM reviews WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ============================================================================
// TRAFFIC TRACKING
// ============================================================================

app.get('/api/admin/traffic', checkAdminPassword, async (req, res) => {
  try { res.set('Cache-Control','private, no-store'); res.json(req.query.date ? await analytics.daily(req.query.date) : await analytics.summary()); }
  catch (e) { res.status(e.status || 500).json({error:e.status===400?e.message:'Unable to load traffic.'}); }
});

// ============================================================================
// ADMIN PASSWORD MANAGEMENT
// ============================================================================

app.put('/api/admin/password', checkAdminPassword, async (req, res) => {
  try {
    const { new_password } = req.body;
    if (!new_password || new_password.length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters' });
    const newPasswordHash = hashPassword(new_password);
    await dbRun('UPDATE admin_settings SET value = $1 WHERE key = $2', [newPasswordHash, 'admin_password']);
    await adminSessions.revoke(req, res);
    res.json({ success: true, message: 'Password changed successfully' });
  } catch (error) {
    console.error('Password change error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================================
// PROMO CODE ENDPOINTS
// ============================================================================

// Public: validate a promo code
app.get('/api/promo/validate', async (req, res) => {
  try {
    const { code } = req.query;
    if (!code) return res.json({ valid: false, error: 'No code provided' });

    const promo = await dbGet('SELECT * FROM promo_codes WHERE code = $1', [code.toUpperCase().trim()]);
    if (!promo) return res.json({ valid: false, error: 'Invalid promo code' });
    if (!promo.active) return res.json({ valid: false, error: 'This promo code is no longer active' });
    if (promo.expires_at && new Date(promo.expires_at) < new Date()) return res.json({ valid: false, error: 'This promo code has expired' });
    if (promo.max_uses !== null && promo.times_used >= promo.max_uses) return res.json({ valid: false, error: 'This promo code has reached its usage limit' });

    res.json({ valid: true, discount_percent: promo.discount_percent, description: promo.description || '' });
  } catch (error) {
    console.error('Promo validate error:', error);
    res.status(500).json({ valid: false, error: 'Server error' });
  }
});

// Admin: create promo code
app.post('/api/admin/promos', checkAdminPassword, async (req, res) => {
  try {
    const { code, discount_percent, description, max_uses, expires_at } = req.body;
    if (!code || !discount_percent) return res.status(400).json({ error: 'Code and discount_percent required' });
    if (discount_percent < 1 || discount_percent > 100) return res.status(400).json({ error: 'Discount must be between 1 and 100' });

    const upperCode = code.toUpperCase().trim();
    const existing = await dbGet('SELECT id FROM promo_codes WHERE code = $1', [upperCode]);
    if (existing) return res.status(400).json({ error: 'A promo code with this name already exists' });

    await dbRun(
      'INSERT INTO promo_codes (code, discount_percent, description, max_uses, expires_at) VALUES ($1, $2, $3, $4, $5)',
      [upperCode, discount_percent, description || '', max_uses || null, expires_at || null]
    );
    const promo = await dbGet('SELECT * FROM promo_codes WHERE code = $1', [upperCode]);
    res.json(promo);
  } catch (error) {
    console.error('Create promo error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Admin: list all promo codes
app.get('/api/admin/promos', checkAdminPassword, async (req, res) => {
  try {
    const promos = await dbAll('SELECT * FROM promo_codes ORDER BY created_at DESC');
    res.json(promos);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Admin: update promo code
app.put('/api/admin/promos/:id', checkAdminPassword, async (req, res) => {
  try {
    const { code, discount_percent, description, max_uses, expires_at, active } = req.body;
    const promo = await dbGet('SELECT * FROM promo_codes WHERE id = $1', [req.params.id]);
    if (!promo) return res.status(404).json({ error: 'Promo code not found' });

    const updatedCode = code ? code.toUpperCase().trim() : promo.code;
    const updatedDiscount = discount_percent !== undefined ? discount_percent : promo.discount_percent;
    const updatedDesc = description !== undefined ? description : promo.description;
    const updatedMaxUses = max_uses !== undefined ? (max_uses || null) : promo.max_uses;
    const updatedExpires = expires_at !== undefined ? (expires_at || null) : promo.expires_at;
    const updatedActive = active !== undefined ? (active ? 1 : 0) : promo.active;

    await dbRun(
      'UPDATE promo_codes SET code = $1, discount_percent = $2, description = $3, max_uses = $4, expires_at = $5, active = $6 WHERE id = $7',
      [updatedCode, updatedDiscount, updatedDesc, updatedMaxUses, updatedExpires, updatedActive, req.params.id]
    );
    const updated = await dbGet('SELECT * FROM promo_codes WHERE id = $1', [req.params.id]);
    res.json(updated);
  } catch (error) {
    console.error('Update promo error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Admin: delete promo code
app.delete('/api/admin/promos/:id', checkAdminPassword, async (req, res) => {
  try {
    await dbRun('DELETE FROM promo_codes WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================================================
// CLIENT APPOINTMENT ENDPOINTS (AUTHENTICATED)
// ============================================================================

async function verifyAuthToken(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'No token provided' });
  const userId = verifyToken(token);
  if (!userId) return res.status(401).json({ error: 'Invalid token' });
  req.userId = userId;
  next();
}

app.get('/api/client/appointments', verifyAuthToken, async (req, res) => {
  try {
    const user = await dbGet('SELECT email FROM users WHERE id = $1', [req.userId]);
    if (!user) return res.status(404).json({ error: 'User not found' });
    const bookings = await dbAll('SELECT id, client_name, date, time, duration, session_format, status, cancelled, cancelled_at, original_booking_id FROM bookings WHERE email = $1 ORDER BY date DESC, time DESC', [user.email]);
    res.json(bookings);
  } catch (error) {
    console.error('Error fetching appointments:', error);
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/client/appointments/:id/reschedule', verifyAuthToken, async (req, res) => {
  try {
    const { new_date, new_time } = req.body;
    if (!new_date || !new_time) return res.status(400).json({ error: 'New date and time required' });
    const user = await dbGet('SELECT email FROM users WHERE id = $1', [req.userId]);
    if (!user) return res.status(404).json({ error: 'User not found' });
    const booking = await dbGet('SELECT * FROM bookings WHERE id = $1 AND email = $2', [req.params.id, user.email]);
    if (!booking) return res.status(404).json({ error: 'Booking not found' });

    if(!booking.date)return res.status(400).json({error:'This reading has no scheduled appointment. Contact Christina to arrange your consultation.'});
    const appointmentDate = appointmentTime(booking.date,booking.time);
    const now = new Date();
    if ((appointmentDate - now) / (1000 * 60 * 60) < 24) return res.status(400).json({ error: 'Cannot reschedule within 24 hours of appointment' });

    const slots = await getAvailableSlots(new_date, booking.duration);
    const slotsFormatted = slots.map(slot => to12HourFormat(slot));
    if (!slotsFormatted.includes(new_time)) return res.status(400).json({ error: 'Selected time slot is not available' });

    await dbRun('UPDATE bookings SET status = $1 WHERE id = $2', ['rescheduled', booking.id]);
    await dbRun('INSERT INTO bookings (client_name, email, phone, date_of_birth, session_type, duration, date, time, session_format, is_pack, status, stripe_session_id, stripe_payment_status, original_booking_id, luce_customer_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)',
      [booking.client_name, booking.email, booking.phone, booking.date_of_birth, booking.session_type, booking.duration, new_date, new_time, booking.session_format, booking.is_pack, 'confirmed', booking.stripe_session_id, booking.stripe_payment_status, booking.id, booking.luce_customer_id]);
    const newBooking = await dbGet('SELECT * FROM bookings WHERE email = $1 AND date = $2 AND time = $3', [user.email, new_date, new_time]);
    res.json({ success: true, booking: newBooking });
  } catch (error) {
    console.error('Error rescheduling:', error);
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/client/appointments/:id/cancel', verifyAuthToken, async (req, res) => {
  try {
    const user = await dbGet('SELECT email FROM users WHERE id = $1', [req.userId]);
    if (!user) return res.status(404).json({ error: 'User not found' });
    const booking = await dbGet('SELECT * FROM bookings WHERE id = $1 AND email = $2', [req.params.id, user.email]);
    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    if (booking.cancelled) return res.status(400).json({ error: 'Already cancelled' });

    if(!booking.date)return res.status(400).json({error:'This reading has no scheduled appointment. Contact Christina to arrange your consultation.'});
    const appointmentDate = appointmentTime(booking.date,booking.time);
    const now = new Date();
    if ((appointmentDate - now) / (1000 * 60 * 60) < 24) return res.status(400).json({ error: 'Cannot cancel within 24 hours' });

    await dbRun('UPDATE bookings SET cancelled = 1, cancelled_at = NOW() WHERE id = $1', [booking.id]);
    res.json({ success: true, message: 'Session cancelled. Sessions are non-refundable. You may rebook using your session credit.' });
  } catch (error) {
    console.error('Error cancelling:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================================
// SEO: SERVER-RENDERED BLOG LINKS FOR CRAWLABILITY
// ============================================================================

// Helper function to generate server-rendered blog list HTML
function renderBlogLinksHTML(posts, mode = 'full') {
  if (!posts || posts.length === 0) {
    return mode === 'homepage' 
      ? '<p style="grid-column: 1/-1; text-align: center; color: #999; padding: 40px;">No posts yet. Check back soon!</p>'
      : '<p style="text-align: center; color: #999;">No posts yet. Check back soon!</p>';
  }
  
  if (mode === 'homepage') {
    // Homepage: show 6 most recent posts in grid
    const recentPosts = posts.slice(0, 6);
    return recentPosts.map(post => {
      const date = post.created_at ? new Date(post.created_at).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }) : '';
      const title = (post.title || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const excerpt = (post.excerpt || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      return `
        <article class="blog-card">
          <h3><a href="${seo.postPath(post.slug)}" style="color: #333; text-decoration: none;">${title}</a></h3>
          <p class="blog-excerpt">${excerpt}</p>
          <div class="blog-meta">
            <small>${date}</small>
            <a href="${seo.postPath(post.slug)}" style="color: #D4A574; text-decoration: none; font-weight: 500;">Read More →</a>
          </div>
        </article>
      `;
    }).join('\n');
  }
  
  // Blog page: show all posts
  return posts.map(post => {
    const date = post.created_at ? new Date(post.created_at).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }) : '';
    const title = (post.title || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const excerpt = (post.excerpt || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return `
      <div class="blog-list-item">
        <h2><a href="${seo.postPath(post.slug)}" style="color: #333; text-decoration: none;">${title}</a></h2>
        <small style="color: #999;">${date}</small>
        <p>${excerpt}</p>
        <a href="${seo.postPath(post.slug)}" style="color: #D4A574; text-decoration: none; font-weight: 500;">Read Full Post →</a>
      </div>
    `;
  }).join('\n');
}

// Route for homepage with server-rendered blog links
app.get('/', async (req, res) => {
  try {
    const posts = await dbAll(`SELECT * FROM blog_posts WHERE published = 1 ORDER BY ${blogOrderBy()}`);
    const fs = require('fs');
    let html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    
    // Replace the "Loading posts..." placeholder with server-rendered links
    const blogHTML = renderBlogLinksHTML(posts.slice(0,1), 'homepage');
    html = html.replace(
      '<p style="grid-column: 1/-1; text-align: center; color: #999; padding: 40px;">Loading posts...</p>',
      blogHTML
    );
    
    res.send(html);
  } catch (e) {
    console.error('[HOMEPAGE SSR ERROR]', e.message);
    res.sendFile(path.join(__dirname, 'index.html'));
  }
});

// Route for /blog with server-rendered blog links
app.get('/blog', async (req, res) => {
  try {
    const posts = await dbAll(`SELECT * FROM blog_posts WHERE published = 1 ORDER BY ${blogOrderBy()}`);
    const fs = require('fs');
    let html = fs.readFileSync(path.join(__dirname, 'blog.html'), 'utf8');
    
    // Replace the "Loading posts..." placeholder with server-rendered links
    const blogHTML = renderBlogLinksHTML(posts, 'full');
    html = html.replace(
      '<p style="text-align: center; color: #999;">Loading posts...</p>',
      blogHTML
    );
    
    res.send(html);
  } catch (e) {
    console.error('[BLOG LIST SSR ERROR]', e.message);
    res.sendFile(path.join(__dirname, 'blog.html'));
  }
});

// ============================================================================
// STATIC PAGES
// ============================================================================

app.get('/book', (req,res)=>res.redirect('/#booking'));
app.get('/booking', (req,res)=>res.redirect('/#booking'));
app.get('/booking-success.html', (req, res) => { res.sendFile(path.join(__dirname, 'booking-success.html')); });
app.get('/booking-cancel.html', (req, res) => { res.sendFile(path.join(__dirname, 'booking-cancel.html')); });
app.get('/memes-gallery.html', (req, res) => { res.sendFile(path.join(__dirname, 'memes-gallery.html')); });
app.use('/memes-gallery', express.static(path.join(__dirname, 'memes-gallery')));
app.get('/admin', (req, res) => { res.sendFile(path.join(__dirname, 'admin.html')); });
// /blog route moved to SEO section above for server-side rendering
app.get('/blog/:slug', async (req, res) => {
  try {
    const post = await dbGet('SELECT * FROM blog_posts WHERE slug = $1 AND published = 1', [req.params.slug]);
    if (!post) return res.status(404).set('X-Robots-Tag', 'noindex').send('Article not found. <a href="/blog">View published articles</a>');
    // Legacy view_count is frozen. Browser-confirmed views use separate analytics tables.
    // Server-render the blog post into HTML for SEO
    const date = post.created_at ? new Date(post.created_at).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }) : '';
    const metadata = seo.metadata(post);
    const escapedTitle = seo.escape(post.title);
    const escapedSeoTitle = seo.escape(metadata.title);
    const escapedExcerpt = seo.escape(metadata.description);
    const postUrl = metadata.url;
    let relatedHTML = '';
    try {
      const candidates = await dbAll(`SELECT title, slug, excerpt FROM blog_posts WHERE published = 1 ORDER BY ${blogOrderBy()}`);
      const related = seo.related(post, candidates);
      if (related.length) relatedHTML = '<section aria-label="Related articles"><h2>Continue exploring</h2><ul>' + related.map(p => `<li><a href="${seo.postPath(p.slug)}">${seo.escape(p.title)}</a></li>`).join('') + '</ul></section>';
    } catch (e) { console.error('[RELATED ARTICLES]', e.message); }
    const wordCount = (post.content || '').replace(/<[^>]+>/g, '').split(/\s+/).length;
    const readingTime = Math.max(1, Math.ceil(wordCount / 200));
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapedSeoTitle} | Luce Healing</title>
    <meta name="description" content="${escapedExcerpt}">
    <meta property="og:title" content="${escapedSeoTitle}">
    <meta property="og:description" content="${escapedExcerpt}">
    <meta property="og:type" content="article">
    <meta property="og:url" content="${postUrl}">
    <meta property="og:image" content="https://lucehealing.com/images/og-image.jpg">
    <meta property="og:image:width" content="1200">
    <meta property="og:image:height" content="630">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${escapedSeoTitle}">
    <meta name="twitter:description" content="${escapedExcerpt}">
    <meta name="twitter:image" content="https://lucehealing.com/images/og-image.jpg">
    <meta property="og:site_name" content="Luce Healing">
    <meta property="article:author" content="Christina Workman">
    <meta property="article:published_time" content="${seo.isoDate(post.created_at) || ''}">
    <link rel="canonical" href="${postUrl}">
    <link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@400;500;600;700&family=Lato:wght@400;500;700&display=swap" rel="stylesheet">
    <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='75' font-size='75' fill='%23D4A574'>✦</text></svg>">
    <link rel="stylesheet" href="/styles.css">
    <link rel="stylesheet" href="/review-fixes.css">
    <style>
        .blog-page-container { max-width: 900px; margin: 0 auto; padding: 120px 20px 40px 20px; }
        .blog-post { line-height: 1.8; }
        .blog-post h1, .blog-post .seo-heading-h1 { font-size: 2.5em; margin-bottom: 10px; color: #333; }
        .blog-post-meta { color: #999; margin-bottom: 30px; font-size: 0.95em; }
        .blog-post p, .blog-post ul, .blog-post ol { color: #555; margin-bottom: 15px; }
        .blog-post h2 { font-size: 1.8em; margin-top: 30px; margin-bottom: 15px; color: #333; }
        .blog-post h3, .blog-post .seo-heading-h3 { font-size: 1.3em; margin-top: 20px; margin-bottom: 12px; color: #333; }
        .blog-post .seo-heading-h1 { font-size: 2.5em; margin-top: 0.67em; margin-bottom: 10px; color: #333; }
        .blog-post ul, .blog-post ol { margin-left: 25px; }
        .blog-post li { margin-bottom: 10px; }
        .back-link { display: inline-block; margin-bottom: 30px; color: #D4A574; text-decoration: none; font-weight: 500; }
        .back-link:hover { color: #b8934d; }
        @media print { .navbar, .footer, .share-section, .back-link { display: none !important; } .blog-page-container { padding-top: 20px !important; } }
        .share-section { margin-top: 40px; padding-top: 24px; border-top: 1px solid #eee; text-align: center; }
        .share-section h4 { color: #333; margin-bottom: 12px; font-size: 1.1em; }
        .share-buttons { display: flex; gap: 10px; flex-wrap: wrap; justify-content: center; }
        .share-btn { display: inline-flex; align-items: center; gap: 6px; padding: 10px 16px; border-radius: 6px; text-decoration: none; color: #fff; font-size: 0.9em; font-weight: 500; transition: opacity 0.2s; }
        .share-btn:hover { opacity: 0.85; }
        .share-btn.fb { background: #1877F2; }
        .share-btn.pin { background: #E60023; }
        .share-btn.x { background: #000; }
        .share-btn.copy { background: #D4A574; cursor: pointer; border: none; }
    </style>
    <script type="application/ld+json">${seo.json(metadata.schema)}</script>
</head>
<body>
    <nav class="navbar scrolled" id="navbar"><div class="nav-container"><div class="nav-logo"><a href="/"><img src="/images/logo.jpg" alt="Luce Healing" class="nav-logo-img"> Luce Healing</a></div><ul class="nav-menu"><li><a href="/" class="nav-link">Home</a></li><li><a href="/#about" class="nav-link">About</a></li><li><a href="/#services" class="nav-link">Services</a></li><li><a href="/blog" class="nav-link">Blog</a></li><li><a href="/#reviews" class="nav-link">Reviews</a></li><li><a href="/#faq" class="nav-link">FAQ</a></li><li><a href="/#contact" class="nav-link">Contact</a></li></ul><div class="hamburger"><span></span><span></span><span></span></div></div></nav>
    <div class="blog-page-container">
        <a href="/blog" class="back-link">← Back to All Posts</a>
        <article class="blog-post">
            <h1>${escapedTitle}</h1>
            <div class="blog-post-meta">${date} · ${readingTime} min read</div>
            <div class="blog-post-body">${seo.headings(post.content)}</div>
            <div style="margin:24px 0;padding:20px;background:#f7f0fa;border:1px solid #e4d6ea;border-radius:12px">
                <p style="margin:0 0 10px;color:#392c44;font-weight:600">Enjoying this astrology forecast?</p>
                <p style="margin:0 0 12px;color:#51465b">Explore your monthly astrology with Luce Healing, or get new reflections delivered to your inbox.</p>
                <a href="/astrology-membership" style="display:inline-block;margin:0 12px 8px 0;color:#624373;font-weight:700">Explore Astrology Membership →</a>
                <a href="/subscribe" style="display:inline-block;color:#624373;font-weight:700">Get free astrology emails →</a>
            </div>
            ${relatedHTML}
        </article>
        <aside style="padding:28px;margin-top:32px;background:#eee7f3;border-radius:12px;text-align:center">
            <h2 style="color:#392c44">A little light in your inbox.</h2><p style="color:#51465b">Get Christina’s astrology blogs, intuitive reflections, and occasional reading offers by email.</p>
            <a href="/subscribe" style="display:inline-block;padding:14px 22px;background:#624373;color:white;border-radius:6px">Get the free emails →</a>
            <p style="font-size:13px;color:#62546d;margin-top:12px">Free to join. Unsubscribe anytime.</p>
        </aside>
        <div class="share-section">
            <h4>✨ Share This Post</h4>
            <div class="share-buttons">
                <a class="share-btn fb" href="https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(postUrl)}" target="_blank" rel="noopener">📘 Facebook</a>
                <a class="share-btn pin" href="https://pinterest.com/pin/create/button/?url=${encodeURIComponent(postUrl)}&description=${encodeURIComponent(post.title + ' — ' + (post.excerpt || ''))}" target="_blank" rel="noopener">📌 Pinterest</a>
                <a class="share-btn x" href="https://twitter.com/intent/tweet?url=${encodeURIComponent(postUrl)}&text=${encodeURIComponent(post.title)}" target="_blank" rel="noopener">𝕏 Post</a>
                <button class="share-btn copy" onclick="navigator.clipboard.writeText('${postUrl}');this.textContent='✅ Copied!';setTimeout(()=>this.textContent='📋 Copy Link',2000)">📋 Copy Link</button>
                <button class="share-btn" style="background:linear-gradient(45deg,#f09433,#e6683c,#dc2743,#cc2366,#bc1888);" onclick="if(navigator.share){navigator.share({title:document.title,url:window.location.href}).catch(()=>{})}else{navigator.clipboard.writeText(window.location.href);this.textContent='\u2705 Copied!';setTimeout(()=>this.textContent='\ud83d\udcf2 Share',2000)}">\ud83d\udcf2 Share</button>
                <button class="share-btn" style="background:#555;" onclick="window.print()">🖨️ Print</button>
            </div>
            <p style="color:#999;margin-top:10px;font-size:0.85em">On mobile, tap 📲 Share to send to Instagram, WhatsApp, Messages, and more!</p>
        </div>
        <div style="max-width: 900px; margin: 40px auto 0; padding: 30px; background: linear-gradient(135deg, rgba(212, 165, 116, 0.08) 0%, rgba(255, 249, 240, 0.5) 100%); border: 1px solid rgba(212, 165, 116, 0.3); border-radius: 12px; text-align: center;">
            <p style="color: #555; font-size: 1em; margin-bottom: 12px;">Want personalized insight into what's ahead for <em>you</em>?</p>
            <div style="display: flex; gap: 15px; justify-content: center; flex-wrap: wrap;">
                <a href="/reading" style="color: #D4A574; font-weight: 600; text-decoration: none;">$33 Ask One Question →</a>
                <a href="/forecast" style="color: #D4A574; font-weight: 600; text-decoration: none;">$75 / $150 Personalized Forecast →</a>
            </div>
        </div>
    </div>
    <script>
        // Mobile Menu Toggle
        const hamburger = document.querySelector('.hamburger');
        const navMenu = document.querySelector('.nav-menu');
        const navLinks = document.querySelectorAll('.nav-link');

        hamburger.addEventListener('click', () => {
            navMenu.classList.toggle('active');
            hamburger.classList.toggle('active');
        });

        navLinks.forEach(link => {
            link.addEventListener('click', () => {
                navMenu.classList.remove('active');
                hamburger.classList.remove('active');
            });
        });
    </script>
    <footer class="footer" style="margin-top: 60px;"><div class="container"><div class="footer-content"><div class="footer-section"><h4>Luce Healing</h4><p>Energy healing, spiritual guidance, and sacred support.</p><p class="footer-contact"><a href="mailto:lucehealing13@gmail.com">lucehealing13@gmail.com</a> | <a href="https://www.instagram.com/lucehealing13" target="_blank">@lucehealing13</a></p><p style="color:#999;font-size:0.9em;">Marina del Rey, CA · Distance Sessions Worldwide</p></div></div><div class="footer-bottom"><p>&copy; 2026 Luce Healing. All rights reserved.</p></div></div></footer>
<script src="/black-friday-banner.js" defer></script></body></html>`;
    res.send(html);
  } catch(e) {
    console.error('[BLOG SSR ERROR]', e.message);
    res.status(503).set('Retry-After', '300').send('This article is temporarily unavailable. Please try again shortly.');
  }
});

// Forecast routes
app.get('/forecast', (req, res) => { res.sendFile(path.join(__dirname, 'forecast.html')); });
app.get('/reading', (req, res) => { res.sendFile(path.join(__dirname, 'reading.html')); });
app.get('/gift', (req, res) => { res.sendFile(path.join(__dirname, 'gift.html')); });
app.get('/reading-success', (req, res) => { res.sendFile(path.join(__dirname, 'reading-success.html')); });
app.get('/reading-success.html', (req, res) => { res.sendFile(path.join(__dirname, 'reading-success.html')); });
app.get('/forecast-success', (req, res) => { res.sendFile(path.join(__dirname, 'forecast-success.html')); });
app.get('/forecast-success.html', (req, res) => { res.sendFile(path.join(__dirname, 'forecast-success.html')); });
app.get('/astrology-membership', (req, res) => { res.sendFile(path.join(__dirname, 'astrology-membership.html')); });
app.get('/subscribe', (req, res) => { res.sendFile(path.join(__dirname, 'subscribe.html')); });

// Always read published articles at request time; never serve the old static sitemap.
app.get('/sitemap.xml', async (req, res) => {
  try {
    const posts = await dbAll('SELECT slug, created_at, updated_at FROM blog_posts WHERE published = 1 ORDER BY created_at DESC');
    res.type('application/xml').send(seo.sitemap(posts));
  } catch (e) {
    console.error('[SITEMAP ERROR]', e.message);
    res.status(503).set('Retry-After', '300').send('Sitemap temporarily unavailable');
  }
});

// Static file serving (fallback for CSS, images, etc.)
app.use((req,res,next)=>{if(/^\/(?:server\.js|blog-order\.js|reading-notifications\.js|customer-library\.js|admin-sessions\.js|traffic-sources\.js|analytics\.js|public-navigation\.js|gifts\.js|newsletter\.js|package(?:-lock)?\.json|test(?:\/|$)|\.git(?:\/|$))/.test(req.path))return res.sendStatus(404);next();});
app.use(express.static(__dirname));

// ============================================================================
// $33 ASTROLOGY READING CHECKOUT
// ============================================================================

app.post('/api/astrology-reading/checkout', async (req, res) => {
  try {
    const { name, email, birthDate, birthTime, birthLocation, question, promoCode } = req.body;
    const purchaserId = await purchaseAccountId(req);
    if (![name,email,birthDate,birthLocation,question].every(v=>typeof v==='string' && v.trim()) ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length>254 || name.length>200 ||
        birthLocation.length>500 || question.length>10000 || (birthTime!=null && (typeof birthTime!=='string' || birthTime.length>100))) {
      return res.status(400).json({ error: 'Name, email, birth date, birth location, and your question are all required.' });
    }
    if (question.trim().length < 10) {
      return res.status(400).json({ error: 'Please enter your full question (at least 10 characters).' });
    }
    // Save the request and its alert before contacting Stripe. A checkout outage must not hide a request.
    const order = await readingNotifications.submitOrder({name,email,birthDate,birthTime,birthLocation,question,purchaserId,promoCode});
    if (order.stripe_payment_status==='complimentary') return res.json({complimentary:true,orderId:order.id});
    if (!stripe) return res.status(503).json({error:'Your request was recorded, but payment is temporarily unavailable. Contact Christina before submitting again.'});
    const domain = process.env.DOMAIN || 'http://localhost:3000';
    const taxEnabled=process.env.STRIPE_AUTOMATIC_TAX_ENABLED==='true'&&Date.now()>=Date.parse('2027-01-01T08:00:00Z');
    const taxCode=process.env['STRIPE_READING_TAX_CODE'];
    if(taxEnabled&&!/^txcd_\d+$/.test(taxCode||''))return res.status(503).json({error:'Tax configuration requires review.'});
    const session = await stripe.checkout.sessions.create({
      billing_address_collection: 'required',
      ...(taxEnabled?{automatic_tax:{enabled:true}}:{}),
      ...(!promoCode && Number(order.checkout_amount) === 2640 ? require('./promotion-deadline').nativeCheckoutDeadline(Date.now()) : {}),
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency: 'usd',
          ...(taxEnabled?{tax_behavior:'exclusive'}:{}),
          product_data: { ...(taxEnabled?{tax_code:taxCode}:{}),
            name: 'One Question Astrology Reading',
            description: `Personalized birth chart reading for ${name}. Delivered by email within 1–3 days.`
          },
          unit_amount: order.checkout_amount
        },
        quantity: 1
      }],
      mode: 'payment',
      allow_promotion_codes: !promoCode && Number(order.checkout_amount) === 3300,
      success_url: `${domain}/reading-success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${domain}/#book-reading`,
      customer_email: email,
      metadata: {
        type: 'astrology_reading',
        reading_order_id: String(order.id),
        ...(!promoCode && Number(order.checkout_amount) === 2640 ? {promotion:require('./promotion-deadline').marker} : {}),
        client_name: name,
        birth_date: birthDate,
        birth_time: birthTime || 'Not provided',
        birth_location: birthLocation,
        question: question.substring(0, 500)
      }
    }, {idempotencyKey: `reading-order-${order.id}`});
    await require('./promotion-deadline').protectSession(stripe,session);
    await dbRun('UPDATE astrology_reading_orders SET stripe_session_id=$2 WHERE id=$1',[order.id,session.id]);
    res.json({ url: session.url });
  } catch (error) {
    if(error.status===400) return res.status(400).json({error:error.message});
    console.error('Astrology reading checkout failed', {code:'CHECKOUT_ERROR'});
    res.status(500).json({ error: 'Unable to open payment. Your request may already be recorded; please contact Christina before submitting again.' });
  }
});

// Admin: get astrology reading orders
app.get('/api/admin/astrology-reading-orders', checkAdminPassword, async (req, res) => {
  try {
    const orders = await dbAll(`SELECT o.*, COALESCE((SELECT jsonb_object_agg(n.kind, jsonb_build_object('status',n.status,'attempts',n.attempts,'last_error',n.last_error,'sent_at',n.sent_at,'next_attempt_at',n.next_attempt_at)) FROM reading_notifications n WHERE n.order_id=o.id),'{}'::jsonb) AS notifications FROM astrology_reading_orders o ORDER BY o.created_at DESC`);
    res.json(orders);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Forecast checkout
app.post('/api/forecast/checkout', async (req, res) => {
  try {
    if (!stripe) return res.status(500).json({ error: 'Payment system not configured' });
    const { name, email, birthDate, birthTime, birthLocation, forecastType } = req.body;
    const purchaserId = await purchaseAccountId(req);
    if (!name || !email || !birthDate || !birthTime || !birthLocation || !forecastType) {
      return res.status(400).json({ error: 'All fields are required' });
    }
    const prices = { '6month': 7500, '12month': 15000 };
    const labels = { '6month': '6-Month Personalized Astrology Forecast', '12month': '12-Month Personalized Astrology Forecast (with Big-Picture Overview)' };
    if (!prices[forecastType]) return res.status(400).json({ error: 'Invalid forecast type' });

    const price = prices[forecastType];
    const label = labels[forecastType];
    const domain = process.env.DOMAIN || 'http://localhost:3000';

    const taxEnabled=process.env.STRIPE_AUTOMATIC_TAX_ENABLED==='true'&&Date.now()>=Date.parse('2027-01-01T08:00:00Z');
    const taxCode=process.env['STRIPE_FORECAST_TAX_CODE'];
    if(taxEnabled&&!/^txcd_\d+$/.test(taxCode||''))return res.status(503).json({error:'Tax configuration requires review.'});
    const session = await stripe.checkout.sessions.create({
      billing_address_collection: 'required',
      ...(taxEnabled?{automatic_tax:{enabled:true}}:{}),
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency: 'usd',
          ...(taxEnabled?{tax_behavior:'exclusive'}:{}),
          product_data: { ...(taxEnabled?{tax_code:taxCode}:{}), name: label, description: `Personalized astrology forecast for ${name}` },
          unit_amount: price
        },
        quantity: 1
      }],
      mode: 'payment',
      success_url: `${domain}/forecast-success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${domain}/forecast`,
      customer_email: email,
      metadata: {
        type: 'forecast',
        forecast_type: forecastType,
        client_name: name,
        birth_date: birthDate,
        birth_time: birthTime,
        birth_location: birthLocation
      }
    });

    await dbRun(
      'INSERT INTO forecast_orders (client_name, email, birth_date, birth_time, birth_location, forecast_type, price, stripe_session_id, luce_customer_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [name, email, birthDate, birthTime, birthLocation, forecastType, price, session.id, purchaserId]
    );

    res.json({ url: session.url });
  } catch (error) {
    console.error('Forecast checkout error:', error);
    res.status(500).json({ error: 'Failed to create checkout session' });
  }
});

// Admin: get forecast orders
app.get('/api/admin/forecast-orders', checkAdminPassword, async (req, res) => {
  try {
    const orders = await dbAll('SELECT * FROM forecast_orders ORDER BY created_at DESC');
    res.json(orders);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Serve llms.txt for AI search engines
app.get('/llms.txt', (req, res) => {
  res.set('Content-Type', 'text/plain; charset=utf-8');
  res.sendFile(path.join(__dirname, 'llms.txt'));
});

app.get('/api/booking/session/:sessionId', async (req, res) => {
  try {
    const session = await stripe.checkout.sessions.retrieve(req.params.sessionId);
    res.json(session);
  } catch (error) {
    console.error('Error retrieving session:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================================
// START SERVER
// ============================================================================

async function startServer() {
  const MAX_RETRIES = 5;
  const RETRY_DELAY = 3000;
  
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      console.log(`Database connection attempt ${attempt}/${MAX_RETRIES}...`);
      await initializeDatabase();
      console.log('Database initialized successfully');
      break;
    } catch (error) {
      console.error(`Database initialization error (attempt ${attempt}):`, error.message);
      if (attempt === MAX_RETRIES) {
        console.error('All database connection attempts failed. Exiting.');
        process.exit(1);
      }
      console.log(`Retrying in ${RETRY_DELAY/1000} seconds...`);
      await new Promise(resolve => setTimeout(resolve, RETRY_DELAY));
    }
  }

  membershipService.start();
  app.listen(PORT, async () => {
    console.log(`Luce Healing server running on port ${PORT}`);
    console.log(`DATABASE_URL set: ${!!process.env.DATABASE_URL}`);
    // Load SMTP from database
    try {
      const smtpUser = await dbGet("SELECT value FROM admin_settings WHERE key = 'smtp_user'");
      const smtpPass = await dbGet("SELECT value FROM admin_settings WHERE key = 'smtp_pass'");
      if (smtpUser && smtpPass) setupSmtp(smtpUser.value, smtpPass.value);
      newsletterService.start();
    } catch(e) { console.error('SMTP settings load failed',{code:'SMTP_SETTINGS_UNAVAILABLE'}); }
    readingNotifications.start();
  });
}

startServer().catch(error => {
  console.error('Failed to start server:', error);
  process.exit(1);
});

