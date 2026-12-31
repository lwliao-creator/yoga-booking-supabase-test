// =========================================================
// db.js：資料庫連線、六張資料表、遞補函式、示範資料（PostgreSQL 版）
//
// 同一份程式碼，兩種 PostgreSQL：
//   本機開發  → 沒有設定 POSTGRES_URL，使用 PGlite（npm 套件內建的 PostgreSQL，資料在 data/pgdata）
//   Vercel    → 由 Vercel Marketplace 的 Supabase 自動提供 POSTGRES_URL
//
// 六張資料表（對應教案投影片 10 的六個資料模型）
//   teachers          Teacher        老師：姓名、證照、專長、介紹
//   class_types       ClassType      課程類型：課名、難度、適合對象、注意事項
//   class_sessions    ClassSession   一堂課：關聯老師與類型；日期、時間、教室、名額
//   enrollments       Enrollment     報名（報名主線狀態機）
//   waitlist_entries  WaitlistEntry  候補（候補副線狀態機）
//   student_notes     StudentNote    身體狀況與經驗程度（只給老師課前參考，API 不回傳）
//
// 一個資料庫函式
//   advance_waitlists()  逾時失效 → 有空位就通知下一位候補（投影片 7、8、13）
//                        伺服器每次讀課表都會呼叫；也可以交給 Supabase Cron 定時執行
//
// 指令：
//   npm run seed     重新產生未來 7 天的「示範報名與候補」（真實資料不受影響）
//   npm run reset    清空所有資料表並重建
//   npm run advance  手動執行一次遞補（排程任務的手動版）
// =========================================================
import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const BOOKING_WINDOW_DAYS = 7;   // 課表顯示未來 7 天（含今天）
export const HOLD_HOURS = 2;            // 遞補通知後保留 2 小時
export const FREE_CANCEL_HOURS = 12;    // 開課前 12 小時以前取消不扣堂
export const NO_REFILL_HOURS = 2;       // 開課前 2 小時內不再遞補
export const CLOSE_MINUTES = 30;        // 開課前 30 分鐘停止線上報名

export const DB_URL = process.env.POSTGRES_URL || process.env.DATABASE_URL || "";
export const IS_REMOTE = DB_URL !== "";
const LOCAL_DIR = "data/pgdata";
const WRITE_LOCK = 7240100;             // 所有「改名額」的動作都排隊拿這把鎖

/* ---------- 設定資料：以程式碼為準，每次啟動同步到資料庫 ---------- */

/** Teacher（老師為虛構；verifyUrl 正式上線前要填入可查核的認證頁面） */
const TEACHERS = [
  { id: "t1", name: "林語安", initial: "林",
    certifications: [{ title: "Yoga Alliance RYT200", year: 2019 }], verifyUrl: "",
    specialties: ["新手入門", "椅子瑜伽"],
    style: "口令放慢，每個動作先示範簡化版本，再視情況加深。",
    why: "以前在辦公室久坐，下班只想躺著。後來從呼吸和簡單伸展開始練，才發現運動可以不用逞強，所以想陪第一次來的人慢慢開始。" },
  { id: "t2", name: "陳柏宇", initial: "陳",
    certifications: [{ title: "Yoga Alliance RYT500", year: 2021 }], verifyUrl: "",
    specialties: ["哈達基礎", "流動瑜伽"],
    style: "會解釋動作為什麼這樣做，常用瑜伽磚與伸展帶輔助。",
    why: "當過多年的跑步愛好者，常常受小傷。學瑜伽後開始注意身體的界線，希望大家練習時也能先聽身體的聲音。" },
  { id: "t3", name: "王晴", initial: "王",
    certifications: [{ title: "Yoga Alliance RYT200", year: 2020 }, { title: "陰瑜伽進修 50 小時", year: 2023 }], verifyUrl: "",
    specialties: ["陰瑜伽", "新手入門"],
    style: "課堂安靜，單一動作停留較久，會提醒你隨時可以退出動作。",
    why: "喜歡在忙碌的一天裡，留一小時什麼都不用趕的時間。希望教室是一個不用表現、可以慢下來的地方。" }
];

