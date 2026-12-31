// =========================================================
// server.js：瑜伽教室報名 API（Express + PostgreSQL / Supabase）
//
// API 一覽
//   GET  /api/health                  伺服器與資料庫狀態
//   GET  /api/config                  老師、課程類型、規則
//   GET  /api/schedule                未來 7 天課表與剩餘名額（先執行遞補；不含任何個資）
//   GET  /api/sessions/:id            一堂課的名額明細與候補隊伍（不含姓名電話）
//   POST /api/enrollments             報名；額滿時自動改成候補登記（交易＋上鎖，不會超收）
//   GET  /api/my/:id                  查詢自己的報名或候補（需 X-Token）
//   POST /api/my/:id/cancel           取消報名／取消候補（需 X-Token）
//   POST /api/my/:id/accept           收到遞補通知後確認轉正（需 X-Token）
// =========================================================
import express from "express";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getDb, ensureSessions, todayISO, addDays, weekdayOf, ConfigError, IS_REMOTE, WRITE_LOCK,
  BOOKING_WINDOW_DAYS, HOLD_HOURS, FREE_CANCEL_HOURS, NO_REFILL_HOURS, CLOSE_MINUTES
} from "./db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

class ApiError extends Error {
  constructor(status, code, message, fields) {
    super(message);
    this.status = status; this.code = code; this.fields = fields;
  }
}

const ENROLL_TEXT = { registered: "已報名", confirmed: "已確認", attended: "已到課", settled: "結算完成", cancelled: "已取消", no_show: "未到課" };
const WAIT_TEXT = { waiting: "候補中", notified: "已通知遞補", promoted: "已轉正", expired: "逾時失效", withdrawn: "自行取消" };
const EXPERIENCES = ["none", "some", "regular"];
const HOUR = 3600 * 1000;

/* ---------- 時間顯示（台灣時間） ---------- */
function hhmm(ts) {
  if (!ts) return null;
  return new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ts));
}
function dateLabel(iso) {
  return `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}（週${"日一二三四五六"[weekdayOf(iso)]}）`;
}

/* ---------- 設定資料：從資料庫讀出，同一個執行個體只讀一次 ---------- */
let configCache = null;
async function getConfig() {
  if (configCache) return configCache;
  const db = await getDb();
  const [t, c] = await Promise.all([
    db.query("SELECT * FROM teachers ORDER BY sort"),
    db.query("SELECT * FROM class_types ORDER BY sort")
  ]);
  configCache = {
    teachers: t.rows.map(x => ({
      id: x.id, name: x.name, initial: x.initial, certifications: x.certifications, verifyUrl: x.verify_url,
      specialties: x.specialties, style: x.style, why: x.why
    })),
    classTypes: c.rows.map(x => ({ id: x.id, name: x.name, level: x.level, suitableFor: x.suitable_for, notes: x.notes }))
  };
  return configCache;
}

/** 跨過午夜時補上新的一天的課（同一個執行個體一天只做一次） */
let ensuredFor = null;
async function ensureToday(db) {
  if (ensuredFor === todayISO()) return;
  await db.transaction(async tx => {
    await tx.query(`SELECT pg_advisory_xact_lock(${WRITE_LOCK})`);
    await ensureSessions(tx);
  });
  ensuredFor = todayISO();
}

/** 執行遞補函式（逾時失效 → 有空位就通知下一位） */
async function advance(q) {
  const r = await q("SELECT advance_waitlists() AS n");
  return r.rows[0].n;
}

/* =========================================================
   名額計算（投影片 7）
   可報名名額 = 課程總名額 − 已確認報名人數 − 保留中的遞補名額
   （已通知遞補、還在 2 小時保留時間內的名額，先替候補學員留著）
   ========================================================= */
const SESSION_SQL = `
  SELECT cs.*,
    (SELECT count(*) FROM enrollments e WHERE e.session_id = cs.id AND e.status = 'confirmed')::int AS confirmed,
    (SELECT count(*) FROM waitlist_entries w WHERE w.session_id = cs.id AND w.status = 'notified')::int AS held,
    (SELECT count(*) FROM waitlist_entries w WHERE w.session_id = cs.id AND w.status = 'waiting')::int AS waiting
  FROM class_sessions cs`;

