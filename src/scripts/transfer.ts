// 銀行振込（バーチャル口座）の案内。予約ページ（日帰り・宿泊）で共通に使う。
export type Transfer = {
  bankName: string;
  branchCode: string;
  branchName: string;
  accountNumber: string;
  accountName: string;
  amount: number;
  deadline: string;
};
export type TransferConfig = { termDays: number; cutoffDays?: number } | null | undefined;

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] as string);

/** 決済画面で銀行振込を選んで戻ってきたときに出す、振込先の案内 */
export function transferHtml(t: Transfer): string {
  const rows = [
    t.bankName ? `銀行名：${esc(t.bankName)}` : "",
    `支店名：${esc(t.branchName)}${t.branchCode ? `（支店コード ${esc(t.branchCode)}）` : ""}`,
    `口座番号：${esc(t.accountNumber)}`,
    `口座名義：${esc(t.accountName)}`,
    `お振込金額：${Number(t.amount).toLocaleString("ja-JP")}円`,
    `お振込期限：${esc(t.deadline)} まで`,
  ].filter(Boolean);
  return [
    "<strong>お申込みを受け付けました。ご予約はまだ確定していません。</strong>",
    "下記の口座へお振込みください。ご入金を確認でき次第、ご予約確定のメールをお送りします。",
    "",
    ...rows,
    "",
    "同じ内容をメールでもお送りしています。期限までにご入金を確認できない場合、お申込みは自動的にキャンセルとなります。",
    "お振込金額は上記と同じ金額でお願いします。振込手数料はお客様のご負担となります。",
  ].join("<br />");
}

/** 支払い方法の案内に、銀行振込の説明を足す（銀行振込を選べる設定のときだけ） */
export function fillTransferNotes(cfg: TransferConfig): void {
  if (!cfg) return;
  const limit = cfg.cutoffDays ? `ご利用日の${cfg.cutoffDays}日前までのお申込みに限り、` : "";
  document.querySelectorAll<HTMLElement>("[data-transfer-note]").forEach((el) => {
    el.textContent = `${limit}銀行振込もお選びいただけます。銀行振込の場合は、お申込みの${cfg.termDays}日後までにお振込みいただき、ご入金の確認をもってご予約の確定となります。`;
  });
  document.querySelectorAll<HTMLElement>("[data-transfer-list]").forEach((el) => {
    el.textContent = `銀行振込（${limit}お選びいただけます。お申込みの${cfg.termDays}日後までにお振込みください。振込手数料はお客様のご負担となります）`;
    el.insertAdjacentHTML("afterend", "<br />");
  });
}
