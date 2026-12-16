import express from 'express';
import multer from 'multer';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { db, initDb } from './db.js';
import { hashPassword, verifyPassword, todayStr, addDays, diffDays, isDate, distanceKm } from './util.js';
import { PROVINCES, PROVINCE_INFO } from './public/provinces.js';

const ROOT = import.meta.dirname;
const IS_PROD = process.env.NODE_ENV === 'production';

const PORT = Number(process.env.PORT) || 3000;
const HOLD_MINUTES = 15; // เวลาที่ล็อกรถไว้ระหว่างรอชำระเงิน
const ACTIVE_STATUSES = ['awaiting_payment', 'pending', 'confirmed', 'active'];
const CAR_TYPES = ['eco', 'sedan', 'suv', 'pickup', 'van', 'ev'];

const app = express();
app.set('trust proxy', 1); // อยู่หลัง proxy ของ Render: ใช้ IP จริงของผู้ใช้และรู้ว่าเป็น HTTPS
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

// เตรียมฐานข้อมูลก่อนตอบคำขอแรก (บน Vercel ทุก cold start)
app.use(async (req, res, next) => {
  if (!req.path.startsWith('/api') && !req.path.startsWith('/uploads')) return next();
  await initDb();
  next();
});

// ---------- helpers ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, msg) => { throw new HttpError(status, msg); };
const getRate = async () => Number((await db.get("SELECT `value` FROM settings WHERE `key` = 'commission_rate'"))?.value ?? 10);

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const publicUser = (u) => u && ({
  id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role,
  license_status: u.license_status, license_note: u.license_note, has_license: !!u.license_file,
  created_at: u.created_at,
});

function parseCredit(s) {
  if (!s) return null;
  try { return JSON.parse(s); } catch { return null; }
}
const carOut = (c) => ({ ...c, instant: !!c.instant, delivery: !!c.delivery, active: !!c.active, image_credit: parseCredit(c.image_credit) });

async function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const maxAge = 30 * 864e5;
  await db.run('INSERT INTO sessions(token,user_id,expires_at) VALUES (?,?,?)', token, userId, Date.now() + maxAge);
  res.cookie('sid', token, { httpOnly: true, sameSite: 'lax', secure: IS_PROD, maxAge });
}

