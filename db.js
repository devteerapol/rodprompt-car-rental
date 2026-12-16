import mysql from 'mysql2/promise';
import fs from 'node:fs';
import path from 'node:path';
import { hashPassword, verifyPassword, todayStr, addDays } from './util.js';
import { SEED_CREDITS } from './seed-credits.js';

// รันในเครื่อง: อ่านค่าการเชื่อมต่อจากไฟล์ .env (บน Vercel ตั้งใน Settings > Environment Variables)
const ENV_FILE = path.join(import.meta.dirname, '.env');
if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

// ---------- การเชื่อมต่อ TiDB ----------
// ใช้ DATABASE_URL (mysql://user:pass@host:4000/rodprompt) หรือ TIDB_HOST / TIDB_PORT / TIDB_USER / TIDB_PASSWORD / TIDB_DATABASE
function connectionConfig() {
  const env = process.env;
  let cfg;
  if (env.DATABASE_URL) {
    const u = new URL(env.DATABASE_URL);
    cfg = {
      host: u.hostname, port: Number(u.port) || 4000,
      user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
      database: decodeURIComponent(u.pathname.slice(1)) || undefined,
    };
  } else {
    cfg = { host: env.TIDB_HOST, port: Number(env.TIDB_PORT) || 4000, user: env.TIDB_USER, password: env.TIDB_PASSWORD || '' };
  }
  if (!cfg.host || !cfg.user) {
    throw new Error('ยังไม่ได้ตั้งค่าการเชื่อมต่อ TiDB: ตั้ง DATABASE_URL หรือ TIDB_HOST, TIDB_USER, TIDB_PASSWORD (ดู .env.example)');
  }
  cfg.database = env.TIDB_DATABASE || cfg.database || 'rodprompt';
  // TiDB Cloud บังคับใช้ TLS ; ปิดได้ด้วย TIDB_SSL=false (เช่น TiDB ที่รันในเครื่อง)
  const local = ['localhost', '127.0.0.1', '::1'].includes(cfg.host);
  const ssl = env.TIDB_SSL ? env.TIDB_SSL !== 'false' : !local;
  if (ssl) {
    cfg.ssl = { minVersion: 'TLSv1.2', rejectUnauthorized: true };
    if (env.TIDB_CA_PATH) cfg.ssl.ca = fs.readFileSync(env.TIDB_CA_PATH);
  }
  return cfg;
}

const CONFIG = connectionConfig();
const pool = mysql.createPool({
  ...CONFIG,
  charset: 'utf8mb4',
  connectionLimit: 5,
  maxIdle: 2,
  idleTimeout: 60000,
  enableKeepAlive: true,
  decimalNumbers: true, // SUM / AVG คืนค่าเป็นตัวเลข ไม่ใช่ข้อความ
});

// ---------- ตัวช่วยเรียกฐานข้อมูล (async ทั้งหมด) ----------
const wrap = (q) => ({
  all: async (sql, ...params) => (await q.query(sql, params))[0],
  get: async (sql, ...params) => (await q.query(sql, params))[0][0],
  run: async (sql, ...params) => (await q.query(sql, params))[0], // { insertId, affectedRows }
});

export const db = {
  ...wrap(pool),
  /** ทำหลายคำสั่งใน transaction เดียว: await db.tx(async (t) => { await t.get(...); await t.run(...); }) */
  async tx(fn) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const out = await fn(wrap(conn));
      await conn.commit();
      return out;
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
  },
  close: () => pool.end(),
};

// ---------- โครงสร้างตาราง ----------
const SCHEMA_VERSION = '1';
const AUTO_ID = '/*T![auto_id_cache] AUTO_ID_CACHE=1 */'; // TiDB: id เรียง 1,2,3 เหมือน MySQL ; MySQL ข้ามส่วนนี้ไป
const TABLE_OPTS = 'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin';

