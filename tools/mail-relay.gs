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
 * 更新手順（このファイルの内容が変わったとき）
 *  1. スクリプトの中身を、このファイルの内容にすべて置き換えて保存する
 *  2. 右上「デプロイ」→「デプロイを管理」→ 鉛筆（編集）→ バージョン「新バージョン」→「デプロイ」
 *     （「新しいデプロイ」を選ぶと URL が変わり、メールが送れなくなるので注意）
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