// แนบผู้ใช้จาก session cookie
app.use(async (req, res, next) => {
  const sid = parseCookies(req.headers.cookie).sid;
  if (sid && req.path.startsWith('/api')) {
    req.user = await db.get(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = ? AND s.expires_at > ?`, sid, Date.now());
  }
  next();
});

const auth = (...roles) => (req, res, next) => {
  if (!req.user) return next(new HttpError(401, 'กรุณาเข้าสู่ระบบก่อน'));
  if (roles.length && !roles.includes(req.user.role)) return next(new HttpError(403, 'คุณไม่มีสิทธิ์ทำรายการนี้'));
  next();
};

const MIME_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
// รูปที่อัปโหลดเก็บในตาราง files ของ TiDB (Vercel ไม่มีดิสก์ถาวร และรับไฟล์ได้ไม่เกิน ~4.5MB ต่อคำขอ)
const MAX_UPLOAD_MB = 4;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
  fileFilter: (req, file, cb) =>
    MIME_EXT[file.mimetype] ? cb(null, true) : cb(new HttpError(400, 'รองรับเฉพาะไฟล์รูป JPG, PNG หรือ WEBP')),
});
async function saveFile(kind, file, q = db) {
  if (!file) return null;
  const name = crypto.randomBytes(12).toString('hex') + MIME_EXT[file.mimetype];
  await q.run('INSERT INTO files(name,kind,mime,data,created_at) VALUES (?,?,?,?,?)', name, kind, file.mimetype, file.buffer, Date.now());
  return name;
}
const removeFile = async (name, q = db) => { if (name) await q.run('DELETE FROM files WHERE name = ?', name); };
async function sendFile(res, kind, name, cache) {
  const f = await db.get('SELECT mime, data FROM files WHERE name = ? AND kind = ?', String(name), kind);
  if (!f) fail(404, 'ไม่พบไฟล์');
  res.set({ 'Content-Type': f.mime, 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' });
  res.send(f.data);
}

const expireHolds = (q = db) => q.run(`UPDATE bookings SET status = 'expired' WHERE status = 'awaiting_payment' AND created_at < ?`,
  Date.now() - HOLD_MINUTES * 60000);

const ph = ACTIVE_STATUSES.map(() => '?').join(',');

// เรียก expireHolds() ก่อนใช้
async function isAvailable(carId, start, end, q = db) {
  const r = await q.get(`SELECT COUNT(*) AS n FROM bookings WHERE car_id = ? AND status IN (${ph})
    AND start_date < ? AND end_date > ?`, carId, ...ACTIVE_STATUSES, end, start);
  return r.n === 0;
}

async function computeQuote(car, b, q = db) {
  const rentType = b.rent_type === 'monthly' ? 'monthly' : 'daily';
  const start = b.start_date;
  if (!isDate(start)) fail(400, 'กรุณาเลือกวันรับรถ');
  if (start < todayStr()) fail(400, 'วันรับรถต้องไม่ย้อนหลัง');
  let end, days, units, unitPrice;
  if (rentType === 'daily') {
    end = b.end_date;
    if (!isDate(end)) fail(400, 'กรุณาเลือกวันคืนรถ');
    days = diffDays(start, end);
    if (days < 1) fail(400, 'วันคืนรถต้องหลังวันรับรถอย่างน้อย 1 วัน');
    if (days > 90) fail(400, 'เช่ารายวันได้สูงสุด 90 วัน หากเช่านานกว่านี้กรุณาเลือกแบบรายเดือน');
    units = days; unitPrice = car.daily_price;
  } else {
    if (!car.monthly_price) fail(400, 'รถคันนี้ไม่รองรับการเช่ารายเดือน');
    const m = parseInt(b.months, 10);
    if (!(m >= 1 && m <= 12)) fail(400, 'กรุณาเลือกจำนวน 1–12 เดือน');
    units = m; days = 30 * m; end = addDays(start, days); unitPrice = car.monthly_price;
  }
  const pickup = b.pickup_method === 'delivery' ? 'delivery' : 'self';
  if (pickup === 'delivery' && !car.delivery) fail(400, 'รถคันนี้ไม่มีบริการส่งรถ');
  const rental = units * unitPrice;
  const deliveryFee = pickup === 'delivery' ? car.delivery_fee : 0;
  const rate = await getRate();
  const commission = Math.round((rental * rate) / 100);
  return {
    rent_type: rentType, start_date: start, end_date: end, days, units, unit_price: unitPrice,
    rental_price: rental, delivery_fee: deliveryFee, deposit: car.deposit, commission, commission_rate: rate,
    total: rental + deliveryFee + car.deposit, owner_payout: rental + deliveryFee - commission,
    pickup_method: pickup, available: await isAvailable(car.id, start, end, q),
  };
}

const getCar = (id) => db.get(`SELECT c.*, u.name AS owner_name,
  (SELECT ROUND(AVG(rating),1) FROM reviews r WHERE r.car_id = c.id) AS rating,
  (SELECT COUNT(*) FROM reviews r WHERE r.car_id = c.id) AS review_count
  FROM cars c JOIN users u ON u.id = c.owner_id WHERE c.id = ?`, id);

async function getBookingFor(req, id) {
  const b = await db.get(`SELECT b.*, c.owner_id, c.brand, c.model, c.year, c.type, c.image, c.province, c.location, c.instant
    FROM bookings b JOIN cars c ON c.id = b.car_id WHERE b.id = ?`, id);
  if (!b) fail(404, 'ไม่พบการจองนี้');
  const u = req.user;
  if (u.role !== 'admin' && b.renter_id !== u.id && b.owner_id !== u.id) fail(403, 'คุณไม่มีสิทธิ์ดูการจองนี้');
  return b;
}

// ================= AUTH =================
app.post('/api/auth/register', async (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const phone = String(req.body.phone || '').replace(/[^\d+]/g, '');
  const password = String(req.body.password || '');
  const role = 'member'; // บัญชีเดียวทั้งเช่าและปล่อยเช่ารถได้
  if (name.length < 2) fail(400, 'กรุณากรอกชื่อ-นามสกุล');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'รูปแบบอีเมลไม่ถูกต้อง');
  if (!/^\+?\d{9,12}$/.test(phone)) fail(400, 'กรุณากรอกเบอร์โทรศัพท์ให้ถูกต้อง');
  if (password.length < 6) fail(400, 'รหัสผ่านต้องมีอย่างน้อย 6 ตัวอักษร');
  if (await db.get('SELECT 1 FROM users WHERE email = ?', email)) fail(409, 'อีเมลนี้ถูกใช้สมัครแล้ว');
  let id;
  try {
    ({ insertId: id } = await db.run(`INSERT INTO users(name,email,phone,password_hash,role,created_at) VALUES (?,?,?,?,?,?)`,
      name, email, phone, hashPassword(password), role, Date.now()));
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') fail(409, 'อีเมลนี้ถูกใช้สมัครแล้ว');
    throw e;
  }
  await startSession(res, id);
  res.json({ user: publicUser(await db.get('SELECT * FROM users WHERE id = ?', id)) });
});

// จำกัดการลองรหัสผ่าน: ผิดได้ 10 ครั้งต่อ 15 นาที ต่อ IP (นับแยกในแต่ละ instance ของเซิร์ฟเวอร์)
const LOGIN_WINDOW = 15 * 60000, LOGIN_MAX = 10;
const loginFails = new Map();
setInterval(() => { const now = Date.now(); for (const [k, v] of loginFails) if (now - v.start > LOGIN_WINDOW) loginFails.delete(k); }, LOGIN_WINDOW).unref();

app.post('/api/auth/login', async (req, res) => {
  const ip = req.ip || 'unknown';
  const rec = loginFails.get(ip);
  if (rec && Date.now() - rec.start < LOGIN_WINDOW && rec.count >= LOGIN_MAX) fail(429, 'ลองเข้าสู่ระบบผิดหลายครั้งเกินไป กรุณารอ 15 นาที');
  // เข้าสู่ระบบได้ทั้งอีเมลเต็ม หรือชื่อผู้ใช้ (ส่วนหน้า @ ของอีเมล) เช่น admin
  const login = String(req.body.email || '').trim().toLowerCase();
  let u;
  if (login.includes('@')) u = await db.get('SELECT * FROM users WHERE email = ?', login);
  else if (login) {
    const rows = await db.all("SELECT * FROM users WHERE SUBSTRING_INDEX(email, '@', 1) = ? LIMIT 2", login);
    if (rows.length === 1) u = rows[0];
  }
  if (!u || !verifyPassword(String(req.body.password || ''), u.password_hash)) {
    const r = loginFails.get(ip);
    if (!r || Date.now() - r.start > LOGIN_WINDOW) loginFails.set(ip, { start: Date.now(), count: 1 });
    else r.count++;
    fail(401, 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
  }
  loginFails.delete(ip);
  await startSession(res, u.id);
  res.json({ user: publicUser(u) });
});

app.post('/api/auth/logout', async (req, res) => {
  const sid = parseCookies(req.headers.cookie).sid;
  if (sid) await db.run('DELETE FROM sessions WHERE token = ?', sid);
  res.clearCookie('sid');
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => res.json({ user: publicUser(req.user) || null }));

app.put('/api/me', auth(), async (req, res) => {
  const name = String(req.body.name || '').trim();
  const phone = String(req.body.phone || '').replace(/[^\d+]/g, '');
  if (name.length < 2) fail(400, 'กรุณากรอกชื่อ-นามสกุล');
  if (!/^\+?\d{9,12}$/.test(phone)) fail(400, 'กรุณากรอกเบอร์โทรศัพท์ให้ถูกต้อง');
  await db.run('UPDATE users SET name = ?, phone = ? WHERE id = ?', name, phone, req.user.id);
  res.json({ user: publicUser(await db.get('SELECT * FROM users WHERE id = ?', req.user.id)) });
});

app.post('/api/me/license', auth(), upload.single('license'), async (req, res) => {
  if (!req.file) fail(400, 'กรุณาเลือกรูปใบขับขี่');
  await db.tx(async (t) => {
    const name = await saveFile('license', req.file, t);
    await t.run(`UPDATE users SET license_file = ?, license_status = 'pending', license_note = NULL WHERE id = ?`, name, req.user.id);
    await removeFile(req.user.license_file, t);
  });
  res.json({ user: publicUser(await db.get('SELECT * FROM users WHERE id = ?', req.user.id)) });
});

// รูปใบขับขี่: ดูได้เฉพาะเจ้าของบัญชีและแอดมิน
app.get('/api/files/license/:userId', auth(), async (req, res) => {
  const id = Number(req.params.userId);
  if (req.user.role !== 'admin' && req.user.id !== id) fail(403, 'คุณไม่มีสิทธิ์ดูไฟล์นี้');
  const u = await db.get('SELECT license_file FROM users WHERE id = ?', id);
  if (!u?.license_file) fail(404, 'ไม่พบไฟล์');
  await sendFile(res, 'license', u.license_file, 'private, no-store');
});

// รูปรถ: รูปตัวอย่างอยู่ใน public/img/cars ; รูปที่เจ้าของรถอัปโหลดอยู่ในตาราง files
app.get('/uploads/cars/:name', async (req, res) => {
  const name = path.basename(req.params.name);
  if (/^seed-car-\d+\.jpg$/.test(name)) return res.redirect(301, `/img/cars/${name}`);
  await sendFile(res, 'car', name, 'public, max-age=604800, immutable');
});

// ================= CARS (public) =================
app.get('/api/cars', async (req, res) => {
  const q = req.query;
  const where = ['c.active = 1'];
  const params = [];
  if (q.province) { where.push('c.province = ?'); params.push(String(q.province)); }
  else if (q.region) {
    const list = PROVINCES.filter((p) => PROVINCE_INFO[p].region === String(q.region));
    if (list.length) { where.push(`c.province IN (${list.map(() => '?').join(',')})`); params.push(...list); }
  }
  if (q.type) { where.push('c.type = ?'); params.push(String(q.type)); }
  if (q.transmission) { where.push('c.transmission = ?'); params.push(String(q.transmission)); }
  if (q.seats) { where.push('c.seats >= ?'); params.push(Number(q.seats) || 0); }
  if (q.max_price) { where.push('c.daily_price <= ?'); params.push(Number(q.max_price) || 0); }
  if (q.instant === '1') where.push('c.instant = 1');
  if (q.delivery === '1') where.push('c.delivery = 1');
  if (q.monthly === '1') where.push('c.monthly_price > 0');
  if (q.q) {
    where.push("LOWER(CONCAT_WS(' ', c.brand, c.model, c.location)) LIKE ?");
    params.push(`%${String(q.q).trim().toLowerCase()}%`);
  }

  let rows = await db.all(`SELECT c.*, u.name AS owner_name,
    (SELECT ROUND(AVG(rating),1) FROM reviews r WHERE r.car_id = c.id) AS rating,
    (SELECT COUNT(*) FROM reviews r WHERE r.car_id = c.id) AS review_count
    FROM cars c JOIN users u ON u.id = c.owner_id WHERE ${where.join(' AND ')}`, ...params);

  let start = isDate(q.start) ? q.start : null;
  let end = isDate(q.end) ? q.end : null;
  if (q.urgent === '1') {
    rows = rows.filter((c) => c.instant);
    if (!start) { start = todayStr(); end = addDays(start, 1); }
  }
  if (start && (!end || end <= start)) end = addDays(start, 1);
  if (start) {
    await expireHolds();
    const busy = new Set((await db.all(`SELECT DISTINCT car_id FROM bookings WHERE status IN (${ph})
      AND start_date < ? AND end_date > ?`, ...ACTIVE_STATUSES, end, start)).map((r) => r.car_id));
    rows = rows.filter((c) => !busy.has(c.id));
  }

  const lat = Number(q.lat), lng = Number(q.lng);
  const hasGeo = q.lat && q.lng && Number.isFinite(lat) && Number.isFinite(lng);
  if (hasGeo) {
    const radius = Number(q.radius) || 50;
    rows = rows.filter((c) => c.lat != null && c.lng != null)
      .map((c) => ({ ...c, distance: Math.round(distanceKm(lat, lng, c.lat, c.lng) * 10) / 10 }))
      .filter((c) => c.distance <= radius);
  }

  const sort = q.sort || (hasGeo ? 'distance' : 'recommended');
  const sorters = {
    price_asc: (a, b) => a.daily_price - b.daily_price,
    price_desc: (a, b) => b.daily_price - a.daily_price,
    rating: (a, b) => (b.rating || 0) - (a.rating || 0),
    distance: (a, b) => (a.distance ?? 1e9) - (b.distance ?? 1e9),
    newest: (a, b) => b.id - a.id,
    recommended: (a, b) => (b.instant - a.instant) || ((b.rating || 0) - (a.rating || 0)) || (b.id - a.id),
  };
  rows.sort(sorters[sort] || sorters.recommended);
  const limit = Math.min(Number(q.limit) || 100, 100);
  res.json({ cars: rows.slice(0, limit).map(carOut), start, end });
});

app.get('/api/cars/:id', async (req, res) => {
  const c = await getCar(Number(req.params.id));
  if (!c || (!c.active && c.owner_id !== req.user?.id && req.user?.role !== 'admin')) fail(404, 'ไม่พบรถคันนี้');
  await expireHolds();
  const [booked, reviews] = await Promise.all([
    db.all(`SELECT start_date, end_date FROM bookings WHERE car_id = ? AND status IN (${ph})
      AND end_date > ? ORDER BY start_date`, c.id, ...ACTIVE_STATUSES, todayStr()),
    db.all(`SELECT r.rating, r.comment, r.created_at, u.name FROM reviews r
      JOIN users u ON u.id = r.renter_id WHERE r.car_id = ? ORDER BY r.created_at DESC LIMIT 20`, c.id),
  ]);
  res.json({ car: carOut(c), booked, reviews });
});

// จำนวนรถที่เปิดให้เช่าในแต่ละจังหวัด (ใช้ในตัวเลือกจังหวัด)
app.get('/api/provinces', async (req, res) => {
  const rows = await db.all('SELECT province, COUNT(*) AS n FROM cars WHERE active = 1 GROUP BY province');
  res.json({ counts: Object.fromEntries(rows.map((r) => [r.province, r.n])) });
});

app.get('/api/credits', async (req, res) => {
  const rows = await db.all(`SELECT id, brand, model, year, image_credit FROM cars
    WHERE active = 1 AND image_credit IS NOT NULL ORDER BY id`);
  res.json({ credits: rows.map((r) => ({ ...r, image_credit: parseCredit(r.image_credit) })) });
});

app.get('/api/cars/:id/quote', async (req, res) => {
  const c = await getCar(Number(req.params.id));
  if (!c || !c.active) fail(404, 'ไม่พบรถคันนี้');
  await expireHolds();
  res.json({ quote: await computeQuote(c, req.query) });
});

// ================= BOOKINGS (renter) =================
app.post('/api/bookings', auth('member'), async (req, res) => {
  const c = await getCar(Number(req.body.car_id));
  if (!c || !c.active) fail(404, 'ไม่พบรถคันนี้');
  if (c.owner_id === req.user.id) fail(400, 'ไม่สามารถจองรถของตัวเองได้');
  if (req.user.license_status !== 'approved')
    fail(403, 'ต้องอัปโหลดใบขับขี่และได้รับการยืนยันจากระบบก่อนจองรถ');
  const place = String(req.body.delivery_place || '').trim();
  await expireHolds();

  // ล็อกแถวรถคันนี้ไว้ระหว่างตรวจว่าว่างแล้วบันทึกการจอง กันสองคนจองช่วงเดียวกันพร้อมกัน
  const id = await db.tx(async (t) => {
    await t.get('SELECT id FROM cars WHERE id = ? FOR UPDATE', c.id);
    const qt = await computeQuote(c, req.body, t);
    if (!qt.available) fail(409, 'ขออภัย รถคันนี้ถูกจองในช่วงเวลาดังกล่าวแล้ว');
    if (qt.pickup_method === 'delivery' && place.length < 3) fail(400, 'กรุณาระบุสถานที่ให้ส่งรถ');
    return (await t.run(`INSERT INTO bookings(car_id,renter_id,rent_type,start_date,end_date,days,units,unit_price,rental_price,
      delivery_fee,deposit,commission,commission_rate,total,owner_payout,pickup_method,delivery_place,status,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'awaiting_payment',?)`,
      c.id, req.user.id, qt.rent_type, qt.start_date, qt.end_date, qt.days, qt.units, qt.unit_price, qt.rental_price,
      qt.delivery_fee, qt.deposit, qt.commission, qt.commission_rate, qt.total, qt.owner_payout, qt.pickup_method,
      qt.pickup_method === 'delivery' ? place : null, Date.now())).insertId;
  });
  res.json({ id: Number(id) });
});

app.get('/api/bookings/my', auth(), async (req, res) => {
  await expireHolds();
  const rows = await db.all(`SELECT b.*, c.brand, c.model, c.year, c.type, c.image, c.province, c.location,
      u.name AS owner_name, u.phone AS owner_phone,
      EXISTS(SELECT 1 FROM reviews r WHERE r.booking_id = b.id) AS reviewed
    FROM bookings b JOIN cars c ON c.id = b.car_id JOIN users u ON u.id = c.owner_id
    WHERE b.renter_id = ? ORDER BY b.created_at DESC`, req.user.id);
  // เปิดเผยเบอร์เจ้าของรถเมื่อการจองยืนยันแล้วเท่านั้น
  for (const r of rows) if (!['confirmed', 'active', 'completed'].includes(r.status)) r.owner_phone = null;
  res.json({ bookings: rows.map((r) => ({ ...r, reviewed: !!r.reviewed, expires_at: r.created_at + HOLD_MINUTES * 60000 })) });
});

app.get('/api/bookings/:id', auth(), async (req, res) => {
  await expireHolds();
  const b = await getBookingFor(req, Number(req.params.id));
  res.json({ booking: { ...b, expires_at: b.created_at + HOLD_MINUTES * 60000 } });
});

// เปลี่ยนสถานะการจองเฉพาะเมื่อสถานะยังเป็นแบบที่ตรวจไว้ (กันกดซ้ำหรือสองคำขอพร้อมกัน)
async function updateBooking(b, fromStatuses, sql, ...params) {
  const r = await db.run(`UPDATE bookings SET ${sql} WHERE id = ? AND status IN (${fromStatuses.map(() => '?').join(',')})`,
    ...params, b.id, ...fromStatuses);
  if (r.affectedRows !== 1) fail(409, 'สถานะการจองเปลี่ยนไปแล้ว กรุณารีเฟรชหน้า');
}

// ชำระเงิน (โหมดสาธิต — จำลองการชำระผ่านระบบกลาง)
app.post('/api/bookings/:id/pay', auth(), async (req, res) => {
  await expireHolds();
  const b = await getBookingFor(req, Number(req.params.id));
  if (b.renter_id !== req.user.id) fail(403, 'คุณไม่มีสิทธิ์ชำระการจองนี้');
  if (b.status === 'expired') fail(410, 'หมดเวลาชำระเงินแล้ว กรุณาจองใหม่');
  if (b.status !== 'awaiting_payment') fail(400, 'การจองนี้ชำระเงินแล้วหรือไม่อยู่ในสถานะรอชำระ');
  const method = ['promptpay', 'card'].includes(req.body.method) ? req.body.method : fail(400, 'กรุณาเลือกวิธีชำระเงิน');
  const status = b.instant ? 'confirmed' : 'pending';
  await updateBooking(b, ['awaiting_payment'],
    `status = ?, payment_status = 'paid', payment_method = ?, paid_at = ?, deposit_status = 'held'`, status, method, Date.now());
  res.json({ ok: true, status });
});

app.post('/api/bookings/:id/cancel', auth(), async (req, res) => {
  await expireHolds();
  const b = await getBookingFor(req, Number(req.params.id));
  if (b.renter_id !== req.user.id) fail(403, 'คุณไม่มีสิทธิ์ยกเลิกการจองนี้');
  if (!['awaiting_payment', 'pending', 'confirmed'].includes(b.status)) fail(400, 'ไม่สามารถยกเลิกการจองในสถานะนี้ได้');
  if (b.status === 'confirmed' && b.start_date <= todayStr()) fail(400, 'ยกเลิกได้ก่อนวันรับรถเท่านั้น กรุณาติดต่อเจ้าของรถ');
  const paid = b.payment_status === 'paid';
  await updateBooking(b, [b.status], `status = 'cancelled', payment_status = ?, deposit_status = ?`,
    paid ? 'refunded' : 'unpaid', paid ? 'refunded' : 'none');
  res.json({ ok: true, refunded: paid });
});

app.post('/api/bookings/:id/review', auth(), async (req, res) => {
  const b = await getBookingFor(req, Number(req.params.id));
  if (b.renter_id !== req.user.id) fail(403, 'คุณไม่มีสิทธิ์รีวิวการจองนี้');
  if (b.status !== 'completed') fail(400, 'รีวิวได้หลังคืนรถเรียบร้อยแล้ว');
  if (await db.get('SELECT 1 FROM reviews WHERE booking_id = ?', b.id)) fail(409, 'คุณรีวิวการจองนี้แล้ว');
  const rating = parseInt(req.body.rating, 10);
  if (!(rating >= 1 && rating <= 5)) fail(400, 'กรุณาให้คะแนน 1–5 ดาว');
  try {
    await db.run('INSERT INTO reviews(booking_id,car_id,renter_id,rating,comment,created_at) VALUES (?,?,?,?,?,?)',
      b.id, b.car_id, req.user.id, rating, String(req.body.comment || '').trim().slice(0, 1000), Date.now());
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') fail(409, 'คุณรีวิวการจองนี้แล้ว');
    throw e;
  }
  res.json({ ok: true });
});

// ================= OWNER =================
function parseCarBody(b) {
  const s = (v) => String(v ?? '').trim();
  const n = (v) => Math.max(0, Math.round(Number(v) || 0));
  const bool = (v) => (v === '1' || v === 'true' || v === true || v === 'on' ? 1 : 0);
  const num = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  const car = {
    brand: s(b.brand).slice(0, 100), model: s(b.model).slice(0, 100), year: n(b.year), type: s(b.type), seats: n(b.seats) || 5,
    transmission: b.transmission === 'manual' ? 'manual' : 'auto',
    fuel: ['gasoline', 'diesel', 'hybrid', 'ev'].includes(b.fuel) ? b.fuel : 'gasoline',
    province: s(b.province), location: s(b.location).slice(0, 255), lat: num(b.lat), lng: num(b.lng),
    daily_price: n(b.daily_price), monthly_price: n(b.monthly_price), deposit: n(b.deposit),
    instant: bool(b.instant), delivery: bool(b.delivery), delivery_fee: n(b.delivery_fee),
    description: s(b.description).slice(0, 2000),
  };
  if (!car.brand || !car.model) fail(400, 'กรุณากรอกยี่ห้อและรุ่นรถ');
  if (!CAR_TYPES.includes(car.type)) fail(400, 'กรุณาเลือกประเภทรถ');
  if (!PROVINCES.includes(car.province)) fail(400, 'กรุณาเลือกจังหวัด');
  if (!car.location) fail(400, 'กรุณาระบุจุดรับรถ');
  if (car.daily_price < 100) fail(400, 'ราคาเช่ารายวันต้องไม่ต่ำกว่า 100 บาท');
  if (car.seats < 1 || car.seats > 15) fail(400, 'จำนวนที่นั่งไม่ถูกต้อง');
  if ((car.lat == null) !== (car.lng == null)) fail(400, 'พิกัดต้องมีทั้งละติจูดและลองจิจูด');
  if (!car.delivery) car.delivery_fee = 0;
  return car;
}

app.get('/api/owner/cars', auth('member'), async (req, res) => {
  const rows = await db.all(`SELECT c.*,
    (SELECT ROUND(AVG(rating),1) FROM reviews r WHERE r.car_id = c.id) AS rating,
    (SELECT COUNT(*) FROM reviews r WHERE r.car_id = c.id) AS review_count,
    (SELECT COUNT(*) FROM bookings b WHERE b.car_id = c.id AND b.status IN ('confirmed','active','completed')) AS trips
    FROM cars c WHERE c.owner_id = ? ORDER BY c.id DESC`, req.user.id);
  res.json({ cars: rows.map(carOut) });
});

app.post('/api/owner/cars', auth('member'), upload.single('image'), async (req, res) => {
  const car = parseCarBody(req.body);
  const id = await db.tx(async (t) => {
    const image = await saveFile('car', req.file, t);
    const cols = Object.keys(car);
    return (await t.run(`INSERT INTO cars(owner_id,${cols.join(',')},image,created_at)
      VALUES (?,${cols.map(() => '?').join(',')},?,?)`, req.user.id, ...Object.values(car), image, Date.now())).insertId;
  });
  res.json({ id: Number(id) });
});

app.put('/api/owner/cars/:id', auth('member'), upload.single('image'), async (req, res) => {
  const existing = await db.get('SELECT * FROM cars WHERE id = ? AND owner_id = ?', Number(req.params.id), req.user.id);
  if (!existing) fail(404, 'ไม่พบรถคันนี้');
  const car = parseCarBody(req.body);
  await db.tx(async (t) => {
    if (req.file) car.image = await saveFile('car', req.file, t);
    else if (req.body.remove_image === '1') car.image = null;
    if ('image' in car) car.image_credit = null; // รูปใหม่ของเจ้าของรถ ไม่ต้องมีเครดิตภายนอก
    const cols = Object.keys(car);
    await t.run(`UPDATE cars SET ${cols.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...Object.values(car), existing.id);
    if ('image' in car && existing.image) await removeFile(existing.image, t);
  });
  res.json({ ok: true });
});

