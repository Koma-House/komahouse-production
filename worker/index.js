// KOMA HOUSE 日帰り予約 API（Cloudflare Workers + Durable Object / SQLite）
//
// ルーティング: wrangler.jsonc の assets.run_worker_first により
// /dayuse/api/* だけがこの Worker に届く。その他のページは静的ファイルがそのまま配信される。
//
// 必要なシークレット（Cloudflare ダッシュボード > komahouse > 設定 > 変数とシークレット）:
//   FINCODE_SECRET_KEY  fincode のシークレットキー（FINCODE_ENV に合わせてテスト用／本番用）
//   AIRHOST_ICAL_URL    AirHost の iCal エクスポートURL（宿泊予約の取り込み用）
//   ADMIN_TOKEN         管理ページ /dayuse/admin/ 用の合言葉（任意）
//   NOTIFY_WEBHOOK_URL  予約通知の送信先（Google Chat / Slack / Discord の Webhook URL、任意）
//
// RemoteLOCK（玄関の暗証番号）は、RemoteLOCK クラウドの「iCal連携」でつなぐ。
//   /dayuse/api/lock.ics?k=<鍵> を RemoteLOCK に登録すると、確定した予約ごとに
//   その時間だけ使える暗証番号が発行され、予約者にメールで届く。
//   登録するURL（鍵つき）は管理ページ /dayuse/admin/ に表示される。
import { DurableObject } from "cloudflare:workers";

// ---------------------------------------------------------------- 設定
const DEFAULTS = {
  PRICE_WEEKDAY: 50000,
  PRICE_HOLIDAY: 70000, // 土・日・祝
  EARLY_PER_HOUR: 5000,
  EARLY_MAX_HOURS: 2, // 8:00 まで
  START_HOUR: 10,
  END_HOUR: 22,
  WINDOW_DAYS: 14, // 利用日の14日前から受付
  MIN_LEAD_DAYS: 3, // 利用日の3日前まで受付
  HOLD_MINUTES: 30, // 決済画面の有効時間（この間は日付を仮押さえ）
  REFUND_DAYS: 7,
  MAX_GUESTS: 30,
  LOCK_LEAD_MIN: 30, // 暗証番号は利用開始の30分前から有効（10:00開始なら 9:30）
  LOCK_TRAIL_MIN: 30, // 暗証番号は利用終了の30分後まで有効（22:00終了なら 22:30）
};

// 国民の祝日（振替休日を含む）。毎年末に翌々年分を追加する。
const HOLIDAYS = new Set([
  // 2027
  "2027-01-01", "2027-01-11", "2027-02-11", "2027-02-23", "2027-03-21", "2027-03-22",
  "2027-04-29", "2027-05-03", "2027-05-04", "2027-05-05", "2027-07-19", "2027-08-11",
  "2027-09-20", "2027-09-23", "2027-10-11", "2027-11-03", "2027-11-23",
  // 2028
  "2028-01-01", "2028-01-10", "2028-02-11", "2028-02-23", "2028-03-20", "2028-04-29",
  "2028-05-03", "2028-05-04", "2028-05-05", "2028-07-17", "2028-08-11", "2028-09-18",
  "2028-09-22", "2028-10-09", "2028-11-03", "2028-11-23",
]);

function config(env) {
  const num = (k) => {
    const v = Number(env[k]);
    return Number.isFinite(v) && env[k] !== undefined && env[k] !== "" ? v : DEFAULTS[k];
  };
  const c = {};
  for (const k of Object.keys(DEFAULTS)) c[k] = num(k);
  c.FINCODE_ENV = env.FINCODE_ENV === "live" ? "live" : "test";
  c.FINCODE_BASE = env.FINCODE_API_BASE || (c.FINCODE_ENV === "live" ? "https://api.fincode.jp" : "https://api.test.fincode.jp");
  c.PAY_TYPES = String(env.PAY_TYPES || "Card").split(",").map((s) => s.trim()).filter((s) => ["Card", "Paypay"].includes(s));
  if (!c.PAY_TYPES.length) c.PAY_TYPES = ["Card"];
  c.SITE_ORIGIN = (env.SITE_ORIGIN || "https://koma-house.com").replace(/\/$/, "");
  return c;
}

