# 慢息瑜伽教室：課程報名網站（Supabase 教學版）

第八講「瑜伽教室網站」前端原型的後端版本。名額、候補順位與遞補都由資料庫處理，多人同時報名也不會超收。

> 教室、老師、課表與示範學員皆為虛構的教學資料，請勿輸入真實個資。

| 執行環境 | 資料庫 |
|---|---|
| 本機（`npm start`） | PGlite（npm 套件內建的 PostgreSQL，資料在 `data/pgdata`，不用另外安裝） |
| Vercel | Supabase（連接後自動取得 `POSTGRES_URL`） |

## 啟動

需要 Node.js 20.6 以上（建議 22 LTS）。

```bash
npm install
npm start
```

開啟 http://localhost:3000 。不要直接雙擊 `public/index.html`，那樣連不到後端。

## 常用指令

| 指令 | 說明 |
|---|---|
| `npm start` | 啟動伺服器 |
| `npm run reset` | 清空所有資料表並重建，放入未來 7 天的課與示範學員 |
| `npm run seed` | 只重新產生示範學員，真實報名與候補不受影響 |
| `npm run advance` | 手動執行一次遞補（逾時失效 → 通知下一位） |

## 六張資料表（對應投影片 10）

| 資料表 | 資料模型 | 內容 |
|---|---|---|
| `teachers` | Teacher | 姓名、證照、專長、教學風格、為什麼教瑜伽 |
| `class_types` | ClassType | 課名、難度、適合對象、注意事項 |
| `class_sessions` | ClassSession | 一堂課：關聯老師與類型；日期、時間、教室、名額 |
| `enrollments` | Enrollment | 報名主線：registered／confirmed／attended／settled，cancelled／no_show |
| `waitlist_entries` | WaitlistEntry | 候補副線：waiting／notified／promoted，expired／withdrawn |
| `student_notes` | StudentNote | 身體狀況與經驗程度，只給老師課前參考，**任何 API 都不回傳** |

所有資料表都開啟 RLS，Supabase 的公開 API 讀不到學員資料。課表依 `db.js` 的 `WEEKLY_TEMPLATE` 自動產生未來 7 天的課。

## 名額怎麼算（對應投影片 7）

```
可報名名額 = 課程總名額 − 已確認報名人數 − 保留中的遞補名額
```

已通知遞補、還在 2 小時保留時間內的名額，會先替候補學員留著，新來的人只能排候補。

## 遞補函式 advance_waitlists()

資料庫裡的一個函式，伺服器每次讀課表、報名、取消、轉正前都會先執行：

1. 通知後超過 2 小時沒回覆 → `expired`
2. 已經開課還在候補中 → `expired`
3. 開課前 2 小時以前、有空位、有人候補 → 依登記順序改成 `notified`，保留 2 小時

所有會改變名額的動作都排隊拿同一把鎖（`pg_advisory_xact_lock`），所以兩台手機同時報最後一個名額，只會有一台成功，另一台自動排入候補。

## API

| 方法 | 路徑 | 說明 |
|---|---|---|
| GET | `/api/health` | 伺服器狀態，`"database":"postgres"` 代表已連上 Supabase |
| GET | `/api/config` | 老師、課程類型、規則 |
| GET | `/api/schedule` | 未來 7 天課表與名額（不含個資） |
| GET | `/api/sessions/:id` | 一堂課的名額明細與候補隊伍（不含姓名電話） |
| POST | `/api/enrollments` | 報名；額滿時自動改成候補登記 |
| GET | `/api/my/:id` | 查詢自己的報名或候補（標頭帶 `X-Token`） |
| POST | `/api/my/:id/cancel` | 取消報名或候補（標頭帶 `X-Token`） |
| POST | `/api/my/:id/accept` | 收到遞補通知後確認轉正（標頭帶 `X-Token`） |

## 讓遞補在沒人開網頁時也會跑（Supabase Cron，選做）

在 Supabase 主控台 Integrations → Cron 啟用後，於 SQL Editor 執行：

```sql
select cron.schedule('advance-waitlists', '*/5 * * * *', 'select advance_waitlists()');
```