app.post('/api/owner/cars/:id/toggle', auth('member'), async (req, res) => {
  const c = await db.get('SELECT * FROM cars WHERE id = ? AND owner_id = ?', Number(req.params.id), req.user.id);
  if (!c) fail(404, 'ไม่พบรถคันนี้');
  await db.run('UPDATE cars SET active = ? WHERE id = ?', c.active ? 0 : 1, c.id);
  res.json({ active: !c.active });
});

app.get('/api/owner/bookings', auth('member'), async (req, res) => {
  await expireHolds();
  const rows = await db.all(`SELECT b.*, c.brand, c.model, c.image, c.type, c.location,
      u.name AS renter_name, u.phone AS renter_phone
    FROM bookings b JOIN cars c ON c.id = b.car_id JOIN users u ON u.id = b.renter_id
    WHERE c.owner_id = ? AND b.status NOT IN ('awaiting_payment','expired')
    ORDER BY CASE b.status WHEN 'pending' THEN 0 WHEN 'confirmed' THEN 1 WHEN 'active' THEN 2 ELSE 3 END, b.start_date`,
    req.user.id);
  for (const r of rows) if (['cancelled', 'rejected'].includes(r.status)) r.renter_phone = null;
  res.json({ bookings: rows });
});

app.get('/api/owner/summary', auth('member'), async (req, res) => {
  const s = await db.get(`SELECT
      (SELECT COUNT(*) FROM cars WHERE owner_id = ?) AS cars,
      (SELECT COUNT(*) FROM cars WHERE owner_id = ? AND active = 1) AS active_cars,
      COALESCE(SUM(b.status = 'pending'), 0) AS pending,
      COALESCE(SUM(b.status IN ('confirmed','active')), 0) AS upcoming,
      COALESCE(SUM(CASE WHEN b.status = 'completed' THEN b.owner_payout + b.deposit_deducted END), 0) AS earned,
      COALESCE(SUM(CASE WHEN b.status IN ('confirmed','active') THEN b.owner_payout END), 0) AS expected
    FROM bookings b JOIN cars c ON c.id = b.car_id WHERE c.owner_id = ?`, req.user.id, req.user.id, req.user.id);
  res.json({ ...s, commission_rate: await getRate() });
});