function publicSession(row) {
  const remaining = Math.max(0, row.capacity - row.confirmed - row.held);
  const startsMs = new Date(row.starts_at).getTime();
  const closed = startsMs - Date.now() < CLOSE_MINUTES * 60 * 1000;
  const noRefill = startsMs - Date.now() < NO_REFILL_HOURS * HOUR;
  return {
    id: row.id, classTypeId: row.class_type_id, teacherId: row.teacher_id,
    date: row.date, dateLabel: dateLabel(row.date), start: row.start_time, end: row.end_time, room: row.room,
    capacity: row.capacity, confirmed: row.confirmed, held: row.held, waiting: row.waiting, remaining,
    state: closed ? "closed" : remaining > 0 ? "open" : noRefill ? "full_no_waitlist" : "full"
  };
}

async function loadSession(q, id) {
  const r = await q(`${SESSION_SQL} WHERE cs.id = $1`, [id]);
  return r.rows[0] || null;
}

/* ---------- 驗證報名資料（前端驗證可以被繞過，後端一定要再檢查） ---------- */
function validateEnrollment(body = {}) {
  const fields = {};
  const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const phone = typeof body.phone === "string" ? body.phone.replace(/[\s-]/g, "") : "";
  const experience = body.experience;
  const bodyFlag = body.bodyFlag;
  const bodyNote = typeof body.bodyNote === "string" ? body.bodyNote.trim() : "";

  if (!/^S\d{6}-[A-Z]$/.test(sessionId)) fields.sessionId = "請選擇要報名的課程";
  if (!name) fields.name = "請填寫姓名";
  else if ([...name].length > 20) fields.name = "姓名最多 20 字";
  if (!/^09\d{8}$/.test(phone)) fields.phone = "請輸入 09 開頭的 10 碼手機號碼";
  if (!EXPERIENCES.includes(experience)) fields.experience = "請選擇經驗程度";
  if (!["yes", "no"].includes(bodyFlag)) fields.body = "請選擇一項";
  else if (bodyFlag === "yes" && !bodyNote) fields.body = "請簡單說明身體狀況，讓老師準備替代動作";
  else if ([...bodyNote].length > 150) fields.body = "身體狀況說明最多 150 字";
  if (body.agreeRules !== true) fields.agree = "請先確認取消規則";
  if (Object.keys(fields).length) throw new ApiError(400, "VALIDATION", "資料格式不正確", fields);

  return { sessionId, name, phone, experience, bodyCondition: bodyFlag === "yes" ? bodyNote : "無特別狀況" };
}

function makeId(prefix, date) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 4; i++) code += chars[crypto.randomInt(chars.length)];
  return `${prefix}${date.replaceAll("-", "").slice(2)}-${code}`;
}

/** 報名或候補：交易裡先拿鎖、先跑遞補，再重新計算名額才寫入。
 *  不上鎖的話，兩台手機同時報最後一個名額都會成功（超收）。 */
async function createEnrollment(input) {
  await getConfig();   // 先在交易外讀好設定：交易裡再向連線池要第二條連線，會在高併發時卡死
  const db = await getDb();
  const token = crypto.randomBytes(16).toString("hex");

  return db.transaction(async tx => {
    const q = (t, p) => tx.query(t, p);
    await q(`SELECT pg_advisory_xact_lock(${WRITE_LOCK})`);
    await advance(q);   // 先處理逾時與遞補，候補學員優先於新報名

    const row = await loadSession(q, input.sessionId);
    if (!row || row.date < todayISO()) throw new ApiError(404, "SESSION_NOT_FOUND", "找不到這堂課，請重新整理課表");
    const s = publicSession(row);
    if (s.state === "closed") throw new ApiError(409, "CLOSED", `開課前 ${CLOSE_MINUTES} 分鐘停止線上報名，請改選其他課程`);

    const dup = await q(
      `SELECT 'E' AS k FROM enrollments WHERE session_id = $1 AND phone = $2 AND status = 'confirmed'
       UNION ALL
       SELECT 'W' FROM waitlist_entries WHERE session_id = $1 AND phone = $2 AND status IN ('waiting', 'notified')`,
      [input.sessionId, input.phone]
    );
    if (dup.rows.length) {
      throw new ApiError(409, "DUPLICATE", `這支電話已經${dup.rows[0].k === "E" ? "報名" : "在候補"}這堂課了`, { phone: "這支電話已經登記過這堂課" });
    }

    let record;
    if (s.remaining > 0) {
      // 已確認 < 總名額：報名成功（已確認報名 + 1）
      const id = makeId("E", row.date);
      const r = await q(
        `INSERT INTO enrollments (id, session_id, student_name, phone, status, token, created_at)
         VALUES ($1,$2,$3,$4,'confirmed',$5, clock_timestamp()) RETURNING *`,
        [id, input.sessionId, input.name, input.phone, token]
      );
      record = { kind: "enrollment", row: r.rows[0] };
    } else {
      if (s.state === "full_no_waitlist") {
        throw new ApiError(409, "NO_WAITLIST", `開課前 ${NO_REFILL_HOURS} 小時內不再遞補，這堂課已不開放候補`);
      }
      // 已確認 = 總名額：登記候補，順位依登記時間
      const id = makeId("W", row.date);
      const r = await q(
        `INSERT INTO waitlist_entries (id, session_id, student_name, phone, status, token, created_at)
         VALUES ($1,$2,$3,$4,'waiting',$5, clock_timestamp()) RETURNING *`,   // 拿到鎖的時間＝候補順位
        [id, input.sessionId, input.name, input.phone, token]
      );
      record = { kind: "waitlist", row: r.rows[0] };
    }

    // StudentNote：只存進資料庫給老師課前參考，任何 API 都不會回傳
    await q(
      "INSERT INTO student_notes (ref_id, session_id, experience, body_condition) VALUES ($1,$2,$3,$4)",
      [record.row.id, input.sessionId, input.experience, input.bodyCondition]
    );

    const pub = await publicRecord(q, record.kind, record.row);
    return { ...pub, token };
  });
}

