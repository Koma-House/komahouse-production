// KOMA HOUSE 日帰り予約 API（Cloudflare Workers + Durable Object / SQLite）
//
// ルーティング: wrangler.jsonc の assets.run_worker_first により
// /dayuse/api/* だけがこの Worker に届く。その他のページは静的ファイルがそのまま配信される。
//
// 必要なシークレット（Cloudflare ダッシュボード > komahouse > 設定 > 変数とシークレット）:
//   FINCODE_SECRET_KEY  fincode のシークレットキー。テスト用（m_test_…）を入れるとテスト環境、本番用を入れると本番環境につながる
//   AIRHOST_ICAL_URL    AirHost の iCal エクスポートURL（宿泊予約の取り込み用）
//   MAIL_WEBHOOK_URL    メール送信用スクリプト（Google Apps Script のウェブアプリ）のURL
//   MAIL_WEBHOOK_SECRET メール送信用スクリプトと共有する合言葉
//   ADMIN_TOKEN         管理ページ /reservation/admin/ 用の合言葉（任意）
//   NOTIFY_WEBHOOK_URL  予約通知の送信先（Google Chat / Slack / Discord の Webhook URL、任意）
//
// 予約の流れ:
//   予約フォーム → fincode で決済 → 確定 → 予約完了メール（予約内容・規約・利用者名簿フォームのURL）
//   → 利用日の前日 10:00 に前日メール（施設利用案内・入室方法）。送信に失敗したら10分おきに再送する。
//
// RemoteLOCK（玄関の暗証番号）は、API 連携（REMOTELOCK_CLIENT_ID・REMOTELOCK_CLIENT_SECRET・REMOTELOCK_DEVICE_ID が
//   そろっているとき）でつなぐ。名簿の入力が完了した予約ごとに RemoteLOCK に予約を作って鍵を発行し、
//   鍵のページ（ユニバーサルアクセスキー）のURLを、自社の「事前チェックイン完了メール」で案内する。
//   設定がそろっていない間は、これまでどおり RemoteLOCK クラウドの「iCal連携」でつなぐ:
//   /dayuse/api/lock.ics?k=<鍵> を RemoteLOCK に登録すると、確定した予約ごとに
//   その時間だけ使える暗証番号が発行され、予約者にメールで届く。
//   登録するURL（鍵つき）は管理ページ /reservation/admin/ に表示される。
//
// 宿泊予約（/stay/）もこの API で受ける（予約の kind が "stay"）。
//   /dayuse/api/stay で空き状況と料金の設定を返し、/dayuse/api/book に kind:"stay" を送ると宿泊として登録する。
//   日帰りと宿泊は同じ表（bookings）に入れ、互いに重ならないように確認する。
//   他サイト（AirHost 経由の予約）とは、AirHost の iCal の読み込みと calendar.ics の書き出しで合わせる。
//
// ペット同伴の手続き（ペットの情報・狂犬病予防注射済証の写真）は、利用者名簿と同じページ（/stay/guests/・/dayuse/guests/）で受ける。
//   送信をもってペット同伴規約への同意とし、送信日時を残す。紙の同意書に記入して写真で出すこともできる。
//   入室の案内メールは未提出でも送る（未提出の注意書きを入れる）。
//
// 事前チェックイン（利用者全員の名簿の入力）が完了するまで、玄関の暗証番号は出さない（保健所の指導により名簿は必須）。
//   RemoteLOCK に渡す予約（lock.ics）は、名簿の入力が完了したものだけ。完了した時点で「事前チェックイン完了メール」を送る。
//   名簿またはペットの手続きが済んでいない予約には、利用日の5日前と2日前の10時にリマインドを送り、
//   前日になっても済んでいなければ事務（STAFF_EMAIL）に知らせる。
//   写真は予約データと同じ場所に保存し、チェックアウトの30日後に自動で削除する。
//
// グッズ販売（/goods/）の注文もこの API で受ける（/dayuse/api/goods/*）。
//   注文は orders 表に入れ、予約（bookings）とは別に扱う。決済・完了メール・管理ページの仕組みは予約と共通。
//   GOODS_OPEN=1 にするまでは一般には販売せず、確認用URLからだけ注文できる。
//
// 公開の切り替え（wrangler.jsonc の vars）: DAYUSE_OPEN / STAY_OPEN / GOODS_OPEN を "1" にしたものだけ、一般に受け付ける。
//   一般に受け付けるのは、本番環境（本番用のキー）で、かつ公開にしたものだけ。
//   それ以外のときは、確認用URLからだけ予約・注文できる。テスト環境では ?preview、
//   本番環境では ?preview=<合言葉>（管理ページに表示。合言葉が合わない予約・注文はサーバー側で断る）。
//
// 決済手段（PAY_TYPES / GOODS_PAY_TYPES）: Card（クレジットカード）・Amazonpay（Amazon Pay）・Paypay・Googlepay（Google Pay）。
//   カード・Amazon Pay・PayPay は fincode の決済画面（リダイレクト型）で支払う。複数指定して決済画面を開けなかったときは、カードだけでやり直す。
//   Google Pay は fincode の決済画面では使えないため、予約・注文ページに Google Pay ボタンを出し、
//   ブラウザで受け取ったトークンを fincode の「決済登録 → 決済実行」に渡す（3Dセキュア認証は fincode の画面で行い、戻り先で確定する）。
//   本番環境では、Google の販売者ID（GOOGLE_PAY_MERCHANT_ID）と、Google の承認後に GOOGLE_PAY_LIVE=1 が必要。
//   Apple Pay（Applepay）も同じくページのボタンから受ける。Safari が支払いシートを開くときに求める「店舗の確認」は、
//   /dayuse/api/applepay/validate が Apple に問い合わせて返す（Apple との通信には Merchant Identity 証明書が要る。
//   証明書は Cloudflare に登録し、wrangler.jsonc の mtls_certificates で APPLE_PAY_CERT として結び付けている）。
//   支払いシートで受け取ったトークンを fincode の「決済登録 → 決済実行」に渡す（Apple Pay は 3Dセキュア認証の画面を挟まない）。
import { DurableObject } from "cloudflare:workers";

// ---------------------------------------------------------------- 設定
const DEFAULTS = {
  PRICE_WEEKDAY: 55000,
  PRICE_HOLIDAY: 70000, // 土・日・祝
  EARLY_PER_HOUR: 5000,
  EARLY_MAX_HOURS: 2, // 8:00 まで
  START_HOUR: 10,
  END_HOUR: 22,
  WINDOW_DAYS: 14, // 利用日の14日前から受付
  MIN_LEAD_DAYS: 3, // 利用日の3日前まで受付
  HOLD_MINUTES: 30, // 決済画面の有効時間（この間は日付を仮押さえ）
  VA_TERM_DAYS: 3, // 銀行振込の振込期限（申込みの何日後まで。その日の終わりまで振り込める）
  VA_CUTOFF_DAYS: 7, // 予約で銀行振込を選べるのは、利用日の何日前までの申込みか
  VA_GRACE_HOURS: 12, // 振込期限のあと、入金の反映を待つ時間（この間は日付を空けない）
  VA_WATCH_MIN: 10, // 入金待ちの予約・注文を確かめ直す間隔（分）
  VA_LATE_DAYS: 14, // 期限切れのあと、遅れて届いた入金がないかを見る日数
  REFUND_DAYS: 7,
  MAX_GUESTS: 30,
  PET_FEE: 2000, // ペット（犬）1頭あたり
  PET_FEE_LARGE: 3000, // 体重10kg以上は1頭あたり
  PET_MAX: 5, // 合計5頭まで
  PET_LARGE_MAX: 2, // うち10kg以上は2頭まで
  REMIND_HOUR: 10, // 前日メールを送る時刻（利用日の前日・日本時間）
  RETURN_WAIT_MS: 1500, // 決済画面から戻ったとき、確定の反映待ちなら確かめ直すまでの間隔（3回まで）
  MAIL_RETRY_MIN: 10, // 自動メールの送信に失敗したとき、やり直すまでの分数
  LOCK_LEAD_MIN: 30, // 暗証番号は利用開始の30分前から有効（10:00開始なら 9:30）
  LOCK_TRAIL_MIN: 30, // 暗証番号は利用終了の30分後まで有効（22:00終了なら 22:30）
  // インスタベース（時間貸し）
  INSTABASE_OPEN_DAYS: 7, // 夜の宿泊が空いている日は、利用日の7日前から受け付ける（それまでは宿泊の販売を優先）
  INSTABASE_READY_HOUR: 14, // チェックアウトの日や、前日に利用があった日は、清掃が終わる14時から
  INSTABASE_MORNING_END_HOUR: 12, // チェックインの日は12時まで
  INSTABASE_DAYS: 40, // 何日先まで受付不可の時間を書き込むか（インスタベースの予約可能期間 1か月より長くする）
  INSTABASE_ALERT_HOURS: 3, // 連携がこの時間止まったら事務に知らせる
  STAY_WINDOW_DAYS: 180, // 宿泊は180日先のチェックインまで受付
  STAY_MIN_LEAD_DAYS: 1, // 宿泊は翌日以降のチェックインから受付（当日は受付終了）
  STAY_CHECKIN_HOUR: 14,
  STAY_CHECKOUT_HOUR: 11,
  STAY_MAX_GUESTS: 10,
  STAY_MAX_NIGHTS: 7, // 8泊以上はメール・公式LINEで個別に受ける
  STAY_EARLY_MAX_HOURS: 2, // 宿泊のアーリーチェックインは最大2時間（12:00 から）。料金は日帰りと同じ EARLY_PER_HOUR
  STAY_PEAK_RATE: 10, // 金・土・祝前日の割増（%）
  STAY_PEAK_RATE_LARGE: 15, // 同上・5名以上のとき（%）
  STAY_EARLY_DAYS: 14, // 1〜3名は、チェックイン日の14日前から通常料金
  STAY_EARLY_RATE: 20, // それより前に予約するときの割増（%）
  STAY_LONG_OFF: 30, // 連泊の2泊目以降の割引（%）
  STAY_ADVANCE_MIN_GUESTS: 5, // 早期割は5名以上（5〜10名）だけ
  STAY_ADVANCE_DAYS: 30, // チェックイン日の30日以上前の予約が対象
  STAY_ADVANCE_OFF: 15, // 早期割の割引（%）。平日（金・土・祝前日以外）の泊にだけ掛ける
  PRECHECK_REMIND_DAYS_1: 5, // 事前チェックイン（名簿・ペットの手続き）が済んでいないとき、利用日の5日前と
  PRECHECK_REMIND_DAYS_2: 2, // 2日前の REMIND_HOUR 時にリマインドを送る
  PRECHECK_REMIND_GAP_HOURS: 12, // リマインドの時刻の間際（この時間以内）や、時刻を過ぎてから確定した予約には、その回は送らない（予約完了メールで案内済みのため）
  PET_ALERT_GRACE_HOURS: 3, // 前日になっても事前チェックインが済んでいなければ事務に知らせる。直前の予約は、確定から3時間は待つ
  PET_FILE_MAX_BYTES: 1500000, // 証明書の写真1枚の上限（画面側で縮小してから送られる）
  PET_PURGE_DAYS: 30, // 証明書の写真は、チェックアウトの30日後に削除する
  GOODS_PRICE: 5000, // サウナポンチョ 1着（税込）
  GOODS_SHIPPING: 750, // 1着のみ購入するときの送料（税込）
  GOODS_FREE_SHIPPING_QTY: 2, // この数量以上の同時購入で送料無料
  GOODS_MAX_QTY: 10,
};

// グッズ（いまは1商品）
const GOODS_ITEM = { id: "poncho", name: "KOMA HOUSE サウナポンチョ", variant: "グレー／フリーサイズ" };

// 宿泊の基本料金（1泊・一棟・税込）。[この人数まで, 料金]
const STAY_TIERS = [[2, 46000], [3, 69000], [4, 89000], [10, 105000]];
// ハイシーズン料金（今後設定）。例: { from: "2027-08-07", to: "2027-08-15", rate: 20 } … その期間の泊を rate% 割増
const STAY_SEASONS = [];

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

const PAY_LABELS = { Card: "クレジットカード", Amazonpay: "Amazon Pay", Paypay: "PayPay", Googlepay: "Google Pay", Applepay: "Apple Pay", Virtualaccount: "銀行振込" };
// ページのボタンで受ける決済手段（body.pay の値 → fincode の決済種別）
const WALLETS = { googlepay: "Googlepay", applepay: "Applepay" };
// Apple Pay の店舗確認で問い合わせてよい相手（Apple の決済ゲートウェイだけ）
const APPLE_GATEWAY = /^(cn-)?apple-pay-gateway(-[a-z0-9-]+)?\.apple\.com$/;
// fincode の決済画面（リダイレクト型）で選べる決済手段
const SESSION_TYPES = ["Card", "Amazonpay", "Paypay", "Virtualaccount"];
// 決済種別がひとつに決まっている予約・注文（その決済だけを問い合わせる）
const SINGLE_TYPES = ["Googlepay", "Applepay", "Virtualaccount"];
const sessionTypes = (types) => { const t = types.filter((x) => SESSION_TYPES.includes(x)); return t.length ? t : ["Card"]; };

// Amazon Pay に渡す配送先（グッズ）。都道府県と、それ以降を1行60バイトまでの最大3行に分ける。分けられないときは null（配送先を渡さずに決済する）
const PREFECTURES = "北海道|青森県|岩手県|宮城県|秋田県|山形県|福島県|茨城県|栃木県|群馬県|埼玉県|千葉県|東京都|神奈川県|新潟県|富山県|石川県|福井県|山梨県|長野県|岐阜県|静岡県|愛知県|三重県|滋賀県|京都府|大阪府|兵庫県|奈良県|和歌山県|鳥取県|島根県|岡山県|広島県|山口県|徳島県|香川県|愛媛県|高知県|福岡県|佐賀県|長崎県|熊本県|大分県|宮崎県|鹿児島県|沖縄県";
const utf8Bytes = (t) => new TextEncoder().encode(t).length;
export const amazonShipping = ({ name, phone, zip, address }) => {
  const m = String(address || "").trim().match(new RegExp(`^(${PREFECTURES})\\s*(.+)$`));
  const tel = String(phone || "");
  if (!m || !/^\d{7}$/.test(String(zip || "")) || !/^\d{1,13}$/.test(tel)) return null;
  const who = String(name || "").trim();
  if (!who || utf8Bytes(who) > 50) return null;
  const lines = [];
  let cur = "";
  for (const ch of m[2]) {
    if (utf8Bytes(cur + ch) > 60) { lines.push(cur); cur = ch; } else cur += ch;
  }
  if (cur) lines.push(cur);
  const trimmed = lines.map((l) => l.trim()).filter(Boolean);
  if (!trimmed.length || trimmed.length > 3) return null;
  const out = { country_code: "JP", postal_code: String(zip), state_or_region: m[1], addr_line_1: trimmed[0], name: who, phone_number: tel };
  if (trimmed[1]) out.addr_line_2 = trimmed[1];
  if (trimmed[2]) out.addr_line_3 = trimmed[2];
  return out;
};

function config(env) {
  const num = (k) => {
    const v = Number(env[k]);
    return Number.isFinite(v) && env[k] !== undefined && env[k] !== "" ? v : DEFAULTS[k];
  };
  const c = {};
  for (const k of Object.keys(DEFAULTS)) c[k] = num(k);
  // 接続先は、入っているシークレットキーの種類に合わせる（キーと接続先の食い違いを防ぐ）。
  // fincode のシークレットキーは m_ で始まり、テスト用は m_test_ で始まる。それ以外の m_ のキーは本番用として扱う。m_ で始まらないときは FINCODE_ENV に従う
  const secret = String(env.FINCODE_SECRET_KEY || "");
  c.KEY_ENV = /^m_test_/.test(secret) ? "test" : /^m_/.test(secret) ? "live" : "";
  c.FINCODE_ENV = c.KEY_ENV || (env.FINCODE_ENV === "live" ? "live" : "test");
  c.FINCODE_BASE = env.FINCODE_API_BASE || (c.FINCODE_ENV === "live" ? "https://api.fincode.jp" : "https://api.test.fincode.jp");
  // 決済手段。fincode で利用できるようになっているものだけを指定する（クレジットカード・Amazon Pay）
  const payTypes = (v) => {
    const t = [...new Set(String(v || "Card,Amazonpay").split(",").map((x) => x.trim()).filter((x) => PAY_LABELS[x]))];
    return t.length ? t : ["Card"];
  };
  c.PAY_TYPES = payTypes(env.PAY_TYPES);
  c.GOODS_PAY_TYPES = payTypes(env.GOODS_PAY_TYPES);
  // 一般に受け付けるもの（"1" にしたものだけ。本番環境のときに有効）
  const flag = (k) => env[k] === "1" || env[k] === "true";
  c.GOOGLE_PAY_MERCHANT_ID = String(env.GOOGLE_PAY_MERCHANT_ID || "").trim(); // Google の販売者ID（本番環境で必要）
  c.GOOGLE_PAY_LIVE = flag("GOOGLE_PAY_LIVE"); // Google の承認が下りたら 1 にする（本番環境で Google Pay を出す）
  c.APPLE_PAY_MERCHANT_ID = String(env.APPLE_PAY_MERCHANT_ID || "").trim(); // Apple Developer のマーチャントID
  // RemoteLOCK API: OAuth アプリの Client ID・Secret（Cloudflare のシークレット）と、玄関の錠のデバイスID
  c.RL_CLIENT_ID = String(env.REMOTELOCK_CLIENT_ID || "").trim();
  c.RL_CLIENT_SECRET = String(env.REMOTELOCK_CLIENT_SECRET || "").trim();
  c.RL_DEVICE_ID = String(env.REMOTELOCK_DEVICE_ID || "").trim();
  c.RL_API = String(env.REMOTELOCK_API_BASE || "https://api.remotelock-pf.jp").replace(/\/+$/, "");
  c.VA_BANK_NAME = String(env.VA_BANK_NAME || "").trim(); // 銀行振込の振込先の銀行名（fincode の応答に含まれないため、分かっている場合だけ案内に出す）
  c.GOODS_OPEN = flag("GOODS_OPEN");
  c.DAYUSE_OPEN = flag("DAYUSE_OPEN");
  c.STAY_OPEN = flag("STAY_OPEN");
  c.GOODS_EMAIL = env.GOODS_EMAIL || "contact@koma-house.com"; // グッズの窓口（返信先・控えの宛先）
  c.SITE_ORIGIN = (env.SITE_ORIGIN || "https://koma-house.com").replace(/\/$/, "");
  c.CONTACT_EMAIL = env.CONTACT_EMAIL || "info@koma-house.com"; // 予約関係の窓口
  c.CONTACT_LINE = env.CONTACT_LINE || "https://lin.ee/tYnh42z"; // 公式LINE（お問い合わせはメールまたは公式LINE）
  c.NOTIFY_EMAIL = env.NOTIFY_EMAIL === undefined ? c.CONTACT_EMAIL : env.NOTIFY_EMAIL; // 自動メールの控え（BCC）。空にすると送らない
  c.INSTABASE_SYNC = flag("INSTABASE_SYNC"); // インスタベースとの連携（Google カレンダー経由）
  c.INSTABASE_CALENDAR = env.INSTABASE_CALENDAR || "インスタベース連携"; // info@ の Google カレンダーの名前
  c.STAFF_EMAIL = env.STAFF_EMAIL || c.CONTACT_EMAIL; // 事務への連絡（ペット書類の提出・未提出など）の宛先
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
// fincode の日時（日本時間の "yyyy/MM/dd HH:mm:ss.SSS"）をミリ秒にする。読めないときは 0
const fromFincodeDateTime = (v) => {
  const m = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(String(v || ""));
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - JST : 0;
};
const fincodeDateTime = (ms) => {
  const d = jstParts(ms);
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
};

export function priceFor(ymd, earlyHours, c = DEFAULTS, petsSmall = 0, petsLarge = 0) {
  const base = isHolidayRate(ymd) ? c.PRICE_HOLIDAY : c.PRICE_WEEKDAY;
  return base + earlyHours * c.EARLY_PER_HOUR + petsSmall * c.PET_FEE + petsLarge * c.PET_FEE_LARGE;
}

// 宿泊料金。1泊ごとに「基本料金（人数）→ 金土祝前日の割増 → ハイシーズン → 早期予約の割増（1〜3名）→ 早期割（5名以上・平日）→ 連泊割引」の順に掛ける。
export const isStayPeak = (ymd) => dowOf(ymd) === 5 || dowOf(ymd) === 6 || HOLIDAYS.has(addDays(ymd, 1));
export function stayQuote(checkIn, nights, guests, today, c = DEFAULTS, petsSmall = 0, petsLarge = 0, earlyHours = 0) {
  const base = (STAY_TIERS.find(([max]) => guests <= max) || STAY_TIERS[STAY_TIERS.length - 1])[1];
  const daysAhead = Math.round((toUtcMs(checkIn) - toUtcMs(today)) / 86400000);
  const early = guests <= 3 && daysAhead > c.STAY_EARLY_DAYS;
  const advance = guests >= c.STAY_ADVANCE_MIN_GUESTS && daysAhead >= c.STAY_ADVANCE_DAYS; // 早期割の対象になる予約か
  const list = [];
  let room = 0;
  for (let i = 0; i < nights; i++) {
    const date = addDays(checkIn, i);
    const peak = isStayPeak(date);
    const season = STAY_SEASONS.find((x) => x.from <= date && date <= x.to);
    let p = base;
    if (peak) p = (p * (100 + (guests >= 5 ? c.STAY_PEAK_RATE_LARGE : c.STAY_PEAK_RATE))) / 100;
    if (season) p = (p * (100 + season.rate)) / 100;
    if (early) p = (p * (100 + c.STAY_EARLY_RATE)) / 100;
    if (advance && !peak) p = (p * (100 - c.STAY_ADVANCE_OFF)) / 100;
    if (i >= 1) p = (p * (100 - c.STAY_LONG_OFF)) / 100;
    const price = Math.round(p);
    room += price;
    list.push({ date, peak, season: Boolean(season), discounted: i >= 1, price });
  }
  const pets = (petsSmall * c.PET_FEE + petsLarge * c.PET_FEE_LARGE) * nights;
  const earlyCheckin = earlyHours * c.EARLY_PER_HOUR; // アーリーチェックイン（1時間ごと）
  return { base, early, nights: list, room, pets, earlyCheckin, total: room + pets + earlyCheckin };
}

// ---------------------------------------------------------------- iCal
// iCal の文字列のエスケープ（\n \, \; \\）を戻す
const icalText = (v) => String(v == null ? "" : v).replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1").trim();

// AirHost のカレンダーの書式（2026-12 に実物で確認）
//   予約　：SUMMARY「お名前 (予約番号)」、DESCRIPTION「CHECKIN: … CHECKOUT: … NIGHTS: n GUESTS: n PROPERTY: …」
//   ブロック：SUMMARY「not available」「blocked on airhost」。予約1件ごとに、同じ期間の「not available」も並んで出る
// 予約元（どの予約サイト経由か）はカレンダーに書かれていないため、予約番号の形から判定する
const CODE_CHANNELS = [
  [/^HM[A-Z0-9]{8}$/i, "Airbnb"], // 例: HMPY5P9K28
  [/^\d{10}$/, "Booking.com"], // 例: 6645707699
  [/^[0-9A-Z]{8}$/i, "じゃらん"], // 例: 0WNXLXN5（英数字8桁）
  [/^R\d{9}$/i, "AirHost（直接予約・手入力）"], // 例: R409236586。AirHost の予約ページからの予約と、AirHost に手入力した予約
];
const NAME_CHANNELS = [
  [/air\s?bnb|エアビー/i, "Airbnb"],
  [/booking\.?com|ブッキング/i, "Booking.com"],
  [/jalan|じゃらん/i, "じゃらん"],
  [/rakuten|楽天/i, "楽天トラベル"],
  [/expedia|エクスペディア|hotels\.com/i, "Expedia"],
  [/agoda|アゴダ/i, "Agoda"],
  [/trip\.com|ctrip|携程/i, "Trip.com"],
  [/ikyu|一休/i, "一休.com"],
];
const BLOCK_WORDS = /^\s*(not available|unavailable|blocked( on airhost)?|block|closed|ブロック|売り止め)\s*$/i;
// カレンダーの1件を「予約」か「ブロック」かに分け、予約なら 予約元・お名前・予約番号・人数 を取り出す
export const airhostInfo = (ev) => {
  const summary = ev.summary || "", description = ev.description || "";
  if (BLOCK_WORDS.test(summary) && !/CHECKIN:/i.test(description)) return { type: "block" };
  const m = /^(.*?)\s*[（(]([^()（）]+)[)）]\s*$/.exec(summary);
  const name = m ? m[1].trim() : summary.trim(), code = m ? m[2].trim() : "";
  const g = /GUESTS:\s*(\d+)/i.exec(description);
  let channel = "不明";
  for (const [re, label] of CODE_CHANNELS) if (re.test(code)) { channel = label; break; }
  if (channel === "不明") for (const [re, label] of NAME_CHANNELS) if (re.test(summary)) { channel = label; break; }
  return { type: "reservation", channel, name, code, guests: g ? Number(g[1]) : null };
};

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
        if (cur.status !== "CANCELLED") events.push({ start: cur.start, end, summary: icalText(cur.summary), description: icalText(cur.description), uid: cur.uid || "" });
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
      else if (key === "DESCRIPTION") cur.description = val;
      else if (key === "UID") cur.uid = val.trim();
      else if (key === "STATUS") cur.status = val.trim().toUpperCase();
    }
  }
  return events;
}

// 販売停止の期間を求める：ブロックの期間（重なりあり）から、予約が入っている夜を除き、連続する夜をまとめる。
// 期間はどれも [開始, 終了)（終了の日の夜は含まない）。today より前の夜は出さない
export const stoppedRanges = (blocks, taken, today) => {
  const covered = (ymd, ranges) => ranges.some(([s, e]) => s <= ymd && ymd < e);
  const points = [...new Set(blocks.flat().concat(taken.flat(), [today]))].filter((d) => d >= today).sort();
  const out = [];
  for (let i = 0; i < points.length - 1; i++) {
    const s = points[i], e = points[i + 1]; // この区間の中では、状態は変わらない
    if (!covered(s, blocks) || covered(s, taken)) continue;
    if (out.length && out[out.length - 1][1] === s) out[out.length - 1][1] = e;
    else out.push([s, e]);
  }
  return out;
};