async function ownerBooking(req) {
  const b = await getBookingFor(req, Number(req.params.id));
  if (b.owner_id !== req.user.id) fail(403, 'คุณไม่ใช่เจ้าของรถคันนี้');
  return b;
}

app.post('/api/owner/bookings/:id/:action', auth('member'), async (req, res) => {
  const b = await ownerBooking(req);
  switch (req.params.action) {
    case 'approve':
      if (b.status !== 'pending') fail(400, 'อนุมัติได้เฉพาะการจองที่รอยืนยัน');
      await updateBooking(b, ['pending'], "status = 'confirmed'");
      break;
    case 'reject':
      if (b.status !== 'pending') fail(400, 'ปฏิเสธได้เฉพาะการจองที่รอยืนยัน');
      await updateBooking(b, ['pending'], "status = 'rejected', payment_status = 'refunded', deposit_status = 'refunded'");
      break;
    case 'handover':
      if (b.status !== 'confirmed') fail(400, 'ส่งมอบรถได้เฉพาะการจองที่ยืนยันแล้ว');
      await updateBooking(b, ['confirmed'], "status = 'active'");
      break;
    case 'return': {
      if (b.status !== 'active') fail(400, 'รับรถคืนได้เฉพาะการจองที่กำลังเช่าอยู่');
      const deduct = Math.max(0, Math.round(Number(req.body.deduct) || 0));
      if (deduct > b.deposit) fail(400, 'จำนวนที่หักต้องไม่เกินเงินมัดจำ');
      const note = String(req.body.note || '').trim().slice(0, 1000);
      if (deduct > 0 && note.length < 3) fail(400, 'กรุณาระบุเหตุผลในการหักเงินมัดจำ');
      await updateBooking(b, ['active'], "status = 'completed', deposit_status = ?, deposit_deducted = ?, return_note = ?",
        deduct > 0 ? 'deducted' : 'refunded', deduct, note || null);
      break;
    }
    default:
      fail(404, 'ไม่รู้จักคำสั่งนี้');
  }
  res.json({ ok: true });
});