/** 回傳給學員本人的資料（電話遮罩；候補附上目前順位） */
async function publicRecord(q, kind, row) {
  const cfg = await getConfig();
  const s = await loadSession(q, row.session_id);
  const type = cfg.classTypes.find(c => c.id === s.class_type_id);
  const teacher = cfg.teachers.find(t => t.id === s.teacher_id);
  const p = String(row.phone);
  const base = {
    id: row.id, kind, status: row.status,
    statusText: kind === "enrollment" ? ENROLL_TEXT[row.status] : WAIT_TEXT[row.status],
    sessionId: s.id, date: s.date, dateLabel: dateLabel(s.date), start: s.start_time, end: s.end_time, room: s.room,
    className: type?.name, teacherName: teacher?.name,
    name: row.student_name, phone: `${p.slice(0, 4)}-***-${p.slice(-3)}`
  };
  if (kind === "enrollment") {
    const freeUntil = new Date(new Date(s.starts_at).getTime() - FREE_CANCEL_HOURS * HOUR);
    return {
      ...base, lateCancel: row.late_cancel, fromWaitlist: row.from_waitlist,
      freeCancelUntil: `${dateLabel(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(freeUntil))} ${hhmm(freeUntil)}`
    };
  }
  let position = null;
  if (row.status === "waiting") {
    const r = await q(
      `SELECT count(*)::int AS n FROM waitlist_entries
       WHERE session_id = $1 AND status = 'waiting'
         AND (created_at, id) <= (SELECT created_at, id FROM waitlist_entries WHERE id = $2)`,
      [row.session_id, row.id]
    );
    position = r.rows[0].n;
  }
  return { ...base, position, notifyBy: row.notify_by, holdUntil: hhmm(row.hold_until) };
}

/** 依編號找到自己的報名或候補，並核對 token */
async function findOwn(q, req, { forUpdate = false } = {}) {
  const id = String(req.params.id || "");
  const token = String(req.get("X-Token") || "");
  const m = /^([EW])\d{6}-[A-Z0-9]{4}$/.exec(id);
  if (!m) throw new ApiError(404, "NOT_FOUND", "找不到這筆紀錄");
  const kind = m[1] === "E" ? "enrollment" : "waitlist";
  const table = kind === "enrollment" ? "enrollments" : "waitlist_entries";
  const r = await q(`SELECT * FROM ${table} WHERE id = $1${forUpdate ? " FOR UPDATE" : ""}`, [id]);
  const row = r.rows[0];
  if (!row || row.is_demo) throw new ApiError(404, "NOT_FOUND", "找不到這筆紀錄");
  const a = Buffer.from(String(row.token)), b = Buffer.from(token);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new ApiError(404, "NOT_FOUND", "找不到這筆紀錄");
  return { kind, row };
}