const SCHEMA = [
  // สมาชิก (member) บัญชีเดียวทั้งเช่ารถและปล่อยเช่ารถได้ ; admin แยกต่างหาก
  `CREATE TABLE IF NOT EXISTS users (
    id             BIGINT PRIMARY KEY AUTO_INCREMENT,
    name           VARCHAR(255) NOT NULL,
    email          VARCHAR(255) NOT NULL UNIQUE,
    phone          VARCHAR(32)  NOT NULL DEFAULT '',
    password_hash  VARCHAR(255) NOT NULL,
    role           VARCHAR(16)  NOT NULL DEFAULT 'member' CHECK (role IN ('member','admin')),
    license_file   VARCHAR(64),
    license_status VARCHAR(16)  NOT NULL DEFAULT 'none' CHECK (license_status IN ('none','pending','approved','rejected')),
    license_note   VARCHAR(1000),
    created_at     BIGINT NOT NULL
  ) ${TABLE_OPTS} ${AUTO_ID}`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token      VARCHAR(64) PRIMARY KEY,
    user_id    BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ${TABLE_OPTS}`,
  `CREATE TABLE IF NOT EXISTS cars (
    id            BIGINT PRIMARY KEY AUTO_INCREMENT,
    owner_id      BIGINT NOT NULL,
    brand         VARCHAR(100) NOT NULL,
    model         VARCHAR(100) NOT NULL,
    year          INT,
    type          VARCHAR(20)  NOT NULL,
    seats         INT          NOT NULL DEFAULT 5,
    transmission  VARCHAR(10)  NOT NULL DEFAULT 'auto',
    fuel          VARCHAR(20)  NOT NULL DEFAULT 'gasoline',
    province      VARCHAR(100) NOT NULL,
    location      VARCHAR(255) NOT NULL DEFAULT '',
    lat           DOUBLE,
    lng           DOUBLE,
    daily_price   INT NOT NULL,
    monthly_price INT NOT NULL DEFAULT 0,
    deposit       INT NOT NULL DEFAULT 0,
    instant       TINYINT NOT NULL DEFAULT 1,
    delivery      TINYINT NOT NULL DEFAULT 0,
    delivery_fee  INT NOT NULL DEFAULT 0,
    image         VARCHAR(64),
    image_credit  TEXT,
    description   VARCHAR(2000) NOT NULL DEFAULT '',
    active        TINYINT NOT NULL DEFAULT 1,
    created_at    BIGINT NOT NULL,
    CONSTRAINT fk_cars_owner FOREIGN KEY (owner_id) REFERENCES users(id)
  ) ${TABLE_OPTS} ${AUTO_ID}`,
  `CREATE TABLE IF NOT EXISTS bookings (
    id               BIGINT PRIMARY KEY AUTO_INCREMENT,
    car_id           BIGINT NOT NULL,
    renter_id        BIGINT NOT NULL,
    rent_type        VARCHAR(10) NOT NULL CHECK (rent_type IN ('daily','monthly')),
    start_date       VARCHAR(10) NOT NULL,
    end_date         VARCHAR(10) NOT NULL,
    days             INT NOT NULL,
    units            INT NOT NULL,
    unit_price       INT NOT NULL,
    rental_price     INT NOT NULL,
    delivery_fee     INT NOT NULL DEFAULT 0,
    deposit          INT NOT NULL DEFAULT 0,
    commission       INT NOT NULL DEFAULT 0,
    commission_rate  DOUBLE NOT NULL DEFAULT 0,
    total            INT NOT NULL,
    owner_payout     INT NOT NULL,
    pickup_method    VARCHAR(16) NOT NULL DEFAULT 'self',
    delivery_place   VARCHAR(255),
    status           VARCHAR(32) NOT NULL DEFAULT 'awaiting_payment',
    payment_status   VARCHAR(16) NOT NULL DEFAULT 'unpaid',
    payment_method   VARCHAR(32),
    paid_at          BIGINT,
    deposit_status   VARCHAR(16) NOT NULL DEFAULT 'none',
    deposit_deducted INT NOT NULL DEFAULT 0,
    return_note      VARCHAR(1000),
    created_at       BIGINT NOT NULL,
    INDEX idx_bookings_car (car_id, status, start_date, end_date),
    INDEX idx_bookings_renter (renter_id),
    CONSTRAINT fk_bookings_car    FOREIGN KEY (car_id)    REFERENCES cars(id),
    CONSTRAINT fk_bookings_renter FOREIGN KEY (renter_id) REFERENCES users(id)
  ) ${TABLE_OPTS} ${AUTO_ID}`,
  `CREATE TABLE IF NOT EXISTS reviews (
    id         BIGINT PRIMARY KEY AUTO_INCREMENT,
    booking_id BIGINT NOT NULL UNIQUE,
    car_id     BIGINT NOT NULL,
    renter_id  BIGINT NOT NULL,
    rating     INT NOT NULL CHECK (rating BETWEEN 1 AND 5),
    comment    VARCHAR(2000) NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL,
    INDEX idx_reviews_car (car_id),
    CONSTRAINT fk_reviews_booking FOREIGN KEY (booking_id) REFERENCES bookings(id),
    CONSTRAINT fk_reviews_car     FOREIGN KEY (car_id)     REFERENCES cars(id),
    CONSTRAINT fk_reviews_renter  FOREIGN KEY (renter_id)  REFERENCES users(id)
  ) ${TABLE_OPTS} ${AUTO_ID}`,
  // รูปที่ผู้ใช้อัปโหลด (รูปรถ / ใบขับขี่) เก็บในฐานข้อมูล เพราะ Vercel ไม่มีดิสก์ถาวร
  `CREATE TABLE IF NOT EXISTS files (
    name       VARCHAR(64) PRIMARY KEY,
    kind       VARCHAR(16) NOT NULL CHECK (kind IN ('car','license')),
    mime       VARCHAR(32) NOT NULL,
    data       MEDIUMBLOB NOT NULL,
    created_at BIGINT NOT NULL
  ) ${TABLE_OPTS}`,
  `CREATE TABLE IF NOT EXISTS settings (
    \`key\`   VARCHAR(64) PRIMARY KEY,
    \`value\` VARCHAR(255) NOT NULL
  ) ${TABLE_OPTS}`,
  "INSERT IGNORE INTO settings(`key`, `value`) VALUES ('commission_rate', '10')",
];

export const TABLES = ['reviews', 'bookings', 'files', 'sessions', 'cars', 'settings', 'users']; // ลำดับสำหรับ DROP (ลูกก่อนแม่)

// ---------- บัญชีและรถตัวอย่าง ----------
const DEMO_PASSWORD = '123456';

async function seed(t) {
  const now = Date.now();
  const addUser = async (...v) => (await t.run(`INSERT INTO users(name,email,phone,password_hash,role,license_status,created_at)
    VALUES (?,?,?,?,?,?,?)`, ...v)).insertId;
  const pw = () => hashPassword(DEMO_PASSWORD);
  await addUser('ผู้ดูแลระบบ', 'admin@test.com', '020000000', pw(), 'admin', 'none', now);
  const o1 = await addUser('สมชาย ใจดี', 'host@test.com', '0811111111', pw(), 'member', 'approved', now);
  const o2 = await addUser('มาลี ทะเลงาม', 'host2@test.com', '0822222222', pw(), 'member', 'none', now);
  const o3 = await addUser('ประเสริฐ อีสานรุ่ง', 'host3@test.com', '0833333333', pw(), 'member', 'none', now);
  const r1 = await addUser('นภา เดินทาง', 'user@test.com', '0899999999', pw(), 'member', 'approved', now);
  await addUser('ธนา ยังไม่ยืนยัน', 'user2@test.com', '0888888888', pw(), 'member', 'none', now);

  const cars = [
    [o1, 'Toyota', 'Yaris Ativ', 2022, 'eco', 5, 'auto', 'gasoline', 'เชียงใหม่', 'สนามบินเชียงใหม่', 18.7668, 98.9626, 900, 18000, 3000, 1, 1, 200, 'รถสะอาด ประหยัดน้ำมัน เหมาะเที่ยวในเมือง มีที่ชาร์จมือถือ'],
    [o1, 'Toyota', 'Fortuner', 2021, 'suv', 7, 'auto', 'diesel', 'เชียงใหม่', 'นิมมานเหมินท์', 18.7964, 98.9679, 2200, 45000, 5000, 1, 1, 300, 'SUV 7 ที่นั่ง ขึ้นดอยสบาย เหมาะกับครอบครัว'],
    [o1, 'Honda', 'City', 2023, 'sedan', 5, 'auto', 'gasoline', 'เชียงราย', 'ตัวเมืองเชียงราย (หอนาฬิกา)', 19.9105, 99.8406, 1000, 20000, 3000, 0, 0, 0, 'รถใหม่ ไมล์น้อย เจ้าของยืนยันการจองภายใน 1 ชม.'],
    [o1, 'Ford', 'Ranger Raptor', 2023, 'pickup', 5, 'auto', 'diesel', 'แม่ฮ่องสอน', 'ปาย', 19.3583, 98.4405, 2800, 0, 8000, 1, 0, 0, 'สายลุย ทางโค้งปาย-แม่ฮ่องสอน ไม่มีปัญหา'],
    [o2, 'Toyota', 'Commuter', 2019, 'van', 12, 'auto', 'diesel', 'ภูเก็ต', 'สนามบินภูเก็ต', 8.1132, 98.3169, 2500, 0, 5000, 1, 1, 400, 'รถตู้ 12 ที่นั่ง สำหรับกรุ๊ปทัวร์ (ไม่รวมคนขับ)'],
    [o2, 'Honda', 'Jazz', 2020, 'eco', 5, 'auto', 'gasoline', 'ภูเก็ต', 'หาดป่าตอง', 7.8961, 98.2965, 950, 19000, 3000, 1, 1, 300, 'คล่องตัว หาที่จอดง่ายในป่าตอง'],
    [o2, 'Mitsubishi', 'Xpander', 2022, 'suv', 7, 'auto', 'gasoline', 'กระบี่', 'อ่าวนาง', 8.0363, 98.819, 1500, 32000, 4000, 0, 1, 300, 'นั่งได้ 7 คน ห้องโดยสารกว้าง'],
    [o3, 'BYD', 'Atto 3', 2024, 'ev', 5, 'auto', 'ev', 'ขอนแก่น', 'มหาวิทยาลัยขอนแก่น', 16.4746, 102.8236, 1400, 30000, 5000, 1, 0, 0, 'รถไฟฟ้า ชาร์จเต็มก่อนส่งมอบ วิ่งได้ ~400 กม.'],
    [o3, 'Nissan', 'Almera', 2021, 'eco', 5, 'auto', 'gasoline', 'กรุงเทพมหานคร', 'BTS อ่อนนุช', 13.7057, 100.6011, 800, 16000, 2000, 1, 1, 150, 'ราคาประหยัด เหมาะใช้งานรายเดือน'],
    [o3, 'Toyota', 'Camry', 2022, 'sedan', 5, 'auto', 'hybrid', 'กรุงเทพมหานคร', 'สนามบินสุวรรณภูมิ', 13.69, 100.7501, 2000, 42000, 5000, 0, 1, 300, 'ซีดานหรู Hybrid เหมาะงานธุรกิจ'],
    [o3, 'Mazda', '2', 2021, 'eco', 5, 'auto', 'gasoline', 'อุดรธานี', 'สนามบินอุดรธานี', 17.3864, 102.7883, 850, 17000, 2000, 1, 1, 200, 'รับรถที่สนามบินได้ทันทีหลังเครื่องลง'],
    [o3, 'Isuzu', 'D-Max', 2020, 'pickup', 4, 'manual', 'diesel', 'น่าน', 'ตัวเมืองน่าน', 18.7756, 100.773, 1100, 22000, 3000, 1, 0, 0, 'กระบะ 4 ประตู ขึ้นดอยเสมอดาวสบาย'],
  ];
  const carIds = [];
  for (const [i, c] of cars.entries()) {
    // รูปตัวอย่างจาก Wikimedia Commons อยู่ใน public/img/cars/ (เครดิตใน seed-credits.js)
    const cr = SEED_CREDITS[String(i + 1)];
    const { file, ...credit } = cr || {};
    carIds.push((await t.run(`INSERT INTO cars(owner_id,brand,model,year,type,seats,transmission,fuel,province,location,lat,lng,
      daily_price,monthly_price,deposit,instant,delivery,delivery_fee,description,image,image_credit,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ...c, file ?? null, cr ? JSON.stringify(credit) : null, now)).insertId);
  }

  // ตัวอย่างการเช่าที่เสร็จสิ้นแล้ว + รีวิว
  const s = addDays(todayStr(), -20), e = addDays(todayStr(), -17);
  const b = (await t.run(`INSERT INTO bookings(car_id,renter_id,rent_type,start_date,end_date,days,units,unit_price,rental_price,
    delivery_fee,deposit,commission,commission_rate,total,owner_payout,pickup_method,status,payment_status,payment_method,paid_at,deposit_status,created_at)
    VALUES (?,?,'daily',?,?,3,3,900,2700,0,3000,270,10,5700,2430,'self','completed','paid','promptpay',?,'refunded',?)`,
    carIds[0], r1, s, e, now, now)).insertId;
  await t.run('INSERT INTO reviews(booking_id,car_id,renter_id,rating,comment,created_at) VALUES (?,?,?,5,?,?)',
    b, carIds[0], r1, 'รถสะอาดมาก เจ้าของมาส่งที่สนามบินตรงเวลา แนะนำเลยครับ', now);
}

// ---------- เตรียมฐานข้อมูล (สร้าง database/ตาราง/ข้อมูลตัวอย่าง ถ้ายังไม่มี) ----------
async function ensureDatabase() {
  try {
    return await db.get("SELECT `value` FROM settings WHERE `key` = 'schema_version'");
  } catch (e) {
    if (e.code === 'ER_BAD_DB_ERROR') {
      // ยังไม่มี database: สร้างก่อน แล้วค่อยสร้างตาราง
      const { database, ...noDb } = CONFIG;
      const conn = await mysql.createConnection(noDb);
      try { await conn.query(`CREATE DATABASE IF NOT EXISTS \`${database.replace(/`/g, '``')}\` DEFAULT CHARSET utf8mb4 COLLATE utf8mb4_bin`); }
      finally { await conn.end(); }
      return null;
    }
    if (e.code === 'ER_NO_SUCH_TABLE') return null;
    throw e;
  }
}