// ---------------------------------------------------------------- 日付（すべて日本時間）
const JST = 9 * 3600 * 1000;
const pad = (n) => String(n).padStart(2, "0");
const jstParts = (ms) => new Date(ms + JST);
const todayJst = (now = Date.now()) => {
  const d = jstParts(now);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
};
const toUtcMs = (ymd) => Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10));
const addDays = (ymd, n) => {
  const d = new Date(toUtcMs(ymd) + n * 86400000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
};
const dowOf = (ymd) => new Date(toUtcMs(ymd)).getUTCDay(); // 0=日
const isYmd = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && addDays(s, 0) === s;
const isHolidayRate = (ymd) => dowOf(ymd) === 0 || dowOf(ymd) === 6 || HOLIDAYS.has(ymd);
const fincodeDateTime = (ms) => {
  const d = jstParts(ms);
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
};

export function priceFor(ymd, earlyHours, c = DEFAULTS) {
  const base = isHolidayRate(ymd) ? c.PRICE_HOLIDAY : c.PRICE_WEEKDAY;
  return base + earlyHours * c.EARLY_PER_HOUR;
}

// ---------------------------------------------------------------- iCal
// AirHost の iCal から「泊」の期間 [start, end) を取り出す（end はチェックアウト日）。
export function parseIcal(text) {
  const lines = String(text).replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "").split(/\r?\n/);
  const events = [];
  let cur = null;
  const toDate = (value) => {
    const m = String(value).trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?/);
    if (!m) return null;
    if (m[4] !== undefined && m[7] === "Z") {
      const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
      return todayJst(ms);
    }
    return `${m[1]}-${m[2]}-${m[3]}`;
  };
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") cur = {};
    else if (line === "END:VEVENT") {
      if (cur && cur.start) {
        let end = cur.end && cur.end > cur.start ? cur.end : addDays(cur.start, 1);
        if (cur.status !== "CANCELLED") events.push({ start: cur.start, end, summary: cur.summary || "" });
      }
      cur = null;
    } else if (cur) {
      const i = line.indexOf(":");
      if (i < 0) continue;
      const key = line.slice(0, i).split(";")[0].toUpperCase();
      const val = line.slice(i + 1);
      if (key === "DTSTART") cur.start = toDate(val);
      else if (key === "DTEND") cur.end = toDate(val);
      else if (key === "SUMMARY") cur.summary = val;
      else if (key === "STATUS") cur.status = val.trim().toUpperCase();
    }
  }
  return events;
}

// 日帰り（10〜22時）は、前泊のチェックアウト(11時)・当日泊のチェックイン(14時)と重なる。
// → 宿泊 [start, end) が start <= D <= end のとき、D の日帰りは不可。
export const stayBlocksDay = (ev, ymd) => ev.start <= ymd && ymd <= ev.end;

// ---------------------------------------------------------------- ユーティリティ
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
const redirect = (url) => new Response(null, { status: 303, headers: { location: url, "cache-control": "no-store" } });
const randomString = (len, alphabet = "abcdefghijklmnopqrstuvwxyz0123456789") => {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let s = "";
  for (const b of bytes) s += alphabet[b % alphabet.length];
  return s;
};
const safeEqual = (a, b) => {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
};
// iCal の1行は75オクテットまで。長い行は「改行＋空白」で折り返す（日本語の途中で切らない）。
const foldLine = (line) => {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const parts = [];
  let cur = "", size = 0;
  for (const ch of line) {
    const n = enc.encode(ch).length;
    if (size + n > (parts.length ? 74 : 75)) { parts.push(cur); cur = ""; size = 0; }
    cur += ch; size += n;
  }
  parts.push(cur);
  return parts.join("\r\n ");
};
async function sha256Hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const ACTIVE = "('pending','confirmed')";