// 日帰り（10〜22時）は、前泊のチェックアウト(11時)・当日泊のチェックイン(14時)と重なる。
// → 宿泊 [start, end) が start <= D <= end のとき、D の日帰りは不可。
export const stayBlocksDay = (ev, ymd) => ev.start <= ymd && ymd <= ev.end;

// ---------------------------------------------------------------- インスタベース（時間貸し）
// 時刻は、その日の0時からの分。use = { date, from, to }（1日ごと）
// 利用と清掃の都合で、その日の前夜・当夜の宿泊を止める必要があるか
//   前夜: 清掃が終わる時刻（14時）より前に始まるとき。当夜: 午前の部（12時まで）より後まで使うとき
export const useStopsPrevNight = (u, r) => u.from < r.readyMin;
export const useStopsNight = (u, r) => u.to > r.morningEndMin;
// 開始・終了（ミリ秒）を、日本時間の1日ごとの利用に分ける
export const splitUses = (startMs, endMs) => {
  const out = [];
  for (let d = todayJst(startMs); ; d = addDays(d, 1)) {
    const zero = toUtcMs(d) - JST;
    if (zero >= endMs) break;
    out.push({ date: d, from: Math.max(0, Math.round((startMs - zero) / 60000)), to: Math.min(1440, Math.round((endMs - zero) / 60000)) });
    if (out.length > 60) break;
  }
  return out;
};
// インスタベースで受け付けない時間を、日ごとに返す。{ date, from, to } の並び（同じ日に2つあることもある）
//   nightTaken(ymd): その夜に宿泊・販売停止が入っているか／earlyIn(ymd): その日に14時より早いチェックインがあるか
//   dayUse(ymd): 自社サイトの日帰り・手動ブロックがあるか／uses: インスタベースの予約
//   r = { days: 何日先まで作るか, openDays: 夜が空いている日を何日前から受けるか, readyMin, morningEndMin }
export const instabaseClosed = ({ today, nightTaken, earlyIn, dayUse, uses, r }) => {
  const byDay = new Map();
  for (const u of uses) byDay.set(u.date, [...(byDay.get(u.date) || []), u]);
  const at = (d) => byDay.get(d) || [];
  const out = [];
  for (let i = 0; i <= r.days; i++) {
    const d = addDays(today, i), prevDay = addDays(d, -1), nextDay = addDays(d, 1);
    const prev = nightTaken(prevDay), cur = nightTaken(d);
    // 終日: 連泊の途中・入れ替わりの日、日帰りやインスタベースの予約がある日（1日1組）、早いチェックインの日、夜が空いていてまだ受付前の日
    let all = (prev && cur) || dayUse(d) || at(d).length > 0 || (cur && earlyIn(d)) || (!cur && i > r.openDays);
    // 午前（清掃が終わる14時まで）: チェックアウトの日、前日の夕方以降に利用があった日
    const morning = prev || dayUse(prevDay) || at(prevDay).some((u) => useStopsNight(u, r));
    // 午後（12時から）: チェックインの日、翌日の朝から利用がある日（前日のうちに清掃するため）
    const evening = cur || dayUse(nextDay) || at(nextDay).some((u) => useStopsPrevNight(u, r));
    if (morning && evening) all = true;
    if (all) out.push({ date: d, from: 0, to: 1440 });
    else if (morning) out.push({ date: d, from: 0, to: r.readyMin });
    else if (evening) out.push({ date: d, from: r.morningEndMin, to: 1440 });
  }
  return out;
};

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
// 金額の3桁区切り（実行環境の言語設定に頼らない）
const yen = (n) => String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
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