async function init() {
  const ver = await ensureDatabase();
  if (ver?.value !== SCHEMA_VERSION) {
    for (const sql of SCHEMA) await db.run(sql);
    await db.run("REPLACE INTO settings(`key`, `value`) VALUES ('schema_version', ?)", SCHEMA_VERSION);
  }
  if ((await db.get('SELECT COUNT(*) AS n FROM users')).n === 0) {
    try {
      await db.tx(seed);
      console.log('[db] ใส่ข้อมูลตัวอย่างแล้ว');
    } catch (e) {
      if (e.code !== 'ER_DUP_ENTRY') throw e; // อีก instance ใส่ไปพร้อมกันแล้ว
    }
  }

  // รหัสผ่านแอดมินจาก environment variable (ใช้บนเว็บจริง)
  if (process.env.ADMIN_PASSWORD) {
    const admin = await db.get("SELECT id, password_hash FROM users WHERE role = 'admin' ORDER BY id LIMIT 1");
    if (admin && !verifyPassword(process.env.ADMIN_PASSWORD, admin.password_hash)) {
      await db.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(process.env.ADMIN_PASSWORD), admin.id);
    }
  } else if (process.env.NODE_ENV === 'production') {
    console.warn('[security] ADMIN_PASSWORD is not set: the admin account still uses the demo password');
  }
}

let ready;
/** เรียกครั้งแรกจะเตรียมฐานข้อมูล ครั้งต่อไปคืน promise เดิม (ถ้าล้มเหลวจะลองใหม่ในคำขอถัดไป) */
export function initDb() {
  ready ??= init().catch((e) => { ready = undefined; throw e; });
  return ready;
}
