// MedCare Tjk server (Railway). Node 18+, PostgreSQL.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set'); process.exit(1); }
const db = new Pool({ connectionString: process.env.DATABASE_URL });
db.on('error', (e) => console.error('db', e.message));

const PORT = process.env.PORT || 3000;
const INDEX = path.join(__dirname, 'index.html');

const {
  ADMIN_PASSWORD, SESSION_SECRET,
  TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID,
  GEMINI_API_KEY
} = process.env;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3-flash-preview';

// ---------- helpers ----------
const sign = (v) => crypto.createHmac('sha256', SESSION_SECRET || '').update(v).digest('hex');
function makeToken() {
  const exp = String(Date.now() + 8 * 60 * 60 * 1000);
  return exp + '.' + sign(exp);
}
function verifyToken(t) {
  if (!t || !SESSION_SECRET) return false;
  const [exp, sig] = String(t).split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const a = Buffer.from(sig), b = Buffer.from(sign(exp));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const safeEqual = (a, b) =>
  crypto.timingSafeEqual(
    crypto.createHash('sha256').update(String(a)).digest(),
    crypto.createHash('sha256').update(String(b)).digest()
  );
const clip = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').slice(0, n);

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req, max = 20000) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > max) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}

// ---------- rate limits (in memory, reset on restart) ----------
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  let rec = hits.get(key);
  if (!rec || now > rec.reset) { rec = { n: 0, reset: now + windowMs }; hits.set(key, rec); }
  rec.n++;
  return rec.n > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (now > v.reset) hits.delete(k);
}, 10 * 60 * 1000).unref();

// Railway's public edge overwrites X-Real-IP, so a client cannot forge it there.
const clientIp = (req) => String(req.headers['x-real-ip'] || req.socket.remoteAddress || 'x');

const MIN = 60 * 1000, DAY = 24 * 60 * MIN;
// [per IP max, per IP window, global max, global window]
const LIMITS = {
  '/api/admin-login': [5, 5 * MIN, 100, 60 * MIN],
  '/api/state': [60, MIN, 3000, MIN],
  '/api/book': [5, 10 * MIN, 300, DAY],
  '/api/cancel': [20, 10 * MIN, 500, 60 * MIN],
  '/api/admin/bookings': [60, MIN, 600, MIN],
  '/api/admin/doctors': [60, MIN, 600, MIN],
  '/api/bot-test': [10, MIN, 100, 60 * MIN],
  '/api/gemini': [10, MIN, 500, DAY]
};

// ---------- routes ----------
async function adminLogin(req, res) {
  if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 12 || !SESSION_SECRET || SESSION_SECRET.length < 32) {
    return send(res, 500, { error: 'not_configured' });
  }
  const body = await readBody(req);
  const password = String(body.password || '');
  if (password && safeEqual(password, ADMIN_PASSWORD)) {
    return send(res, 200, { token: makeToken() });
  }
  await new Promise((r) => setTimeout(r, 600));
  return send(res, 401, { error: 'invalid' });
}

const isAdmin = (req) => verifyToken((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
// clinic time zone: Dushanbe, UTC+5
const today = () => new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10);

async function getDoctorList() {
  const r = await db.query("SELECT value FROM settings WHERE key = 'doctors'");
  return r.rows.length ? r.rows[0].value : null;
}

async function state(req, res) {
  const taken = await db.query('SELECT doctor, date, time FROM bookings WHERE date >= $1', [today()]);
  // no names or phone numbers here: this is public
  return send(res, 200, { doctors: await getDoctorList(), taken: taken.rows });
}

async function notify(b) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  const text =
    `🏥 Чиптаи Нави Бақайдгирӣ (MedCare Tjk)\n\n` +
    `🆔 Рақам: ${b.id}\n👤 Бемор: ${b.name}\n📞 Телефон: ${b.contact}\n` +
    `🩺 Духтур: ${b.doctor}\n📅 Сана ва Вақт: ${b.date} / ${b.time}`;
  try {
    await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text }),
      signal: AbortSignal.timeout(7000)
    });
  } catch (e) { console.error('telegram notify failed'); }
}

async function book(req, res) {
  const body = await readBody(req);
  const b = {
    name: clip(body.name, 80).trim(), contact: clip(body.contact, 40).trim(),
    doctor: clip(body.doctor, 125), date: clip(body.date, 10), time: clip(body.time, 5)
  };
  const phone = b.contact.replace(/\D/g, '');
  const day = new Date(b.date + 'T00:00:00Z');
  if (b.name.length < 3 || phone.length < 7 || phone.length > 15 || !b.doctor ||
      !/^\d{4}-\d{2}-\d{2}$/.test(b.date) || isNaN(day) || day.toISOString().slice(0, 10) !== b.date ||
      b.date < today() || !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.time)) {
    return send(res, 400, { error: 'invalid' });
  }
  const doctors = await getDoctorList();
  if (doctors) {
    const d = doctors.find((x) => `${x.name} (${x.spec})` === b.doctor);
    if (!d || !d.slots.includes(b.time) || d.absentDates.includes(b.date)) {
      return send(res, 400, { error: 'unavailable' });
    }
  }
  const token = crypto.randomBytes(24).toString('hex');
  for (let i = 0; i < 5; i++) {
    b.id = 'DOC-' + crypto.randomInt(100000, 1000000);
    try {
      await db.query(
        'INSERT INTO bookings (id, name, contact, doctor, date, time, token) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [b.id, b.name, b.contact, b.doctor, b.date, b.time, token]);
      notify(b);
      return send(res, 200, { id: b.id, token });
    } catch (e) {
      if (e.code !== '23505') throw e;
      if (e.constraint === 'bookings_slot') return send(res, 409, { error: 'busy' });
    }
  }
  return send(res, 500, { error: 'server' });
}