// ---------------------------------------------------------------- Durable Object
export class BookingStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.cfg = config(env);
    this.airhost = null; // { at, events }
    this.lastSweep = 0;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      date TEXT NOT NULL,
      status TEXT NOT NULL,
      early_hours INTEGER NOT NULL DEFAULT 0,
      guests INTEGER,
      name TEXT, email TEXT, phone TEXT, note TEXT,
      amount INTEGER NOT NULL,
      token TEXT NOT NULL,
      ip_hash TEXT,
      session_id TEXT, link_url TEXT, pay_type TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      confirmed_at INTEGER,
      canceled_at INTEGER
    )`);
    this.sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_active_date ON bookings(date) WHERE status IN ${ACTIVE}`);
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  }

  // RemoteLOCK 用フィードの鍵（URLに付ける合言葉）。初回に自動で作り、以後は同じものを使う。
  lockFeedKey() {
    const row = this.sql.exec("SELECT value FROM meta WHERE key='lock_feed_key'").toArray()[0];
    if (row) return row.value;
    const key = randomString(40);
    this.sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('lock_feed_key', ?)", key);
    return this.sql.exec("SELECT value FROM meta WHERE key='lock_feed_key'").one().value;
  }

  ready() {
    return Boolean(this.env.FINCODE_SECRET_KEY && this.env.AIRHOST_ICAL_URL);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/dayuse\/api/, "").replace(/\/$/, "") || "/";
    try {
      if (path === "/availability" && request.method === "GET") return await this.handleAvailability();
      if (path === "/book" && request.method === "POST") return await this.handleBook(request);
      if (path === "/return") return await this.handleReturn(url);
      if (path === "/cancel") return await this.handleCancel(url);
      if (path === "/booking" && request.method === "GET") return await this.handleBooking(url);
      if (path === "/calendar.ics" && request.method === "GET") return this.handleIcal();
      if (path === "/lock.ics" && request.method === "GET") return this.handleLockIcal(url);
      if (path.startsWith("/admin/")) return await this.handleAdmin(path, request);
      return json({ ok: false, error: "not_found" }, 404);
    } catch (err) {
      console.error("dayuse api error", path, err && err.stack ? err.stack : err);
      return json({ ok: false, error: "server_error", message: "サーバーでエラーが発生しました。時間をおいてお試しください。" }, 500);
    }
  }

  // ------------------------------------------------------------ AirHost
  async airhostEvents({ maxAgeMs }) {
    const now = Date.now();
    if (this.airhost && now - this.airhost.at <= maxAgeMs) return this.airhost.events;
    const res = await fetch(this.env.AIRHOST_ICAL_URL, { headers: { accept: "text/calendar, text/plain, */*" }, cf: { cacheTtl: 0 } });
    if (!res.ok) throw new Error(`airhost ical http ${res.status}`);
    const text = await res.text();
    if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error("airhost ical: not a calendar");
    this.airhost = { at: now, events: parseIcal(text) };
    return this.airhost.events;
  }

  // ------------------------------------------------------------ fincode
  async fincode(method, path, body) {
    const res = await fetch(this.cfg.FINCODE_BASE + path, {
      method,
      headers: { authorization: `Bearer ${this.env.FINCODE_SECRET_KEY}`, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch (_) { /* 本文なし */ }
    return { status: res.status, ok: res.ok, data };
  }

  // 決済済みかを fincode に問い合わせる。 'paid' | 'unpaid' | 'unknown'（通信失敗など）
  async paymentState(b) {
    let unknown = false;
    for (const payType of this.cfg.PAY_TYPES) {
      let r;
      try {
        r = await this.fincode("GET", `/v1/payments/${encodeURIComponent(b.id)}?pay_type=${payType}`);
      } catch (_) { unknown = true; continue; }
      if (r.ok && r.data) {
        const st = r.data.status;
        if ((st === "CAPTURED" || st === "AUTHORIZED") && Number(r.data.amount) === Number(b.amount)) return { state: "paid", payType };
        if (st === "AWAITING_CUSTOMER_PAYMENT" || st === "AWAITING_PAYMENT_APPROVAL" || st === "AUTHENTICATED") unknown = true;
      } else if (r.status >= 500 || r.status === 429 || r.status === 401 || r.status === 403) {
        unknown = true;
      }
    }
    return { state: unknown ? "unknown" : "unpaid" };
  }

  // 仮押さえ中・解放済みの予約について、決済が済んでいないかを確認して状態を進める
  async reconcile(b) {
    const now = Date.now();
    if (b.status === "confirmed" || b.status === "canceled" || b.status === "paid_conflict" || b.status === "failed") return b.status;
    const pay = await this.paymentState(b);
    if (pay.state === "paid") {
      if (b.status === "pending") {
        this.sql.exec("UPDATE bookings SET status='confirmed', confirmed_at=?, pay_type=? WHERE id=? AND status='pending'", now, pay.payType, b.id);
      } else {
        // 解放後に支払いが完了した場合: 日付がまだ空いていれば確定、埋まっていれば要対応として記録
        try {
          const free = this.sql.exec(`SELECT COUNT(*) AS n FROM bookings WHERE date IN (?,?,?) AND status IN ${ACTIVE}`, addDays(b.date, -1), b.date, addDays(b.date, 1)).one().n === 0;
          if (!free) throw new Error("taken");
          this.sql.exec("UPDATE bookings SET status='confirmed', confirmed_at=?, pay_type=? WHERE id=?", now, pay.payType, b.id);
        } catch (_) {
          this.sql.exec("UPDATE bookings SET status='paid_conflict', confirmed_at=?, pay_type=? WHERE id=?", now, pay.payType, b.id);
          await this.notify(`【要対応】日帰り予約 ${b.id}（${b.date}・${b.name} 様）は決済済みですが、日付が埋まっています。fincodeで返金をお願いします。`);
          return "paid_conflict";
        }
      }
      const fresh = this.get(b.id);
      await this.notify(`【日帰り予約が確定しました】${fresh.date}（${fresh.early_hours ? `${this.cfg.START_HOUR - fresh.early_hours}:00` : `${this.cfg.START_HOUR}:00`}〜${this.cfg.END_HOUR}:00）\n${fresh.name} 様／${fresh.guests}名／${fresh.amount.toLocaleString("ja-JP")}円\nTEL ${fresh.phone}／${fresh.email}\n予約番号 ${fresh.id}${fresh.note ? `\n備考: ${fresh.note}` : ""}`);
      return "confirmed";
    }
    if (pay.state === "unpaid" && b.status === "pending" && b.expires_at && b.expires_at < now) {
      this.sql.exec("UPDATE bookings SET status='expired' WHERE id=? AND status='pending'", b.id);
      return "expired";
    }
    return b.status;
  }

  // 期限切れの仮押さえを片付ける（2分に1回まで）。解放後12時間は遅れて届く決済も拾う。
  async sweep(force = false) {
    const now = Date.now();
    if (!force && now - this.lastSweep < 120000) return;
    this.lastSweep = now;
    if (!this.env.FINCODE_SECRET_KEY) return;
    const rows = this.sql.exec(
      "SELECT * FROM bookings WHERE (status='pending' AND expires_at < ?) OR (status IN ('expired','released') AND created_at > ?) ORDER BY created_at DESC LIMIT 20",
      now, now - 12 * 3600000,
    ).toArray();
    for (const b of rows) await this.reconcile(b);
  }

  get(id) {
    const rows = this.sql.exec("SELECT * FROM bookings WHERE id=?", id).toArray();
    return rows[0] || null;
  }

  async notify(text) {
    if (!this.env.NOTIFY_WEBHOOK_URL) return;
    try {
      await fetch(this.env.NOTIFY_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, content: text }) });
    } catch (err) { console.error("notify failed", err); }
  }

  // ------------------------------------------------------------ 空き状況
  async computeDays({ forceAirhost = false } = {}) {
    const c = this.cfg;
    const today = todayJst();
    const events = await this.airhostEvents({ maxAgeMs: forceAirhost ? 0 : 5 * 60000 });
    const from = addDays(today, -1), to = addDays(today, c.WINDOW_DAYS + 1);
    const own = new Set(this.sql.exec(`SELECT date FROM bookings WHERE status IN ${ACTIVE} AND date BETWEEN ? AND ?`, from, to).toArray().map((r) => r.date));
    const days = [];
    for (let i = 0; i <= c.WINDOW_DAYS; i++) {
      const date = addDays(today, i);
      let status = "open";
      if (i < c.MIN_LEAD_DAYS) status = "closed";
      else if (own.has(date) || own.has(addDays(date, -1)) || own.has(addDays(date, 1))) status = "full";
      else if (events.some((ev) => stayBlocksDay(ev, date))) status = "full";
      days.push({ date, dow: dowOf(date), holidayRate: isHolidayRate(date), price: priceFor(date, 0, c), status });
    }
    return { today, days };
  }

  publicConfig() {
    const c = this.cfg;
    return {
      startHour: c.START_HOUR, endHour: c.END_HOUR, priceWeekday: c.PRICE_WEEKDAY, priceHoliday: c.PRICE_HOLIDAY,
      earlyPerHour: c.EARLY_PER_HOUR, earlyMaxHours: c.EARLY_MAX_HOURS, windowDays: c.WINDOW_DAYS,
      minLeadDays: c.MIN_LEAD_DAYS, refundDays: c.REFUND_DAYS, maxGuests: c.MAX_GUESTS, mode: c.FINCODE_ENV,
    };
  }

  async handleAvailability() {
    if (!this.ready()) return json({ ok: true, ready: false, config: this.publicConfig(), days: [] });
    await this.sweep();
    try {
      const { today, days } = await this.computeDays();
      return json({ ok: true, ready: true, today, days, config: this.publicConfig() });
    } catch (err) {
      console.error("availability failed", err);
      return json({ ok: true, ready: false, reason: "calendar_unavailable", config: this.publicConfig(), days: [] });
    }
  }

  // ------------------------------------------------------------ 予約（仮押さえ → 決済URL）
  async handleBook(request) {
    const c = this.cfg;
    if (!this.ready()) return json({ ok: false, error: "not_ready", message: "オンライン予約は現在準備中です。" }, 503);
    let body;
    try { body = await request.json(); } catch (_) { return json({ ok: false, error: "bad_request", message: "入力内容を確認してください。" }, 400); }

    const date = body.date;
    const early = Number(body.earlyHours || 0);
    const guests = Number(body.guests);
    const name = String(body.name || "").trim();
    const email = String(body.email || "").trim();
    const phone = String(body.phone || "").replace(/[^\d+]/g, "");
    const note = String(body.note || "").trim().slice(0, 500);
    const errors = {};
    if (!isYmd(date)) errors.date = "ご利用日を選択してください。";
    if (!Number.isInteger(early) || early < 0 || early > c.EARLY_MAX_HOURS) errors.earlyHours = "アーリーチェックインの時間を確認してください。";
    if (!Number.isInteger(guests) || guests < 1 || guests > c.MAX_GUESTS) errors.guests = `ご利用人数は1〜${c.MAX_GUESTS}名で入力してください。`;
    if (name.length < 1 || name.length > 60) errors.name = "お名前を入力してください。";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) errors.email = "メールアドレスを確認してください。";
    if (!/^\+?\d{10,15}$/.test(phone)) errors.phone = "電話番号を確認してください。";
    if (body.agree !== true) errors.agree = "利用規約・キャンセル規定への同意が必要です。";
    if (Object.keys(errors).length) return json({ ok: false, error: "validation", errors, message: "入力内容を確認してください。" }, 400);

    await this.sweep(true);

    // 同じメールアドレスの未決済の仮押さえは、新しい予約に置き換える（やり直しのため）
    for (const old of this.sql.exec("SELECT * FROM bookings WHERE status='pending' AND lower(email)=?", email.toLowerCase()).toArray()) {
      const st = await this.reconcile(old);
      if (st === "pending") this.sql.exec("UPDATE bookings SET status='released' WHERE id=? AND status='pending'", old.id);
    }
    // 同じ接続元からの仮押さえは同時に3件まで（いたずら対策）
    const ipHash = (await sha256Hex(`${request.headers.get("cf-connecting-ip") || "unknown"}|koma-dayuse`)).slice(0, 32);
    if (this.sql.exec("SELECT COUNT(*) AS n FROM bookings WHERE status='pending' AND ip_hash=?", ipHash).one().n >= 3) {
      return json({ ok: false, error: "too_many", message: "お手続き中のご予約があります。しばらくしてからお試しください。" }, 429);
    }

    // 直前に AirHost の最新カレンダーで再確認
    let day;
    try {
      const { days } = await this.computeDays({ forceAirhost: true });
      day = days.find((d) => d.date === date);
    } catch (err) {
      console.error("airhost check failed", err);
      return json({ ok: false, error: "calendar_unavailable", message: "空き状況を確認できませんでした。時間をおいてお試しください。" }, 503);
    }
    if (!day || day.status !== "open") return json({ ok: false, error: "unavailable", message: "申し訳ありません。この日は予約を受け付けられません。別の日をお選びください。" }, 409);

    const now = Date.now();
    const id = `DU${date.replace(/-/g, "")}${randomString(10)}`;
    const token = randomString(32, "0123456789abcdef");
    const amount = priceFor(date, early, c);
    const expiresAt = now + c.HOLD_MINUTES * 60000;

    // 前後の日も含めて空いているときだけ登録（一意制約と合わせて二重予約を防ぐ）
    try {
      this.sql.exec(
        `INSERT INTO bookings (id,date,status,early_hours,guests,name,email,phone,note,amount,token,ip_hash,created_at,expires_at)
         SELECT ?,?,'pending',?,?,?,?,?,?,?,?,?,?,?
         WHERE NOT EXISTS (SELECT 1 FROM bookings WHERE date IN (?,?,?) AND status IN ${ACTIVE})`,
        id, date, early, guests, name, email, phone, note, amount, token, ipHash, now, expiresAt + 5 * 60000,
        addDays(date, -1), date, addDays(date, 1),
      );
    } catch (_) { /* 一意制約に当たった場合は下で未登録として扱う */ }
    if (!this.get(id)) return json({ ok: false, error: "unavailable", message: "申し訳ありません。たった今ほかの方の予約が入りました。別の日をお選びください。" }, 409);

    const startHour = c.START_HOUR - early;
    const q = `b=${id}&k=${token}`;
    const req = {
      success_url: `${c.SITE_ORIGIN}/dayuse/api/return?${q}`,
      cancel_url: `${c.SITE_ORIGIN}/dayuse/api/cancel?${q}`,
      expire: fincodeDateTime(expiresAt),
      shop_service_name: "KOMA HOUSE 日帰り予約",
      receiver_mail: email,
      mail_customer_name: name,
      guide_mail_send_flag: "0",
      thanks_mail_send_flag: "1",
      transaction: {
        pay_type: c.PAY_TYPES,
        amount: String(amount),
        order_id: id,
        client_field_1: `日帰り ${date} ${startHour}:00-${c.END_HOUR}:00`,
        client_field_2: `${name} / ${guests}名`,
        client_field_3: phone,
      },
    };
    if (c.PAY_TYPES.includes("Card")) req.card = { job_code: "CAPTURE", tds_type: "2", tds2_type: "2" };
    if (c.PAY_TYPES.includes("Paypay")) req.paypay = { job_code: "CAPTURE", order_description: `KOMA HOUSE 日帰り ${date}` };

    let r;
    try { r = await this.fincode("POST", "/v1/sessions", req); } catch (err) { r = { ok: false, status: 0, data: null }; console.error("fincode session error", err); }
    if (!r.ok || !r.data || !r.data.link_url) {
      console.error("fincode session failed", r.status, JSON.stringify(r.data));
      this.sql.exec("UPDATE bookings SET status='failed' WHERE id=?", id);
      return json({ ok: false, error: "payment_unavailable", message: "決済画面を開けませんでした。時間をおいてお試しください。" }, 502);
    }
    this.sql.exec("UPDATE bookings SET session_id=?, link_url=? WHERE id=?", r.data.id || null, r.data.link_url, id);
    return json({ ok: true, id, redirect: r.data.link_url, amount });
  }

  findByToken(url) {
    const b = this.get(url.searchParams.get("b") || "");
    if (!b || !safeEqual(b.token, url.searchParams.get("k") || "")) return null;
    return b;
  }

  // fincode の決済画面から戻ってきたとき（POST で届く）
  async handleReturn(url) {
    const b = this.findByToken(url);
    if (!b) return redirect("/dayuse/");
    const st = await this.reconcile(b);
    const q = `b=${b.id}&k=${b.token}`;
    if (st === "confirmed") return redirect(`/dayuse/thanks/?${q}`);
    return redirect(`/dayuse/?pay=${st === "paid_conflict" ? "conflict" : "pending"}&${q}`);
  }

  async handleCancel(url) {
    const b = this.findByToken(url);
    if (!b) return redirect("/dayuse/");
    const st = await this.reconcile(b);
    const q = `b=${b.id}&k=${b.token}`;
    if (st === "confirmed") return redirect(`/dayuse/thanks/?${q}`);
    if (st === "pending") this.sql.exec("UPDATE bookings SET status='released' WHERE id=? AND status='pending'", b.id);
    return redirect("/dayuse/?pay=canceled");
  }

  async handleBooking(url) {
    const b = this.findByToken(url);
    if (!b) return json({ ok: false, error: "not_found" }, 404);
    const st = await this.reconcile(b);
    const c = this.cfg;
    return json({
      ok: true,
      booking: {
        id: b.id, status: st, date: b.date, dow: dowOf(b.date), startHour: c.START_HOUR - b.early_hours, endHour: c.END_HOUR,
        earlyHours: b.early_hours, guests: b.guests, name: b.name, email: b.email, amount: b.amount,
        resumeUrl: st === "pending" && b.expires_at > Date.now() ? b.link_url : null,
      },
      config: this.publicConfig(),
    });
  }

  // ------------------------------------------------------------ AirHost 取り込み用 iCal
  // 確定した日帰り予約の「前夜」と「当夜」を塞ぐ（個人情報は含めない）
  handleIcal() {
    const rows = this.sql.exec("SELECT id,date,confirmed_at,created_at FROM bookings WHERE status='confirmed' AND date >= ? ORDER BY date", addDays(todayJst(), -2)).toArray();
    const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const out = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//KOMA HOUSE//Day Use//JA", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:KOMA HOUSE 日帰り予約"];
    for (const r of rows) {
      out.push(
        "BEGIN:VEVENT",
        `UID:${r.id}@dayuse.koma-house.com`,
        `DTSTAMP:${stamp(r.confirmed_at || r.created_at)}`,
        `DTSTART;VALUE=DATE:${addDays(r.date, -1).replace(/-/g, "")}`,
        `DTEND;VALUE=DATE:${addDays(r.date, 1).replace(/-/g, "")}`,
        `SUMMARY:KOMA HOUSE 日帰り予約 ${r.date.slice(5).replace("-", "/")}`,
        "STATUS:CONFIRMED",
        "TRANSP:OPAQUE",
        "END:VEVENT",
      );
    }
    out.push("END:VCALENDAR");
    return new Response(out.join("\r\n") + "\r\n", { headers: { "content-type": "text/calendar; charset=utf-8", "cache-control": "no-store" } });
  }

  // ------------------------------------------------------------ RemoteLOCK 取り込み用 iCal
  // 確定した予約を「暗証番号が使える時間」のイベントとして出す。予約者のメールアドレスを含むため、
  // URLの鍵（k）が合わないと見えない。キャンセルは STATUS:CANCELLED で残す（消すだけでは暗証番号が残るため）。
  handleLockIcal(url) {
    if (!safeEqual(url.searchParams.get("k") || "", this.lockFeedKey())) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
    const c = this.cfg;
    const rows = this.sql.exec(
      "SELECT id,date,status,early_hours,guests,name,email,created_at,confirmed_at,canceled_at FROM bookings WHERE status IN ('confirmed','canceled') AND confirmed_at IS NOT NULL AND email IS NOT NULL AND email != '' AND date >= ? ORDER BY date",
      addDays(todayJst(), -2),
    ).toArray();
    const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const text = (v) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").trim();
    const param = (v) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f"]+/g, " ").trim();
    const at = (ymd, minutes) => stamp(toUtcMs(ymd) - JST + minutes * 60000); // 日本時間の「日付＋分」をUTC表記に
    const out = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//KOMA HOUSE//Day Use Lock//JA", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:KOMA HOUSE 日帰り（暗証番号）", "X-WR-TIMEZONE:Asia/Tokyo"];
    for (const r of rows) {
      const canceled = r.status === "canceled";
      const startMin = (c.START_HOUR - (r.early_hours || 0)) * 60 - c.LOCK_LEAD_MIN;
      const endMin = c.END_HOUR * 60 + c.LOCK_TRAIL_MIN;
      out.push(
        "BEGIN:VEVENT",
        `UID:${r.id}@lock.dayuse.koma-house.com`,
        `DTSTAMP:${stamp((canceled && r.canceled_at) || r.confirmed_at || r.created_at)}`,
        `LAST-MODIFIED:${stamp((canceled && r.canceled_at) || r.confirmed_at || r.created_at)}`,
        `SEQUENCE:${canceled ? 1 : 0}`,
        `DTSTART:${at(r.date, startMin)}`,
        `DTEND:${at(r.date, endMin)}`,
        `SUMMARY:${text(`KOMA HOUSE 日帰り ${r.name || ""}`)}`,
        `DESCRIPTION:${text(`予約番号 ${r.id} / ${r.guests || "-"}名`)}`,
        `ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;CN="${param(r.name || r.email)}":mailto:${param(r.email).replace(/\s+/g, "")}`,
        `STATUS:${canceled ? "CANCELLED" : "CONFIRMED"}`,
        "TRANSP:OPAQUE",
        "END:VEVENT",
      );
    }
    out.push("END:VCALENDAR");
    return new Response(out.map(foldLine).join("\r\n") + "\r\n", { headers: { "content-type": "text/calendar; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" } });
  }

  // ------------------------------------------------------------ 管理
  async handleAdmin(path, request) {
    const auth = request.headers.get("authorization") || "";
    if (!this.env.ADMIN_TOKEN || !safeEqual(auth, `Bearer ${this.env.ADMIN_TOKEN}`)) return json({ ok: false, error: "unauthorized" }, 401);
    if (path === "/admin/bookings" && request.method === "GET") {
      await this.sweep(true);
      const rows = this.sql.exec("SELECT id,date,status,early_hours,guests,name,email,phone,note,amount,pay_type,created_at,confirmed_at,canceled_at FROM bookings WHERE status IN ('confirmed','pending','canceled','paid_conflict') ORDER BY date DESC, created_at DESC LIMIT 300").toArray();
      let airhost = null;
      try { airhost = this.env.AIRHOST_ICAL_URL ? (await this.airhostEvents({ maxAgeMs: 60000 })).filter((e) => e.end >= todayJst()).length : null; } catch (_) { airhost = "error"; }
      return json({ ok: true, bookings: rows, status: { ready: this.ready(), mode: this.cfg.FINCODE_ENV, airhostEvents: airhost, fincodeKey: Boolean(this.env.FINCODE_SECRET_KEY), notify: Boolean(this.env.NOTIFY_WEBHOOK_URL) }, lock: { feedUrl: `${this.cfg.SITE_ORIGIN}/dayuse/api/lock.ics?k=${this.lockFeedKey()}`, leadMin: this.cfg.LOCK_LEAD_MIN, trailMin: this.cfg.LOCK_TRAIL_MIN } });
    }
    if (request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (_) { /* 空 */ }
      if (path === "/admin/cancel") {
        const b = this.get(String(body.id || ""));
        if (!b) return json({ ok: false, error: "not_found" }, 404);
        this.sql.exec("UPDATE bookings SET status='canceled', canceled_at=? WHERE id=?", Date.now(), b.id);
        return json({ ok: true });
      }
      if (path === "/admin/block") {
        if (!isYmd(body.date)) return json({ ok: false, error: "bad_date" }, 400);
        const id = `BL${body.date.replace(/-/g, "")}${randomString(8)}`;
        try {
          this.sql.exec("INSERT INTO bookings (id,date,status,early_hours,guests,name,note,amount,token,created_at,confirmed_at) VALUES (?,?,'confirmed',0,0,?,?,0,?,?,?)",
            id, body.date, "（手動ブロック）", String(body.note || "").slice(0, 200), randomString(32, "0123456789abcdef"), Date.now(), Date.now());
        } catch (_) { return json({ ok: false, error: "taken", message: "その日はすでに予約またはブロックがあります。" }, 409); }
        return json({ ok: true, id });
      }
    }
    return json({ ok: false, error: "not_found" }, 404);
  }
}

// ---------------------------------------------------------------- エントリ
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/dayuse/api/")) {
      const stub = env.BOOKINGS.get(env.BOOKINGS.idFromName("koma-house"));
      return stub.fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};