// ================= ADMIN =================
app.get('/api/admin/stats', auth('admin'), async (req, res) => {
  const PAID = "status IN ('confirmed','active','completed')";
  const s = await db.get(`SELECT
    (SELECT COUNT(*) FROM users) AS users,
    (SELECT COUNT(*) FROM users WHERE role = 'member') AS members,
    (SELECT COUNT(DISTINCT owner_id) FROM cars) AS owners,
    (SELECT COUNT(DISTINCT renter_id) FROM bookings) AS renters,
    (SELECT COUNT(*) FROM cars WHERE active = 1) AS cars,
    (SELECT COUNT(*) FROM users WHERE license_status = 'pending') AS pending_licenses,
    (SELECT COUNT(*) FROM bookings WHERE ${PAID}) AS bookings,
    (SELECT COALESCE(SUM(rental_price + delivery_fee), 0) FROM bookings WHERE ${PAID}) AS gmv,
    (SELECT COALESCE(SUM(commission), 0) FROM bookings WHERE ${PAID}) AS commission,
    (SELECT COALESCE(SUM(deposit), 0) FROM bookings WHERE deposit_status = 'held') AS deposits_held`);
  res.json({ ...s, commission_rate: await getRate() });
});

app.get('/api/admin/users', auth('admin'), async (req, res) => {
  const where = [], params = [];
  if (req.query.license) { where.push('license_status = ?'); params.push(String(req.query.license)); }
  if (req.query.role) { where.push('role = ?'); params.push(String(req.query.role)); }
  const rows = await db.all(`SELECT * FROM users ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY CASE license_status WHEN 'pending' THEN 0 ELSE 1 END, id DESC`, ...params);
  res.json({ users: rows.map(publicUser) });
});