/** ClassType */
const CLASS_TYPES = [
  { id: "c1", name: "新手入門", level: 1, suitableFor: "第一次接觸瑜伽、覺得自己身體很僵硬的人", notes: "全程提供簡化動作，可隨時休息；課前請勿吃太飽。" },
  { id: "c2", name: "椅子瑜伽", level: 1, suitableFor: "久坐上班族、不方便坐在地板上的人", notes: "大部分動作在椅子上完成，穿一般便服即可。" },
  { id: "c3", name: "陰瑜伽",   level: 1, suitableFor: "想放慢步調、做長時間伸展的人", notes: "單一動作停留 3–5 分鐘；膝蓋或腰部不適請先告知老師。" },
  { id: "c4", name: "哈達基礎", level: 2, suitableFor: "上過新手課 4 堂以上，想學正確動作的人", notes: "會練習基本站姿與平衡，可使用輔具。" },
  { id: "c5", name: "流動瑜伽", level: 3, suitableFor: "規律練習半年以上、想增加強度的人", notes: "節奏較快，含倒立準備動作；不想做的動作可以跳過。" }
];

/** 每週固定課表（weekday：0＝週日 … 6＝週六）。伺服器會依它產生未來 7 天的 class_sessions。
 *  seedConfirmed／seedWaiting：新產生的課要放幾位「示範學員」報名與候補 */
const WEEKLY_TEMPLATE = [
  { key: "A", weekday: 1, classTypeId: "c1", teacherId: "t1", start: "19:30", end: "20:30", room: "A 教室", capacity: 14, seedConfirmed: 9,  seedWaiting: 0 },
  { key: "B", weekday: 2, classTypeId: "c2", teacherId: "t1", start: "12:15", end: "13:00", room: "B 教室", capacity: 8,  seedConfirmed: 8,  seedWaiting: 1 },
  { key: "C", weekday: 2, classTypeId: "c4", teacherId: "t2", start: "19:30", end: "20:30", room: "A 教室", capacity: 14, seedConfirmed: 10, seedWaiting: 0 },
  { key: "D", weekday: 3, classTypeId: "c3", teacherId: "t3", start: "19:30", end: "20:45", room: "B 教室", capacity: 10, seedConfirmed: 10, seedWaiting: 3 },
  { key: "E", weekday: 4, classTypeId: "c2", teacherId: "t1", start: "12:15", end: "13:00", room: "B 教室", capacity: 8,  seedConfirmed: 5,  seedWaiting: 0 },
  { key: "F", weekday: 4, classTypeId: "c5", teacherId: "t2", start: "19:30", end: "20:30", room: "A 教室", capacity: 14, seedConfirmed: 13, seedWaiting: 0 },
  { key: "G", weekday: 5, classTypeId: "c1", teacherId: "t3", start: "19:30", end: "20:30", room: "A 教室", capacity: 12, seedConfirmed: 11, seedWaiting: 0 },
  { key: "H", weekday: 6, classTypeId: "c1", teacherId: "t1", start: "09:00", end: "10:00", room: "A 教室", capacity: 14, seedConfirmed: 11, seedWaiting: 0 },
  { key: "I", weekday: 6, classTypeId: "c4", teacherId: "t2", start: "10:30", end: "11:30", room: "A 教室", capacity: 14, seedConfirmed: 14, seedWaiting: 2 },
  { key: "J", weekday: 0, classTypeId: "c3", teacherId: "t3", start: "09:30", end: "10:45", room: "B 教室", capacity: 10, seedConfirmed: 6,  seedWaiting: 0 },
  { key: "K", weekday: 0, classTypeId: "c5", teacherId: "t2", start: "16:00", end: "17:00", room: "A 教室", capacity: 14, seedConfirmed: 7,  seedWaiting: 0 }
];

