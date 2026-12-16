// ล้างฐานข้อมูลบน TiDB กลับเป็นข้อมูลตัวอย่าง: npm run reset-db
// ลบทุกตารางของ RodPrompt (รวมรูปที่อัปโหลด) แล้วสร้างใหม่พร้อมบัญชีและรถตัวอย่าง
import { db, initDb, TABLES } from './db.js';

for (const t of TABLES) await db.run(`DROP TABLE IF EXISTS \`${t}\``);
await initDb();
console.log('รีเซ็ตฐานข้อมูลเรียบร้อย');
await db.close();