app.post('/api/admin/users/:id/license', auth('admin'), async (req, res) => {
  const status = req.body.status;
  if (!['approved', 'rejected'].includes(status)) fail(400, 'สถานะไม่ถูกต้อง');
  const u = await db.get('SELECT * FROM users WHERE id = ?', Number(req.params.id));
  if (!u) fail(404, 'ไม่พบผู้ใช้');
  if (!u.license_file) fail(400, 'ผู้ใช้นี้ยังไม่ได้อัปโหลดใบขับขี่');
  const note = String(req.body.note || '').trim().slice(0, 500) || null;
  if (status === 'rejected' && !note) fail(400, 'กรุณาระบุเหตุผลที่ไม่ผ่าน');
  await db.run('UPDATE users SET license_status = ?, license_note = ? WHERE id = ?', status, note, u.id);
  res.json({ ok: true });
});

app.get('/api/admin/bookings', auth('admin'), async (req, res) => {
  await expireHolds();
  const rows = await db.all(`SELECT b.*, c.brand, c.model, c.province, o.name AS owner_name, r.name AS renter_name
    FROM bookings b JOIN cars c ON c.id = b.car_id JOIN users o ON o.id = c.owner_id JOIN users r ON r.id = b.renter_id
    ORDER BY b.created_at DESC LIMIT 300`);
  res.json({ bookings: rows });
});

