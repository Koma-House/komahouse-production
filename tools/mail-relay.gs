/**
 * KOMA HOUSE 日帰り予約：自動メールの送信用スクリプト（Google Apps Script）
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
    if (!d.to || !d.subject || !d.text) return out({ ok: false, error: 'bad_request' });
    var options = { name: d.name || 'KOMA HOUSE' };
    if (d.replyTo) options.replyTo = d.replyTo;
    if (d.bcc) options.bcc = d.bcc;
    MailApp.sendEmail(d.to, d.subject, d.text, options);
    return out({ ok: true, remaining: MailApp.getRemainingDailyQuota() });
  } catch (err) {
    return out({ ok: false, error: String(err) });
  }
}