/** 兩條狀態機（投影片 8） */
export const ENROLLMENT_STATUSES = ["registered", "confirmed", "attended", "settled", "cancelled", "no_show"];
export const WAITLIST_STATUSES = ["waiting", "notified", "promoted", "expired", "withdrawn"];

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS teachers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, initial TEXT NOT NULL DEFAULT '',
    certifications JSONB NOT NULL DEFAULT '[]', verify_url TEXT NOT NULL DEFAULT '',
    specialties TEXT[] NOT NULL DEFAULT '{}', style TEXT NOT NULL DEFAULT '', why TEXT NOT NULL DEFAULT '',
    sort INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS class_types (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, level INTEGER NOT NULL CHECK (level BETWEEN 1 AND 3),
    suitable_for TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', sort INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS class_sessions (
    id TEXT PRIMARY KEY,                               -- 例如 S270106-D（日期＋課表代號）
    class_type_id TEXT NOT NULL REFERENCES class_types(id),
    teacher_id TEXT NOT NULL REFERENCES teachers(id),
    date TEXT NOT NULL,                                -- '2027-01-06'（台灣日期）
    start_time TEXT NOT NULL, end_time TEXT NOT NULL,
    starts_at TIMESTAMPTZ NOT NULL,                    -- 開課時間（計算取消期限、遞補截止用）
    room TEXT NOT NULL,
    capacity INTEGER NOT NULL CHECK (capacity >= 0)    -- 課程總名額
  )`,
  `CREATE TABLE IF NOT EXISTS enrollments (
    id TEXT PRIMARY KEY,                               -- 報名編號，例如 E270106-K7QM
    session_id TEXT NOT NULL REFERENCES class_sessions(id),
    student_name TEXT NOT NULL,
    phone TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'confirmed'
      CHECK (status IN ('registered', 'confirmed', 'attended', 'settled', 'cancelled', 'no_show')),
    late_cancel BOOLEAN NOT NULL DEFAULT false,        -- 開課前 12 小時內取消（扣堂）
    from_waitlist TEXT,                                -- 由哪一筆候補轉正而來
    token TEXT NOT NULL,                               -- 學員查詢、取消用的祕密憑證
    is_demo BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    status_updated_at TIMESTAMPTZ
  )`,
  `CREATE TABLE IF NOT EXISTS waitlist_entries (
    id TEXT PRIMARY KEY,                               -- 候補編號，例如 W270106-P2XA
    session_id TEXT NOT NULL REFERENCES class_sessions(id),
    student_name TEXT NOT NULL,
    phone TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'waiting'
      CHECK (status IN ('waiting', 'notified', 'promoted', 'expired', 'withdrawn')),
    notify_by TEXT NOT NULL DEFAULT '簡訊',
    notified_at TIMESTAMPTZ,
    hold_until TIMESTAMPTZ,                            -- 通知後保留到幾點
    token TEXT NOT NULL,
    is_demo BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),     -- 候補順位依登記時間排序
    status_updated_at TIMESTAMPTZ
  )`,
  `CREATE TABLE IF NOT EXISTS student_notes (
    id BIGSERIAL PRIMARY KEY,
    ref_id TEXT NOT NULL,                              -- 對應的報名或候補編號
    session_id TEXT NOT NULL REFERENCES class_sessions(id),
    experience TEXT NOT NULL CHECK (experience IN ('none', 'some', 'regular')),
    body_condition TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_date ON class_sessions (date)`,
  `CREATE INDEX IF NOT EXISTS idx_enrollments_session ON enrollments (session_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_waitlist_session ON waitlist_entries (session_id, status, created_at)`,
  // 同一支電話在同一堂課：只能有一筆有效報名、一筆有效候補（資料庫層的最後防線）
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_enrollment_active ON enrollments (session_id, phone) WHERE status = 'confirmed'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_waitlist_active ON waitlist_entries (session_id, phone) WHERE status IN ('waiting', 'notified')`,

  // ---- 遞補函式：逾時失效 → 有空位就依順位通知（伺服器與 Supabase Cron 共用）----
  `CREATE OR REPLACE FUNCTION advance_waitlists() RETURNS integer
   LANGUAGE plpgsql AS $fn$
   DECLARE
     s RECORD;
     next_entry RECORD;
     free_seats integer;
     notified_count integer := 0;
   BEGIN
     PERFORM pg_advisory_xact_lock(${WRITE_LOCK});   -- 和報名、取消排同一個隊

     -- 1. 通知後超過保留時間沒回覆 → 逾時失效
     UPDATE waitlist_entries SET status = 'expired', status_updated_at = now()
     WHERE status = 'notified' AND hold_until < now();

     -- 2. 已經開課，還在候補中的 → 逾時失效
     UPDATE waitlist_entries wl SET status = 'expired', status_updated_at = now()
     FROM class_sessions cs
     WHERE cs.id = wl.session_id AND wl.status = 'waiting' AND cs.starts_at <= now();

     -- 3. 開課前 ${NO_REFILL_HOURS} 小時以前、有空位、有人候補 → 依登記順序通知
     FOR s IN
       SELECT cs.id, cs.capacity FROM class_sessions cs
       WHERE cs.starts_at > now() + interval '${NO_REFILL_HOURS} hours'
         AND EXISTS (SELECT 1 FROM waitlist_entries x WHERE x.session_id = cs.id AND x.status = 'waiting')
     LOOP
       free_seats := s.capacity
         - (SELECT count(*) FROM enrollments e WHERE e.session_id = s.id AND e.status = 'confirmed')
         - (SELECT count(*) FROM waitlist_entries x WHERE x.session_id = s.id AND x.status = 'notified');
       FOR next_entry IN
         SELECT id FROM waitlist_entries
         WHERE session_id = s.id AND status = 'waiting'
         ORDER BY created_at, id
         LIMIT greatest(free_seats, 0)
       LOOP
         UPDATE waitlist_entries
         SET status = 'notified', notified_at = now(),
             hold_until = now() + interval '${HOLD_HOURS} hours', status_updated_at = now()
         WHERE id = next_entry.id;
         notified_count := notified_count + 1;
       END LOOP;
     END LOOP;

     RETURN notified_count;
   END
   $fn$`,
  // 這個函式只給伺服器和排程用，不開放給 Supabase 的公開 API 呼叫
  `REVOKE EXECUTE ON FUNCTION advance_waitlists() FROM PUBLIC`,
  `DO $$ BEGIN
     IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
       REVOKE EXECUTE ON FUNCTION advance_waitlists() FROM anon;
     END IF;
     IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
       REVOKE EXECUTE ON FUNCTION advance_waitlists() FROM authenticated;
     END IF;
   END $$`,

  // Supabase 會把 public 資料表開放給網頁 API；開 RLS 且不設規則＝只有伺服器能讀寫（學員資料不外流）
  `ALTER TABLE teachers ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE class_types ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE class_sessions ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE enrollments ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE waitlist_entries ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE student_notes ENABLE ROW LEVEL SECURITY`
];

/* ---------- 日期工具：一律以台灣時間計算 ---------- */
export function todayISO() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
export function addDays(iso, n) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function weekdayOf(iso) {
  return new Date(iso + "T00:00:00Z").getUTCDay();
}
export function taipeiTimeMs(dateISO, hhmm) {
  return Date.parse(`${dateISO}T${hhmm}:00+08:00`);
}
const ymd = iso => iso.replaceAll("-", "").slice(2);   // 2027-01-06 → 270106

/* ---------- 連線（和餐廳、診所 Supabase 版相同） ---------- */
export class ConfigError extends Error {}

function cleanConnectionString(url) {
  const u = new URL(url);
  for (const key of ["sslmode", "sslrootcert", "supa", "workaround", "pgbouncer"]) u.searchParams.delete(key);
  return u.toString();
}

async function createDbClient() {
  if (!IS_REMOTE) {
    if (process.env.VERCEL) {
      throw new ConfigError("尚未連接資料庫：請在 Vercel 專案的 Storage 分頁連接 Supabase，然後重新部署（Redeploy）");
    }
    fs.mkdirSync(LOCAL_DIR, { recursive: true });
    const { PGlite } = await import("@electric-sql/pglite");
    const pglite = await PGlite.create(LOCAL_DIR);
    const wrap = q => (text, params) => q(text, params).then(r => ({ rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }));
    return {
      label: `本機 PGlite（${LOCAL_DIR}）`,
      query: wrap((t, p) => pglite.query(t, p)),
      transaction: fn => pglite.transaction(tx => fn({ query: wrap((t, p) => tx.query(t, p)) })),
      close: () => pglite.close()
    };
  }
  const { default: pg } = await import("pg");
  const host = new URL(DB_URL).hostname;
  const isLocalHost = host === "localhost" || host === "127.0.0.1";
  const pool = new pg.Pool({
    connectionString: cleanConnectionString(DB_URL),
    ssl: isLocalHost ? false : { rejectUnauthorized: false },   // 教學簡化：不驗證 Supabase 憑證
    max: 3,
    idleTimeoutMillis: 10000
  });
  return {
    label: `PostgreSQL（${host}）`,
    query: (t, p) => pool.query(t, p),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end()
  };
}

/** 建表＋同步設定＋產生未來 7 天的課（上鎖，避免多個執行個體同時建表） */
async function initDatabase(db) {
  await db.transaction(async tx => {
    await tx.query("SELECT pg_advisory_xact_lock(7240101)");
    for (const stmt of SCHEMA) await tx.query(stmt);

    for (const [i, t] of TEACHERS.entries()) {
      await tx.query(
        `INSERT INTO teachers (id, name, initial, certifications, verify_url, specialties, style, why, sort)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, initial=EXCLUDED.initial, certifications=EXCLUDED.certifications,
           verify_url=EXCLUDED.verify_url, specialties=EXCLUDED.specialties, style=EXCLUDED.style, why=EXCLUDED.why, sort=EXCLUDED.sort`,
        [t.id, t.name, t.initial, JSON.stringify(t.certifications), t.verifyUrl, t.specialties, t.style, t.why, i]
      );
    }
    for (const [i, c] of CLASS_TYPES.entries()) {
      await tx.query(
        `INSERT INTO class_types (id, name, level, suitable_for, notes, sort) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, level=EXCLUDED.level, suitable_for=EXCLUDED.suitable_for,
           notes=EXCLUDED.notes, sort=EXCLUDED.sort`,
        [c.id, c.name, c.level, c.suitableFor, c.notes, i]
      );
    }
    await ensureSessions(tx);
  });
}

/** 依每週固定課表，補上未來 7 天還沒建立的課；新建立的課順便放入示範學員 */
export async function ensureSessions(tx) {
  const today = todayISO();
  let created = 0;
  for (let i = 0; i < BOOKING_WINDOW_DAYS; i++) {
    const date = addDays(today, i);
    for (const t of WEEKLY_TEMPLATE.filter(x => x.weekday === weekdayOf(date))) {
      const id = `S${ymd(date)}-${t.key}`;
      const r = await tx.query(
        `INSERT INTO class_sessions (id, class_type_id, teacher_id, date, start_time, end_time, starts_at, room, capacity)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [id, t.classTypeId, t.teacherId, date, t.start, t.end, new Date(taipeiTimeMs(date, t.start)).toISOString(), t.room, t.capacity]
      );
      if (r.rows.length) {
        created++;
        await seedSession(tx, id, t);
      }
    }
  }
  return created;
}

/** 示範學員：模擬「其他學員」已經報名或候補（電話不是真的，每人不同以符合唯一索引） */
async function seedSession(tx, sessionId, t) {
  const tail = sessionId.slice(1);   // 270106-D
  for (let i = 0; i < t.seedConfirmed; i++) {
    await tx.query(
      `INSERT INTO enrollments (id, session_id, student_name, phone, status, token, is_demo, created_at)
       VALUES ($1,$2,'示範學員',$3,'confirmed',gen_random_uuid()::text,true, now() - interval '2 days')`,
      [`DE${tail}${String(i).padStart(2, "0")}`, sessionId, `0900000${String(i).padStart(3, "0")}`]
    );
  }
  for (let i = 0; i < t.seedWaiting; i++) {
    // 候補順位依 created_at 排序：示範候補排在真實學員前面
    await tx.query(
      `INSERT INTO waitlist_entries (id, session_id, student_name, phone, status, token, is_demo, created_at)
       VALUES ($1,$2,'示範學員',$3,'waiting',gen_random_uuid()::text,true, now() - interval '1 day' + ($4 || ' minutes')::interval)`,
      [`DW${tail}${String(i).padStart(2, "0")}`, sessionId, `0900001${String(i).padStart(3, "0")}`, String(i)]
    );
  }
}

let dbPromise = null;
export function getDb() {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await createDbClient();
      await initDatabase(db);
      return db;
    })().catch(err => { dbPromise = null; throw err; });
  }
  return dbPromise;
}

/** 重新產生未來 7 天的示範資料（真實報名與候補不受影響） */
export async function reseedDemo(db) {
  return db.transaction(async tx => {
    await tx.query(`SELECT pg_advisory_xact_lock(${WRITE_LOCK})`);
    await tx.query("DELETE FROM enrollments WHERE is_demo AND session_id IN (SELECT id FROM class_sessions WHERE date >= $1)", [todayISO()]);
    await tx.query("DELETE FROM waitlist_entries WHERE is_demo AND session_id IN (SELECT id FROM class_sessions WHERE date >= $1)", [todayISO()]);
    const rows = await tx.query("SELECT id FROM class_sessions WHERE date >= $1", [todayISO()]);
    let n = 0;
    for (const { id } of rows.rows) {
      const t = WEEKLY_TEMPLATE.find(x => x.key === id.split("-")[1]);
      if (t) { await seedSession(tx, id, t); n++; }
    }
    return n;
  });
}

export async function resetDatabase() {
  const db = await createDbClient();
  for (const t of ["student_notes", "waitlist_entries", "enrollments", "class_sessions", "class_types", "teachers"]) {
    await db.query(`DROP TABLE IF EXISTS ${t}`);
  }
  await db.query("DROP FUNCTION IF EXISTS advance_waitlists()");
  await initDatabase(db);
  return db;
}

export { WRITE_LOCK };

/* ---------- 直接執行 node db.js --seed / --reset / --advance ---------- */
function isRunDirectly() {
  try { return !!process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1]); }
  catch { return false; }
}
if (isRunDirectly()) {
  try {
    if (process.argv.includes("--reset")) {
      const db = await resetDatabase();
      console.log(`✔ 已清空並重建 ${db.label}，並放入未來 ${BOOKING_WINDOW_DAYS} 天的課與示範學員`);
      await db.close();
    } else if (process.argv.includes("--seed")) {
      const db = await getDb();
      const n = await reseedDemo(db);
      console.log(`✔ 已在 ${db.label} 重新產生 ${n} 堂課的示範學員（真實資料不受影響）`);
      await db.close();
    } else if (process.argv.includes("--advance")) {
      const db = await getDb();
      const n = await db.transaction(async tx => (await tx.query("SELECT advance_waitlists() AS n")).rows[0].n);
      console.log(`✔ 已執行遞補：這次通知了 ${n} 位候補學員`);
      await db.close();
    } else {
      console.log("用法：npm run seed ／ npm run reset ／ npm run advance");
    }
  } catch (err) {
    console.error("✘ 失敗：", err.message);
    process.exitCode = 1;
  }
}