app.put('/api/admin/settings', auth('admin'), async (req, res) => {
  const rate = Number(req.body.commission_rate);
  if (!(rate >= 0 && rate <= 50)) fail(400, 'ค่าคอมมิชชันต้องอยู่ระหว่าง 0–50%');
  await db.run("UPDATE settings SET `value` = ? WHERE `key` = 'commission_rate'", String(rate));
  res.json({ commission_rate: rate });
});

// ================= STATIC & ERRORS =================
// บน Vercel ไฟล์ใน public/ ถูกเสิร์ฟจาก CDN โดยตรง แต่คำขอ "/" มาถึง Express
// ส่ง index.html ถ้ามีไฟล์ใน function ไม่อย่างนั้นส่งต่อไปที่ /index.html บน CDN
const INDEX_HTML = fileURLToPath(new URL('./public/index.html', import.meta.url));
app.get('/', (req, res) => res.sendFile(INDEX_HTML, (err) => { if (err && !res.headersSent) res.redirect(302, '/index.html'); }));
app.use(express.static(path.join(ROOT, 'public'))); // ใช้ตอนรันในเครื่อง
app.use('/api', (req, res) => res.status(404).json({ error: 'ไม่พบ API นี้' }));

app.use((err, req, res, next) => {
  void next;
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  if (err instanceof multer.MulterError)
    return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? `ไฟล์ต้องมีขนาดไม่เกิน ${MAX_UPLOAD_MB}MB` : 'อัปโหลดไฟล์ไม่สำเร็จ' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'ข้อมูลไม่ถูกต้อง' });
  console.error(err);
  res.status(500).json({ error: 'เกิดข้อผิดพลาดในระบบ กรุณาลองใหม่' });
});

// Vercel เรียกใช้ app ที่ export ไว้เอง ; ในเครื่องเปิดเซิร์ฟเวอร์ตามปกติ
if (!process.env.VERCEL) {
  initDb().then(
    () => app.listen(PORT, () => console.log(`\n  🚗 RodPrompt พร้อมใช้งานที่  http://localhost:${PORT}\n`)),
    (e) => { console.error('[db] เชื่อมต่อ TiDB ไม่สำเร็จ:', e.message); process.exit(1); },
  );
}

export default app;
