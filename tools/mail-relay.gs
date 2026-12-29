/**
 * KOMA HOUSE：自動メールの送信と、インスタベース用カレンダーの読み書きを行うスクリプト（Google Apps Script）
 *
 * 予約サイト（Cloudflare）から届いた内容を、このスクリプトを設置した Google アカウント
 * （info@koma-house.com）のメールとして送信します。
 *
 * 設置手順
 *  1. info@koma-house.com でログインし、https://script.google.com で「新しいプロジェクト」を作る
 *  2. このファイルの中身をすべて貼り付けて保存する
 *  3. 左の歯車「プロジェクトの設定」→「スクリプト プロパティ」に
 *     プロパティ MAIL_SECRET、値に長い合言葉（英数字32文字以上）を登録する
 *  4. 右上「デプロイ」→「新しいデプロイ」→ 種類「ウェブアプリ」
 *     実行ユーザー「自分」、アクセスできるユーザー「全員」でデプロイし、アクセスを承認する
 *  5. 表示されたウェブアプリのURL（…/exec）を Cloudflare の MAIL_WEBHOOK_URL に、
 *     手順3の合言葉を MAIL_WEBHOOK_SECRET に登録する
 *
 * 更新手順（このファイルの内容が変わったとき）
 *  1. スクリプトの中身を、このファイルの内容にすべて置き換えて保存する
 *  2. 右上「デプロイ」→「デプロイを管理」→ 鉛筆（編集）→ バージョン「新バージョン」→「デプロイ」
 *     （「新しいデプロイ」を選ぶと URL が変わり、メールが送れなくなるので注意）
 *
 *  ※ 新しい権限が必要な更新（カレンダーの読み書きなど）では、デプロイの前に、エディタで関数「setup」を選んで「実行」し、
 *    権限を承認してください。承認せずにデプロイすると、メールも送れなくなります。
 *
 * 合言葉が一致しない依頼は送信しません。合言葉はこのファイルには書かないでください。
 */
function doPost(e) {
  var out = function (obj) {
    return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
  };
  try {
    var secret = PropertiesService.getScriptProperties().getProperty('MAIL_SECRET');
    var d = JSON.parse(e.postData.contents);
    if (!secret || d.secret !== secret) return out({ ok: false, error: 'unauthorized' });
    if (d.action === 'calendar') return out(syncCalendar(d));
    if (!d.to || !d.subject || !d.text) return out({ ok: false, error: 'bad_request' });
    var options = { name: d.name || 'KOMA HOUSE' };
    if (d.replyTo) options.replyTo = d.replyTo;
    if (d.bcc) options.bcc = d.bcc;
    // 文字だけのメールは、Gmail が送信時に約78文字幅で改行を入れてしまうため、HTML 形式も付ける
    options.htmlBody = toHtml(d.text);
    MailApp.sendEmail(d.to, d.subject, d.text, options);
    return out({ ok: true, remaining: MailApp.getRemainingDailyQuota() });
  } catch (err) {
    return out({ ok: false, error: String(err) });
  }
}

// 本文（文字だけ）を HTML にする。改行は元の位置だけに入れ、URL とメールアドレスはリンクにする
function toHtml(text) {
  var esc = function (v) {
    return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  };
  var link = /https?:\/\/[A-Za-z0-9\-._~:\/?#@!$&*+,;=%]*[A-Za-z0-9\-_~\/#=&%]|[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g;
  var src = String(text).replace(/\r\n?/g, '\n'), html = '', last = 0, m;
  while ((m = link.exec(src))) {
    var href = /^https?:/.test(m[0]) ? m[0] : 'mailto:' + m[0];
    html += esc(src.slice(last, m.index)) + '<a href="' + esc(href) + '" style="word-break:break-all">' + esc(m[0]) + '</a>';
    last = m.index + m[0].length;
  }
  html += esc(src.slice(last));
  return '<div style="font-size:14px;line-height:1.7">' + html.replace(/\n/g, '<br>') + '</div>';
}

// 権限の承認と、カレンダーの用意（エディタから1回だけ実行する）
function setup() {
  ScriptApp.requireAllScopes(ScriptApp.AuthMode.FULL); // 足りない権限があれば、承認の画面を出す
  MailApp.getRemainingDailyQuota();
  var cal = getCalendar('インスタベース連携');
  Logger.log('カレンダー「' + cal.getName() + '」を使えます（' + Session.getEffectiveUser().getEmail() + '）');
}

function getCalendar(name) {
  var own = CalendarApp.getOwnedCalendarsByName(name);
  return own.length ? own[0] : CalendarApp.createCalendar(name, { timeZone: 'Asia/Tokyo' });
}

// インスタベース用カレンダーの読み書き
//   closed: 受け付けない時間 [[開始, 終了], …]（ミリ秒）。目印を付けた予定だけを、この内容に合わせて作り直す。null のときは書き換えない
//   返す events: 目印のない予定（インスタベースが書き込んだ予約や、手で入れた予定）
function syncCalendar(d) {
  var MARK = 'koma-house:auto';
  if (!d.calendar || !d.from || !d.to) return { ok: false, error: 'bad_request' };
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return { ok: false, error: 'busy' };
  try {
    var cal = getCalendar(String(d.calendar));
    var want = {}, events = [], added = 0, removed = 0;
    if (d.closed) d.closed.forEach(function (r) { want[Number(r[0]) + '-' + Number(r[1])] = r; });
    cal.getEvents(new Date(Number(d.from)), new Date(Number(d.to))).forEach(function (ev) {
      var allDay = ev.isAllDayEvent();
      if (!allDay && ev.getDescription().indexOf(MARK) === 0) {
        if (!d.closed) return;
        var key = ev.getStartTime().getTime() + '-' + ev.getEndTime().getTime();
        if (want[key]) { delete want[key]; return; }
        ev.deleteEvent();
        removed++;
        return;
      }
      var ymd = function (t) { return Utilities.formatDate(t, cal.getTimeZone(), 'yyyy-MM-dd'); };
      events.push({
        id: ev.getId(), title: ev.getTitle(), allDay: allDay,
        start: allDay ? ymd(ev.getAllDayStartDate()) : ev.getStartTime().getTime(),
        end: allDay ? ymd(ev.getAllDayEndDate()) : ev.getEndTime().getTime()
      });
    });
    Object.keys(want).forEach(function (key) {
      var r = want[key];
      cal.createEvent('受付不可（自動）', new Date(Number(r[0])), new Date(Number(r[1])), { description: MARK + '\n予約サイトから自動で作った予定です。手で消しても、約10分後に作り直されます。' });
      added++;
    });
    return { ok: true, events: events, added: added, removed: removed };
  } finally {
    lock.releaseLock();
  }
}
