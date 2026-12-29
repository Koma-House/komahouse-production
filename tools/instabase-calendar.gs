/**
 * KOMA HOUSE：インスタベース（時間貸し）と予約サイトの空き状況をつなぐスクリプト（Google Apps Script）
 *
 * contact@koma-house.com の Google カレンダー「インスタベース連携」を5分おきに読み書きします。
 *   - インスタベースが書き込んだ予約を読み取り、予約サイトに届ける（宿泊・日帰りの受付が止まる）
 *   - 予約サイトから「時間貸しを受け付けない時間」を受け取り、カレンダーに書く（インスタベースの受付が止まる）
 *
 * 設置手順
 *  1. contact@koma-house.com でログインし、https://script.google.com で「新しいプロジェクト」を作る
 *  2. このファイルの中身をすべて貼り付けて保存する
 *  3. 左の歯車「プロジェクトの設定」→「スクリプト プロパティ」に
 *       プロパティ SITE_URL、値に予約管理ページの「インスタベース」の欄に出ているURL を登録する
 *  4. エディタで関数「setup」を選んで「実行」し、表示された権限をすべて許可する（カレンダーと、5分おきの自動実行が用意される）
 *  ※「デプロイ」は不要です。止めたいときは、左の時計「トリガー」から sync を削除してください。
 *
 * SITE_URL には鍵が含まれるため、このファイルには書かないでください。
 */
var CALENDAR_NAME = 'インスタベース連携';
var MARK = 'koma-house:auto'; // このスクリプトが作った予定の目印（説明欄の先頭）
var DAYS = 75; // 何日先までの予定を見るか

function setup() {
  ScriptApp.requireAllScopes(ScriptApp.AuthMode.FULL); // 足りない権限があれば、承認の画面を出す
  getCalendar();
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'sync') ScriptApp.deleteTrigger(t); });
  sync();
  ScriptApp.newTrigger('sync').timeBased().everyMinutes(5).create();
  Logger.log('完了: カレンダー「' + CALENDAR_NAME + '」との連携を始めました');
}

function getCalendar() {
  var own = CalendarApp.getOwnedCalendarsByName(CALENDAR_NAME);
  return own.length ? own[0] : CalendarApp.createCalendar(CALENDAR_NAME, { timeZone: 'Asia/Tokyo' });
}

function sync() {
  var props = PropertiesService.getScriptProperties(), url = props.getProperty('SITE_URL');
  if (!url) throw new Error('スクリプト プロパティに SITE_URL が登録されていません');
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return; // 前の回がまだ動いている
  try {
    var cal = getCalendar(), tz = 'Asia/Tokyo';
    var from = new Date(Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd') + 'T00:00:00+09:00');
    var mine = [], events = [];
    cal.getEvents(from, new Date(from.getTime() + DAYS * 86400000)).forEach(function (ev) {
      var allDay = ev.isAllDayEvent(), detail = ev.getDescription() || '';
      if (!allDay && detail.indexOf(MARK) === 0) { mine.push(ev); return; }
      var ymd = function (t) { return Utilities.formatDate(t, tz, 'yyyy-MM-dd'); };
      events.push({
        id: ev.getId(), title: ev.getTitle(), detail: detail, allDay: allDay,
        start: allDay ? ymd(ev.getAllDayStartDate()) : ev.getStartTime().getTime(),
        end: allDay ? ymd(ev.getAllDayEndDate()) : ev.getEndTime().getTime()
      });
    });
    var res = UrlFetchApp.fetch(url, {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      payload: JSON.stringify({ from: from.getTime(), events: events, error: props.getProperty('LAST_ERROR') || '' })
    });
    var data = null;
    try { data = JSON.parse(res.getContentText()); } catch (e) { /* 下で断る */ }
    if (res.getResponseCode() !== 200 || !data || !data.ok) throw new Error('予約サイトの応答が正しくありません（' + res.getResponseCode() + '）。SITE_URL をご確認ください');
    if (!data.closed) return; // AirHost を読めなかった回は、書き換えない
    try {
      writeClosed(cal, mine, data.closed);
      if (props.getProperty('LAST_ERROR')) props.deleteProperty('LAST_ERROR');
    } catch (e) {
      props.setProperty('LAST_ERROR', String(e).slice(0, 200)); // 次の回に予約サイトへ知らせる
      throw e;
    }
  } finally {
    lock.releaseLock();
  }
}

// 目印を付けた予定を、受け付けない時間に合わせる（同じ時間のものは残し、違うものだけを作り直す）
function writeClosed(cal, mine, closed) {
  var want = {};
  closed.forEach(function (r) { want[r[0] + '-' + r[1]] = r; });
  var old = mine.filter(function (ev) {
    var key = ev.getStartTime().getTime() + '-' + ev.getEndTime().getTime();
    if (!want[key]) return true;
    delete want[key];
    return false;
  });
  // 先に新しいものを作ってから、古いものを消す（途中で受付が開かないように）
  Object.keys(want).forEach(function (key) {
    cal.createEvent('受付不可（自動）', new Date(want[key][0]), new Date(want[key][1]), { description: MARK + '\n予約サイトから自動で作った予定です。手で消しても、数分後に作り直されます。' });
  });
  old.forEach(function (ev) { ev.deleteEvent(); });
}