// 画像かどうかを先頭の並びで確かめる（JPEG・PNG・WebP だけ受け付ける）
const sniffImage = (u8) => {
  if (u8.length > 3 && u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) return "image/jpeg";
  if (u8.length > 8 && u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) return "image/png";
  if (u8.length > 12 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46 && u8[8] === 0x57 && u8[9] === 0x45 && u8[10] === 0x42 && u8[11] === 0x50) return "image/webp";
  return null;
};
// 本文を上限つきで読む（上限を超えたら途中でやめて null を返す）
const readLimited = async (request, max) => {
  if (Number(request.headers.get("content-length") || 0) > max) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { try { await reader.cancel(); } catch (_) { /* 何もしない */ } return null; }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
};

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
    // あとから追加した列（既存のデータを残したまま足す）
    let have = null;
    try { have = new Set(this.sql.exec("PRAGMA table_info(bookings)").toArray().map((r) => r.name)); } catch (_) { /* 下の ALTER に任せる */ }
    for (const [name, def] of [
      ["address", "TEXT"], ["pets_small", "INTEGER NOT NULL DEFAULT 0"], ["pets_large", "INTEGER NOT NULL DEFAULT 0"],
      ["confirm_mail_at", "INTEGER"], ["remind_mail_at", "INTEGER"], ["mail_attempts", "INTEGER NOT NULL DEFAULT 0"], ["mail_error", "TEXT"],
      ["roster_done_at", "INTEGER"],
      ["kind", "TEXT NOT NULL DEFAULT 'dayuse'"], // 'dayuse'（日帰り・手動ブロック）または 'stay'（宿泊。date はチェックイン日）
      ["nights", "INTEGER NOT NULL DEFAULT 0"], // 宿泊の泊数
      ["pet_done_at", "INTEGER"], // ペット同伴の手続きを最後に送信した日時（＝規約への同意の記録）
      ["pet_mode", "TEXT"], // 'form'（フォーム入力）または 'paper'（紙の同意書の写真）
      ["pet_nudge_at", "INTEGER"], // 催促メールを送った日時（-1 は「送らないと決めた」）
      ["pet_alert_at", "INTEGER"], // （旧）未提出を事務に知らせた日時。いまは precheck_alert_at を使う
      ["precheck_r1_at", "INTEGER"], // 事前チェックインのリマインド1回目（5日前）を送った日時（-1 は「送らないと決めた」）
      ["precheck_r2_at", "INTEGER"], // 同2回目（2日前）
      ["precheck_alert_at", "INTEGER"], // 前日になっても済んでいないことを事務に知らせた日時
      ["checkin_mail_at", "INTEGER"], // 事前チェックイン完了メールを送った日時
      ["key_url", "TEXT"], // RemoteLOCK が発行した鍵のページ（ユニバーサルアクセスキー）のURL
      ["key_ref", "TEXT"], // RemoteLOCK 側の予約ID（取り消しに使う）
      ["key_at", "INTEGER"], // 鍵を発行した日時
      ["key_off_at", "INTEGER"], // 鍵を無効にした日時（予約の取り消し）
      ["key_attempts", "INTEGER NOT NULL DEFAULT 0"],
      ["key_error", "TEXT"],
      ["pay_info", "TEXT"], // 銀行振込の振込先（支店・口座番号・名義・期限）。入金待ちになったときに入る
      ["transfer_mail_at", "INTEGER"], // 振込先の案内メールを送った日時
      ["expired_mail_at", "INTEGER"], // 振込期限切れのお知らせメールを送った日時
    ]) {
      if (have && have.has(name)) continue;
      try { this.sql.exec(`ALTER TABLE bookings ADD COLUMN ${name} ${def}`); } catch (_) { /* すでにある */ }
    }
    // グッズの注文
    this.sql.exec(`CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      item TEXT NOT NULL, qty INTEGER NOT NULL,
      unit_price INTEGER NOT NULL, shipping INTEGER NOT NULL, amount INTEGER NOT NULL,
      name TEXT, email TEXT, phone TEXT, zip TEXT, address TEXT, note TEXT,
      token TEXT NOT NULL, ip_hash TEXT,
      session_id TEXT, link_url TEXT, pay_type TEXT,
      created_at INTEGER NOT NULL, expires_at INTEGER, confirmed_at INTEGER, canceled_at INTEGER, shipped_at INTEGER,
      mail_at INTEGER, mail_attempts INTEGER NOT NULL DEFAULT 0, mail_error TEXT
    )`);
    let haveO = null;
    try { haveO = new Set(this.sql.exec("PRAGMA table_info(orders)").toArray().map((r) => r.name)); } catch (_) { /* 下の ALTER に任せる */ }
    for (const [name, def] of [["pay_info", "TEXT"], ["transfer_mail_at", "INTEGER"], ["expired_mail_at", "INTEGER"]]) {
      if (haveO && haveO.has(name)) continue;
      try { this.sql.exec(`ALTER TABLE orders ADD COLUMN ${name} ${def}`); } catch (_) { /* すでにある */ }
    }
    // 利用者名簿（予約ごとに、利用者全員の氏名・住所・電話番号）
    // インスタベース（時間貸し）の予約。Google カレンダーから読み取ったもの
    this.sql.exec("CREATE TABLE IF NOT EXISTS instabase (uid TEXT PRIMARY KEY, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, title TEXT, seen_at INTEGER NOT NULL)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS guests (
      booking_id TEXT NOT NULL, idx INTEGER NOT NULL,
      name TEXT NOT NULL, address TEXT NOT NULL, phone TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (booking_id, idx)
    )`);
    // ペット同伴の手続き（予約ごとに、同伴するペットの情報）
    this.sql.exec(`CREATE TABLE IF NOT EXISTS pets (
      booking_id TEXT NOT NULL, idx INTEGER NOT NULL,
      name TEXT NOT NULL, breed TEXT NOT NULL, sex TEXT NOT NULL, age TEXT NOT NULL, weight REAL NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (booking_id, idx)
    )`);
    // 証明書などの写真。kind: rabies=狂犬病予防注射済証／mixed=混合ワクチンの証明（任意）／consent=紙の同意書（idx は 0）
    this.sql.exec(`CREATE TABLE IF NOT EXISTS pet_files (
      booking_id TEXT NOT NULL, idx INTEGER NOT NULL, kind TEXT NOT NULL,
      mime TEXT NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (booking_id, idx, kind)
    )`);
  }

  // RemoteLOCK 用フィードの鍵（URLに付ける合言葉）。初回に自動で作り、以後は同じものを使う。
  lockFeedKey() {
    const row = this.sql.exec("SELECT value FROM meta WHERE key='lock_feed_key'").toArray()[0];
    if (row) return row.value;
    const key = randomString(40);
    this.sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('lock_feed_key', ?)", key);
    return this.sql.exec("SELECT value FROM meta WHERE key='lock_feed_key'").one().value;
  }

  // 確認用URLの合言葉（本番環境で、一般公開の前に予約・注文を試すためのもの）。初回に自動で作り、以後は同じものを使う。
  previewKey() {
    const row = this.sql.exec("SELECT value FROM meta WHERE key='preview_key'").toArray()[0];
    if (row) return row.value;
    this.sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('preview_key', ?)", randomString(24));
    return this.sql.exec("SELECT value FROM meta WHERE key='preview_key'").one().value;
  }
  // 一般に受け付けているか。what: "dayuse" | "stay" | "goods"
  isOpen(what) {
    const c = this.cfg;
    return c.FINCODE_ENV === "live" && Boolean(what === "stay" ? c.STAY_OPEN : what === "goods" ? c.GOODS_OPEN : c.DAYUSE_OPEN);
  }
  // "open"（一般に受付中）| "preview"（確認用URLで表示中）| "closed"（準備中）
  access(what, preview) {
    if (this.isOpen(what)) return "open";
    if (preview === null || preview === undefined) return "closed";
    if (this.cfg.FINCODE_ENV === "test") return "preview";
    return safeEqual(String(preview), this.previewKey()) ? "preview" : "closed";
  }
  // 確認用の表示のまま画面を行き来するために、URLに付けるもの（一般に受付中なら不要）
  previewQuery(what) {
    if (this.isOpen(what)) return "";
    return this.cfg.FINCODE_ENV === "test" ? "preview=1" : `preview=${this.previewKey()}`;
  }
  whatOf(b) { return b.kind === "stay" ? "stay" : "dayuse"; }

  ready() {
    return Boolean(this.env.FINCODE_SECRET_KEY && this.env.AIRHOST_ICAL_URL && this.mailReady());
  }

  // 決済手段ごとの指定をつける。amazon は Amazon Pay に渡す追加の指定（配送先など）
  payParams(req, types, description, amazon = {}) {
    const c = this.cfg;
    if (types.includes("Card")) req.card = { job_code: "CAPTURE", tds_type: "2", tds2_type: "2" };
    if (types.includes("Paypay")) req.paypay = { job_code: "CAPTURE", order_description: description };
    // Amazon Pay は、購入者への連絡先（サイトのURLとメールアドレス）の指定が必須。指定しないと仮売上になるので即時売上を明示する
    if (types.includes("Amazonpay")) req.amazonpay = { job_code: "CAPTURE", product_type: "pay_only", note_to_buyer: `${c.SITE_ORIGIN}/ ${amazon.email || c.CONTACT_EMAIL} `, ...(amazon.shipping ? { product_type: "pay_and_ship", amazonpay_shipping: amazon.shipping } : {}) };
    // 銀行振込: 振込期限の日数。振込先を案内するメール（fincode から）も送ってもらう
    if (types.includes("Virtualaccount")) req.virtualaccount = { payment_term_day: String(c.VA_TERM_DAYS), virtualaccount_reception_mail_send_flag: "1" };
    return req;
  }
  // 予約で銀行振込を選べるか（利用日の VA_CUTOFF_DAYS 日前までの申込みに限る）
  transferOk(date) { return date >= addDays(todayJst(), this.cfg.VA_CUTOFF_DAYS); }
  // 予約の決済画面に出す決済手段
  bookTypes(date) {
    const t = sessionTypes(this.cfg.PAY_TYPES);
    return this.transferOk(date) ? t : sessionTypes(t.filter((x) => x !== "Virtualaccount"));
  }
  // 決済画面のURLを作る。指定した決済手段で作れなかったときは、条件をゆるめてやり直す（Amazon Pay の配送先なし → カードだけ）
  async openSession(build, types, amazon = {}) {
    const tries = [{ types, amazon }];
    if (types.includes("Amazonpay") && amazon.shipping) tries.push({ types, amazon: { ...amazon, shipping: null } });
    // 銀行振込つきで開けないときは、銀行振込を外してやり直す
    const noVa = types.filter((x) => x !== "Virtualaccount");
    if (noVa.length && noVa.length < types.length) tries.push({ types: noVa, amazon: { ...amazon, shipping: null } });
    if (noVa.length > 1 && types.includes("Card")) tries.push({ types: ["Card"], amazon: {} });
    let r = { ok: false, status: 0, data: null }, first = null;
    for (let i = 0; i < tries.length; i++) {
      try { r = await this.fincode("POST", "/v1/sessions", build(tries[i].types, tries[i].amazon)); } catch (err) { r = { ok: false, status: 0, data: null }; console.error("fincode session error", err); }
      if (r.ok && r.data && r.data.link_url) {
        if (i > 0 && tries[i].types.length < types.length) await this.payFallbackNotice(types, first, tries[i].types);
        return r;
      }
      console.error("fincode session failed", i, r.status, JSON.stringify(r.data));
      if (i === 0) first = r;
    }
    return r;
  }
  // カードだけでやり直したことを知らせる（1日1回まで）
  async payFallbackNotice(types, r, used = ["Card"]) {
    const today = todayJst();
    const row = this.sql.exec("SELECT value FROM meta WHERE key='pay_fallback_day'").toArray()[0];
    if (row && row.value === today) return;
    this.sql.exec("INSERT INTO meta (key, value) VALUES ('pay_fallback_day', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", today);
    await this.notify(`【確認】決済画面を ${types.map((t) => PAY_LABELS[t]).join("・")} で開けなかったため、${used.map((t) => PAY_LABELS[t]).join("・")}だけで開きました。fincode で利用できる決済手段をご確認ください。（fincode の応答: ${r ? r.status : "-"} ${r && r.data ? JSON.stringify(r.data).slice(0, 300) : ""}）`);
  }

  // 支払いの確定待ち（Amazon Pay の売上確定処理中など）の予約・注文を、しばらくの間 1分おきに確かめ直す
  async markRecheck() {
    this.sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('recheck_until', ?)", String(Date.now() + 3 * 3600000));
    await this.kick(Date.now() + 60000);
  }
  async recheckPending() {
    const row = this.sql.exec("SELECT value FROM meta WHERE key='recheck_until'").toArray()[0];
    if (!row) return;
    let again = false;
    if (Date.now() <= Number(row.value) && this.env.FINCODE_SECRET_KEY) {
      for (const b of this.sql.exec("SELECT * FROM bookings WHERE status='pending' AND session_id IS NOT NULL ORDER BY created_at DESC LIMIT 20").toArray()) {
        const info = {};
        await this.reconcile(b, info);
        if (info.processing) again = true;
      }
      for (const o of this.sql.exec("SELECT * FROM orders WHERE status='pending' AND session_id IS NOT NULL ORDER BY created_at DESC LIMIT 20").toArray()) {
        const info = {};
        await this.reconcileOrder(o, info);
        if (info.processing) again = true;
      }
    }
    if (again) await this.kick(Date.now() + 60000);
    else this.sql.exec("DELETE FROM meta WHERE key='recheck_until'");
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/dayuse\/api/, "").replace(/\/$/, "") || "/";
    try {
      if (path === "/applepay/validate" && request.method === "POST") return await this.handleApplePayValidate(request);
      if (path === "/availability" && request.method === "GET") return await this.handleAvailability(url);
      if (path === "/stay" && request.method === "GET") return await this.handleStay(url);
      if (path === "/book" && request.method === "POST") return await this.handleBook(request);
      if (path === "/return") return await this.handleReturn(url);
      if (path === "/cancel") return await this.handleCancel(url);
      if (path === "/booking" && request.method === "GET") return await this.handleBooking(url);
      if (path === "/calendar.ics" && request.method === "GET") return this.handleIcal();
      if (path === "/_instabase") return json(await this.syncInstabase()); // 定期実行（外からは呼べない）
      if (path === "/lock.ics" && request.method === "GET") return this.handleLockIcal(url);
      if (path === "/roster") return await this.handleRoster(url, request);
      if (path === "/pets" && request.method === "POST") return await this.handlePets(url, request);
      if (path === "/pets/file" && request.method === "POST") return await this.handlePetFile(url, request);
      if (path === "/goods" && request.method === "GET") return await this.handleGoodsInfo(url);
      if (path === "/goods/order" && request.method === "POST") return await this.handleGoodsOrder(request);
      if (path === "/goods/order" && request.method === "GET") return await this.handleGoodsOrderView(url);
      if (path === "/goods/return") return await this.handleGoodsReturn(url, false);
      if (path === "/goods/cancel") return await this.handleGoodsReturn(url, true);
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
    const shop = data && (data.shop_id || (Array.isArray(data.list) && data.list[0] && data.list[0].shop_id));
    if (res.ok && typeof shop === "string" && /^s_[\w-]{1,40}$/.test(shop)) this.metaSet(`shop_id_${this.cfg.FINCODE_ENV}`, shop);
    return { status: res.status, ok: res.ok, data };
  }

  metaGet(key) { const row = this.sql.exec("SELECT value FROM meta WHERE key=?", key).toArray()[0]; return row ? row.value : null; }
  metaSet(key, value) { this.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, String(value)); }

  // ---- Google Pay
  // Google Pay のトークンは fincode のショップID宛てに作るので、ショップIDが要る。fincode の応答から覚えておき、まだ分からなければ決済の一覧から調べる（10分に1回まで）
  async ensureShopId() {
    const c = this.cfg;
    if (![...c.PAY_TYPES, ...c.GOODS_PAY_TYPES].includes("Googlepay") || !this.env.FINCODE_SECRET_KEY) return;
    if (this.metaGet(`shop_id_${c.FINCODE_ENV}`)) return;
    // 設定で直接指定することもできる（FINCODE_SHOP_ID_TEST / FINCODE_SHOP_ID_LIVE）
    const fixed = String(this.env[`FINCODE_SHOP_ID_${c.FINCODE_ENV.toUpperCase()}`] || "").trim();
    if (/^s_[\w-]{1,40}$/.test(fixed)) { this.metaSet(`shop_id_${c.FINCODE_ENV}`, fixed); return; }
    const tried = Number(this.metaGet("shop_id_tried") || 0);
    if (Date.now() - tried < 120000) return;
    this.metaSet("shop_id_tried", Date.now());
    // うまく取れないときに原因が分かるよう、fincode の応答の状態（HTTPの番号・エラーコード・項目名）だけを残す
    const steps = [];
    const note = (label, r) => {
      const d = r && r.data;
      const codes = d && Array.isArray(d.errors) ? d.errors.map((e) => e && e.error_code).filter(Boolean).join(",") : "";
      const first = d && Array.isArray(d.list) ? d.list[0] : d;
      steps.push(`${label}:${r ? r.status : "-"}${codes ? `(${codes})` : ""}${r && r.ok ? `[${d && Array.isArray(d.list) ? `list${d.list.length} ` : ""}${first && typeof first === "object" ? Object.keys(first).filter((k) => /shop|tenant/i.test(k)).join("/") || "no-shop-key" : "empty"}]` : ""}`);
    };
    try {
      for (const t of ["Card", "Googlepay", "Amazonpay"]) {
        note(`list-${t}`, await this.fincode("GET", `/v1/payments?pay_type=${t}`));
        if (this.metaGet(`shop_id_${c.FINCODE_ENV}`)) break;
      }
      // 決済が1件もないショップでは、実行しない決済登録（1円・請求は発生しない）を1件作ってショップIDを得る
      if (!this.metaGet(`shop_id_${c.FINCODE_ENV}`)) note("regist", await this.fincode("POST", "/v1/payments", { id: `SHOPID${randomString(12)}`, pay_type: "Googlepay", job_code: "CAPTURE", amount: "1", tds_type: "2", tds2_type: "2", client_field_1: "ショップIDの確認用（決済は行いません）" }));
    } catch (err) { steps.push(`error:${String(err && err.message ? err.message : err).slice(0, 80)}`); console.error("shop id lookup failed", err); }
    this.metaSet("shop_id_diag", steps.join(" ").slice(0, 400));
  }
  // ページに渡す Google Pay の設定。使えないときは null
  googlePayConfig(types) {
    const c = this.cfg;
    if (!types.includes("Googlepay")) return null;
    const shop = this.metaGet(`shop_id_${c.FINCODE_ENV}`);
    if (!shop) return null;
    const live = c.FINCODE_ENV === "live";
    if (live && !(c.GOOGLE_PAY_LIVE && c.GOOGLE_PAY_MERCHANT_ID)) return null;
    return {
      environment: live ? "PRODUCTION" : "TEST", gateway: "fincode", gatewayMerchantId: shop,
      merchantId: live ? c.GOOGLE_PAY_MERCHANT_ID : undefined, merchantName: "KOMA HOUSE",
      networks: ["VISA", "MASTERCARD", "JCB", "AMEX", "DISCOVER"],
    };
  }
  // いま実際に使える決済手段の表示名（Google Pay・Apple Pay は、使える状態のときだけ）
  payLabels(types) { return types.filter((t) => (t !== "Googlepay" || this.googlePayConfig(types)) && (t !== "Applepay" || this.applePayConfig(types))).map((t) => PAY_LABELS[t]); }
  // ---- Apple Pay
  // Apple との通信に使う fetch（Merchant Identity 証明書つき）。手元のテストでは APPLE_PAY_VALIDATE_URL に向ける
  applePayFetch() {
    if (this.env.APPLE_PAY_VALIDATE_URL) return (_url, init) => fetch(this.env.APPLE_PAY_VALIDATE_URL, init);
    if (this.env.APPLE_PAY_CERT && typeof this.env.APPLE_PAY_CERT.fetch === "function") return (url, init) => this.env.APPLE_PAY_CERT.fetch(url, init);
    return null;
  }
  // ページに渡す Apple Pay の設定。使えないときは null
  applePayConfig(types) {
    const c = this.cfg;
    if (!types.includes("Applepay") || !c.APPLE_PAY_MERCHANT_ID || !this.applePayFetch()) return null;
    return { merchantId: c.APPLE_PAY_MERCHANT_ID, merchantName: "KOMA HOUSE", networks: ["visa", "masterCard", "jcb", "amex"] };
  }
  applePayStatus() {
    const c = this.cfg, on = [...c.PAY_TYPES, ...c.GOODS_PAY_TYPES].includes("Applepay");
    return { on, merchantId: Boolean(c.APPLE_PAY_MERCHANT_ID), cert: Boolean(this.applePayFetch()), usable: Boolean(this.applePayConfig(on ? ["Applepay"] : [])), lastValidate: this.metaGet("applepay_validate") || "" };
  }
  // 店舗の確認（Safari が支払いシートを開くときに求める）。Apple のゲートウェイに問い合わせて、その応答をそのまま返す
  async handleApplePayValidate(request) {
    const c = this.cfg;
    const send = this.applePayFetch();
    if (!send || !c.APPLE_PAY_MERCHANT_ID || ![...c.PAY_TYPES, ...c.GOODS_PAY_TYPES].includes("Applepay")) return json({ ok: false, error: "applepay_unavailable" }, 503);
    let body;
    try { body = await request.json(); } catch (_) { return json({ ok: false, error: "bad_request" }, 400); }
    let target;
    try { target = new URL(String(body.validationURL || "")); } catch (_) { return json({ ok: false, error: "bad_request" }, 400); }
    // Apple のゲートウェイ以外には問い合わせない（証明書つきの通信を別の相手に向けさせないため）
    if (target.protocol !== "https:" || !APPLE_GATEWAY.test(target.hostname)) return json({ ok: false, error: "bad_request" }, 400);
    const host = new URL(c.SITE_ORIGIN).hostname;
    let res, data = null;
    try {
      res = await send(target.toString(), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ merchantIdentifier: c.APPLE_PAY_MERCHANT_ID, displayName: "KOMA HOUSE", initiative: "web", initiativeContext: host }),
      });
      try { data = await res.json(); } catch (_) { /* 本文なし */ }
    } catch (err) {
      console.error("apple pay validate error", err);
      this.metaSet("applepay_validate", `error ${String(err && err.message ? err.message : err).slice(0, 120)}`);
      return json({ ok: false, error: "applepay_unavailable" }, 502);
    }
    // 原因が分かるよう、Apple の応答の状態だけ残す（店舗セッションの中身は残さない）
    this.metaSet("applepay_validate", `${res.status}${res.ok ? "" : ` ${JSON.stringify(data || {}).slice(0, 160)}`}`);
    if (!res.ok || !data || typeof data !== "object") {
      console.error("apple pay validate failed", res.status, JSON.stringify(data));
      return json({ ok: false, error: "applepay_unavailable" }, 502);
    }
    return json({ ok: true, session: data });
  }
  googlePayStatus() {
    const c = this.cfg, live = c.FINCODE_ENV === "live";
    const on = [...c.PAY_TYPES, ...c.GOODS_PAY_TYPES].includes("Googlepay");
    return { on, diag: this.metaGet(`shop_id_${c.FINCODE_ENV}`) ? "" : this.metaGet("shop_id_diag") || "", shopId: Boolean(this.metaGet(`shop_id_${c.FINCODE_ENV}`)), merchantId: Boolean(c.GOOGLE_PAY_MERCHANT_ID), liveFlag: c.GOOGLE_PAY_LIVE, usable: Boolean(this.googlePayConfig(on ? ["Googlepay"] : [])), env: live ? "PRODUCTION" : "TEST" };
  }
  // Google Pay・Apple Pay のトークンで決済する。3Dセキュア認証が要るとき（Google Pay）は、移動先のURLを返す。
  // 戻り値: { ok: true, redirect } | { ok: false, message }
  async payWithGoogle({ payType = "Googlepay", id, amount, gpToken, fields, returnUrl, failUrl }) {
    const apple = payType === "Applepay";
    const fail = (r, where) => {
      console.error("wallet pay failed", payType, where, r && r.status, r && JSON.stringify(r.data));
      return { ok: false, message: `${PAY_LABELS[payType]} でのお支払いを完了できませんでした。カードの状況をご確認いただくか、別のお支払い方法をお試しください。` };
    };
    let reg;
    try {
      // Apple Pay は端末側で本人確認をするので、3Dセキュア認証の指定は付けない
      reg = await this.fincode("POST", "/v1/payments", { id, pay_type: payType, job_code: "CAPTURE", amount: String(amount), ...(apple ? {} : { tds_type: "2", tds2_type: "2", td_tenant_name: "KOMA HOUSE" }), ...fields });
    } catch (err) { return fail({ status: 0, data: String(err) }, "regist"); }
    if (!reg.ok || !reg.data || !reg.data.access_id) return fail(reg, "regist");
    let ex;
    try {
      ex = await this.fincode("PUT", `/v1/payments/${encodeURIComponent(id)}`, apple
        ? { pay_type: payType, access_id: reg.data.access_id, token: gpToken }
        : { pay_type: payType, access_id: reg.data.access_id, token: gpToken, method: "1", return_url: returnUrl, return_url_on_failure: failUrl });
    } catch (err) { return fail({ status: 0, data: String(err) }, "exec"); }
    if (!ex.ok || !ex.data) return fail(ex, "exec");
    if (ex.data.redirect_url) return { ok: true, redirect: ex.data.redirect_url };
    if (ex.data.status === "CAPTURED" || ex.data.status === "AUTHORIZED") return { ok: true, redirect: returnUrl };
    return fail(ex, "exec-status");
  }

  // 決済済みかを fincode に問い合わせる。 'paid' | 'unpaid' | 'unknown'（通信失敗など）
  async paymentState(b, payTypes = this.cfg.PAY_TYPES) {
    let unknown = false, processing = false, late = false, gone = false, mismatch = false;
    // Google Pay・Apple Pay で支払った予約、銀行振込の入金待ちの予約は、その決済だけを見る。それ以外は、決済画面で選べる決済手段を順に見る
    const types = SINGLE_TYPES.includes(b.pay_type) ? [b.pay_type] : sessionTypes(payTypes);
    // 3Dセキュア認証や支払いの承認の途中でやめた決済は、仮押さえの期限から30分たったら未払いとして扱う（日付を空ける）
    const abandoned = Boolean(b.expires_at) && Date.now() > b.expires_at + 30 * 60000;
    for (const payType of types) {
      let r;
      try {
        r = await this.fincode("GET", `/v1/payments/${encodeURIComponent(b.id)}?pay_type=${payType}`);
      } catch (_) { unknown = true; continue; }
      if (r.ok && r.data) {
        const st = r.data.status;
        if (payType === "Virtualaccount") {
          // 銀行振込: 振込先を発行して入金を待っている → awaiting。入金済み → paid。期限切れ・取り消し → unpaid
          const d = r.data;
          const amountOk = [d.amount, d.billing_total_amount, d.billing_amount].some((v) => v !== undefined && v !== null && v !== "" && Number(v) === Number(b.amount));
          if (st === "CAPTURED" && amountOk) return { state: "paid", payType, over: d.overpayment_flag === "1" };
          if (st === "CAPTURED") { unknown = true; mismatch = true; }
          else if (st === "AWAITING_CUSTOMER_PAYMENT") {
            const term = fromFincodeDateTime(d.payment_term) || (b.pay_info && b.expires_at) || toUtcMs(addDays(todayJst(), this.cfg.VA_TERM_DAYS + 1)) - JST - 1000;
            // 期限を過ぎても、入金の反映を待つあいだ（VA_GRACE_HOURS）は入金待ちのままにする
            if (Date.now() <= term + this.cfg.VA_GRACE_HOURS * 3600000) return { state: "awaiting", payType, va: d, term };
            gone = true;
          } else if (st === "EXPIRED" || st === "CANCELED") {
            gone = true;
            if (d.expire_overpayment_flag === "1" || d.cancel_overpayment_flag === "1") late = true;
          }
          continue;
        }
        if ((st === "CAPTURED" || st === "AUTHORIZED") && Number(r.data.amount) === Number(b.amount)) return { state: "paid", payType };
        // Amazon Pay は、購入者が支払いを承認したあと売上確定までに時間がかかることがある（AWAITING_PAYMENT_APPROVAL）
        if (st === "AWAITING_PAYMENT_APPROVAL") { unknown = true; processing = true; }
        if ((st === "AWAITING_CUSTOMER_PAYMENT" || st === "AUTHENTICATED") && !abandoned) unknown = true;
      } else if (r.status >= 500 || r.status === 429 || r.status === 401 || r.status === 403) {
        unknown = true;
      }
    }
    return { state: unknown ? "unknown" : "unpaid", processing, late, gone, mismatch };
  }

  // ------------------------------------------------------------ RemoteLOCK API（玄関の鍵）
  lockCreds() { return Boolean(this.cfg.RL_CLIENT_ID && this.cfg.RL_CLIENT_SECRET); }
  // API 連携が有効か（有効でない間は iCal連携のまま）
  lockApi() { return this.lockCreds() && Boolean(this.cfg.RL_DEVICE_ID); }
  // アクセストークン（Client Credentials。約2時間有効。保存はせず、動いている間だけ覚えておく）
  async rlToken(fresh = false) {
    if (!fresh && this.rlTok && this.rlTok.exp > Date.now() + 60000) return this.rlTok.token;
    const c = this.cfg;
    const res = await fetch(`${c.RL_API}/oauth/token`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ client_id: c.RL_CLIENT_ID, client_secret: c.RL_CLIENT_SECRET, grant_type: "client_credentials" }).toString(),
    });
    let data = null;
    try { data = await res.json(); } catch (_) { /* JSON でない応答 */ }
    if (!res.ok || !data || !data.access_token) throw new Error(`RemoteLOCK の認証に失敗しました（${res.status}${data && data.error ? ` ${data.error}` : ""}）`);
    this.rlTok = { token: data.access_token, exp: Date.now() + (Number(data.expires_in) || 7200) * 1000 };
    return this.rlTok.token;
  }
  async rl(method, path, body) {
    for (let i = 0; ; i++) {
      const token = await this.rlToken(i > 0);
      const res = await fetch(`${this.cfg.RL_API}${path}`, {
        method, headers: { authorization: `Bearer ${token}`, accept: "application/vnd.lockstate+json; version=1", ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.status === 401 && i === 0) continue; // トークンが切れていたら取り直して1回だけやり直す
      let data = null;
      try { data = await res.json(); } catch (_) { /* 本文なし */ }
      return { ok: res.ok, status: res.status, data };
    }
  }
  // 鍵が使える時間（日本時間）。日帰り: 利用開始の30分前〜終了の30分後。宿泊: チェックインの30分前〜チェックアウトの30分後。アーリーチェックインはその分早める
  lockWindow(b) {
    const c = this.cfg, stay = b.kind === "stay";
    const startMin = ((stay ? c.STAY_CHECKIN_HOUR : c.START_HOUR) - (b.early_hours || 0)) * 60 - c.LOCK_LEAD_MIN;
    const endMin = (stay ? c.STAY_CHECKOUT_HOUR : c.END_HOUR) * 60 + c.LOCK_TRAIL_MIN;
    const local = (ymd, minutes) => new Date(toUtcMs(ymd) + minutes * 60000).toISOString().slice(0, 19);
    return { start: local(b.date, startMin), end: local(stay ? addDays(b.date, b.nights) : b.date, endMin), endMs: toUtcMs(stay ? addDays(b.date, b.nights) : b.date) - JST + endMin * 60000 };
  }
  // 予約の鍵を発行する（RemoteLOCK に予約を作る）。お客様への案内は、返ってきた鍵のページのURLで行う
  async issueKey(b) {
    const w = this.lockWindow(b);
    let r = await this.rl("POST", "/bookings", { type: "booking", id: b.id, attributes: { name: b.name, device_id: this.cfg.RL_DEVICE_ID, starts_at: w.start, ends_at: w.end, validation: false } });
    // 前回の応答を受け取れなかった場合など、同じ予約番号がすでにあるときは、発行済みのものを読む
    if (!r.ok && (r.status === 409 || r.status === 422)) {
      const g = await this.rl("GET", `/bookings/${encodeURIComponent(b.id)}`);
      const ga = g.ok && g.data && g.data.data && g.data.data.attributes;
      if (ga && ga.status !== "deactivated" && ga.universal_access_key_url) r = g;
    }
    const a = r.ok && r.data && r.data.data && r.data.data.attributes;
    if (!a || !a.universal_access_key_url) throw new Error(`RemoteLOCK ${r.status} ${JSON.stringify(r.data || "").slice(0, 200)}`);
    this.sql.exec("UPDATE bookings SET key_url=?, key_ref=?, key_at=?, key_off_at=NULL, key_attempts=0, key_error=NULL WHERE id=?", String(a.universal_access_key_url), String(r.data.data.id || b.id), Date.now(), b.id);
  }
  // 鍵の発行と取り消しをまとめて行う。失敗が残っていれば true（あとでやり直す）
  async syncKeys() {
    if (!this.lockApi()) return false;
    const MAX = 8;
    let failed = false;
    // 発行: 確定し、名簿の入力（事前チェックイン）が完了していて、まだ終わっていない予約
    for (const b of this.sql.exec("SELECT * FROM bookings WHERE status='confirmed' AND roster_done_at IS NOT NULL AND key_url IS NULL AND key_attempts < ? AND date >= ? ORDER BY date LIMIT 10", MAX, addDays(todayJst(), -31)).toArray()) {
      if (this.lockWindow(b).endMs < Date.now()) continue;
      try {
        await this.issueKey(b);
      } catch (err) {
        failed = true;
        const attempts = (b.key_attempts || 0) + 1;
        console.error("key issue failed", b.id, attempts, err);
        this.sql.exec("UPDATE bookings SET key_attempts=?, key_error=? WHERE id=?", attempts, String(err && err.message ? err.message : err).slice(0, 300), b.id);
        if (attempts === 3 || attempts === MAX) await this.notify(`【要対応】${this.kindJa(b)}予約 ${b.id}（${b.date}・${b.name} 様）の玄関の鍵を発行できていません${attempts === MAX ? "（自動のやり直しを止めました）" : "（自動でやり直しています）"}。RemoteLOCK の管理画面と、管理ページの「鍵」の表示をご確認ください。`);
      }
    }
    // 取り消し: 確定でなくなった予約の鍵を無効にする
    for (const b of this.sql.exec("SELECT * FROM bookings WHERE key_ref IS NOT NULL AND key_off_at IS NULL AND status != 'confirmed' AND key_attempts < ? LIMIT 10", MAX).toArray()) {
      try {
        const r = await this.rl("PUT", `/bookings/${encodeURIComponent(b.key_ref)}/deactivate`);
        if (!r.ok && r.status !== 404) throw new Error(`RemoteLOCK ${r.status} ${JSON.stringify(r.data || "").slice(0, 200)}`);
        this.sql.exec("UPDATE bookings SET key_off_at=?, key_attempts=0, key_error=NULL WHERE id=?", Date.now(), b.id);
      } catch (err) {
        failed = true;
        const attempts = (b.key_attempts || 0) + 1;
        console.error("key revoke failed", b.id, attempts, err);
        this.sql.exec("UPDATE bookings SET key_attempts=?, key_error=? WHERE id=?", attempts, String(err && err.message ? err.message : err).slice(0, 300), b.id);
        if (attempts === 3 || attempts === MAX) await this.notify(`【要対応】取り消した${this.kindJa(b)}予約 ${b.id}（${b.date}・${b.name} 様）の玄関の鍵を無効にできていません。RemoteLOCK の管理画面で、この予約の鍵を無効にしてください。`);
      }
    }
    return failed;
  }
  // 管理ページ用: アカウントに登録されている錠の一覧（玄関の錠のIDを選ぶため）
  async lockDevices() {
    const r = await this.rl("GET", "/devices?per_page=50");
    if (!r.ok || !r.data || !Array.isArray(r.data.data)) throw new Error(`RemoteLOCK ${r.status}`);
    return r.data.data.map((d) => ({ id: d.id, type: d.type, name: (d.attributes || {}).name || "", model: (d.attributes || {}).model_number || "", location: (d.attributes || {}).location_name || "" }));
  }
  lockStatus() {
    return { mode: this.lockApi() ? "api" : "ical", creds: this.lockCreds(), deviceId: this.cfg.RL_DEVICE_ID };
  }

  // ------------------------------------------------------------ 銀行振込（バーチャル口座）
  // 振込先が発行された予約・注文を「入金待ち」にする: 振込先と期限を記録し、仮押さえを振込期限まで延ばし、案内メールを送る
  async markTransfer(table, row, pay) {
    const c = this.cfg, d = pay.va || {};
    const info = { branchCode: d.va_branch_code || "", branchName: d.va_branch_name || "", accountNumber: d.va_account_number || "", accountName: d.va_account_name || "", term: pay.term, accessId: d.access_id || "" };
    this.sql.exec(`UPDATE ${table === "orders" ? "orders" : "bookings"} SET pay_type='Virtualaccount', pay_info=?, expires_at=? WHERE id=? AND status='pending'`, JSON.stringify(info), pay.term, row.id);
    const what = table === "orders" ? `グッズの注文 ${row.id}（${row.name} 様・${yen(row.amount)}円）` : `${this.kindJa(row)}予約 ${row.id}（${row.date}・${row.name} 様・${yen(row.amount)}円）`;
    await this.notify(`【振込待ち】${what}は、銀行振込の入金待ちです（期限 ${this.termText(pay.term)}）。入金を確認すると自動で確定します。期限までに入金がなければ自動でキャンセルになります。`);
    await this.kick(); // 振込先の案内メールを送る。以後、VA_WATCH_MIN 分おきに入金を確かめる
  }
  transferInfo(row) {
    try { return row && row.pay_info ? JSON.parse(row.pay_info) : null; } catch (_) { return null; }
  }
  // 振込期限の表示（日本時間）
  termText(ms) {
    const p = jstParts(ms);
    const ymd = `${p.getUTCFullYear()}-${pad(p.getUTCMonth() + 1)}-${pad(p.getUTCDate())}`;
    return `${this.dateJa(ymd)} ${pad(p.getUTCHours())}:${pad(p.getUTCMinutes())}`;
  }
  // 入金待ちの振込先を取り消す（fincode 側の決済をキャンセルし、以後の振込を受け付けないようにする）
  async cancelTransfer(row) {
    const info = this.transferInfo(row);
    if (!info || !info.accessId) return false;
    try {
      const r = await this.fincode("PUT", `/v1/payments/${encodeURIComponent(row.id)}/cancel`, { pay_type: "Virtualaccount", access_id: info.accessId });
      if (!r.ok) console.error("transfer cancel failed", row.id, r.status, JSON.stringify(r.data));
      return r.ok;
    } catch (err) { console.error("transfer cancel error", row.id, err); return false; }
  }
  // 画面・メールに出す振込先
  transferView(row) {
    const info = this.transferInfo(row);
    if (!info) return null;
    return { bankName: this.cfg.VA_BANK_NAME, branchCode: info.branchCode, branchName: info.branchName, accountNumber: info.accountNumber, accountName: info.accountName, amount: row.amount, deadline: this.termText(info.term) };
  }
  transferLines(row) {
    const v = this.transferView(row);
    return [
      "■ お振込先",
      ...(v.bankName ? [`銀行名：${v.bankName}`] : []),
      `支店名：${v.branchName}${v.branchCode ? `（支店コード ${v.branchCode}）` : ""}`,
      `口座番号：${v.accountNumber}`,
      `口座名義：${v.accountName}`,
      `お振込金額：${yen(v.amount)}円`,
      `お振込期限：${v.deadline} まで`, "",
      "※ このお申込み専用の振込先です。振込先の詳細は、お申込み時の決済画面と、決済サービス「fincode byGMO」からのご案内メールでもご確認いただけます。",
      "※ お振込金額は、上記と同じ金額でお願いします。金額が異なると、入金を確認できない場合があります。",
      "※ 振込手数料は、お客様のご負担となります。",
    ];
  }
  // 入金待ち（と、期限切れから日の浅いもの）の件数
  transferCount() {
    const since = Date.now() - this.cfg.VA_LATE_DAYS * 86400000;
    const w = "pay_type='Virtualaccount' AND pay_info IS NOT NULL AND (status='pending' OR (status IN ('expired','canceled') AND expires_at > ?))";
    return this.sql.exec(`SELECT (SELECT COUNT(*) FROM bookings WHERE ${w}) + (SELECT COUNT(*) FROM orders WHERE ${w}) AS n`, since, since).one().n;
  }
  // 入金待ちの予約・注文を確かめ直す（VA_WATCH_MIN 分に1回まで）。期限切れのあとに届いた入金も見つける
  async vaWatch(force = false) {
    if (!this.env.FINCODE_SECRET_KEY) return;
    const every = this.cfg.VA_WATCH_MIN * 60000, last = Number(this.metaGet("va_checked_at") || 0);
    if (!force && Date.now() - last < every - 30000) {
      if (this.transferCount() > 0) await this.kick(last + every);
      return;
    }
    if (this.transferCount() === 0) return;
    this.metaSet("va_checked_at", Date.now());
    const since = Date.now() - this.cfg.VA_LATE_DAYS * 86400000;
    const w = "pay_type='Virtualaccount' AND pay_info IS NOT NULL AND (status='pending' OR (status IN ('expired','canceled') AND expires_at > ?)) ORDER BY created_at DESC LIMIT 50";
    for (const b of this.sql.exec(`SELECT * FROM bookings WHERE ${w}`, since).toArray()) await this.reconcile(b);
    for (const o of this.sql.exec(`SELECT * FROM orders WHERE ${w}`, since).toArray()) await this.reconcileOrder(o);
    if (this.transferCount() > 0) await this.kick(Date.now() + every);
  }
  // 取り消した（管理ページでキャンセルした）入金待ちに、あとから入金があった場合に知らせる。自動では確定しない
  async canceledTransferCheck(table, row, payTypes) {
    if (!(row.pay_type === "Virtualaccount" && row.pay_info)) return row.status;
    const pay = await this.paymentState(row, payTypes);
    if (!pay.late && pay.state !== "paid") return row.status;
    const t = table === "orders" ? "orders" : "bookings";
    this.sql.exec(`UPDATE ${t} SET status='paid_late' WHERE id=? AND status='canceled'`, row.id);
    await this.notify(`【要対応】取り消し済みの${t === "orders" ? `グッズの注文 ${row.id}（${row.name} 様）` : `${this.kindJa(row)}予約 ${row.id}（${row.date}・${row.name} 様）`}に、銀行振込の入金がありました。fincode の管理画面で入金を確認し、返金などの対応をお願いします。`);
    return "paid_late";
  }
  // 入金待ち・期限切れに共通の処理。戻り値が null でなければ、それを reconcile の結果として返す
  async transferStep(table, row, pay, info, free) {
    const t = table === "orders" ? "orders" : "bookings";
    const what = t === "orders" ? `グッズの注文 ${row.id}（${row.name} 様）` : `${this.kindJa(row)}予約 ${row.id}（${row.date}・${row.name} 様）`;
    if (pay.mismatch && !this.metaGet(`va_mismatch_${row.id}`)) {
      this.metaSet(`va_mismatch_${row.id}`, Date.now());
      await this.notify(`【要確認】${what}に銀行振込の入金がありましたが、金額が申込み（${yen(row.amount)}円）と一致しません。fincode の管理画面でご確認ください。`);
    }
    if (pay.state === "awaiting") {
      if (row.status === "pending") {
        info.awaiting = true;
        if (!row.pay_info) await this.markTransfer(t, row, pay);
        return "pending";
      }
      if (row.status === "expired" || row.status === "released") {
        // 仮押さえが外れたあとに振込先が発行された場合: まだ空いていれば入金待ちに戻す。埋まっていれば振込先を取り消す
        let revived = false;
        try {
          if (free()) { this.sql.exec(`UPDATE ${t} SET status='pending' WHERE id=?`, row.id); revived = true; }
        } catch (_) { /* 同じ日付の予約が入っている */ }
        if (revived) {
          info.awaiting = true;
          await this.markTransfer(t, { ...row, status: "pending" }, pay);
          return "pending";
        }
        const canceled = await this.cancelTransfer({ ...row, pay_info: JSON.stringify({ accessId: (pay.va || {}).access_id || "" }) });
        this.sql.exec(`UPDATE ${t} SET status='failed' WHERE id=?`, row.id);
        await this.notify(`【要対応】${what}は、仮押さえが外れたあとに銀行振込の振込先が発行されましたが、日付が埋まっているため受け付けられません。${canceled ? "振込先は取り消しました。" : "fincode の管理画面で、この決済を取り消してください。"}お客様へのご連絡をお願いします。`);
        return "failed";
      }
    }
    // 期限切れ・取り消しのあとに入金があった（売上にはなっていない）→ 返金などの対応が必要
    if (pay.late && row.status === "expired") {
      this.sql.exec(`UPDATE ${t} SET status='paid_late' WHERE id=? AND status='expired'`, row.id);
      await this.notify(`【要対応】${what}は、振込期限を過ぎてから入金がありました。お申込みは期限切れでキャンセル済みです。fincode の管理画面で入金を確認し、返金またはご予約の取り直しをお願いします。`);
      return "paid_late";
    }
    // 振込期限までに入金がなかった（または fincode 側で期限切れ・取り消しになった）
    if (pay.state === "unpaid" && row.status === "pending" && row.pay_info && (pay.gone || (row.expires_at && row.expires_at < Date.now()))) {
      this.sql.exec(`UPDATE ${t} SET status='expired' WHERE id=? AND status='pending'`, row.id);
      await this.notify(`【振込期限切れ】${what}は、期限までに入金がなかったため自動でキャンセルしました。${t === "orders" ? "" : "日付は空きに戻っています。"}`);
      await this.kick(); // 期限切れのお知らせメールを送る
      return "expired";
    }
    return null;
  }

  // 仮押さえ中・解放済みの予約について、決済が済んでいないかを確認して状態を進める
  // info.processing: 支払いは承認済みで、確定の反映を待っている
  async reconcile(b, info = {}) {
    const now = Date.now();
    info.processing = false;
    info.awaiting = false;
    if (b.status === "canceled") return this.canceledTransferCheck("bookings", b, this.cfg.PAY_TYPES);
    if (b.status === "confirmed" || b.status === "canceled" || b.status === "paid_conflict" || b.status === "paid_late" || b.status === "failed") return b.status;
    const pay = await this.paymentState(b);
    if (pay.processing) { info.processing = true; await this.markRecheck(); }
    const step = await this.transferStep("bookings", b, pay, info, () => this.ownFree(b.kind, b.date, b.nights, b.id));
    if (step) return step;
    if (pay.state === "paid" && pay.over) await this.notify(`【要確認】${this.kindJa(b)}予約 ${b.id}（${b.date}・${b.name} 様）に、銀行振込の入金が重複して届いています。fincode の管理画面で確認し、重複分の返金をお願いします。`);
    if (pay.state === "paid") {
      if (b.status === "pending") {
        this.sql.exec("UPDATE bookings SET status='confirmed', confirmed_at=?, pay_type=? WHERE id=? AND status='pending'", now, pay.payType, b.id);
      } else {
        // 解放後に支払いが完了した場合: 日付がまだ空いていれば確定、埋まっていれば要対応として記録
        try {
          if (!this.ownFree(b.kind, b.date, b.nights, b.id)) throw new Error("taken");
          this.sql.exec("UPDATE bookings SET status='confirmed', confirmed_at=?, pay_type=? WHERE id=?", now, pay.payType, b.id);
        } catch (_) {
          this.sql.exec("UPDATE bookings SET status='paid_conflict', confirmed_at=?, pay_type=? WHERE id=?", now, pay.payType, b.id);
          await this.notify(`【要対応】${this.kindJa(b)}予約 ${b.id}（${b.date}・${b.name} 様）は決済済みですが、日付が埋まっています。fincodeで返金をお願いします。`);
          return "paid_conflict";
        }
      }
      const fresh = this.get(b.id);
      await this.notify(`【${this.kindJa(fresh)}予約が確定しました】${this.whenText(fresh)}\n${fresh.name} 様／${fresh.guests}名／${this.petsLabel(fresh)}／${yen(fresh.amount)}円\nTEL ${fresh.phone}／${fresh.email}\n${fresh.address || ""}\n予約番号 ${fresh.id}${fresh.note ? `\n備考: ${fresh.note}` : ""}`);
      await this.kick(); // 予約完了メールを送る（アラームで実行。失敗したら自動で再送）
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
    const orders = this.sql.exec(
      "SELECT * FROM orders WHERE (status='pending' AND expires_at < ?) OR (status IN ('expired','released') AND created_at > ?) ORDER BY created_at DESC LIMIT 20",
      now, now - 12 * 3600000,
    ).toArray();
    for (const o of orders) await this.reconcileOrder(o);
  }

  get(id) {
    const rows = this.sql.exec("SELECT * FROM bookings WHERE id=?", id).toArray();
    return rows[0] || null;
  }

  // ---- 日帰りと宿泊の重なり
  // 日帰り D は、D-1・D・D+1 の日帰り、および D を含む宿泊（チェックイン日〜チェックアウト日）と重なる。
  // 宿泊 [C, C+n) は、C〜C+n の日帰り、および泊が重なる宿泊と重なる。
  ownFree(kind, date, nights, excludeId = "") {
    if (kind === "stay") {
      const out = addDays(date, nights);
      return this.sql.exec(
        `SELECT COUNT(*) AS n FROM bookings WHERE status IN ${ACTIVE} AND id != ? AND (
           (kind != 'stay' AND date >= ? AND date <= ?) OR
           (kind = 'stay' AND date < ? AND date(date, '+' || nights || ' days') > ?))`,
        excludeId, date, out, out, date,
      ).one().n === 0;
    }
    return this.sql.exec(
      `SELECT COUNT(*) AS n FROM bookings WHERE status IN ${ACTIVE} AND id != ? AND (
         (kind != 'stay' AND date IN (?,?,?)) OR
         (kind = 'stay' AND date <= ? AND date(date, '+' || nights || ' days') >= ?))`,
      excludeId, addDays(date, -1), date, addDays(date, 1), date, date,
    ).one().n === 0;
  }
  // 受付中・確定済みの予約を、日帰りの日付と宿泊の期間に分けて返す
  ownOccupancy() {
    const days = new Set(), stays = [];
    for (const r of this.sql.exec(`SELECT date,kind,nights FROM bookings WHERE status IN ${ACTIVE} AND date >= ?`, addDays(todayJst(), -10)).toArray()) {
      if (r.kind === "stay") stays.push({ start: r.date, end: addDays(r.date, r.nights) });
      else days.add(r.date);
    }
    return { days, stays };
  }
  kindJa(b) { return b.kind === "stay" ? "宿泊" : "日帰り"; }
  whenText(b) {
    const c = this.cfg;
    if (b.kind === "stay") return `${b.date} 〜 ${addDays(b.date, b.nights)}（${b.nights}泊${b.early_hours ? `・${c.STAY_CHECKIN_HOUR - b.early_hours}:00チェックイン` : ""}）`;
    return `${b.date}（${c.START_HOUR - b.early_hours}:00〜${c.END_HOUR}:00）`;
  }

  async notify(text) {
    if (!this.env.NOTIFY_WEBHOOK_URL) return;
    try {
      await fetch(this.env.NOTIFY_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, content: text }) });
    } catch (err) { console.error("notify failed", err); }
  }

  // ------------------------------------------------------------ 自動メール
  mailReady() {
    return Boolean(this.env.MAIL_WEBHOOK_URL && this.env.MAIL_WEBHOOK_SECRET);
  }

  // 送信用スクリプト（Google Apps Script）に渡して、info@ から送ってもらう
  async sendMail({ to, subject, text, replyTo, bcc }) {
    const c = this.cfg;
    const res = await fetch(this.env.MAIL_WEBHOOK_URL, {
      method: "POST",
      redirect: "follow",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: this.env.MAIL_WEBHOOK_SECRET, to, bcc: (bcc === undefined ? c.NOTIFY_EMAIL : bcc) || undefined, subject, text, name: "KOMA HOUSE", replyTo: replyTo || c.CONTACT_EMAIL }),
    });
    const raw = await res.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (_) { /* JSON 以外（エラーページなど） */ }
    if (!res.ok || !data || data.ok !== true) throw new Error(`mail relay ${res.status}: ${(data && data.error) || raw.replace(/\s+/g, " ").slice(0, 160)}`);
  }

  // 事務あての連絡メール（控えのBCCは付けない）
  async staffMail(subject, text) {
    await this.sendMail({ to: this.cfg.STAFF_EMAIL, subject, text, bcc: "" });
  }

  petsLabel(b) {
    const s = b.pets_small || 0, l = b.pets_large || 0;
    if (!s && !l) return "ペットなし";
    return `犬${s + l}頭（${[s ? `10kg未満 ${s}頭` : "", l ? `10kg以上 ${l}頭` : ""].filter(Boolean).join("、")}）`;
  }
  rosterUrl(b) { return `${this.cfg.SITE_ORIGIN}/${b.kind === "stay" ? "stay" : "dayuse"}/guests/?b=${b.id}&k=${b.token}`; }
  dateJa(ymd) { return `${+ymd.slice(0, 4)}年${+ymd.slice(5, 7)}月${+ymd.slice(8, 10)}日（${"日月火水木金土"[dowOf(ymd)]}）`; }
  summaryLines(b) {
    const c = this.cfg;
    if (b.kind === "stay") return [
      `予約番号：${b.id}`,
      `チェックイン：${this.dateJa(b.date)} ${c.STAY_CHECKIN_HOUR - (b.early_hours || 0)}:00〜${b.early_hours ? "（アーリーチェックイン）" : ""}`,
      `チェックアウト：${this.dateJa(addDays(b.date, b.nights))} ${c.STAY_CHECKOUT_HOUR}:00まで`,
      `ご宿泊：${b.nights}泊`,
      `ご宿泊人数：${b.guests}名`,
      `ペット：${this.petsLabel(b).replace("ペットなし", "なし")}`,
    ];
    return [
      `予約番号：${b.id}`,
      `ご利用日：${this.dateJa(b.date)}`,
      `チェックイン：${c.START_HOUR - b.early_hours}:00${b.early_hours ? "（アーリーチェックイン）" : ""}`,
      `チェックアウト：${c.END_HOUR}:00`,
      `ご利用人数：${b.guests}名`,
      `ペット：${this.petsLabel(b).replace("ペットなし", "なし")}`,
    ];
  }
  signature() {
    const c = this.cfg;
    return ["――――――――――――", "KOMA HOUSE（呼間）", "千葉県木更津市文京2丁目6番6号", c.CONTACT_EMAIL, `公式LINE：${c.CONTACT_LINE}`, "https://koma-house.com/"];
  }
  static get ROSTER_NOTICE() { return "当施設は旅館業に基づき営業しているため日帰り利用の場合でも利用者全員の情報入力をお願いしており、チェックインまでに完了するようお願いします。"; }
  static get ROSTER_NOTICE_STAY() { return "当施設は旅館業に基づき営業しているため、ご宿泊者全員の情報入力（氏名・住所・電話番号）をお願いしており、チェックインまでに完了するようお願いします。"; }
  rosterNotice(b) { return b.kind === "stay" ? BookingStore.ROSTER_NOTICE_STAY : BookingStore.ROSTER_NOTICE; }
  static get STAY_CANCEL_LINES() {
    return ["チェックイン日の14日前まで：宿泊料金の20%", "13日前〜7日前：50%", "6日前〜前日：75%", "当日・ご連絡なしの不泊：100%"];
  }

  // 銀行振込: 振込先のご案内（予約）
  transferMail(b) {
    const c = this.cfg;
    const lines = [
      `${b.name} 様`, "",
      "このたびは、KOMA HOUSE にお申込みいただき、ありがとうございます。",
      "お支払い方法に銀行振込をお選びいただきましたので、振込先をご案内します。",
      "ご入金を確認できた時点で、ご予約の確定となります（現時点では、ご予約は確定していません）。", "",
      ...this.transferLines(b), "",
      "■ ご入金の確認とご予約の確定",
      "ご入金を確認でき次第、ご予約確定のメールをお送りします。",
      "期限までにご入金を確認できない場合、お申込みは自動的にキャンセルとなり、日程の確保は解除されます。", "",
      "■ お申込み内容",
      ...this.summaryLines(b),
      `お支払い金額：${yen(b.amount)}円（税込）`, "",
      `お申込みの取り消しやご不明な点は、このメールへの返信、または公式LINE（${c.CONTACT_LINE}）でご連絡ください。`, "",
      ...this.signature(),
    ];
    return { to: b.email, subject: "【KOMA HOUSE】お振込みのご案内（ご予約はまだ確定していません）", text: lines.join("\n") };
  }
  // 銀行振込: 期限切れのお知らせ（予約）
  transferExpiredMail(b) {
    const c = this.cfg, v = this.transferView(b);
    const lines = [
      `${b.name} 様`, "",
      "KOMA HOUSE にお申込みいただき、ありがとうございました。",
      `お振込期限（${v.deadline}）までにご入金を確認できなかったため、下記のお申込みはキャンセルとなりました。日程の確保も解除されています。`, "",
      "■ キャンセルとなったお申込み",
      ...this.summaryLines(b), "",
      "あらためてご利用をご希望の場合は、お手数ですが、サイトからもう一度お申込みください。",
      `${c.SITE_ORIGIN}/${b.kind === "stay" ? "stay" : "dayuse"}/`, "",
      "すでにお振込みいただいている場合は、行き違いの可能性があります。お手数ですが、このメールへの返信でお知らせください。", "",
      ...this.signature(),
    ];
    return { to: b.email, subject: "【KOMA HOUSE】お振込期限を過ぎたため、お申込みをキャンセルしました", text: lines.join("\n") };
  }
  // 銀行振込: 振込先のご案内（グッズ）
  orderTransferMail(o) {
    const c = this.cfg;
    const lines = [
      `${o.name} 様`, "",
      "このたびは、KOMA HOUSE のオリジナルグッズをお申込みいただき、ありがとうございます。",
      "お支払い方法に銀行振込をお選びいただきましたので、振込先をご案内します。",
      "ご入金を確認できた時点で、ご注文の確定となります（現時点では、ご注文は確定していません）。", "",
      ...this.transferLines(o), "",
      "■ ご入金の確認とご注文の確定",
      "ご入金を確認でき次第、ご注文確定のメールをお送りし、発送の準備に入ります。",
      "期限までにご入金を確認できない場合、お申込みは自動的にキャンセルとなります。", "",
      "■ お申込み内容",
      `注文番号：${o.id}`,
      `商品：${GOODS_ITEM.name}（${GOODS_ITEM.variant}）`,
      `数量：${o.qty}着`,
      `お支払い金額：${yen(o.amount)}円（税込・送料${o.shipping ? `${yen(o.shipping)}円を含む` : "無料"}）`, "",
      `ご不明な点は、このメールへの返信、または ${c.GOODS_EMAIL} までご連絡ください。`, "",
      "――――――――――――",
      "KOMA HOUSE（運営：IDSM合同会社）",
      "千葉県木更津市文京2丁目6番6号",
      c.GOODS_EMAIL,
      "https://koma-house.com/goods/",
    ];
    return { to: o.email, subject: "【KOMA HOUSE】お振込みのご案内（ご注文はまだ確定していません）", text: lines.join("\n"), replyTo: c.GOODS_EMAIL, bcc: c.GOODS_EMAIL };
  }
  // 銀行振込: 期限切れのお知らせ（グッズ）
  orderTransferExpiredMail(o) {
    const c = this.cfg, v = this.transferView(o);
    const lines = [
      `${o.name} 様`, "",
      "KOMA HOUSE のオリジナルグッズをお申込みいただき、ありがとうございました。",
      `お振込期限（${v.deadline}）までにご入金を確認できなかったため、下記のお申込みはキャンセルとなりました。`, "",
      "■ キャンセルとなったお申込み",
      `注文番号：${o.id}`,
      `商品：${GOODS_ITEM.name}（${GOODS_ITEM.variant}） ${o.qty}着`, "",
      "あらためてご購入をご希望の場合は、お手数ですが、サイトからもう一度お申込みください。",
      "https://koma-house.com/goods/", "",
      "すでにお振込みいただいている場合は、行き違いの可能性があります。お手数ですが、このメールへの返信でお知らせください。", "",
      "――――――――――――",
      "KOMA HOUSE（運営：IDSM合同会社）",
      "千葉県木更津市文京2丁目6番6号",
      c.GOODS_EMAIL,
      "https://koma-house.com/goods/",
    ];
    return { to: o.email, subject: "【KOMA HOUSE】お振込期限を過ぎたため、お申込みをキャンセルしました", text: lines.join("\n"), replyTo: c.GOODS_EMAIL, bcc: c.GOODS_EMAIL };
  }

  // 宿泊の予約完了メール
  stayConfirmMail(b) {
    const c = this.cfg, o = "https://koma-house.com";
    const hasPets = (b.pets_small || 0) + (b.pets_large || 0) > 0;
    const lines = [
      `${b.name} 様`, "",
      "このたびは、KOMA HOUSE をご予約いただき、ありがとうございます。",
      "お支払いの完了を確認し、下記の内容でご予約が確定しました。", "",
      "■ ご予約内容",
      ...this.summaryLines(b),
      `お支払い金額：${yen(b.amount)}円（税込・お支払い済み）`, "",
      "■ ご宿泊者全員の情報入力のお願い",
      BookingStore.ROSTER_NOTICE_STAY,
      "下記のフォームからご入力ください。",
      this.rosterUrl(b), "",
    ];
    if (hasPets) lines.push(...this.petConfirmLines(b));
    lines.push(
      "■ 規約・ご案内",
      `利用規約：${o}/terms-policies/#team`,
      `宿泊約款：${o}/terms-policies/#accommodation`,
      `ペット同伴規約：${o}/terms-policies/#pet`,
      `キャンセル規定・特定商取引法に基づく表記：${o}/stay/#policy`,
      `施設利用案内：${o}/legal/guide/`, "",
      "■ 入室方法について",
      "玄関の暗証番号は、ご宿泊者全員の情報入力（事前チェックイン）が完了した時点でお送りします。入力が完了するまで、暗証番号は発行されません。",
      "入室方法は、チェックイン日の前日にもメールでご案内します。", "",
      "■ キャンセルについて",
      "ご予約の確定後は、下記のキャンセル料を申し受けます。",
      ...BookingStore.STAY_CANCEL_LINES,
      `キャンセルやご変更は、このメールへの返信、または公式LINE（${c.CONTACT_LINE}）でご連絡ください。`, "",
      ...this.signature(),
    );
    return { to: b.email, subject: `【KOMA HOUSE】ご宿泊のご予約が確定しました（${+b.date.slice(5, 7)}月${+b.date.slice(8, 10)}日から${b.nights}泊）`, text: lines.join("\n") };
  }

  // 宿泊の前日メール（施設利用案内の再送・入室方法）
  stayRemindMail(b) {
    const c = this.cfg, o = "https://koma-house.com";
    const today = todayJst();
    const md = `${+b.date.slice(5, 7)}月${+b.date.slice(8, 10)}日`;
    const dayWord = b.date <= today ? "本日" : b.date === addDays(today, 1) ? "明日" : "";
    const lines = [
      `${b.name} 様`, "",
      dayWord ? `${dayWord}は、KOMA HOUSE のチェックイン日です。ご来館をお待ちしております。` : `${md}からのKOMA HOUSE のご宿泊について、ご案内いたします。ご来館をお待ちしております。`, "",
      "■ ご予約内容",
      ...this.summaryLines(b), "",
      ...this.precheckRemindLines(b, dayWord),
      ...this.petRemindLines(b, dayWord),
      "■ 入室方法",
      "玄関ドアのスマートロックに暗証番号を入力して解錠し、ご入室ください。",
      ...this.pinLines(b),
      "■ 施設利用案内",
      `${o}/legal/guide/`,
      "館内設備の使い方（サウナ・水風呂・BBQなど）を掲載しています。ご来館の前にご一読ください。", "",
      "■ 住所・駐車場",
      "千葉県木更津市文京2丁目6番6号",
      "お車は建物裏のスペースにお停めください。路上駐車はご遠慮ください。", "",
    ];
    if (b.roster_done_at) lines.push("■ ご宿泊者情報", "ご入力ありがとうございました。内容の変更は、下記のフォームから行えます。", this.rosterUrl(b), "");
    lines.push(
      "■ チェックアウト",
      `${this.dateJa(addDays(b.date, b.nights))} ${c.STAY_CHECKOUT_HOUR}:00までにご退出ください。お帰りの際は、戸締まりと消灯のご確認をお願いします。`, "",
      `ご不明な点は、このメールへの返信、または公式LINE（${c.CONTACT_LINE}）でご連絡ください。`, "",
      ...this.signature(),
    );
    return { to: b.email, subject: `【KOMA HOUSE】${dayWord ? `${dayWord}からの` : ""}ご宿泊のご案内（${md}チェックイン）`, text: lines.join("\n") };
  }

  // 予約完了メール
  confirmMail(b) {
    if (b.kind === "stay") return this.stayConfirmMail(b);
    const c = this.cfg, o = "https://koma-house.com";
    const hasPets = (b.pets_small || 0) + (b.pets_large || 0) > 0;
    const lines = [
      `${b.name} 様`, "",
      "このたびは、KOMA HOUSE 日帰りプランをご予約いただき、ありがとうございます。",
      "お支払いの完了を確認し、下記の内容でご予約が確定しました。", "",
      "■ ご予約内容",
      ...this.summaryLines(b),
      `お支払い金額：${yen(b.amount)}円（税込・お支払い済み）`, "",
      "■ ご利用者全員の情報入力のお願い",
      BookingStore.ROSTER_NOTICE,
      "下記のフォームから、ご利用者全員の氏名・住所・電話番号をご入力ください。",
      this.rosterUrl(b), "",
    ];
    if (hasPets) lines.push(...this.petConfirmLines(b));
    lines.push(
      "■ 規約・ご案内",
      `利用規約：${o}/terms-policies/#team`,
      `ペット同伴規約：${o}/terms-policies/#pet`,
      `キャンセル規定・特定商取引法に基づく表記：${o}/dayuse/#policy`,
      `施設利用案内：${o}/legal/guide/`,
      "※ 施設利用案内には、ご宿泊のお客様向けの内容も含まれます。日帰りプランのご利用時間は上記のとおりで、寝具はご利用いただけません。", "",
      "■ 入室方法について",
      "玄関の暗証番号は、ご利用者全員の情報入力（事前チェックイン）が完了した時点でお送りします。入力が完了するまで、暗証番号は発行されません。",
      "入室方法は、ご利用日の前日にもメールでご案内します。", "",
      "■ キャンセルについて",
      `ご利用日の${c.REFUND_DAYS}日前まで：全額返金／${c.REFUND_DAYS - 1}日前以降：返金はありません`,
      `キャンセルやご変更は、このメールへの返信、または公式LINE（${c.CONTACT_LINE}）でご連絡ください。`, "",
      ...this.signature(),
    );
    return { to: b.email, subject: `【KOMA HOUSE】日帰りプランのご予約が確定しました（${+b.date.slice(5, 7)}月${+b.date.slice(8, 10)}日）`, text: lines.join("\n") };
  }

  // 前日メール（施設利用案内の再送・入室方法）
  remindMail(b) {
    if (b.kind === "stay") return this.stayRemindMail(b);
    const c = this.cfg, o = "https://koma-house.com";
    const today = todayJst();
    const md = `${+b.date.slice(5, 7)}月${+b.date.slice(8, 10)}日`;
    const dayWord = b.date <= today ? "本日" : b.date === addDays(today, 1) ? "明日" : ""; // 管理ページから早めに送ったときは日付で書く
    const lines = [
      `${b.name} 様`, "",
      dayWord ? `${dayWord}は、KOMA HOUSE 日帰りプランのご利用日です。ご来館をお待ちしております。` : `${md}のKOMA HOUSE 日帰りプランのご利用について、ご案内いたします。ご来館をお待ちしております。`, "",
      "■ ご予約内容",
      ...this.summaryLines(b), "",
      ...this.precheckRemindLines(b, dayWord),
      ...this.petRemindLines(b, dayWord),
      "■ 入室方法",
      "玄関ドアのスマートロックに暗証番号を入力して解錠し、ご入室ください。",
      ...this.pinLines(b),
      "■ 施設利用案内",
      `${o}/legal/guide/`,
      "館内設備の使い方（サウナ・水風呂・BBQなど）を掲載しています。ご来館の前にご一読ください。",
      "※ ご宿泊のお客様向けの内容も含まれます。日帰りプランのご利用時間は上記のとおりで、寝具はご利用いただけません。", "",
      "■ 住所・駐車場",
      "千葉県木更津市文京2丁目6番6号",
      "お車は建物裏のスペースにお停めください。路上駐車はご遠慮ください。", "",
    ];
    if (b.roster_done_at) lines.push("■ ご利用者情報", "ご入力ありがとうございました。内容の変更は、下記のフォームから行えます。", this.rosterUrl(b), "");
    lines.push(
      "■ ご退出",
      `${c.END_HOUR}:00までにご退出ください。お帰りの際は、戸締まりと消灯のご確認をお願いします。`, "",
      `ご不明な点は、このメールへの返信、または公式LINE（${c.CONTACT_LINE}）でご連絡ください。`, "",
      ...this.signature(),
    );
    return { to: b.email, subject: `【KOMA HOUSE】${dayWord ? `${dayWord}の` : ""}ご利用のご案内（${md}）`, text: lines.join("\n") };
  }

  remindAt(ymd) { return toUtcMs(addDays(ymd, -1)) - JST + this.cfg.REMIND_HOUR * 3600000; }

  // ------------------------------------------------------------ ペット同伴の手続き（メールの文面と予定）
  petCount(b) { return (b.pets_small || 0) + (b.pets_large || 0); }
  checkoutDate(b) { return b.kind === "stay" ? addDays(b.date, b.nights) : b.date; }
  petPurgeDate(b) { return addDays(this.checkoutDate(b), this.cfg.PET_PURGE_DAYS); } // この日になったら写真を消す
  precheckRemindAt(ymd, days) { return toUtcMs(addDays(ymd, -days)) - JST + this.cfg.REMIND_HOUR * 3600000; }
  precheckAlertAt(b) { return Math.max(this.remindAt(b.date), (b.confirmed_at || 0) + this.cfg.PET_ALERT_GRACE_HOURS * 3600000); }
  // 事前チェックインで、まだ済んでいないもの（"roster"＝名簿、"pets"＝ペットの手続き）
  precheckMissing(b) {
    const out = [];
    if (!b.roster_done_at) out.push("roster");
    if (this.petCount(b) && !b.pet_done_at) out.push("pets");
    return out;
  }
  whoNoun(b) { return b.kind === "stay" ? "ご宿泊者" : "ご利用者"; }
  dayNoun(b) { return b.kind === "stay" ? "チェックイン日" : "ご利用日"; }

  // 予約完了メールに入れる案内
  petConfirmLines(b) {
    return [
      `■ ペット同伴のお手続き（${this.dayNoun(b)}の前日まで）`,
      "上記のフォームから、同伴するペットの情報と、狂犬病予防注射済証の写真（1頭ずつ）をご提出ください。",
      "フォームの送信をもって、ペット同伴規約への同意書のご提出に代えます。紙の同意書に記入して、その写真を提出することもできます。", "",
    ];
  }
  // 前日メールに入れる案内（未提出なら目立つ位置に、提出済みならお礼だけ）
  petRemindLines(b, dayWord) {
    if (!this.petCount(b)) return [];
    if (b.pet_done_at) return ["■ ペット同伴のお手続き", "ご提出ありがとうございました。", ""];
    const by = dayWord === "明日" ? "本日中に" : dayWord === "本日" ? "ご来館までに" : `${this.dayNoun(b)}の前日までに`;
    return [
      "■【重要】ペット同伴のお手続きがお済みでありません",
      `同伴するペットの情報と、狂犬病予防注射済証の写真（1頭ずつ）を、下記のフォームから${by}ご提出ください。`,
      "ご提出を確認できない場合、ペットの同伴をお断りすることがあります（ペット同伴規約 第2条）。",
      this.rosterUrl(b), "",
    ];
  }
  // 暗証番号の案内（メールの「入室方法」に入れる）。名簿の入力が完了するまでは、暗証番号を出さない
  pinLines(b) {
    const c = this.cfg;
    if (!b.roster_done_at) return [
      `暗証番号は、${this.whoNoun(b)}全員の情報入力（事前チェックイン）が完了した時点でお送りします。`, "",
    ];
    const valid = b.kind === "stay" ? "※ 暗証番号は、チェックインからチェックアウトまで有効です。解錠後、30分ほどで自動的に施錠されます。" : "※ 暗証番号はご利用日のみ有効です。解錠後、30分ほどで自動的に施錠されます。";
    if (this.lockApi()) return b.key_url ? [
      "玄関の暗証番号は、下記のページでご確認いただけます。",
      b.key_url,
      `ページを開けない場合は、${c.CONTACT_EMAIL} または公式LINE（${c.CONTACT_LINE}）までご連絡ください。`,
      valid, "",
    ] : [
      "玄関の暗証番号は、準備ができ次第、メールでお送りします。",
      `${this.dayNoun(b)}の前日になっても届かない場合は、${c.CONTACT_EMAIL} または公式LINE（${c.CONTACT_LINE}）までご連絡ください。`, "",
    ];
    return [
      "暗証番号は、スマートロック（RemoteLOCK）から別のメールでお送りしています。",
      `届いていない場合は、迷惑メールフォルダをご確認のうえ、${c.CONTACT_EMAIL} または公式LINE（${c.CONTACT_LINE}）までご連絡ください。`,
      b.kind === "stay" ? "※ 暗証番号は、チェックインからチェックアウトまで有効です。解錠後、30分ほどで自動的に施錠されます。" : "※ 暗証番号はご利用日のみ有効です。解錠後、30分ほどで自動的に施錠されます。", "",
    ];
  }
  // 前日メールの冒頭に入れる注意（名簿の入力が済んでいないとき）
  precheckRemindLines(b, dayWord) {
    if (b.roster_done_at) return [];
    const by = dayWord === "明日" ? "本日中に" : "ご来館までに";
    return [
      "■【重要】事前チェックインがお済みでないため、暗証番号をお送りできていません",
      `${this.whoNoun(b)}全員の情報入力（氏名・住所・電話番号）が完了すると、玄関の暗証番号をお送りします。下記のフォームから、${by}必ずご入力ください。`,
      "当施設は旅館業に基づき営業しているため、全員の情報入力をお願いしています。",
      this.rosterUrl(b), "",
    ];
  }
  // 事前チェックインのリマインド（利用日の5日前・2日前）
  precheckRemindMail(b) {
    const c = this.cfg;
    const md = `${+b.date.slice(5, 7)}月${+b.date.slice(8, 10)}日`;
    const stay = b.kind === "stay", missing = this.precheckMissing(b);
    const lines = [
      `${b.name} 様`, "",
      `${md}${stay ? "からのご宿泊" : "のご利用"}にあたり、事前チェックインがまだお済みでないため、ご案内いたします。`, "",
      "■ お済みでないお手続き",
    ];
    if (missing.includes("roster")) lines.push(`・${this.whoNoun(b)}全員の情報入力（氏名・住所・電話番号）`);
    if (missing.includes("pets")) lines.push("・ペット同伴のお手続き（ペットの情報・狂犬病予防注射済証の写真）");
    lines.push("", "下記のフォームからお手続きください。", this.rosterUrl(b), "");
    if (missing.includes("roster")) lines.push(
      `※ 玄関の暗証番号は、${this.whoNoun(b)}全員の情報入力が完了した時点でお送りします。入力が完了するまで、暗証番号は発行されません。`,
      "※ 当施設は旅館業に基づき営業しているため、全員の情報入力をお願いしています。",
    );
    if (missing.includes("pets")) lines.push(
      `※ ペット同伴のお手続きは、${this.dayNoun(b)}の前日までにお願いします。ご提出を確認できない場合、ペットの同伴をお断りすることがあります（ペット同伴規約 第2条）。`,
    );
    lines.push(
      "",
      "■ ご予約内容",
      ...this.summaryLines(b), "",
      `ご不明な点は、このメールへの返信、または公式LINE（${c.CONTACT_LINE}）でご連絡ください。`, "",
      ...this.signature(),
    );
    return { to: b.email, subject: `【KOMA HOUSE】事前チェックインのお願い（${md}${stay ? "チェックイン" : "ご利用"}）`, text: lines.join("\n") };
  }
  // 事前チェックイン完了メール（名簿の入力が完了したときに送る）
  checkinMail(b) {
    const c = this.cfg, o = "https://koma-house.com";
    const md = `${+b.date.slice(5, 7)}月${+b.date.slice(8, 10)}日`;
    const stay = b.kind === "stay";
    const lines = [
      `${b.name} 様`, "",
      `${this.whoNoun(b)}全員の情報をご入力いただき、ありがとうございます。事前チェックインが完了しました。`, "",
      "■ 玄関の暗証番号",
      ...(this.lockApi() && b.key_url ? [
        "下記のページを開くと、玄関の暗証番号をご確認いただけます。",
        b.key_url,
        `ページを開けない場合は、${c.CONTACT_EMAIL} または公式LINE（${c.CONTACT_LINE}）までご連絡ください。`,
      ] : [
        "暗証番号は、スマートロック（RemoteLOCK）から別のメールでお送りします。届くまでに、しばらく時間がかかる場合があります。",
        `${this.dayNoun(b)}の前日になっても届かない場合は、迷惑メールフォルダをご確認のうえ、${c.CONTACT_EMAIL} または公式LINE（${c.CONTACT_LINE}）までご連絡ください。`,
      ]),
      stay ? "※ 暗証番号は、チェックインからチェックアウトまで有効です。" : "※ 暗証番号はご利用日のみ有効です。", "",
      "■ ご予約内容",
      ...this.summaryLines(b), "",
    ];
    if (this.petCount(b) && !b.pet_done_at) lines.push(
      "■ ペット同伴のお手続きがお済みでありません",
      `同伴するペットの情報と、狂犬病予防注射済証の写真（1頭ずつ）を、${this.dayNoun(b)}の前日までに、下記のフォームからご提出ください。`,
      this.rosterUrl(b), "",
    );
    lines.push(
      "■ 施設利用案内",
      `${o}/legal/guide/`,
      "館内設備の使い方（サウナ・水風呂・BBQなど）を掲載しています。ご来館の前にご一読ください。", "",
      `入室方法と住所・駐車場は、${this.dayNoun(b)}の前日にあらためてメールでご案内します。`,
      "ご入力いただいた内容の変更は、下記のフォームから行えます。",
      this.rosterUrl(b), "",
      `ご不明な点は、このメールへの返信、または公式LINE（${c.CONTACT_LINE}）でご連絡ください。`, "",
      ...this.signature(),
    );
    return { to: b.email, subject: `【KOMA HOUSE】事前チェックインが完了しました（${md}${stay ? "チェックイン" : "ご利用"}）`, text: lines.join("\n") };
  }
  // 事務あて：前日になっても事前チェックインが済んでいない
  precheckAlertMail(b) {
    const missing = this.precheckMissing(b);
    const what = [missing.includes("roster") ? `${this.whoNoun(b).replace("ご", "")}名簿の入力` : "", missing.includes("pets") ? "ペット同伴の手続き（ペットの情報・狂犬病予防注射済証の写真）" : ""].filter(Boolean).join("と、");
    const lines = [
      `下記のご予約は、${this.dayNoun(b)}の前日になっても、${what}が済んでいません。`,
      missing.includes("roster") ? "名簿の入力が完了するまで、玄関の暗証番号はお客様に送られません。お客様へのご連絡をお願いします。" : "入室のご案内と暗証番号は通常どおり送信しています。お客様へのご連絡をお願いします。", "",
      ...this.summaryLines(b),
      `お名前：${b.name} 様`, `電話番号：${b.phone || ""}`, `メール：${b.email || ""}`, "",
      `お客様の入力フォーム：${this.rosterUrl(b)}`,
      `管理ページ：${this.cfg.SITE_ORIGIN}/reservation/admin/`,
    ];
    const label = missing.includes("roster") ? (missing.includes("pets") ? "名簿・ペット書類が未提出です" : "名簿が未入力です（暗証番号は未送信）") : "ペット書類が未提出です";
    return { subject: `【要確認】${label}（${b.date} ${b.name} 様）`, text: lines.join("\n") };
  }
  // 事務あて：提出された
  petSubmittedMail(b) {
    const pets = this.petsOf(b.id), files = this.petFilesOf(b.id);
    const has = (idx, kind) => files.some((f) => f.idx === idx && f.kind === kind);
    const n = this.petCount(b);
    const lines = [
      "ペット同伴の手続きが提出されました。内容と写真をご確認ください。", "",
      ...this.summaryLines(b),
      `お名前：${b.name} 様`, "",
      `提出方法：${b.pet_mode === "paper" ? "紙の同意書の写真" : "フォーム入力"}`,
    ];
    for (let i = 1; i <= n; i++) {
      const p = pets.find((x) => x.idx === i);
      lines.push(`${i}頭目：${p ? `${p.name}／${p.breed}／${p.sex}／${p.age}／${p.weight}kg` : "（同意書の写真をご確認ください）"}　狂犬病予防注射済証：${has(i, "rabies") ? "あり" : "なし"}　混合ワクチンの証明：${has(i, "mixed") ? "あり" : "なし"}`);
    }
    const heavy = pets.filter((p) => p.weight >= 10).length;
    if (heavy > (b.pets_large || 0)) lines.push("", `※ 体重10kg以上が${heavy}頭です（ご予約時の申告は${b.pets_large || 0}頭）。料金の差額のご案内が必要か、ご確認ください。`);
    lines.push("", `写真の確認：${this.cfg.SITE_ORIGIN}/reservation/admin/ （「ペット」の欄の「書類を見る」）`, `写真は ${this.petPurgeDate(b)} に自動で削除されます。`);
    return { subject: `【ペット書類の提出】${b.date} ${b.name} 様（予約番号 ${b.id}）`, text: lines.join("\n") };
  }
  // 保存の期限を過ぎた写真を消す
  purgePetFiles(today = todayJst()) {
    let n = 0;
    for (const r of this.sql.exec("SELECT DISTINCT booking_id FROM pet_files").toArray()) {
      const b = this.get(r.booking_id);
      if (!b || today >= this.petPurgeDate(b)) { this.sql.exec("DELETE FROM pet_files WHERE booking_id=?", r.booking_id); n++; }
    }
    return n;
  }
  // 事前チェックインが済んでおらず、リマインド・事務への連絡がまだ残っている予約
  precheckPendingRows(today) {
    return this.sql.exec("SELECT * FROM bookings WHERE status='confirmed' AND email IS NOT NULL AND email != '' AND date >= ? AND (roster_done_at IS NULL OR ((pets_small + pets_large) > 0 AND pet_done_at IS NULL)) AND (precheck_r1_at IS NULL OR precheck_r2_at IS NULL OR precheck_alert_at IS NULL) ORDER BY date LIMIT 30", today).toArray();
  }

  // 指定の時刻にメール処理を起こす（すでにもっと早い予定があればそのまま）
  async kick(atMs = Date.now() + 1000) {
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > atMs) await this.ctx.storage.setAlarm(atMs);
  }

  async alarm() {
    try { await this.processMail(); } catch (err) { console.error("mail alarm failed", err && err.stack ? err.stack : err); await this.ctx.storage.setAlarm(Date.now() + this.cfg.MAIL_RETRY_MIN * 60000); }
    try { await this.recheckPending(); } catch (err) { console.error("recheck failed", err && err.stack ? err.stack : err); }
    try { await this.vaWatch(); } catch (err) { console.error("transfer watch failed", err && err.stack ? err.stack : err); }
    try { await this.holdWatch(); } catch (err) { console.error("hold watch failed", err && err.stack ? err.stack : err); }
  }
  // 銀行振込を選べるとき: 決済画面で振込先を発行したままページに戻らなかった人も「入金待ち」にできるよう、
  // 仮押さえの期限が来たら（誰もサイトを開いていなくても）決済の状態を確かめる
  transferEnabled() { return this.cfg.PAY_TYPES.includes("Virtualaccount") || this.cfg.GOODS_PAY_TYPES.includes("Virtualaccount"); }
  async holdWatch() {
    if (!this.transferEnabled() || !this.env.FINCODE_SECRET_KEY) return;
    const q = "SELECT MIN(expires_at) AS t FROM (SELECT expires_at FROM bookings WHERE status='pending' AND pay_info IS NULL AND session_id IS NOT NULL UNION ALL SELECT expires_at FROM orders WHERE status='pending' AND pay_info IS NULL AND session_id IS NOT NULL)";
    if (this.sql.exec(q).one().t && this.sql.exec(q).one().t < Date.now()) await this.sweep(true);
    const t = this.sql.exec(q).one().t;
    if (t) await this.kick(Math.max(t, Date.now()) + 60000);
  }

  // 未送信の予約完了メール・前日メールを送る。失敗した分は MAIL_RETRY_MIN 分後にやり直す（8回まで）。
  async processMail() {
    const MAX_ATTEMPTS = 8;
    const now = Date.now(), today = todayJst(now);
    const pending = "status='confirmed' AND email IS NOT NULL AND email != '' AND date >= ? AND mail_attempts < ?";
    let failed = false;
    if (this.mailReady()) {
      const rows = this.sql.exec(`SELECT * FROM bookings WHERE ${pending} AND (confirm_mail_at IS NULL OR remind_mail_at IS NULL) ORDER BY date LIMIT 20`, today, MAX_ATTEMPTS).toArray();
      for (const row of rows) {
        try {
          if (!row.confirm_mail_at) {
            await this.sendMail(this.confirmMail(row));
            this.sql.exec("UPDATE bookings SET confirm_mail_at=?, mail_attempts=0, mail_error=NULL WHERE id=?", Date.now(), row.id);
          }
          if (!row.remind_mail_at && now >= this.remindAt(row.date)) {
            await this.sendMail(this.remindMail(this.get(row.id)));
            this.sql.exec("UPDATE bookings SET remind_mail_at=?, mail_attempts=0, mail_error=NULL WHERE id=?", Date.now(), row.id);
          }
        } catch (err) {
          failed = true;
          const attempts = (row.mail_attempts || 0) + 1;
          console.error("mail failed", row.id, attempts, err);
          this.sql.exec("UPDATE bookings SET mail_attempts=?, mail_error=? WHERE id=?", attempts, String(err && err.message ? err.message : err).slice(0, 300), row.id);
          if (attempts >= MAX_ATTEMPTS) await this.notify(`【要対応】${this.kindJa(row)}予約 ${row.id}（${row.date}・${row.name} 様）への自動メールを送れませんでした。管理ページから再送してください。`);
        }
      }
    }
    // 玄関の鍵（RemoteLOCK API）: 名簿の入力が完了した予約の鍵を発行し、取り消した予約の鍵を無効にする
    try {
      if (await this.syncKeys()) failed = true;
    } catch (err) { failed = true; console.error("key sync failed", err && err.stack ? err.stack : err); }
    // 事前チェックイン完了メール（名簿の入力が完了した予約に、1回だけ）。API 連携のときは、鍵を発行できてから送る（メールに鍵のページのURLを入れるため）
    if (this.mailReady()) {
      for (const row of this.sql.exec(`SELECT * FROM bookings WHERE status='confirmed' AND email IS NOT NULL AND email != '' AND date >= ? AND mail_attempts < ? AND confirm_mail_at IS NOT NULL AND roster_done_at IS NOT NULL AND checkin_mail_at IS NULL ${this.lockApi() ? "AND key_url IS NOT NULL" : ""} ORDER BY date LIMIT 20`, today, MAX_ATTEMPTS).toArray()) {
        try {
          await this.sendMail(this.checkinMail(row));
          this.sql.exec("UPDATE bookings SET checkin_mail_at=?, mail_attempts=0, mail_error=NULL WHERE id=?", Date.now(), row.id);
        } catch (err) {
          failed = true;
          const attempts = (row.mail_attempts || 0) + 1;
          console.error("checkin mail failed", row.id, attempts, err);
          this.sql.exec("UPDATE bookings SET mail_attempts=?, mail_error=? WHERE id=?", attempts, String(err && err.message ? err.message : err).slice(0, 300), row.id);
        }
      }
    }
    // 事前チェックインが済んでいない予約：5日前と2日前にリマインドし、前日になっても済んでいなければ事務に知らせる
    if (this.mailReady()) {
      const c = this.cfg;
      for (const row of this.precheckPendingRows(today)) {
        try {
          for (const [col, days, nextAt] of [
            ["precheck_r1_at", c.PRECHECK_REMIND_DAYS_1, this.precheckRemindAt(row.date, c.PRECHECK_REMIND_DAYS_2)],
            ["precheck_r2_at", c.PRECHECK_REMIND_DAYS_2, this.remindAt(row.date)],
          ]) {
            if (row[col]) continue;
            const at = this.precheckRemindAt(row.date, days);
            if (now < at) continue;
            // 時刻の間際や過ぎてから確定した予約、次の案内（次のリマインド・前日メール）の時刻をもう過ぎている場合は、この回は送らない
            if ((row.confirmed_at || 0) > at - c.PRECHECK_REMIND_GAP_HOURS * 3600000 || now >= nextAt) {
              this.sql.exec(`UPDATE bookings SET ${col}=-1 WHERE id=?`, row.id);
            } else {
              await this.sendMail(this.precheckRemindMail(row));
              this.sql.exec(`UPDATE bookings SET ${col}=? WHERE id=?`, Date.now(), row.id);
            }
          }
          if (!row.precheck_alert_at && now >= this.precheckAlertAt(row)) {
            const m = this.precheckAlertMail(row);
            await this.staffMail(m.subject, m.text);
            this.sql.exec("UPDATE bookings SET precheck_alert_at=? WHERE id=?", Date.now(), row.id);
            await this.notify(`【要確認】${this.kindJa(row)}予約 ${row.id}（${row.date}・${row.name} 様）の事前チェックインが済んでいません。`);
          }
        } catch (err) {
          failed = true;
          console.error("precheck mail failed", row.id, err);
        }
      }
    }
    // 銀行振込: 振込先の案内メール（入金待ちになったとき）と、期限切れのお知らせメール
    if (this.mailReady()) {
      const jobs = [
        ["bookings", "status='pending' AND transfer_mail_at IS NULL", "transfer_mail_at", (r) => this.transferMail(r)],
        ["bookings", "status='expired' AND transfer_mail_at IS NOT NULL AND expired_mail_at IS NULL", "expired_mail_at", (r) => this.transferExpiredMail(r)],
        ["orders", "status='pending' AND transfer_mail_at IS NULL", "transfer_mail_at", (r) => this.orderTransferMail(r)],
        ["orders", "status='expired' AND transfer_mail_at IS NOT NULL AND expired_mail_at IS NULL", "expired_mail_at", (r) => this.orderTransferExpiredMail(r)],
      ];
      for (const [table, where, col, build] of jobs) {
        for (const row of this.sql.exec(`SELECT * FROM ${table} WHERE pay_type='Virtualaccount' AND pay_info IS NOT NULL AND email IS NOT NULL AND email != '' AND mail_attempts < ? AND ${where} ORDER BY created_at LIMIT 20`, MAX_ATTEMPTS).toArray()) {
          try {
            await this.sendMail(build(row));
            this.sql.exec(`UPDATE ${table} SET ${col}=?, mail_attempts=0, mail_error=NULL WHERE id=?`, Date.now(), row.id);
          } catch (err) {
            failed = true;
            const attempts = (row.mail_attempts || 0) + 1;
            console.error("transfer mail failed", row.id, attempts, err);
            this.sql.exec(`UPDATE ${table} SET mail_attempts=?, mail_error=? WHERE id=?`, attempts, String(err && err.message ? err.message : err).slice(0, 300), row.id);
            if (attempts >= MAX_ATTEMPTS) await this.notify(`【要対応】${table === "orders" ? "グッズの注文" : "予約"} ${row.id}（${row.name} 様）への銀行振込のご案内メールを送れませんでした。お客様へ直接ご連絡ください。`);
          }
        }
      }
    }
    // 証明書の写真は、チェックアウトの PET_PURGE_DAYS 日後に削除する
    try { this.purgePetFiles(today); } catch (err) { console.error("pet purge failed", err); }
    // グッズの注文完了メール
    if (this.mailReady()) {
      for (const o of this.sql.exec("SELECT * FROM orders WHERE status='confirmed' AND mail_at IS NULL AND mail_attempts < ? ORDER BY confirmed_at LIMIT 20", MAX_ATTEMPTS).toArray()) {
        try {
          await this.sendMail(this.orderMail(o));
          this.sql.exec("UPDATE orders SET mail_at=?, mail_attempts=0, mail_error=NULL WHERE id=?", Date.now(), o.id);
        } catch (err) {
          failed = true;
          const attempts = (o.mail_attempts || 0) + 1;
          console.error("order mail failed", o.id, attempts, err);
          this.sql.exec("UPDATE orders SET mail_attempts=?, mail_error=? WHERE id=?", attempts, String(err && err.message ? err.message : err).slice(0, 300), o.id);
          if (attempts >= MAX_ATTEMPTS) await this.notify(`【要対応】グッズの注文 ${o.id}（${o.name} 様）への注文完了メールを送れませんでした。管理ページから再送してください。`);
        }
      }
    }
    // 次に起きる時刻: 失敗があればやり直しの時刻、なければ次の前日メールの時刻
    let next = failed ? Date.now() + this.cfg.MAIL_RETRY_MIN * 60000 : null;
    if (this.mailReady()) {
      for (const r of this.sql.exec(`SELECT date FROM bookings WHERE ${pending} AND remind_mail_at IS NULL`, today, MAX_ATTEMPTS).toArray()) {
        const t = Math.max(this.remindAt(r.date), Date.now() + 60000);
        if (next === null || t < next) next = t;
      }
    }
    // 期限をすでに過ぎている分は、送信に失敗して残ったもの。やり直しの時刻（上の next）に任せる
    const sooner = (t) => {
      if (t <= Date.now() && failed) return;
      const at = Math.max(t, Date.now() + 60000);
      if (next === null || at < next) next = at;
    };
    if (this.mailReady()) {
      for (const r of this.precheckPendingRows(today)) {
        if (!r.precheck_r1_at) sooner(this.precheckRemindAt(r.date, this.cfg.PRECHECK_REMIND_DAYS_1));
        if (!r.precheck_r2_at) sooner(this.precheckRemindAt(r.date, this.cfg.PRECHECK_REMIND_DAYS_2));
        if (!r.precheck_alert_at) sooner(this.precheckAlertAt(r));
      }
    }
    // 写真の削除（期限の日の午前3時）
    for (const r of this.sql.exec("SELECT DISTINCT booking_id FROM pet_files").toArray()) {
      const b = this.get(r.booking_id);
      if (b) sooner(toUtcMs(this.petPurgeDate(b)) - JST + 3 * 3600000);
    }
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  // 送信待ちが残っているのに予定がないとき（設定を入れた直後など）に、処理を起こす
  async ensureMailScheduled() {
    // 近いうちに起きる予定があれば、そのときに処理される。遠い予定（写真の削除だけ）しかないときは、送信待ちがないか確かめ直す
    const cur = await this.ctx.storage.getAlarm();
    if (cur !== null && cur - Date.now() < 26 * 3600000) return;
    // 写真の削除は、メールの設定がなくても行う
    if (!this.mailReady()) { if (cur === null && this.sql.exec("SELECT COUNT(*) AS n FROM pet_files").one().n > 0) await this.kick(); return; }
    const n = this.sql.exec("SELECT COUNT(*) AS n FROM bookings WHERE status='confirmed' AND email IS NOT NULL AND email != '' AND date >= ? AND mail_attempts < 8 AND (confirm_mail_at IS NULL OR remind_mail_at IS NULL)", todayJst()).one().n;
    const m = this.sql.exec("SELECT COUNT(*) AS n FROM orders WHERE status='confirmed' AND mail_at IS NULL AND mail_attempts < 8").one().n;
    const p = this.precheckPendingRows(todayJst()).length + this.sql.exec("SELECT COUNT(*) AS n FROM pet_files").one().n
      + this.sql.exec("SELECT COUNT(*) AS n FROM bookings WHERE status='confirmed' AND email IS NOT NULL AND email != '' AND date >= ? AND mail_attempts < 8 AND confirm_mail_at IS NOT NULL AND roster_done_at IS NOT NULL AND checkin_mail_at IS NULL", todayJst()).one().n;
    if (n + m + p > 0) await this.kick();
  }

  // ------------------------------------------------------------ インスタベース（時間貸し）との連携
  // Google カレンダー「インスタベース連携」を間に置く。受け付けない時間をこのカレンダーに書き、インスタベースが書いた予約を読み取る。
  // 読み書きは、メール送信と同じ Google Apps Script（tools/mail-relay.gs）に頼む。
  instabaseOn() { return this.cfg.INSTABASE_SYNC && this.mailReady() && Boolean(this.env.AIRHOST_ICAL_URL); }
  instabaseRules() {
    const c = this.cfg;
    return { days: c.INSTABASE_DAYS, openDays: c.INSTABASE_OPEN_DAYS, readyMin: c.INSTABASE_READY_HOUR * 60, morningEndMin: c.INSTABASE_MORNING_END_HOUR * 60 };
  }
  instabaseRows() {
    if (!this.instabaseOn()) return [];
    return this.sql.exec("SELECT uid,start_ms,end_ms,title FROM instabase WHERE end_ms > ? ORDER BY start_ms", Date.now() - 10 * 86400000).toArray();
  }
  instabaseUses() { return this.instabaseRows().flatMap((r) => splitUses(r.start_ms, r.end_ms).map((u) => ({ ...u, uid: r.uid }))); }
  // 時間貸しの利用のために宿泊を止める夜
  instabaseNights(uses = this.instabaseUses()) {
    const r = this.instabaseRules(), set = new Set();
    for (const u of uses) {
      if (useStopsNight(u, r)) set.add(u.date);
      if (useStopsPrevNight(u, r)) set.add(addDays(u.date, -1));
    }
    return set;
  }

  syncInstabase() {
    if (!this.instabaseOn()) return Promise.resolve({ ok: false, error: "off" });
    if (!this.ibRunning) this.ibRunning = this.runInstabase().finally(() => { this.ibRunning = null; });
    return this.ibRunning;
  }
  async runInstabase() {
    const now = Date.now();
    try {
      let events = null;
      try { events = await this.airhostEvents({ maxAgeMs: 4 * 60000 }); } catch (err) { console.error("instabase: airhost failed", err); }
      let changed = await this.instabaseExchange(events);
      // 新しい予約・取り消しを読み取ったら、受け付けない時間を作り直してもう一度書く
      if (changed && events) changed = await this.instabaseExchange(events);
      if (!events) throw new Error("AirHost のカレンダーを取得できません");
      this.metaSet("ib_ok_at", Date.now()); this.metaSet("ib_error", "");
      await this.instabaseConflicts(events);
      return { ok: true };
    } catch (err) {
      const msg = String(err && err.message ? err.message : err).slice(0, 200);
      console.error("instabase sync failed", msg);
      this.metaSet("ib_error", msg);
      if (!this.metaGet("ib_ok_at")) this.metaSet("ib_ok_at", now); // 一度も成功していないときは、ここから数える
      const last = Number(this.metaGet("ib_ok_at")), told = Number(this.metaGet("ib_alert_at") || 0);
      if (now - last > this.cfg.INSTABASE_ALERT_HOURS * 3600000 && now - told > 24 * 3600000) {
        this.metaSet("ib_alert_at", now);
        const text = `インスタベース（時間貸し）との空き状況の連携が、${this.cfg.INSTABASE_ALERT_HOURS}時間以上止まっています。\n直るまで、インスタベースの予約リクエストを承認する前に、AirHost の予約と重なっていないかをご確認ください。\n\nエラー: ${msg}`;
        await this.notify(`【要確認】${text}`);
        try { await this.staffMail("【要確認】インスタベースとの連携が止まっています", text); } catch (e) { console.error("instabase alert failed", e); }
      }
      return { ok: false, error: msg };
    }
  }
  // カレンダーとのやり取り1回分。予約に変わりがあれば true を返す
  async instabaseExchange(events) {
    const c = this.cfg, today = todayJst(), ms = (d, min) => toUtcMs(d) - JST + min * 60000;
    let closed = null;
    if (events) {
      const own = this.ownOccupancy();
      const stays = [...events, ...own.stays], uses = this.instabaseUses();
      const early = new Set(this.sql.exec(`SELECT date FROM bookings WHERE kind='stay' AND early_hours > 0 AND status IN ${ACTIVE}`).toArray().map((x) => x.date));
      closed = instabaseClosed({
        today, uses, r: this.instabaseRules(),
        nightTaken: (d) => stays.some((e) => e.start <= d && d < e.end), earlyIn: (d) => early.has(d), dayUse: (d) => own.days.has(d),
      }).map((x) => [ms(x.date, x.from), ms(x.date, x.to)]);
    }
    const from = ms(today, 0), to = ms(addDays(today, c.INSTABASE_DAYS + 30), 0);
    const res = await fetch(this.env.MAIL_WEBHOOK_URL, {
      method: "POST", redirect: "follow", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(90000),
      body: JSON.stringify({ secret: this.env.MAIL_WEBHOOK_SECRET, action: "calendar", calendar: c.INSTABASE_CALENDAR, from, to, closed }),
    });
    const raw = await res.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (_) { /* JSON 以外（エラーページなど） */ }
    if (!res.ok || !data || data.ok !== true || !Array.isArray(data.events)) throw new Error(`calendar relay ${res.status}: ${(data && data.error) || raw.replace(/\s+/g, " ").slice(0, 120)}`);
    const seen = new Map();
    for (const e of data.events) {
      // 終日の予定（1日単位のプラン）は日付で届く
      const s = e.allDay ? ms(e.start, 0) : Number(e.start), t = e.allDay ? ms(e.end, 0) : Number(e.end);
      if (Number.isFinite(s) && Number.isFinite(t) && t > s) seen.set(`${String(e.id).slice(0, 200)}|${s}`, { s, t, title: String(e.title || "").slice(0, 120) });
    }
    let changed = false;
    this.ctx.storage.transactionSync(() => {
      for (const r of this.sql.exec("SELECT uid,start_ms,end_ms FROM instabase WHERE end_ms > ?", from).toArray()) {
        const e = seen.get(r.uid);
        if (!e || e.t !== r.end_ms) { this.sql.exec("DELETE FROM instabase WHERE uid=?", r.uid); changed = true; }
      }
      for (const [uid, e] of seen) {
        const had = this.sql.exec("SELECT uid FROM instabase WHERE uid=?", uid).toArray().length;
        if (!had) changed = true;
        this.sql.exec("INSERT INTO instabase (uid,start_ms,end_ms,title,seen_at) VALUES (?,?,?,?,?) ON CONFLICT(uid) DO UPDATE SET title=excluded.title", uid, e.s, e.t, e.title, Date.now());
      }
      this.sql.exec("DELETE FROM instabase WHERE end_ms < ?", Date.now() - 60 * 86400000);
    });
    return changed;
  }
  // 反映の時間差などで、宿泊・日帰りと重なってしまった予約を事務に知らせる（同じ組み合わせは1回だけ）
  async instabaseConflicts(events) {
    const today = todayJst(), r = this.instabaseRules();
    const stays = [
      ...events.map((e) => ({ ...e, info: airhostInfo(e) })).filter((e) => e.info.type === "reservation").map((e) => ({ start: e.start, end: e.end, label: `${e.info.channel === "不明" ? "AirHost" : e.info.channel}の宿泊 ${e.info.name}様（${e.start}〜${e.end}）`, key: e.info.code || e.start })),
      ...this.sql.exec("SELECT id,date,nights,name FROM bookings WHERE kind='stay' AND status='confirmed' AND date >= ?", addDays(today, -10)).toArray().map((b) => ({ start: b.date, end: addDays(b.date, b.nights), label: `自社サイトの宿泊 ${b.name}様（${b.date}〜${addDays(b.date, b.nights)}）`, key: b.id })),
    ];
    const days = this.sql.exec("SELECT id,date,name FROM bookings WHERE kind!='stay' AND status='confirmed' AND date >= ?", today).toArray();
    for (const u of this.instabaseUses()) {
      if (u.date < today) continue;
      const prev = addDays(u.date, -1), inNight = (s, d) => s.start <= d && d < s.end;
      const hits = [
        ...stays.filter((s) => (useStopsNight(u, r) && inNight(s, u.date)) || (useStopsPrevNight(u, r) && inNight(s, prev))),
        ...days.filter((b) => b.date === u.date).map((b) => ({ label: `自社サイトの日帰り・ブロック ${b.name}（${b.date}）`, key: b.id })),
      ];
      for (const h of hits) {
        const key = `ib_hit_${(await sha256Hex(`${u.uid}|${u.date}|${h.key}`)).slice(0, 24)}`;
        if (this.metaGet(key)) continue;
        const hm = (m) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
        const text = `インスタベースの予約と、ほかの予約が重なっています。どちらかの調整をお願いします。\n\nインスタベース: ${u.date} ${hm(u.from)}〜${hm(u.to)}\n重なっている予約: ${h.label}`;
        await this.staffMail(`【至急】予約が重なっています（${u.date}）`, text);
        this.metaSet(key, Date.now());
        await this.notify(`【至急】${text}`);
      }
    }
  }

  // ------------------------------------------------------------ 空き状況
  async computeDays({ forceAirhost = false } = {}) {
    const c = this.cfg;
    const today = todayJst();
    const events = await this.airhostEvents({ maxAgeMs: forceAirhost ? 0 : 5 * 60000 });
    // カレンダーは翌々月の末日まで見せる。予約できるのは WINDOW_DAYS 日先までで、その先は「受付前」。
    const last = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) + 2, 0)).toISOString().slice(0, 10);
    const span = Math.max(c.WINDOW_DAYS, Math.round((toUtcMs(last) - toUtcMs(today)) / 86400000));
    const own = this.ownOccupancy();
    const blocks = [...events, ...own.stays]; // 他サイトの宿泊と、このサイトで受けた宿泊
    for (const u of this.instabaseUses()) own.days.add(u.date); // インスタベースの時間貸しは、日帰りと同じく前後の日も空ける
    const days = [];
    for (let i = 0; i <= span; i++) {
      const date = addDays(today, i);
      let status = i > c.WINDOW_DAYS ? "upcoming" : "open";
      if (i < c.MIN_LEAD_DAYS) status = "closed";
      else if (own.days.has(date) || own.days.has(addDays(date, -1)) || own.days.has(addDays(date, 1))) status = "full";
      else if (blocks.some((ev) => stayBlocksDay(ev, date))) status = "full";
      const day = { date, dow: dowOf(date), holidayRate: isHolidayRate(date), price: priceFor(date, 0, c), status };
      if (status === "upcoming") day.opensOn = addDays(date, -c.WINDOW_DAYS); // この日から受付
      days.push(day);
    }
    return { today, days };
  }

  publicConfig() {
    const c = this.cfg;
    return {
      startHour: c.START_HOUR, endHour: c.END_HOUR, priceWeekday: c.PRICE_WEEKDAY, priceHoliday: c.PRICE_HOLIDAY,
      earlyPerHour: c.EARLY_PER_HOUR, earlyMaxHours: c.EARLY_MAX_HOURS, windowDays: c.WINDOW_DAYS,
      minLeadDays: c.MIN_LEAD_DAYS, refundDays: c.REFUND_DAYS, maxGuests: c.MAX_GUESTS, mode: c.FINCODE_ENV,
      payLabels: this.payLabels(c.PAY_TYPES), googlePay: this.googlePayConfig(c.PAY_TYPES), applePay: this.applePayConfig(c.PAY_TYPES),
      // 銀行振込を選べるとき: 振込期限の日数と、利用日の何日前までの申込みで選べるか
      transfer: c.PAY_TYPES.includes("Virtualaccount") ? { termDays: c.VA_TERM_DAYS, cutoffDays: c.VA_CUTOFF_DAYS } : null,
      // Google Pay を出せない理由の手がかり（fincode の応答の番号とエラーコードだけ。ショップIDが取れたら空になる）
      googlePayDiag: c.PAY_TYPES.includes("Googlepay") && !this.metaGet(`shop_id_${c.FINCODE_ENV}`) ? this.metaGet("shop_id_diag") || "" : undefined,
      petFee: c.PET_FEE, petFeeLarge: c.PET_FEE_LARGE, petMax: c.PET_MAX, petLargeMax: c.PET_LARGE_MAX,
      stay: {
        checkinHour: c.STAY_CHECKIN_HOUR, checkoutHour: c.STAY_CHECKOUT_HOUR, maxGuests: c.STAY_MAX_GUESTS, maxNights: c.STAY_MAX_NIGHTS,
        earlyMaxHours: c.STAY_EARLY_MAX_HOURS, earlyPerHour: c.EARLY_PER_HOUR,
        tiers: STAY_TIERS, peakRate: c.STAY_PEAK_RATE, peakRateLarge: c.STAY_PEAK_RATE_LARGE,
        earlyDays: c.STAY_EARLY_DAYS, earlyRate: c.STAY_EARLY_RATE, longOff: c.STAY_LONG_OFF, windowDays: c.STAY_WINDOW_DAYS,
        advanceMinGuests: c.STAY_ADVANCE_MIN_GUESTS, advanceDays: c.STAY_ADVANCE_DAYS, advanceOff: c.STAY_ADVANCE_OFF,
      },
    };
  }

  async handleAvailability(url) {
    const access = this.access("dayuse", url.searchParams.get("preview"));
    if (!this.ready()) return json({ ok: true, ready: false, access, config: this.publicConfig(), days: [] });
    await this.ensureShopId();
    await this.sweep();
    await this.ensureMailScheduled();
    try {
      const { today, days } = await this.computeDays();
      return json({ ok: true, ready: true, access, today, days, config: this.publicConfig() });
    } catch (err) {
      console.error("availability failed", err);
      return json({ ok: true, ready: false, access, reason: "calendar_unavailable", config: this.publicConfig(), days: [] });
    }
  }

  // ------------------------------------------------------------ 宿泊の空き状況
  // その日に泊まれるか（その日の夜が空いているか）を返す。個人情報は含まない。
  async computeNights({ forceAirhost = false } = {}) {
    const c = this.cfg;
    const today = todayJst();
    const events = await this.airhostEvents({ maxAgeMs: forceAirhost ? 0 : 5 * 60000 });
    const own = this.ownOccupancy();
    const blocks = [...events, ...own.stays];
    const ibUses = this.instabaseUses(), ibNights = this.instabaseNights(ibUses), ibDays = new Set(ibUses.map((u) => u.date));
    // 受付範囲の最終日が入っている月の末日まで見せる（その先は「受付前」）
    const edge = addDays(today, c.STAY_WINDOW_DAYS);
    const last = new Date(Date.UTC(+edge.slice(0, 4), +edge.slice(5, 7), 0)).toISOString().slice(0, 10);
    const span = Math.round((toUtcMs(last) - toUtcMs(today)) / 86400000);
    const nights = [];
    for (let i = 0; i <= span; i++) {
      const date = addDays(today, i);
      let status = "open";
      if (i < c.STAY_MIN_LEAD_DAYS) status = "closed";
      else if (i > c.STAY_WINDOW_DAYS) status = "upcoming";
      // 宿泊が入っている夜、または日帰り（当日・翌日）と重なる夜は満室
      else if (blocks.some((ev) => ev.start <= date && date < ev.end) || own.days.has(date) || own.days.has(addDays(date, 1)) || ibNights.has(date)) status = "full";
      const season = STAY_SEASONS.find((x) => x.from <= date && date <= x.to);
      // アーリーチェックインを選べるのは、前日に宿泊も日帰りも入っていない日だけ（清掃の時間を確保するため）
      const prev = addDays(date, -1);
      const earlyOk = !blocks.some((ev) => ev.start <= prev && prev < ev.end) && !own.days.has(prev) && !ibDays.has(prev) && !ibDays.has(date);
      nights.push({ date, dow: dowOf(date), holiday: HOLIDAYS.has(date), peak: isStayPeak(date), seasonRate: season ? season.rate : 0, status, earlyOk });
    }
    return { today, nights };
  }

  async handleStay(url) {
    const access = this.access("stay", url.searchParams.get("preview"));
    if (!this.env.AIRHOST_ICAL_URL) return json({ ok: true, ready: false, bookable: false, access, config: this.publicConfig(), nights: [] });
    await this.ensureShopId();
    await this.sweep();
    await this.ensureMailScheduled();
    try {
      const { today, nights } = await this.computeNights();
      return json({ ok: true, ready: true, bookable: this.ready(), access, today, nights, config: this.publicConfig() });
    } catch (err) {
      console.error("stay availability failed", err);
      return json({ ok: true, ready: false, bookable: false, access, reason: "calendar_unavailable", config: this.publicConfig(), nights: [] });
    }
  }

  // ------------------------------------------------------------ 予約（仮押さえ → 決済URL）
  async handleBook(request) {
    const c = this.cfg;
    if (!this.ready()) return json({ ok: false, error: "not_ready", message: "オンライン予約は現在準備中です。" }, 503);
    let body;
    try { body = await request.json(); } catch (_) { return json({ ok: false, error: "bad_request", message: "入力内容を確認してください。" }, 400); }

    const stay = body.kind === "stay";
    // 本番環境では、一般に受付中か、確認用URLの合言葉が合うときだけ受け付ける
    if (c.FINCODE_ENV === "live" && this.access(stay ? "stay" : "dayuse", body.preview) === "closed") {
      return json({ ok: false, error: "not_open", message: "オンライン予約は現在準備中です。" }, 503);
    }
    const date = body.date;
    const early = Number(body.earlyHours || 0);
    const earlyMax = stay ? c.STAY_EARLY_MAX_HOURS : c.EARLY_MAX_HOURS;
    const nights = stay ? Number(body.nights) : 0;
    const maxGuests = stay ? c.STAY_MAX_GUESTS : c.MAX_GUESTS;
    const guests = Number(body.guests);
    const name = String(body.name || "").trim();
    const email = String(body.email || "").trim();
    const phone = String(body.phone || "").replace(/[^\d+]/g, "");
    const note = String(body.note || "").trim().slice(0, 500);
    const address = String(body.address || "").replace(/\s+/g, " ").trim();
    const petsSmall = Number(body.petsSmall || 0);
    const petsLarge = Number(body.petsLarge || 0);
    const errors = {};
    if (!isYmd(date)) errors.date = stay ? "チェックイン日を選択してください。" : "ご利用日を選択してください。";
    if (stay && (!Number.isInteger(nights) || nights < 1 || nights > c.STAY_MAX_NIGHTS)) errors.date = `ご宿泊は1〜${c.STAY_MAX_NIGHTS}泊でお選びください。`;
    if (!Number.isInteger(early) || early < 0 || early > earlyMax) errors.earlyHours = "アーリーチェックインの時間を確認してください。";
    if (!Number.isInteger(guests) || guests < 1 || guests > maxGuests) errors.guests = `${stay ? "ご宿泊人数" : "ご利用人数"}は1〜${maxGuests}名で入力してください。`;
    if (name.length < 1 || name.length > 60) errors.name = "お名前を入力してください。";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) errors.email = "メールアドレスを確認してください。";
    if (!/^\+?\d{10,15}$/.test(phone)) errors.phone = "電話番号を確認してください。";
    if (address.length < 5 || address.length > 200) errors.address = "ご住所を入力してください。";
    if (!Number.isInteger(petsSmall) || !Number.isInteger(petsLarge) || petsSmall < 0 || petsLarge < 0 || petsSmall + petsLarge > c.PET_MAX || petsLarge > c.PET_LARGE_MAX) {
      errors.pets = `ペット（犬）は合計${c.PET_MAX}頭まで、うち体重10kg以上は${c.PET_LARGE_MAX}頭までです。`;
    } else if (petsSmall + petsLarge > 0 && body.agreePet !== true) {
      errors.pets = "ペット同伴規約への同意が必要です。";
    }
    if (body.agree !== true) errors.agree = "利用規約・キャンセル規定への同意が必要です。";
    if (Object.keys(errors).length) return json({ ok: false, error: "validation", errors, message: "入力内容を確認してください。" }, 400);
    // Google Pay で支払う場合（ページの Google Pay ボタンから。トークンと、画面に出ていた金額が届く）
    // Google Pay・Apple Pay で支払う場合（ページのボタンから。トークンと、画面に出ていた金額が届く）
    const wallet = WALLETS[body.pay] || null;
    const gpay = Boolean(wallet);
    if (gpay && (!(wallet === "Applepay" ? this.applePayConfig(c.PAY_TYPES) : this.googlePayConfig(c.PAY_TYPES)) || typeof body.gpToken !== "string" || body.gpToken.length < 10 || body.gpToken.length > 20000 || !Number.isInteger(Number(body.amount)))) {
      return json({ ok: false, error: "gpay_unavailable", message: `${PAY_LABELS[wallet]} でのお支払いを開始できませんでした。「お支払いへ進む」からお手続きください。` }, 400);
    }

    await this.sweep(true);

    // 同じメールアドレスの未決済の仮押さえは、新しい予約に置き換える（やり直しのため）
    for (const old of this.sql.exec("SELECT * FROM bookings WHERE status='pending' AND lower(email)=?", email.toLowerCase()).toArray()) {
      const st = await this.reconcile(old);
      if (st !== "pending") continue;
      const cur = this.get(old.id);
      if (cur.pay_info) {
        // 銀行振込の入金待ち: 今回の日程をふさいでいるとき（同じ日程でのやり直し）だけ、振込先を取り消して置き換える。別の日程の予約ならそのまま残す
        const k = stay ? "stay" : "dayuse";
        if (this.ownFree(k, date, nights) || !this.ownFree(k, date, nights, cur.id)) continue;
        await this.cancelTransfer(cur);
        this.sql.exec("UPDATE bookings SET status='expired', expired_mail_at=-1 WHERE id=? AND status='pending'", cur.id);
        await this.notify(`【振込待ちの取り消し】${this.kindJa(cur)}予約 ${cur.id}（${cur.date}・${cur.name} 様）は、同じお客様が同じ日程で申込みをやり直したため、振込先を取り消しました。`);
        continue;
      }
      this.sql.exec("UPDATE bookings SET status='released' WHERE id=? AND status='pending'", old.id);
    }
    // 同じ接続元からの仮押さえは同時に3件まで（いたずら対策）
    const ipHash = (await sha256Hex(`${request.headers.get("cf-connecting-ip") || "unknown"}|koma-dayuse`)).slice(0, 32);
    if (this.sql.exec("SELECT COUNT(*) AS n FROM bookings WHERE status='pending' AND pay_info IS NULL AND ip_hash=?", ipHash).one().n >= 3) {
      return json({ ok: false, error: "too_many", message: "お手続き中のご予約があります。しばらくしてからお試しください。" }, 429);
    }

    // 直前にインスタベースの予約を読み直す（時間がかかるときは、最後に読み取った内容で進める）
    if (this.instabaseOn()) await Promise.race([this.syncInstabase(), new Promise((r) => setTimeout(r, 8000))]);

    // 直前に AirHost の最新カレンダーで再確認
    let open = false, today, earlyOk = true;
    try {
      if (stay) {
        const r = await this.computeNights({ forceAirhost: true });
        today = r.today;
        open = true;
        earlyOk = Boolean((r.nights.find((x) => x.date === date) || {}).earlyOk);
        for (let i = 0; i < nights; i++) {
          const n = r.nights.find((x) => x.date === addDays(date, i));
          if (!n || n.status !== "open") open = false;
        }
      } else {
        const { days } = await this.computeDays({ forceAirhost: true });
        const day = days.find((d) => d.date === date);
        open = Boolean(day && day.status === "open");
      }
    } catch (err) {
      console.error("airhost check failed", err);
      return json({ ok: false, error: "calendar_unavailable", message: "空き状況を確認できませんでした。時間をおいてお試しください。" }, 503);
    }
    if (!open) return json({ ok: false, error: "unavailable", message: stay ? "申し訳ありません。この日程は予約を受け付けられません。別の日程をお選びください。" : "申し訳ありません。この日は予約を受け付けられません。別の日をお選びください。" }, 409);

    if (stay && early > 0 && !earlyOk) {
      return json({ ok: false, error: "validation", errors: { earlyHours: "前日にご利用があるため、この日程ではアーリーチェックインをお選びいただけません。" }, message: "入力内容を確認してください。" }, 400);
    }

    const now = Date.now();
    const id = `${stay ? "ST" : "DU"}${date.replace(/-/g, "")}${randomString(10)}`;
    const token = randomString(32, "0123456789abcdef");
    const amount = stay ? stayQuote(date, nights, guests, today, c, petsSmall, petsLarge, early).total : priceFor(date, early, c, petsSmall, petsLarge);
    // 宿泊は、画面に出ていた金額と違うとき（日付が変わって早期予約の割増が外れた等）は、決済に進めずに知らせる
    if ((stay || gpay) && body.amount !== undefined && Number(body.amount) !== amount) {
      return json({ ok: false, error: "price_changed", amount, message: `料金が更新されました（${yen(amount)}円）。内容をご確認のうえ、もう一度お進みください。` }, 409);
    }
    const expiresAt = now + c.HOLD_MINUTES * 60000;

    // 重なる予約がないときだけ登録する。ここから登録までの間に待ち（await）はないので、同時に届いた予約と入れ違いにならない。
    // 念のため、同じ日付の予約を2件入れられない制約（一意制約）にも守られている。
    if (this.ownFree(stay ? "stay" : "dayuse", date, nights)) {
      try {
        this.sql.exec(
          `INSERT INTO bookings (id,date,status,early_hours,guests,name,email,phone,note,amount,token,ip_hash,created_at,expires_at,address,pets_small,pets_large,kind,nights)
           VALUES (?,?,'pending',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          id, date, early, guests, name, email, phone, note, amount, token, ipHash, now, expiresAt + 5 * 60000, address, petsSmall, petsLarge, stay ? "stay" : "dayuse", nights,
        );
      } catch (_) { /* 一意制約に当たった場合は下で未登録として扱う */ }
    }
    if (!this.get(id)) return json({ ok: false, error: "unavailable", message: stay ? "申し訳ありません。たった今ほかの方の予約が入りました。別の日程をお選びください。" : "申し訳ありません。たった今ほかの方の予約が入りました。別の日をお選びください。" }, 409);

    const startHour = c.START_HOUR - early;
    const q = `b=${id}&k=${token}`;
    const field1 = stay ? `宿泊 ${date} から${nights}泊${early ? ` IN ${c.STAY_CHECKIN_HOUR - early}:00` : ""}` : `日帰り ${date} ${startHour}:00-${c.END_HOUR}:00`;
    const field2 = `${name} / ${guests}名${petsSmall + petsLarge ? ` / 犬${petsSmall + petsLarge}頭` : ""}`.slice(0, 100);
    if (gpay) {
      this.sql.exec("UPDATE bookings SET pay_type=? WHERE id=?", wallet, id);
      const r = await this.payWithGoogle({
        payType: wallet, id, amount, gpToken: body.gpToken, fields: { client_field_1: field1, client_field_2: field2, client_field_3: phone },
        returnUrl: `${c.SITE_ORIGIN}/dayuse/api/return?${q}`, failUrl: `${c.SITE_ORIGIN}/dayuse/api/cancel?${q}&f=1`,
      });
      if (!r.ok) {
        this.sql.exec("UPDATE bookings SET status='failed' WHERE id=? AND status='pending'", id);
        return json({ ok: false, error: "payment_failed", message: r.message }, 402);
      }
      return json({ ok: true, id, redirect: r.redirect, amount });
    }
    const build = (types, amazon) => this.payParams({
      success_url: `${c.SITE_ORIGIN}/dayuse/api/return?${q}`,
      cancel_url: `${c.SITE_ORIGIN}/dayuse/api/cancel?${q}`,
      expire: fincodeDateTime(expiresAt),
      shop_service_name: stay ? "KOMA HOUSE 宿泊予約" : "KOMA HOUSE 日帰り予約",
      receiver_mail: email,
      mail_customer_name: name,
      guide_mail_send_flag: "0",
      thanks_mail_send_flag: "1",
      transaction: {
        pay_type: types,
        amount: String(amount),
        order_id: id,
        client_field_1: field1,
        client_field_2: field2,
        client_field_3: phone,
      },
    }, types, `KOMA HOUSE ${stay ? "宿泊" : "日帰り"} ${date}`, amazon);

    const r = await this.openSession(build, this.bookTypes(date));
    if (!r.ok || !r.data || !r.data.link_url) {
      this.sql.exec("UPDATE bookings SET status='failed' WHERE id=?", id);
      return json({ ok: false, error: "payment_unavailable", message: "決済画面を開けませんでした。時間をおいてお試しください。" }, 502);
    }
    this.sql.exec("UPDATE bookings SET session_id=?, link_url=? WHERE id=?", r.data.id || null, r.data.link_url, id);
    if (this.transferEnabled()) await this.kick(expiresAt + 6 * 60000);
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
    const info = {};
    let st = await this.reconcile(b, info);
    // 確定の反映待ちのときは、少しだけ待って確かめ直す
    for (let i = 0; i < 3 && st === "pending" && info.processing; i++) {
      await new Promise((done) => setTimeout(done, this.cfg.RETURN_WAIT_MS));
      st = await this.reconcile(this.get(b.id), info);
    }
    const q = `b=${b.id}&k=${b.token}`;
    const base = b.kind === "stay" ? "/stay/" : "/dayuse/";
    if (st === "confirmed") return redirect(`${base}thanks/?${q}`);
    const pq = this.previewQuery(this.whatOf(b));
    // 銀行振込を選んだとき: 振込先の案内を出す（入金を確認するまで、予約は確定しない）
    if (st === "pending" && info.awaiting) return redirect(`${base}?pay=transfer&${q}${pq ? `&${pq}` : ""}`);
    return redirect(`${base}?pay=${st === "paid_conflict" ? "conflict" : info.processing ? "processing" : "pending"}&${q}${pq ? `&${pq}` : ""}`);
  }

  async handleCancel(url) {
    const b = this.findByToken(url);
    if (!b) return redirect("/dayuse/");
    const info = {};
    const st = await this.reconcile(b, info);
    const q = `b=${b.id}&k=${b.token}`;
    const base = b.kind === "stay" ? "/stay/" : "/dayuse/";
    if (st === "confirmed") return redirect(`${base}thanks/?${q}`);
    const pq = this.previewQuery(this.whatOf(b));
    // 支払いは承認済みで確定の反映を待っているときは、中止の扱いにしない（日付の仮押さえも外さない）
    if (st === "pending" && info.processing) return redirect(`${base}?pay=processing&${q}${pq ? `&${pq}` : ""}`);
    // 銀行振込の入金待ちのときも、中止の扱いにしない
    if (st === "pending" && info.awaiting) return redirect(`${base}?pay=transfer&${q}${pq ? `&${pq}` : ""}`);
    if (st === "pending") this.sql.exec("UPDATE bookings SET status='released' WHERE id=? AND status='pending'", b.id);
    // f=1: 3Dセキュア認証や決済に失敗して戻ってきたとき（Google Pay）
    return redirect(`${base}?pay=${url.searchParams.get("f") === "1" ? "failed" : "canceled"}${pq ? `&${pq}` : ""}`);
  }

  async handleBooking(url) {
    const b = this.findByToken(url);
    if (!b) return json({ ok: false, error: "not_found" }, 404);
    const info = {};
    const st = await this.reconcile(b, info);
    const c = this.cfg;
    return json({
      ok: true,
      booking: {
        id: b.id, status: st, processing: st === "pending" && info.processing, awaiting: st === "pending" && info.awaiting, transfer: st === "pending" && info.awaiting ? this.transferView(this.get(b.id)) : null, date: b.date, dow: dowOf(b.date), startHour: c.START_HOUR - b.early_hours, endHour: c.END_HOUR,
        kind: b.kind, nights: b.nights, ...this.whenLabels(b),
        earlyHours: b.early_hours, guests: b.guests, name: b.name, email: b.email, amount: b.amount,
        pets: this.petsLabel(b).replace("ペットなし", "なし"), rosterDone: Boolean(b.roster_done_at),
        petRequired: this.petCount(b) > 0, petDone: Boolean(b.pet_done_at),
        resumeUrl: st === "pending" && !info.awaiting && b.expires_at > Date.now() ? b.link_url : null,
      },
      config: this.publicConfig(),
    });
  }

  // 画面に出す「日付」と「時間」の文言（日帰り・宿泊で言い方が違う）
  whenLabels(b) {
    const c = this.cfg;
    if (b.kind === "stay") {
      const out = addDays(b.date, b.nights);
      return { dateText: `${this.dateJa(b.date)}〜${+out.slice(5, 7)}月${+out.slice(8, 10)}日（${"日月火水木金土"[dowOf(out)]}）・${b.nights}泊`, timeText: `チェックイン ${c.STAY_CHECKIN_HOUR - (b.early_hours || 0)}:00〜${b.early_hours ? "（アーリーチェックイン）" : ""}／チェックアウト 〜${c.STAY_CHECKOUT_HOUR}:00` };
    }
    return { dateText: this.dateJa(b.date), timeText: `${c.START_HOUR - b.early_hours}:00〜${c.END_HOUR}:00` };
  }

  // ------------------------------------------------------------ 利用者名簿
  rosterOf(id) {
    return this.sql.exec("SELECT idx,name,address,phone,updated_at FROM guests WHERE booking_id=? ORDER BY idx", id).toArray();
  }

  // 予約者が、予約完了メールのURL（予約番号＋鍵）から利用者全員の情報を入力・修正する
  async handleRoster(url, request) {
    const b = this.findByToken(url);
    if (!b) return json({ ok: false, error: "not_found", message: "ご予約が見つかりません。メールに記載のURLをご確認ください。" }, 404);
    const st = await this.reconcile(b);
    if (st !== "confirmed") return json({ ok: false, error: "not_confirmed", message: "このご予約は確定していないか、キャンセルされています。" }, 409);
    const c = this.cfg;
    const maxGuests = b.kind === "stay" ? c.STAY_MAX_GUESTS : c.MAX_GUESTS;
    const editable = (b.kind === "stay" ? addDays(b.date, b.nights) : b.date) >= todayJst(); // 宿泊はチェックアウト日まで修正できる
    if (request.method === "GET") {
      return json({
        ok: true, editable, notice: this.rosterNotice(b),
        booking: { id: b.id, date: b.date, dow: dowOf(b.date), startHour: c.START_HOUR - b.early_hours, endHour: c.END_HOUR, kind: b.kind, nights: b.nights, ...this.whenLabels(b), guests: b.guests, name: b.name, address: b.address || "", phone: b.phone || "" },
        guests: this.rosterOf(b.id).map((g) => ({ name: g.name, address: g.address, phone: g.phone })),
        done: Boolean(this.get(b.id).roster_done_at), maxGuests,
        pet: this.petState(this.get(b.id)),
      });
    }
    if (request.method !== "POST") return json({ ok: false, error: "not_found" }, 404);
    if (!editable) return json({ ok: false, error: "closed", message: "ご利用日を過ぎたため、変更できません。" }, 403);
    let body;
    try { body = await request.json(); } catch (_) { return json({ ok: false, error: "bad_request", message: "入力内容を確認してください。" }, 400); }
    const list = Array.isArray(body.guests) ? body.guests : [];
    if (list.length < 1 || list.length > maxGuests) return json({ ok: false, error: "validation", message: `ご利用者は1〜${maxGuests}名で入力してください。` }, 400);
    const rows = [], errors = {};
    list.forEach((g, i) => {
      const name = String((g && g.name) || "").replace(/\s+/g, " ").trim();
      const address = String((g && g.address) || "").replace(/\s+/g, " ").trim();
      const phone = String((g && g.phone) || "").replace(/[^\d+\-() ]/g, "").replace(/\s+/g, " ").trim().slice(0, 24); // 入力されたとおりの区切りで残す
      const e = [];
      if (name.length < 1 || name.length > 60) e.push("氏名");
      if (address.length < 5 || address.length > 200) e.push("住所");
      if (!/^\+?\d{10,15}$/.test(phone.replace(/[^\d+]/g, ""))) e.push("電話番号");
      if (e.length) errors[i] = `${e.join("・")}をご確認ください。`;
      rows.push({ name, address, phone });
    });
    if (Object.keys(errors).length) return json({ ok: false, error: "validation", errors, message: "入力内容をご確認ください。" }, 400);
    // 事前チェックインが完了したあとは、ご予約の人数分を下回る内容には変えられない（暗証番号を出したあとに名簿が欠けないように）
    if (b.roster_done_at && rows.length < b.guests) return json({ ok: false, error: "validation", message: `ご予約の人数分（${b.guests}名）の入力が必要です。` }, 400);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM guests WHERE booking_id=?", b.id);
      rows.forEach((g, i) => this.sql.exec("INSERT INTO guests (booking_id,idx,name,address,phone,updated_at) VALUES (?,?,?,?,?,?)", b.id, i + 1, g.name, g.address, g.phone, now));
      this.sql.exec("UPDATE bookings SET roster_done_at=? WHERE id=?", rows.length >= b.guests ? now : null, b.id);
    });
    const done = rows.length >= b.guests;
    if (done && !b.roster_done_at) await this.kick(); // 事前チェックイン完了メールを送る
    return json({ ok: true, done, count: rows.length, required: b.guests });
  }

  // ------------------------------------------------------------ ペット同伴の手続き
  petsOf(id) {
    return this.sql.exec("SELECT idx,name,breed,sex,age,weight,updated_at FROM pets WHERE booking_id=? ORDER BY idx", id).toArray();
  }
  petFilesOf(id) {
    return this.sql.exec("SELECT idx,kind,mime,size,created_at FROM pet_files WHERE booking_id=? ORDER BY idx,kind", id).toArray();
  }
  // 入力ページに返す、いまの提出状況（ペットなしの予約は null）
  petState(b) {
    const n = this.petCount(b);
    if (!n) return null;
    const pets = this.petsOf(b.id), files = this.petFilesOf(b.id);
    const has = (idx, kind) => files.some((f) => f.idx === idx && f.kind === kind);
    const list = [];
    for (let i = 1; i <= n; i++) {
      const p = pets.find((x) => x.idx === i);
      list.push({ name: p ? p.name : "", breed: p ? p.breed : "", sex: p ? p.sex : "", age: p ? p.age : "", weight: p ? p.weight : null, rabies: has(i, "rabies"), mixed: has(i, "mixed") });
    }
    return {
      required: n, small: b.pets_small || 0, large: b.pets_large || 0,
      mode: b.pet_mode === "paper" ? "paper" : "form", pets: list, consent: has(0, "consent"),
      done: Boolean(b.pet_done_at), doneAt: b.pet_done_at || null,
      maxBytes: this.cfg.PET_FILE_MAX_BYTES, purgeDays: this.cfg.PET_PURGE_DAYS,
    };
  }
  // 予約番号＋鍵の確認と、受け付けられる状態かどうかの確認（だめなら返すレスポンスを res に入れる）
  async petGate(url) {
    const b = this.findByToken(url);
    if (!b) return { res: json({ ok: false, error: "not_found", message: "ご予約が見つかりません。メールに記載のURLをご確認ください。" }, 404) };
    const st = await this.reconcile(b);
    if (st !== "confirmed") return { res: json({ ok: false, error: "not_confirmed", message: "このご予約は確定していないか、キャンセルされています。" }, 409) };
    const n = this.petCount(b);
    if (!n) return { res: json({ ok: false, error: "no_pets", message: "このご予約には、ペットの同伴が登録されていません。" }, 409) };
    if (this.checkoutDate(b) < todayJst()) return { res: json({ ok: false, error: "closed", message: "ご利用日を過ぎたため、変更できません。" }, 403) };
    return { b, n };
  }

  // 写真を1枚受け取る（画面側で縮小した画像を、本文でそのまま受ける）。同じ欄にもう一度送ると差し替えになる
  async handlePetFile(url, request) {
    const gate = await this.petGate(url);
    if (gate.res) return gate.res;
    const { b, n } = gate;
    const kind = url.searchParams.get("type") || "";
    const idx = Number(url.searchParams.get("idx") || 0);
    const idxOk = Number.isInteger(idx) && (kind === "consent" ? idx === 0 : idx >= 1 && idx <= n);
    if (!["rabies", "mixed", "consent"].includes(kind) || !idxOk) return json({ ok: false, error: "bad_request", message: "写真の送信先が正しくありません。ページを開き直してお試しください。" }, 400);
    const max = this.cfg.PET_FILE_MAX_BYTES;
    const buf = await readLimited(request, max);
    if (buf === null) return json({ ok: false, error: "too_large", message: "写真のサイズが大きすぎます。別の写真でお試しください。" }, 413);
    const mime = sniffImage(buf);
    if (!mime) return json({ ok: false, error: "bad_image", message: "写真（JPEG・PNG）をお選びください。" }, 400);
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO pet_files (booking_id,idx,kind,mime,size,data,created_at) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(booking_id,idx,kind) DO UPDATE SET mime=excluded.mime, size=excluded.size, data=excluded.data, created_at=excluded.created_at`,
      b.id, idx, kind, mime, buf.byteLength, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), now,
    );
    await this.ensureMailScheduled(); // 写真の削除の予定を入れる
    return json({ ok: true, kind, idx, size: buf.byteLength });
  }

  // ペットの情報を受け取り、手続きを「提出済み」にする（送信＝ペット同伴規約への同意）
  async handlePets(url, request) {
    const gate = await this.petGate(url);
    if (gate.res) return gate.res;
    const { b, n } = gate;
    let body;
    try { body = await request.json(); } catch (_) { return json({ ok: false, error: "bad_request", message: "入力内容を確認してください。" }, 400); }
    const mode = body.mode === "paper" ? "paper" : "form";
    const files = this.petFilesOf(b.id);
    const has = (idx, kind) => files.some((f) => f.idx === idx && f.kind === kind);
    const clean = (v, max) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
    const rows = [], errors = {};
    for (let i = 1; i <= n; i++) {
      const e = [];
      if (mode === "form") {
        const p = (Array.isArray(body.pets) && body.pets[i - 1]) || {};
        const name = clean(p.name, 40), breed = clean(p.breed, 40), age = clean(p.age, 20);
        const sex = p.sex === "オス" || p.sex === "メス" ? p.sex : "";
        const weight = Math.round(Number(String(p.weight == null ? "" : p.weight).replace(",", ".")) * 10) / 10;
        if (!name) e.push("お名前");
        if (!breed) e.push("犬種");
        if (!sex) e.push("性別");
        if (!age) e.push("年齢");
        if (!(weight > 0 && weight <= 120)) e.push("体重");
        rows.push({ name, breed, sex, age, weight });
      }
      if (!has(i, "rabies")) e.push("狂犬病予防注射済証の写真");
      if (e.length) errors[i - 1] = `${e.join("・")}をご確認ください。`;
    }
    let formError = "";
    if (mode === "paper" && !has(0, "consent")) formError = "記入済みの同意書の写真を添付してください。";
    else if (mode === "form" && body.agree !== true) formError = "ペット同伴規約への同意が必要です。";
    if (Object.keys(errors).length || formError) return json({ ok: false, error: "validation", errors, formError, message: [Object.keys(errors).length ? "入力内容をご確認ください。" : "", formError].filter(Boolean).join(" ") }, 400);
    const now = Date.now(), first = !b.pet_done_at;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM pets WHERE booking_id=?", b.id);
      rows.forEach((p, i) => this.sql.exec("INSERT INTO pets (booking_id,idx,name,breed,sex,age,weight,updated_at) VALUES (?,?,?,?,?,?,?,?)", b.id, i + 1, p.name, p.breed, p.sex, p.age, p.weight, now));
      this.sql.exec("UPDATE bookings SET pet_done_at=?, pet_mode=? WHERE id=?", now, mode, b.id);
    });
    if (first) {
      // 事務に知らせる（送れなくても、お客様の提出は受け付ける）
      const fresh = this.get(b.id);
      try {
        if (this.mailReady()) { const m = this.petSubmittedMail(fresh); await this.staffMail(m.subject, m.text); }
      } catch (err) { console.error("pet submitted mail failed", b.id, err); }
      await this.notify(`【ペット書類の提出】${this.kindJa(fresh)}予約 ${fresh.id}（${fresh.date}・${fresh.name} 様）`);
    }
    return json({ ok: true, done: true, doneAt: now });
  }

  // ------------------------------------------------------------ AirHost 取り込み用 iCal
  // 確定した日帰り予約は「前夜」と「当夜」を、確定した宿泊予約はその泊を塞ぐ（個人情報は含めない）
  handleIcal() {
    const rows = this.sql.exec("SELECT id,date,kind,nights,confirmed_at,created_at FROM bookings WHERE (status='confirmed' OR (status='pending' AND pay_type='Virtualaccount' AND pay_info IS NOT NULL)) AND date >= ? ORDER BY date", addDays(todayJst(), -10)).toArray();
    const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const out = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//KOMA HOUSE//Day Use//JA", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:KOMA HOUSE 自社サイト予約"];
    for (const r of rows) {
      const stay = r.kind === "stay";
      out.push(
        "BEGIN:VEVENT",
        `UID:${r.id}@dayuse.koma-house.com`,
        `DTSTAMP:${stamp(r.confirmed_at || r.created_at)}`,
        `DTSTART;VALUE=DATE:${(stay ? r.date : addDays(r.date, -1)).replace(/-/g, "")}`,
        `DTEND;VALUE=DATE:${addDays(r.date, stay ? r.nights : 1).replace(/-/g, "")}`,
        `SUMMARY:KOMA HOUSE ${stay ? `宿泊予約（自社サイト）${r.nights}泊` : "日帰り予約"} ${r.date.slice(5).replace("-", "/")}`,
        "STATUS:CONFIRMED",
        "TRANSP:OPAQUE",
        "END:VEVENT",
      );
    }
    // インスタベース（時間貸し）の予約: 宿泊を止める夜だけを出す
    for (const night of [...this.instabaseNights()].sort()) {
      if (night < addDays(todayJst(), -10)) continue;
      out.push(
        "BEGIN:VEVENT",
        `UID:IB${night.replace(/-/g, "")}@dayuse.koma-house.com`,
        `DTSTAMP:${stamp(toUtcMs(night))}`,
        `DTSTART;VALUE=DATE:${night.replace(/-/g, "")}`,
        `DTEND;VALUE=DATE:${addDays(night, 1).replace(/-/g, "")}`,
        "SUMMARY:KOMA HOUSE 時間貸し（インスタベース）",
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
    // 名簿の入力（事前チェックイン）が完了した予約だけを渡す。完了するまで、暗証番号は発行されない
    const rows = this.sql.exec(
      "SELECT id,date,kind,nights,status,early_hours,guests,name,email,created_at,confirmed_at,canceled_at FROM bookings WHERE status IN ('confirmed','canceled') AND confirmed_at IS NOT NULL AND email IS NOT NULL AND email != '' AND roster_done_at IS NOT NULL AND date >= ? ORDER BY date",
      addDays(todayJst(), -10),
    ).toArray();
    const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const text = (v) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").trim();
    const param = (v) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f"]+/g, " ").trim();
    const at = (ymd, minutes) => stamp(toUtcMs(ymd) - JST + minutes * 60000); // 日本時間の「日付＋分」をUTC表記に
    const out = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//KOMA HOUSE//Day Use Lock//JA", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:KOMA HOUSE 自社サイト予約（暗証番号）", "X-WR-TIMEZONE:Asia/Tokyo"];
    const off = this.lockApi();
    for (const r of rows) {
      const canceled = r.status === "canceled" || off;
      // 日帰り: 利用開始の30分前〜終了の30分後。宿泊: チェックインの30分前〜チェックアウトの30分後。アーリーチェックインはその分早める。
      const stay = r.kind === "stay";
      const startMin = ((stay ? c.STAY_CHECKIN_HOUR : c.START_HOUR) - (r.early_hours || 0)) * 60 - c.LOCK_LEAD_MIN;
      const endMin = (stay ? c.STAY_CHECKOUT_HOUR : c.END_HOUR) * 60 + c.LOCK_TRAIL_MIN;
      const endDate = stay ? addDays(r.date, r.nights) : r.date;
      out.push(
        "BEGIN:VEVENT",
        `UID:${r.id}@lock.dayuse.koma-house.com`,
        `DTSTAMP:${stamp((canceled && r.canceled_at) || r.confirmed_at || r.created_at)}`,
        `LAST-MODIFIED:${stamp((canceled && r.canceled_at) || r.confirmed_at || r.created_at)}`,
        `SEQUENCE:${canceled ? 1 : 0}`,
        `DTSTART:${at(r.date, startMin)}`,
        `DTEND:${at(endDate, endMin)}`,
        `SUMMARY:${text(`KOMA HOUSE ${stay ? "宿泊" : "日帰り"} ${r.name || ""}`)}`,
        `DESCRIPTION:${text(`予約番号 ${r.id} / ${r.guests || "-"}名${stay ? ` / ${r.nights}泊` : ""}`)}`,
        `ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;CN="${param(r.name || r.email)}":mailto:${param(r.email).replace(/\s+/g, "")}`,
        `STATUS:${canceled ? "CANCELLED" : "CONFIRMED"}`,
        "TRANSP:OPAQUE",
        "END:VEVENT",
      );
    }
    out.push("END:VCALENDAR");
    return new Response(out.map(foldLine).join("\r\n") + "\r\n", { headers: { "content-type": "text/calendar; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" } });
  }

  // ------------------------------------------------------------ グッズ販売
  goodsReady() { return Boolean(this.env.FINCODE_SECRET_KEY && this.mailReady()); }
  goodsQuote(qty) {
    const c = this.cfg;
    const items = c.GOODS_PRICE * qty;
    const shipping = qty >= c.GOODS_FREE_SHIPPING_QTY ? 0 : c.GOODS_SHIPPING;
    return { items, shipping, total: items + shipping };
  }
  getOrder(id) { return this.sql.exec("SELECT * FROM orders WHERE id=?", id).toArray()[0] || null; }
  orderByToken(url) {
    const o = this.getOrder(url.searchParams.get("b") || "");
    if (!o || !safeEqual(o.token, url.searchParams.get("k") || "")) return null;
    return o;
  }
  // 一般販売の前は、確認用の表示（?preview）のまま画面を行き来できるようにする
  goodsPage(path, query = "") {
    const q = [this.previewQuery("goods"), query].filter(Boolean).join("&");
    return `/goods/${path}${q ? `?${q}` : ""}`;
  }

  async handleGoodsInfo(url) {
    const c = this.cfg;
    await this.ensureShopId();
    return json({
      ok: true, ready: this.goodsReady(), mode: c.FINCODE_ENV, open: this.isOpen("goods"), access: this.access("goods", url.searchParams.get("preview")),
      payLabels: this.payLabels(c.GOODS_PAY_TYPES), googlePay: this.googlePayConfig(c.GOODS_PAY_TYPES), applePay: this.applePayConfig(c.GOODS_PAY_TYPES),
      transfer: c.GOODS_PAY_TYPES.includes("Virtualaccount") ? { termDays: c.VA_TERM_DAYS } : null,
      item: { ...GOODS_ITEM, price: c.GOODS_PRICE, shipping: c.GOODS_SHIPPING, freeShippingQty: c.GOODS_FREE_SHIPPING_QTY, maxQty: c.GOODS_MAX_QTY },
    });
  }

  async reconcileOrder(o, info = {}) {
    const now = Date.now();
    info.processing = false;
    info.awaiting = false;
    if (o.status === "canceled") return this.canceledTransferCheck("orders", o, this.cfg.GOODS_PAY_TYPES);
    if (o.status === "confirmed" || o.status === "canceled" || o.status === "paid_late" || o.status === "failed") return o.status;
    const pay = await this.paymentState(o, this.cfg.GOODS_PAY_TYPES);
    if (pay.processing) { info.processing = true; await this.markRecheck(); }
    const step = await this.transferStep("orders", o, pay, info, () => true);
    if (step) return step;
    if (pay.state === "paid" && pay.over) await this.notify(`【要確認】グッズの注文 ${o.id}（${o.name} 様）に、銀行振込の入金が重複して届いています。fincode の管理画面で確認し、重複分の返金をお願いします。`);
    if (pay.state === "paid") {
      this.sql.exec("UPDATE orders SET status='confirmed', confirmed_at=?, pay_type=? WHERE id=? AND status IN ('pending','expired','released')", now, pay.payType, o.id);
      await this.notify(`【グッズの注文が入りました】${GOODS_ITEM.name} ×${o.qty}／${yen(o.amount)}円\n${o.name} 様\n〒${o.zip} ${o.address}\nTEL ${o.phone}／${o.email}\n注文番号 ${o.id}${o.note ? `\n備考: ${o.note}` : ""}`);
      await this.kick(); // 注文完了メールを送る（失敗したら自動で再送）
      return "confirmed";
    }
    if (pay.state === "unpaid" && o.status === "pending" && o.expires_at && o.expires_at < now) {
      this.sql.exec("UPDATE orders SET status='expired' WHERE id=? AND status='pending'", o.id);
      return "expired";
    }
    return o.status;
  }

  async handleGoodsOrder(request) {
    const c = this.cfg;
    if (!this.goodsReady()) return json({ ok: false, error: "not_ready", message: "オンライン販売は現在準備中です。" }, 503);
    let body;
    try { body = await request.json(); } catch (_) { return json({ ok: false, error: "bad_request", message: "入力内容を確認してください。" }, 400); }
    // 本番環境では、一般に販売中か、確認用URLの合言葉が合うときだけ受け付ける
    if (c.FINCODE_ENV === "live" && this.access("goods", body.preview) === "closed") return json({ ok: false, error: "not_open", message: "オンライン販売は現在準備中です。" }, 503);

    const qty = Number(body.qty);
    const name = String(body.name || "").trim();
    const email = String(body.email || "").trim();
    const phone = String(body.phone || "").replace(/[^\d+]/g, "");
    const zip = String(body.zip || "").replace(/[^\d]/g, "");
    const address = String(body.address || "").replace(/\s+/g, " ").trim();
    const note = String(body.note || "").trim().slice(0, 500);
    const errors = {};
    if (body.item !== undefined && body.item !== GOODS_ITEM.id) errors.qty = "商品を確認してください。";
    if (!Number.isInteger(qty) || qty < 1 || qty > c.GOODS_MAX_QTY) errors.qty = `数量は1〜${c.GOODS_MAX_QTY}着でお選びください。`;
    if (name.length < 1 || name.length > 60) errors.name = "お名前を入力してください。";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) errors.email = "メールアドレスを確認してください。";
    if (!/^\+?\d{10,15}$/.test(phone)) errors.phone = "電話番号を確認してください。";
    if (!/^\d{7}$/.test(zip)) errors.zip = "郵便番号を7桁で入力してください。";
    if (address.length < 5 || address.length > 200) errors.address = "ご住所を入力してください。";
    if (body.agree !== true) errors.agree = "特定商取引法に基づく表記・プライバシーポリシーへの同意が必要です。";
    if (Object.keys(errors).length) return json({ ok: false, error: "validation", errors, message: "入力内容を確認してください。" }, 400);
    const wallet = WALLETS[body.pay] || null;
    const gpay = Boolean(wallet);
    if (gpay && (!(wallet === "Applepay" ? this.applePayConfig(c.GOODS_PAY_TYPES) : this.googlePayConfig(c.GOODS_PAY_TYPES)) || typeof body.gpToken !== "string" || body.gpToken.length < 10 || body.gpToken.length > 20000 || !Number.isInteger(Number(body.amount)))) {
      return json({ ok: false, error: "gpay_unavailable", message: `${PAY_LABELS[wallet]} でのお支払いを開始できませんでした。「お支払いへ進む」からお手続きください。` }, 400);
    }

    const quote = this.goodsQuote(qty);
    // 画面に出ていた金額と違うとき（価格の改定など）は、決済に進めずに知らせる
    if (body.amount !== undefined && Number(body.amount) !== quote.total) {
      return json({ ok: false, error: "price_changed", amount: quote.total, message: `金額が更新されました（${yen(quote.total)}円）。内容をご確認のうえ、もう一度お進みください。` }, 409);
    }
    await this.sweep(true);
    // 同じメールアドレスの未決済の注文は、新しい注文に置き換える（やり直しのため）
    for (const old of this.sql.exec("SELECT * FROM orders WHERE status='pending' AND lower(email)=?", email.toLowerCase()).toArray()) {
      const st = await this.reconcileOrder(old);
      // 銀行振込の入金待ちの注文は、置き換えずに残す（振り込まれる可能性があるため）
      if (st === "pending" && !this.getOrder(old.id).pay_info) this.sql.exec("UPDATE orders SET status='released' WHERE id=? AND status='pending'", old.id);
    }
    // 同じ接続元からの未決済の注文は同時に3件まで（いたずら対策）
    const ipHash = (await sha256Hex(`${request.headers.get("cf-connecting-ip") || "unknown"}|koma-goods`)).slice(0, 32);
    if (this.sql.exec("SELECT COUNT(*) AS n FROM orders WHERE status='pending' AND pay_info IS NULL AND ip_hash=?", ipHash).one().n >= 3) {
      return json({ ok: false, error: "too_many", message: "お手続き中のご注文があります。しばらくしてからお試しください。" }, 429);
    }

    const now = Date.now();
    const id = `GD${todayJst(now).replace(/-/g, "")}${randomString(10)}`;
    const token = randomString(32, "0123456789abcdef");
    const expiresAt = now + c.HOLD_MINUTES * 60000;
    this.sql.exec(
      `INSERT INTO orders (id,status,item,qty,unit_price,shipping,amount,name,email,phone,zip,address,note,token,ip_hash,created_at,expires_at)
       VALUES (?,'pending',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, GOODS_ITEM.id, qty, c.GOODS_PRICE, quote.shipping, quote.total, name, email, phone, zip, address, note, token, ipHash, now, expiresAt + 5 * 60000,
    );

    const q = `b=${id}&k=${token}`;
    if (gpay) {
      this.sql.exec("UPDATE orders SET pay_type=? WHERE id=?", wallet, id);
      const r = await this.payWithGoogle({
        payType: wallet, id, amount: quote.total, gpToken: body.gpToken, fields: { client_field_1: `グッズ サウナポンチョ ×${qty}`, client_field_2: name.slice(0, 100), client_field_3: phone },
        returnUrl: `${c.SITE_ORIGIN}/dayuse/api/goods/return?${q}`, failUrl: `${c.SITE_ORIGIN}/dayuse/api/goods/cancel?${q}&f=1`,
      });
      if (!r.ok) {
        this.sql.exec("UPDATE orders SET status='failed' WHERE id=? AND status='pending'", id);
        return json({ ok: false, error: "payment_failed", message: r.message }, 402);
      }
      return json({ ok: true, id, redirect: r.redirect, amount: quote.total });
    }
    const build = (types, amazon) => this.payParams({
        success_url: `${c.SITE_ORIGIN}/dayuse/api/goods/return?${q}`,
        cancel_url: `${c.SITE_ORIGIN}/dayuse/api/goods/cancel?${q}`,
        expire: fincodeDateTime(expiresAt),
        shop_service_name: "KOMA HOUSE GOODS",
        receiver_mail: email,
        mail_customer_name: name,
        guide_mail_send_flag: "0",
        thanks_mail_send_flag: "1",
        transaction: {
          pay_type: types,
          amount: String(quote.total),
          order_id: id,
          client_field_1: `グッズ サウナポンチョ ×${qty}`,
          client_field_2: name.slice(0, 100),
          client_field_3: phone,
        },
      }, types, "KOMA HOUSE サウナポンチョ", amazon);
    // Amazon Pay には、配送する商品として配送先を渡す（渡せない住所のときは、配送先なしで決済する）
    const r = await this.openSession(build, sessionTypes(c.GOODS_PAY_TYPES), { email: c.GOODS_EMAIL, shipping: amazonShipping({ name, phone, zip, address }) });
    if (!r.ok || !r.data || !r.data.link_url) {
      this.sql.exec("UPDATE orders SET status='failed' WHERE id=?", id);
      return json({ ok: false, error: "payment_unavailable", message: "決済画面を開けませんでした。時間をおいてお試しください。" }, 502);
    }
    this.sql.exec("UPDATE orders SET session_id=?, link_url=? WHERE id=?", r.data.id || null, r.data.link_url, id);
    if (this.transferEnabled()) await this.kick(expiresAt + 6 * 60000);
    return json({ ok: true, id, redirect: r.data.link_url, amount: quote.total });
  }

  // fincode の決済画面から戻ってきたとき（完了・中止）
  async handleGoodsReturn(url, canceled) {
    const o = this.orderByToken(url);
    if (!o) return redirect("/goods/");
    const info = {};
    let st = await this.reconcileOrder(o, info);
    for (let i = 0; i < 3 && st === "pending" && info.processing; i++) {
      await new Promise((done) => setTimeout(done, this.cfg.RETURN_WAIT_MS));
      st = await this.reconcileOrder(this.getOrder(o.id), info);
    }
    const q = `b=${o.id}&k=${o.token}`;
    if (st === "confirmed") return redirect(this.goodsPage("thanks/", q));
    // 銀行振込を選んだとき: 振込先の案内を出す（入金を確認するまで、注文は確定しない）
    if (st === "pending" && info.awaiting) return redirect(this.goodsPage("", `pay=transfer&${q}`));
    if (canceled && !(st === "pending" && info.processing)) {
      if (st === "pending") this.sql.exec("UPDATE orders SET status='released' WHERE id=? AND status='pending'", o.id);
      return redirect(this.goodsPage("", url.searchParams.get("f") === "1" ? "pay=failed" : "pay=canceled"));
    }
    return redirect(this.goodsPage("", `pay=${info.processing ? "processing" : "pending"}&${q}`));
  }

  async handleGoodsOrderView(url) {
    const found = this.orderByToken(url);
    if (!found) return json({ ok: false, error: "not_found" }, 404);
    const info = {};
    const st = await this.reconcileOrder(found, info);
    const o = this.getOrder(found.id);
    return json({
      ok: true, mode: this.cfg.FINCODE_ENV,
      order: {
        id: o.id, status: st, processing: st === "pending" && info.processing, awaiting: st === "pending" && info.awaiting, transfer: st === "pending" && info.awaiting ? this.transferView(o) : null, item: GOODS_ITEM.name, variant: GOODS_ITEM.variant, qty: o.qty,
        unitPrice: o.unit_price, items: o.unit_price * o.qty, shipping: o.shipping, amount: o.amount,
        name: o.name, email: o.email, zip: o.zip, address: o.address,
        resumeUrl: st === "pending" && !info.awaiting && o.link_url && o.expires_at > Date.now() ? o.link_url : null,
      },
    });
  }

  // 注文完了メール（グッズの窓口 contact@ を返信先・控えの宛先にする）
  orderMail(o) {
    const c = this.cfg, site = "https://koma-house.com";
    const zip = /^\d{7}$/.test(o.zip || "") ? `${o.zip.slice(0, 3)}-${o.zip.slice(3)}` : o.zip || "";
    const lines = [
      `${o.name} 様`, "",
      "このたびは、KOMA HOUSE のオリジナルグッズをご注文いただき、ありがとうございます。",
      "お支払いの完了を確認し、下記の内容でご注文を承りました。", "",
      "■ ご注文内容",
      `注文番号：${o.id}`,
      `商品：${GOODS_ITEM.name}（${GOODS_ITEM.variant}）`,
      `数量：${o.qty}着`,
      `商品代金：${yen(o.unit_price * o.qty)}円`,
      `送料：${o.shipping ? `${yen(o.shipping)}円` : `0円（${c.GOODS_FREE_SHIPPING_QTY}着以上の同時購入で無料）`}`,
      `お支払い金額：${yen(o.amount)}円（税込・お支払い済み）`, "",
      "■ お届け先",
      `〒${zip}`,
      o.address,
      `${o.name} 様`,
      `TEL ${o.phone}`, "",
      "■ 発送について",
      "決済の確認後、7営業日以内に発送いたします。",
      "天候・交通事情等により、お届けが遅れる場合があります。", "",
      "■ 返品・交換について",
      "商品の不良・破損・誤配送があった場合は、商品到着後7日以内にメールにてご連絡ください。良品と交換いたします。",
      `特定商取引法に基づく表記：${site}/goods/#legal`, "",
      `ご不明な点は、このメールへの返信、または ${c.GOODS_EMAIL} までご連絡ください。`, "",
      "――――――――――――",
      "KOMA HOUSE（運営：IDSM合同会社）",
      "千葉県木更津市文京2丁目6番6号",
      c.GOODS_EMAIL,
      `${site}/goods/`,
    ];
    return { to: o.email, subject: `【KOMA HOUSE】ご注文ありがとうございます（注文番号 ${o.id}）`, text: lines.join("\n"), replyTo: c.GOODS_EMAIL, bcc: c.GOODS_EMAIL };
  }

  // ------------------------------------------------------------ 管理
  // AirHost 側で埋まっている今後の日。管理ページに「予約」と「販売停止の期間」に分けて並べる
  airhostList(events) {
    const today = todayJst();
    const rows = events.filter((e) => e.end >= today).map((e) => ({
      start: e.start, end: e.end, nights: Math.round((toUtcMs(e.end) - toUtcMs(e.start)) / 86400000),
      ...airhostInfo(e),
    }));
    const reservations = rows.filter((r) => r.type === "reservation");
    // 予約が入っている夜（AirHost 側の予約と、このサイトで受けた予約）。販売停止の期間からは除く
    const taken = [...reservations.map((r) => [r.start, r.end]),
      ...this.sql.exec("SELECT date,kind,nights FROM bookings WHERE status='confirmed' AND date >= ?", addDays(today, -10)).toArray()
        .map((r) => (r.kind === "stay" ? [r.date, addDays(r.date, r.nights)] : [addDays(r.date, -1), addDays(r.date, 1)])),
      ...[...this.instabaseNights()].map((d) => [d, addDays(d, 1)])];
    const stops = stoppedRanges(rows.filter((r) => r.type === "block").map((r) => [r.start, r.end]), taken, today)
      .map(([start, end]) => ({ type: "block", start, end, last: addDays(end, -1), nights: Math.round((toUtcMs(end) - toUtcMs(start)) / 86400000) }));
    return [...reservations, ...stops].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : a.end > b.end ? 1 : 0));
  }

  // 管理ページに出す、インスタベース（時間貸し）の予約と連携の状態
  instabaseStatus() {
    if (!this.cfg.INSTABASE_SYNC) return null;
    const today = todayJst();
    return {
      ready: this.instabaseOn(), okAt: Number(this.metaGet("ib_ok_at") || 0), error: this.metaGet("ib_error") || "", openDays: this.cfg.INSTABASE_OPEN_DAYS,
      uses: this.instabaseRows().flatMap((r) => splitUses(r.start_ms, r.end_ms).map((u) => ({ ...u, title: r.title }))).filter((u) => u.date >= today),
    };
  }

  // 管理ページに出す、公開の状態と確認用URL
  publishStatus() {
    const c = this.cfg;
    return [["dayuse", "日帰り", "/dayuse/", c.DAYUSE_OPEN], ["stay", "宿泊", "/stay/", c.STAY_OPEN], ["goods", "グッズ", "/goods/", c.GOODS_OPEN]].map(([what, label, path, flag]) => {
      const pq = this.previewQuery(what);
      return { what, label, open: this.isOpen(what), flag: Boolean(flag), url: `${c.SITE_ORIGIN}${path}${pq ? `?${pq}` : ""}` };
    });
  }

  // 予約を、名簿・ペットの情報と写真ごと消す
  deleteBooking(id) {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM guests WHERE booking_id=?", id);
      this.sql.exec("DELETE FROM pets WHERE booking_id=?", id);
      this.sql.exec("DELETE FROM pet_files WHERE booking_id=?", id);
      this.sql.exec("DELETE FROM bookings WHERE id=?", id);
    });
  }

  async handleAdmin(path, request) {
    const auth = request.headers.get("authorization") || "";
    if (!this.env.ADMIN_TOKEN || !safeEqual(auth, `Bearer ${this.env.ADMIN_TOKEN}`)) return json({ ok: false, error: "unauthorized" }, 401);
    if (path === "/admin/orders" && request.method === "GET") {
      await this.ensureShopId();
      await this.sweep(true);
      try { await this.vaWatch(true); } catch (err) { console.error("transfer watch failed", err); }
      await this.ensureMailScheduled();
      const rows = this.sql.exec("SELECT id,status,item,qty,unit_price,shipping,amount,name,email,phone,zip,address,note,pay_type,created_at,confirmed_at,canceled_at,shipped_at,mail_at,mail_attempts,mail_error,expires_at,(pay_type='Virtualaccount' AND pay_info IS NOT NULL) AS transfer FROM orders WHERE status IN ('confirmed','pending','canceled','paid_late') ORDER BY created_at DESC LIMIT 300").toArray();
      return json({ ok: true, orders: rows, item: GOODS_ITEM, status: { ready: this.goodsReady(), mode: this.cfg.FINCODE_ENV, open: this.isOpen("goods"), payTypes: this.payLabels(this.cfg.GOODS_PAY_TYPES) } });
    }
    if (path.startsWith("/admin/orders/") && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch (_) { return json({ ok: false, error: "bad_request" }, 400); }
      const o = this.getOrder(String(body.id || ""));
      if (!o) return json({ ok: false, error: "not_found" }, 404);
      if (path === "/admin/orders/ship") {
        if (o.status !== "confirmed") return json({ ok: false, error: "not_confirmed", message: "決済が済んだ注文だけ、発送済みにできます。" }, 409);
        this.sql.exec("UPDATE orders SET shipped_at=? WHERE id=?", body.shipped === false ? null : Date.now(), o.id);
        return json({ ok: true });
      }
      if (path === "/admin/orders/cancel") {
        // 記録上の取り消し。返金は fincode の管理画面で行う。銀行振込の入金待ちなら、振込先も取り消す
        if (o.status === "pending" && o.pay_info) await this.cancelTransfer(o);
        this.sql.exec("UPDATE orders SET status='canceled', canceled_at=? WHERE id=? AND status IN ('confirmed','pending')", Date.now(), o.id);
        return json({ ok: true });
      }
      if (path === "/admin/orders/resend") {
        if (o.status !== "confirmed") return json({ ok: false, error: "not_confirmed" }, 409);
        try { await this.sendMail(this.orderMail(o)); } catch (err) { return json({ ok: false, error: "mail_failed", message: `送信できませんでした: ${String(err && err.message ? err.message : err).slice(0, 200)}` }, 502); }
        this.sql.exec("UPDATE orders SET mail_at=?, mail_attempts=0, mail_error=NULL WHERE id=?", Date.now(), o.id);
        return json({ ok: true });
      }
      return json({ ok: false, error: "not_found" }, 404);
    }
    if (path === "/admin/lock/devices" && request.method === "GET") {
      if (!this.lockCreds()) return json({ ok: false, error: "not_ready", message: "RemoteLOCK の Client ID・Secret が登録されていません。" }, 409);
      try { return json({ ok: true, devices: await this.lockDevices(), deviceId: this.cfg.RL_DEVICE_ID }); }
      catch (err) { return json({ ok: false, error: "lock_error", message: String(err && err.message ? err.message : err).slice(0, 200) }, 502); }
    }
    if (path === "/admin/bookings" && request.method === "GET") {
      await this.ensureShopId();
      await this.sweep(true);
      try { await this.vaWatch(true); } catch (err) { console.error("transfer watch failed", err); }
      await this.ensureMailScheduled();
      const rows = this.sql.exec("SELECT id,date,kind,nights,status,early_hours,guests,name,email,phone,address,pets_small,pets_large,note,amount,pay_type,created_at,confirmed_at,canceled_at,confirm_mail_at,remind_mail_at,mail_attempts,mail_error,roster_done_at,pet_done_at,pet_mode,precheck_r1_at,precheck_r2_at,precheck_alert_at,checkin_mail_at,key_url,key_at,key_off_at,key_error,expires_at,(pay_type='Virtualaccount' AND pay_info IS NOT NULL) AS transfer,(SELECT COUNT(*) FROM guests g WHERE g.booking_id=bookings.id) AS roster_count,(SELECT COUNT(*) FROM pet_files f WHERE f.booking_id=bookings.id) AS pet_files FROM bookings WHERE status IN ('confirmed','pending','canceled','paid_conflict','paid_late') ORDER BY date DESC, created_at DESC LIMIT 300").toArray();
      let airhost = null, airhostList = null;
      try {
        if (this.env.AIRHOST_ICAL_URL) {
          const events = await this.airhostEvents({ maxAgeMs: 60000 });
          airhostList = this.airhostList(events);
          airhost = events.filter((e) => e.end >= todayJst()).length;
        }
      } catch (_) { airhost = "error"; }
      return json({ ok: true, bookings: rows, airhost: airhostList, instabase: this.instabaseStatus(), status: { ready: this.ready(), mode: this.cfg.FINCODE_ENV, keyEnv: this.cfg.KEY_ENV, payTypes: this.payLabels(this.cfg.PAY_TYPES), publish: this.publishStatus(), googlePay: this.googlePayStatus(), applePay: this.applePayStatus(), airhostEvents: airhost, fincodeKey: Boolean(this.env.FINCODE_SECRET_KEY), notify: Boolean(this.env.NOTIFY_WEBHOOK_URL), mail: this.mailReady(), remindHour: this.cfg.REMIND_HOUR }, lock: { ...this.lockStatus(), feedUrl: `${this.cfg.SITE_ORIGIN}/dayuse/api/lock.ics?k=${this.lockFeedKey()}`, leadMin: this.cfg.LOCK_LEAD_MIN, trailMin: this.cfg.LOCK_TRAIL_MIN }, stay: { checkinHour: this.cfg.STAY_CHECKIN_HOUR, checkoutHour: this.cfg.STAY_CHECKOUT_HOUR } });
    }
    if (path === "/admin/roster" && request.method === "GET") {
      const b = this.get(new URL(request.url).searchParams.get("id") || "");
      if (!b) return json({ ok: false, error: "not_found" }, 404);
      return json({ ok: true, id: b.id, required: b.guests, guests: this.rosterOf(b.id) });
    }
    if (path === "/admin/pets" && request.method === "GET") {
      const b = this.get(new URL(request.url).searchParams.get("id") || "");
      if (!b) return json({ ok: false, error: "not_found" }, 404);
      return json({ ok: true, id: b.id, state: this.petState(b), files: this.petFilesOf(b.id), purgeDate: this.petPurgeDate(b), purgeDays: this.cfg.PET_PURGE_DAYS });
    }
    if (path === "/admin/pet-file" && request.method === "GET") {
      const q = new URL(request.url).searchParams;
      const row = this.sql.exec("SELECT mime,data FROM pet_files WHERE booking_id=? AND idx=? AND kind=?", q.get("id") || "", Number(q.get("idx") || 0), q.get("type") || "").toArray()[0];
      if (!row) return json({ ok: false, error: "not_found" }, 404);
      return new Response(row.data, { headers: { "content-type": row.mime, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-disposition": "inline" } });
    }
    if (path === "/admin/roster.csv" && request.method === "GET") {
      // 表計算ソフトで開いたときに数式として動かないよう、記号で始まる値には ' を付ける
      const cell = (v) => { let t = String(v == null ? "" : v); if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`; return `"${t.replace(/"/g, '""')}"`; };
      // 数字だけの電話番号は、表計算ソフトで先頭の0が消えないよう区切りを入れる（11桁は 3-4-4）
      const tel = (v) => { const t = String(v || ""); if (/^0\d{10}$/.test(t)) return `${t.slice(0, 3)}-${t.slice(3, 7)}-${t.slice(7)}`; return /^0\d+$/.test(t) ? `'${t}` : t; };
      const when = (ms) => (ms ? new Date(ms + JST).toISOString().slice(0, 16).replace("T", " ") : "");
      const out = [["利用日", "種別", "予約番号", "予約の状態", "予約者", "番号", "氏名", "住所", "電話番号", "入力日時"].map(cell).join(",")];
      const rows = this.sql.exec("SELECT b.date,b.kind,b.nights,b.id,b.status,b.name AS booker,g.idx,g.name,g.address,g.phone,g.updated_at FROM guests g JOIN bookings b ON b.id=g.booking_id ORDER BY b.date DESC, b.id, g.idx").toArray();
      for (const r of rows) out.push([r.date, r.kind === "stay" ? `宿泊（${r.nights}泊）` : "日帰り", r.id, r.status === "confirmed" ? "確定" : r.status === "canceled" ? "キャンセル" : r.status, r.booker, r.idx, r.name, r.address, tel(r.phone), when(r.updated_at)].map(cell).join(","));
      return new Response("\ufeff" + out.join("\r\n") + "\r\n", { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="koma-dayuse-roster-${todayJst()}.csv"`, "cache-control": "no-store" } });
    }
    if (request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (_) { /* 空 */ }
      if (path === "/admin/cancel") {
        const b = this.get(String(body.id || ""));
        if (!b) return json({ ok: false, error: "not_found" }, 404);
        // 銀行振込の入金待ちなら、振込先も取り消す（取り消したあとに振り込まれないように）
        if (b.status === "pending" && b.pay_info) await this.cancelTransfer(b);
        this.sql.exec("UPDATE bookings SET status='canceled', canceled_at=? WHERE id=?", Date.now(), b.id);
        if (b.key_ref && !b.key_off_at) await this.kick(); // 玄関の鍵を無効にする
        return json({ ok: true });
      }
      if (path === "/admin/delete") {
        // キャンセル済みの予約を一覧から消す（名簿・ペットの情報と写真も一緒に消える。元に戻せない）
        const b = this.get(String(body.id || ""));
        if (!b) return json({ ok: false, error: "not_found" }, 404);
        if (b.status !== "canceled") return json({ ok: false, error: "not_canceled", message: "キャンセル済みの予約だけ削除できます。" }, 409);
        // 玄関の鍵がまだ有効なら、先に無効にする（記録を消したあとに鍵だけ残らないように）
        if (b.key_ref && !b.key_off_at) {
          try { await this.syncKeys(); } catch (err) { console.error("key sync failed", err); }
          if (!this.get(b.id).key_off_at) return json({ ok: false, error: "key_active", message: "玄関の鍵をまだ無効にできていないため、削除できません。少し待ってからもう一度お試しください。" }, 409);
        }
        this.deleteBooking(b.id);
        return json({ ok: true, deleted: 1 });
      }
      if (path === "/admin/delete-canceled") {
        // テストで作った予約の片付け用。本番環境では、1件ずつしか消せない
        if (this.cfg.FINCODE_ENV !== "test") return json({ ok: false, error: "live", message: "まとめての削除は、テスト環境のときだけ使えます。" }, 409);
        try { await this.syncKeys(); } catch (err) { console.error("key sync failed", err); }
        // 玄関の鍵がまだ有効な予約は残す
        const ids = this.sql.exec("SELECT id FROM bookings WHERE status='canceled' AND (key_ref IS NULL OR key_off_at IS NOT NULL)").toArray().map((r) => r.id);
        ids.forEach((id) => this.deleteBooking(id));
        return json({ ok: true, deleted: ids.length });
      }
      if (path === "/admin/key") {
        // 鍵の発行をやり直す（自動のやり直しが止まったあとなど）
        const b = this.get(String(body.id || ""));
        if (!b || b.status !== "confirmed") return json({ ok: false, error: "not_found", message: "確定済みの予約ではありません。" }, 404);
        if (!this.lockApi()) return json({ ok: false, error: "not_ready", message: "RemoteLOCK の API 連携が有効になっていません。" }, 409);
        if (!b.roster_done_at) return json({ ok: false, error: "not_done", message: "名簿の入力が完了していないため、鍵を発行できません。" }, 409);
        if (b.key_url) return json({ ok: true, keyUrl: b.key_url });
        try { await this.issueKey(b); } catch (err) {
          this.sql.exec("UPDATE bookings SET key_error=? WHERE id=?", String(err && err.message ? err.message : err).slice(0, 300), b.id);
          return json({ ok: false, error: "lock_error", message: "鍵を発行できませんでした。RemoteLOCK の管理画面をご確認ください。" }, 502);
        }
        await this.kick(); // 事前チェックイン完了メールを送る
        return json({ ok: true, keyUrl: this.get(b.id).key_url });
      }
      if (path === "/admin/resend") {
        const b = this.get(String(body.id || ""));
        if (!b || b.status !== "confirmed" || !b.email) return json({ ok: false, error: "not_found", message: "確定済みの予約ではありません。" }, 404);
        if (!this.mailReady()) return json({ ok: false, error: "mail_not_ready", message: "メール送信の設定がまだです。" }, 409);
        if (body.kind === "checkin" && !b.roster_done_at) return json({ ok: false, error: "not_done", message: "名簿の入力が完了していないため、送れません。" }, 409);
        const mail = body.kind === "remind" ? this.remindMail(b) : body.kind === "checkin" ? this.checkinMail(b) : this.confirmMail(b);
        try { await this.sendMail(mail); } catch (err) { return json({ ok: false, error: "mail_failed", message: `送信できませんでした: ${String(err && err.message ? err.message : err).slice(0, 200)}` }, 502); }
        this.sql.exec(`UPDATE bookings SET ${body.kind === "remind" ? "remind_mail_at" : body.kind === "checkin" ? "checkin_mail_at" : "confirm_mail_at"}=?, mail_attempts=0, mail_error=NULL WHERE id=?`, Date.now(), b.id);
        await this.ensureMailScheduled();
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
// Apple Pay のドメイン認証ファイル（Apple がこの場所を見に来る）
const APPLE_ASSOCIATION = "/.well-known/apple-developer-merchantid-domain-association.txt";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const stub = () => env.BOOKINGS.get(env.BOOKINGS.idFromName("koma-house"));
    if (url.pathname.startsWith("/dayuse/api/")) {
      if (url.pathname.startsWith("/dayuse/api/_")) return new Response("Not found", { status: 404 }); // 内部用
      return stub().fetch(request);
    }
    if (url.pathname.startsWith("/.well-known/")) {
      // Apple の認証ファイルは、拡張子なしで取りに来た場合も同じファイルを返す
      const isAssoc = url.pathname === APPLE_ASSOCIATION || url.pathname === APPLE_ASSOCIATION.replace(/\.txt$/, "");
      return env.ASSETS.fetch(isAssoc ? new Request(new URL(APPLE_ASSOCIATION, url), { method: request.method === "HEAD" ? "HEAD" : "GET" }) : request);
    }
    return env.ASSETS.fetch(request);
  },
  // 定期実行（wrangler.jsonc の triggers）: インスタベースとの空き状況の連携
  async scheduled(event, env, ctx) {
    ctx.waitUntil(env.BOOKINGS.get(env.BOOKINGS.idFromName("koma-house")).fetch("https://internal/dayuse/api/_instabase").then((r) => r.text()));
  },
};