/* ---------- Express ---------- */
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "10kb" }));
app.use(express.static(path.join(__dirname, "public")));   // Vercel 會改由 CDN 提供 public/
app.use("/api", (req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

app.get("/api/health", async (req, res) => {
  await getDb();
  res.json({ ok: true, database: IS_REMOTE ? "postgres" : "local-pglite", runtime: process.env.VERCEL ? "vercel" : "local", today: todayISO() });
});

app.get("/api/config", async (req, res) => {
  res.json({
    ...(await getConfig()),
    rules: { holdHours: HOLD_HOURS, freeCancelHours: FREE_CANCEL_HOURS, noRefillHours: NO_REFILL_HOURS, closeMinutes: CLOSE_MINUTES, bookingWindowDays: BOOKING_WINDOW_DAYS },
    today: todayISO()
  });
});

app.get("/api/schedule", async (req, res) => {
  const db = await getDb();
  await ensureToday(db);
  await db.transaction(tx => advance((t, p) => tx.query(t, p)));
  const today = todayISO();
  const r = await db.query(`${SESSION_SQL} WHERE cs.date >= $1 AND cs.date <= $2 ORDER BY cs.starts_at`, [today, addDays(today, BOOKING_WINDOW_DAYS - 1)]);
  res.json({ today, sessions: r.rows.map(publicSession) });
});

app.get("/api/sessions/:id", async (req, res) => {
  const db = await getDb();
  const row = await loadSession((t, p) => db.query(t, p), String(req.params.id));
  if (!row) throw new ApiError(404, "SESSION_NOT_FOUND", "找不到這堂課");
  const w = await db.query(
    `SELECT id, status, hold_until, is_demo FROM waitlist_entries WHERE session_id = $1 ORDER BY created_at, id`,
    [row.id]
  );
  let pos = 0;
  res.json({
    ...publicSession(row),
    waitlist: w.rows.map(x => ({
      id: x.id, demo: x.is_demo, status: x.status, statusText: WAIT_TEXT[x.status],
      position: x.status === "waiting" ? ++pos : null, holdUntil: hhmm(x.hold_until)
    }))
  });
});

app.post("/api/enrollments", async (req, res) => {
  const input = validateEnrollment(req.body);
  const result = await createEnrollment(input);
  console.log(`[${result.kind === "enrollment" ? "報名" : "候補"}] ${result.id} ${result.dateLabel} ${result.start} ${result.className}${result.position ? ` 第 ${result.position} 順位` : ""}`);
  res.status(201).json(result);
});

app.get("/api/my/:id", async (req, res) => {
  const db = await getDb();
  const q = (t, p) => db.query(t, p);
  const { kind, row } = await findOwn(q, req);
  res.json(await publicRecord(q, kind, row));
});

app.post("/api/my/:id/cancel", async (req, res) => {
  await getConfig();
  const db = await getDb();
  const result = await db.transaction(async tx => {
    const q = (t, p) => tx.query(t, p);
    await q(`SELECT pg_advisory_xact_lock(${WRITE_LOCK})`);
    const { kind, row } = await findOwn(q, req, { forUpdate: true });
    const s = await loadSession(q, row.session_id);
    const msToStart = new Date(s.starts_at).getTime() - Date.now();
    let message;
    if (kind === "enrollment") {
      if (row.status !== "confirmed") throw new ApiError(409, "NOT_CANCELLABLE", "這筆報名目前的狀態不能取消");
      if (msToStart <= 0) throw new ApiError(409, "STARTED", "已經開課，無法取消");
      const late = msToStart < FREE_CANCEL_HOURS * HOUR;
      await q("UPDATE enrollments SET status = 'cancelled', late_cancel = $2, status_updated_at = now() WHERE id = $1", [row.id, late]);
      message = late ? `已取消。開課前 ${FREE_CANCEL_HOURS} 小時內取消，依規則扣 1 堂。` : "已取消，不扣堂。";
    } else {
      if (!["waiting", "notified"].includes(row.status)) throw new ApiError(409, "NOT_CANCELLABLE", "這筆候補目前的狀態不能取消");
      await q("UPDATE waitlist_entries SET status = 'withdrawn', status_updated_at = now() WHERE id = $1", [row.id]);
      message = "已取消候補。";
    }
    const notified = await advance(q);   // 名額空出來 → 通知下一位候補
    if (notified) message += `已通知下一位候補學員（保留 ${HOLD_HOURS} 小時）。`;
    const r = await q(`SELECT * FROM ${kind === "enrollment" ? "enrollments" : "waitlist_entries"} WHERE id = $1`, [row.id]);
    return { ...(await publicRecord(q, kind, r.rows[0])), message };
  });
  console.log(`[取消] ${result.id} ${result.message}`);
  res.json(result);
});

app.post("/api/my/:id/accept", async (req, res) => {
  await getConfig();
  const db = await getDb();
  const result = await db.transaction(async tx => {
    const q = (t, p) => tx.query(t, p);
    await q(`SELECT pg_advisory_xact_lock(${WRITE_LOCK})`);
    await advance(q);   // 先確認保留時間還沒過
    const { kind, row } = await findOwn(q, req, { forUpdate: true });
    if (kind !== "waitlist") throw new ApiError(400, "NOT_WAITLIST", "只有候補可以確認轉正");
    if (row.status === "expired") throw new ApiError(409, "EXPIRED", "已超過保留時間，名額已通知下一位候補學員");
    if (row.status !== "notified") throw new ApiError(409, "NOT_NOTIFIED", "還沒輪到你遞補，請耐心等候通知");
    await q("UPDATE waitlist_entries SET status = 'promoted', status_updated_at = now() WHERE id = $1", [row.id]);
    const s = await loadSession(q, row.session_id);
    const id = makeId("E", s.date);
    const e = await q(
      `INSERT INTO enrollments (id, session_id, student_name, phone, status, from_waitlist, token)
       VALUES ($1,$2,$3,$4,'confirmed',$5,$6) RETURNING *`,
      [id, row.session_id, row.student_name, row.phone, row.id, row.token]
    );
    await q("UPDATE student_notes SET ref_id = $1 WHERE ref_id = $2", [id, row.id]);
    return { ...(await publicRecord(q, "enrollment", e.rows[0])), token: row.token, promotedFrom: row.id };
  });
  console.log(`[轉正] ${result.promotedFrom} → ${result.id}`);
  res.json(result);
});

app.use("/api", (req, res) => res.status(404).json({ error: { code: "NOT_FOUND", message: "沒有這個 API" } }));

app.use((err, req, res, next) => {
  if (err instanceof ApiError) return res.status(err.status).json({ error: { code: err.code, message: err.message, fields: err.fields } });
  if (err instanceof ConfigError) return res.status(503).json({ error: { code: "DB_NOT_CONFIGURED", message: err.message } });
  if (err.type === "entity.parse.failed") return res.status(400).json({ error: { code: "BAD_JSON", message: "JSON 格式錯誤" } });
  if (err.code === "23505") return res.status(409).json({ error: { code: "DUPLICATE", message: "這支電話已經登記過這堂課了" } });
  if (["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "ECONNRESET", "EAI_AGAIN"].includes(err.code) ||
      /Tenant or user not found|connection terminated|timeout exceeded|getaddrinfo/i.test(err.message || "")) {
    console.error("資料庫連線失敗：", err.message);
    return res.status(503).json({ error: { code: "DB_UNAVAILABLE", message: "暫時連不到資料庫。若使用 Supabase 免費方案，專案可能因一週沒有使用而暫停，請到 Supabase 主控台按 Resume project。" } });
  }
  console.error(err);
  res.status(500).json({ error: { code: "SERVER_ERROR", message: "伺服器發生錯誤，請稍後再試" } });
});

/* ---------- 本機啟動（Vercel 上不會執行） ---------- */
if (!process.env.VERCEL) {
  const PORT = Number(process.env.PORT) || 3000;
  getDb().then(db => {
    const server = app.listen(PORT, "0.0.0.0", () => {
      console.log("\n🧘 慢息瑜伽教室 報名伺服器已啟動（Supabase 版）");
      console.log(`   本機：      http://localhost:${PORT}`);
      for (const nets of Object.values(os.networkInterfaces())) {
        for (const n of nets || []) if (n.family === "IPv4" && !n.internal) console.log(`   同網路裝置：http://${n.address}:${PORT}`);
      }
      console.log(`   資料庫：    ${db.label}`);
      console.log("   按 Ctrl + C 停止\n");
    });
    const shutdown = () => server.close(async () => { await db.close(); process.exit(0); });
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  }).catch(err => { console.error("✘ 資料庫連線失敗：", err.message); process.exit(1); });
}

export default app;