async function cancel(req, res) {
  const body = await readBody(req);
  const id = String(body.id || '').toUpperCase();
  const r = isAdmin(req)
    ? await db.query('DELETE FROM bookings WHERE id = $1', [id])
    : await db.query('DELETE FROM bookings WHERE id = $1 AND token = $2', [id, String(body.token || '')]);
  return r.rowCount ? send(res, 200, { ok: true }) : send(res, 404, { error: 'not_found' });
}

async function adminBookings(req, res) {
  if (!isAdmin(req)) return send(res, 401, { error: 'unauthorized' });
  const r = await db.query('SELECT id, name, contact, doctor, date, time FROM bookings ORDER BY date, time');
  return send(res, 200, { bookings: r.rows });
}

async function adminDoctors(req, res) {
  if (!isAdmin(req)) return send(res, 401, { error: 'unauthorized' });
  const body = await readBody(req, 2000000);
  const list = body.doctors;
  const ok = Array.isArray(list) && list.length <= 100 && list.every((d) =>
    d && typeof d.name === 'string' && typeof d.spec === 'string' &&
    Array.isArray(d.slots) && Array.isArray(d.absentDates));
  if (!ok) return send(res, 400, { error: 'invalid' });
  await db.query(
    "INSERT INTO settings (key, value) VALUES ('doctors', $1) ON CONFLICT (key) DO UPDATE SET value = $1",
    [JSON.stringify(list)]);
  return send(res, 200, { ok: true });
}

async function botTest(req, res) {
  const auth = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!verifyToken(auth)) return send(res, 401, { error: 'unauthorized' });
  if (!TELEGRAM_BOT_TOKEN) return send(res, 200, { ok: false });
  try {
    const r = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getMe`);
    const d = await r.json();
    return send(res, 200, d.ok ? { ok: true, username: d.result.username } : { ok: false });
  } catch (e) { return send(res, 200, { ok: false }); }
}

async function gemini(req, res) {
  if (!GEMINI_API_KEY) return send(res, 503, { error: 'not_configured' });
  const b = await readBody(req);
  const userText = String(b.userText || '').slice(0, 1500);
  if (!userText.trim()) return send(res, 400, { error: 'empty' });
  // The system prompt is built only on the server; client-sent notes are ignored.
  const LANGS = { tg: 'Tajik', uz: 'Uzbek', ru: 'Russian', en: 'English', tr: 'Turkish', ar: 'Arabic' };
  const language = LANGS[Object.prototype.hasOwnProperty.call(LANGS, b.langCode) ? b.langCode : 'tg'];

  const systemPrompt =
    `You are MedCare Tjk AI Assistant. Reply in ${language}. ` +
    `Only help with clinic appointment booking and politely refuse anything else. ` +
    `Do not give diagnoses or prescriptions. Keep answers brief.`;
  try {
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{ parts: [{ text: userText }] }],
          systemInstruction: { parts: [{ text: systemPrompt }] },
          generationConfig: { maxOutputTokens: 1024 }
        })
      }
    );
    if (!r.ok) return send(res, 502, { error: 'upstream' });
    return send(res, 200, await r.json());
  } catch (e) { return send(res, 502, { error: 'upstream' }); }
}

const routes = {
  '/api/admin-login': adminLogin,
  '/api/state': state,
  '/api/book': book,
  '/api/cancel': cancel,
  '/api/admin/bookings': adminBookings,
  '/api/admin/doctors': adminDoctors,
  '/api/bot-test': botTest,
  '/api/gemini': gemini
};

const server = http.createServer(async (req, res) => {
  const url = (req.url || '/').split('?')[0];
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Strict-Transport-Security': 'max-age=31536000',
    'Content-Security-Policy':
      "connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
  };
  Object.entries(headers).forEach(([k, v]) => res.setHeader(k, v));

  if (Object.prototype.hasOwnProperty.call(routes, url)) {
    if (req.method !== 'POST') return send(res, 405, { error: 'method' });
    // JSON only (bot-test has no body): blocks simple cross-site form posts
    if (url !== '/api/bot-test' && !String(req.headers['content-type'] || '').startsWith('application/json')) {
      return send(res, 415, { error: 'type' });
    }
    const [ipMax, ipWin, allMax, allWin] = LIMITS[url];
    // per-IP first, so one blocked client does not use up the shared quota
    if (limited(url + '|' + clientIp(req), ipMax, ipWin) || limited(url + '|all', allMax, allWin)) {
      return send(res, 429, { error: 'too_many' });
    }
    try {
      return await routes[url](req, res);
    } catch (e) {
      console.error(url, e.message);
      return send(res, 500, { error: 'server' });
    }
  }
  // Only index.html is public; server code and env are never served.
  if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    return fs.readFile(INDEX, (err, data) => {
      if (err) { res.writeHead(500); return res.end('error'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

async function start() {
  await db.query(`CREATE TABLE IF NOT EXISTS bookings (
    id text PRIMARY KEY, name text NOT NULL, contact text NOT NULL,
    doctor text NOT NULL, date text NOT NULL, time text NOT NULL,
    token text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT bookings_slot UNIQUE (doctor, date, time))`);
  await db.query('CREATE TABLE IF NOT EXISTS settings (key text PRIMARY KEY, value jsonb NOT NULL)');
  server.listen(PORT, '0.0.0.0', () => console.log('MedCare server on ' + PORT));
}
start().catch((e) => { console.error('start failed:', e.message); process.exit(1); });
