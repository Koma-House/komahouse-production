// 宿泊予約ページ（/stay/）。人数と日程を選ぶと料金を計算し、予約者情報を入力して決済（fincode）へ進む。
// 料金はここでも計算して表示するが、決済する金額はサーバー（worker/index.js の stayQuote）が計算したものを使う。
import { mountApplePay, type ApplePayConfig } from "./applepay";
import { transferHtml, fillTransferNotes, type TransferConfig } from "./transfer";
import { mountGooglePay, type GooglePayConfig } from "./googlepay";

type Night = { date: string; dow: number; holiday: boolean; peak: boolean; seasonRate: number; status: "open" | "full" | "closed" | "upcoming"; earlyOk: boolean };
type StayConfig = {
  checkinHour: number;
  checkoutHour: number;
  maxGuests: number;
  maxNights: number;
  tiers: [number, number][];
  peakRate: number;
  peakRateLarge: number;
  earlyDays: number;
  earlyRate: number;
  longOff: number;
  advanceMinGuests: number;
  advanceDays: number;
  advanceOff: number;
  windowDays: number;
  earlyMaxHours: number;
  earlyPerHour: number;
};
type Config = { mode: "test" | "live"; petFee: number; petFeeLarge: number; stay: StayConfig; googlePay?: GooglePayConfig | null; applePay?: ApplePayConfig | null };
type Line = { date: string; price: number; tags: string[] };

const API = "/dayuse/api";
const DOW = ["日", "月", "火", "水", "木", "金", "土"];
const yen = (n: number) => `${n.toLocaleString("ja-JP")}円`;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;

const toMs = (ymd: string) => Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10));
const addDays = (ymd: string, n: number) => new Date(toMs(ymd) + n * 86400000).toISOString().slice(0, 10);
const diffDays = (a: string, b: string) => Math.round((toMs(b) - toMs(a)) / 86400000);
const label = (ymd: string) => {
  const [, m, d] = ymd.split("-").map(Number);
  return `${m}月${d}日（${DOW[new Date(toMs(ymd)).getUTCDay()]}）`;
};

export async function stay_init() {
  const page = document.getElementById("pageContainer");
  const calendar = $("st-calendar");
  const booking = $("st-booking");
  const loading = $("st-loading");
  const form = $<HTMLFormElement>("st-form");
  if (!page || !calendar || !booking || !loading || !form) return;
  const engine = page.dataset.engine || "";

  const params = new URLSearchParams(location.search);
  const contact = `ご予約・お問い合わせは <a href="mailto:info@koma-house.com">info@koma-house.com</a> または<a href="https://lin.ee/tYnh42z" target="_blank" rel="noopener noreferrer">公式LINE</a>までご連絡ください。`;
  const message = $("st-message")!;
  const showMessage = (html: string) => {
    message.innerHTML = html;
    message.classList.remove("js--none");
  };
  // オンライン予約を出せないときの案内（切り替えが済むまでは、これまでの予約画面へ案内する）
  const closed = (lead: string) => {
    loading.classList.add("js--none");
    showMessage(`${lead}${engine ? `<br /><a class="mainButton --bg_black --border_black duForm_submit" href="${engine}" target="_blank" rel="noopener noreferrer">予約画面を開く</a>` : `<br />${contact}`}`);
  };

  // 決済画面から戻ってきたときの案内
  const pay = params.get("pay");
  if (pay === "canceled") {
    showMessage("お支払いを中止しました。ご予約は確定していません。もう一度お手続きいただく場合は、下のカレンダーから日程をお選びください。");
  } else if (pay === "failed") {
    showMessage("お支払いを完了できませんでした。ご予約は確定していません。カードの状況をご確認いただくか、別のお支払い方法でもう一度お試しください。");
  } else if (pay === "conflict") {
    showMessage(`お支払いは完了しましたが、ご予約の確定ができませんでした。担当者よりご連絡いたします。お急ぎの場合は <a href="mailto:info@koma-house.com">info@koma-house.com</a> または<a href="https://lin.ee/tYnh42z" target="_blank" rel="noopener noreferrer">公式LINE</a>までご連絡ください。`);
  } else if (pay === "transfer" && params.get("b") && params.get("k")) {
    // 決済画面で銀行振込を選んで戻ってきたとき: 振込先を案内する（入金を確認するまで、予約は確定しない）
    const lost = `お申込みの状況を確認できませんでした。お振込みのご案内メールをご確認ください。${contact}`;
    try {
      const d = await (await fetch(`${API}/booking?b=${encodeURIComponent(params.get("b")!)}&k=${encodeURIComponent(params.get("k")!)}`)).json();
      if (d.ok && d.booking.status === "confirmed") {
        location.replace(`/stay/thanks/?b=${d.booking.id}&k=${params.get("k")}`);
        return;
      }
      if (d.ok && d.booking.transfer) showMessage(transferHtml(d.booking.transfer));
      else if (d.ok && d.booking.status === "expired") showMessage("お振込期限までにご入金を確認できなかったため、このお申込みはキャンセルとなりました。あらためてご利用をご希望の場合は、下のカレンダーから日程をお選びください。");
      else showMessage(lost);
    } catch {
      showMessage(lost);
    }
  } else if ((pay === "pending" || pay === "processing") && params.get("b") && params.get("k")) {
    const statusUrl = `${API}/booking?b=${encodeURIComponent(params.get("b")!)}&k=${encodeURIComponent(params.get("k")!)}`;
    const toThanks = (id: string) => location.replace(`/stay/thanks/?b=${id}&k=${params.get("k")}`);
    // お支払いは済んでいて、確定の反映を待っているとき（Amazon Pay など）。確認できたら完了ページへ進む
    const waitForPayment = () => {
      showMessage("お支払いの確認中です。確認でき次第、ご予約の完了ページへ進みます。このページを閉じても、確定しましたら予約完了メールをお送りします。");
      let tries = 0;
      const timer = window.setInterval(async () => {
        tries += 1;
        try {
          const d = await (await fetch(statusUrl)).json();
          if (d.ok && d.booking.status === "confirmed") {
            window.clearInterval(timer);
            toThanks(d.booking.id);
            return;
          }
          if (d.ok && d.booking.status !== "pending") {
            window.clearInterval(timer);
            showMessage(`お支払いの完了を確認できませんでした。ご予約は確定していません。${contact}`);
            return;
          }
        } catch {
          /* 次の回で確かめ直す */
        }
        if (tries >= 36) {
          window.clearInterval(timer);
          showMessage(`お支払いの確認に時間がかかっています。確定しましたら予約完了メールをお送りします。しばらくたっても届かない場合はお問い合わせください。${contact}`);
        }
      }, 5000);
    };
    try {
      const r = await fetch(statusUrl);
      const data = await r.json();
      if (data.ok && data.booking.status === "confirmed") {
        toThanks(data.booking.id);
        return;
      }
      if (data.ok && data.booking.processing) {
        waitForPayment();
      } else {
        const resume = data.ok && data.booking.resumeUrl ? `<br /><a href="${data.booking.resumeUrl}">お支払いを続ける</a>` : "";
        showMessage(`お支払いの完了を確認できませんでした。ご予約はまだ確定していません。${resume}`);
      }
    } catch {
      showMessage("お支払いの完了を確認できませんでした。ご予約はまだ確定していません。");
    }
  }
  // 決済画面から戻ったときは、案内が見える位置まで移動する
  if (pay) window.setTimeout(() => document.getElementById("st-message")?.scrollIntoView({ block: "center" }), 300);

  let nights: Night[] = [];
  let today = "";
  let config: Config;
  let bookable = false;
  // 一般公開の前は、確認用のURL（?preview）でだけ予約画面を出す。本番環境では合言葉つきのURLが必要（サーバー側で確かめる）
  const preview = params.get("preview");
  let access: "open" | "preview" | "closed" = "closed";
  try {
    const res = await fetch(`${API}/stay${preview === null ? "" : `?preview=${encodeURIComponent(preview)}`}`, { headers: { accept: "application/json" } });
    const data = await res.json();
    access = data.access ?? "closed";
    if (!data.ok || !data.ready || !data.nights.length) throw new Error("not ready");
    nights = data.nights;
    today = data.today;
    config = data.config;
    bookable = Boolean(data.bookable);
  } catch {
    closed("ただいま、空き状況を表示できません。");
    return;
  }
  if (!bookable || access === "closed") {
    if (pay) loading.classList.add("js--none");
    else closed("このページからのオンライン予約は、ただいま準備中です。");
    return;
  }
  loading.classList.add("js--none");
  if (access === "preview" && !pay) {
    showMessage(config.mode === "live" ? "【確認用】一般公開前の確認用ページです。<strong>実際に決済されます。</strong>" : "【確認用】テスト環境で表示しています。実際の決済は行われません。");
  }
  booking.classList.remove("js--none");
  const S = config.stay;

  const byDate = new Map(nights.map((n) => [n.date, n]));
  const isOpen = (ymd: string) => byDate.get(ymd)?.status === "open";
  const rangeOpen = (from: string, to: string) => {
    for (let d = from; d < to; d = addDays(d, 1)) if (!isOpen(d)) return false;
    return true;
  };

  // ---- 人数
  const guestsSel = $<HTMLSelectElement>("st-guests")!;
  for (let g = 1; g <= S.maxGuests; g++) guestsSel.add(new Option(`${g}名`, String(g), g === 2, g === 2));
  const guests = () => Number(guestsSel.value);

  // ---- 料金（サーバーの stayQuote と同じ計算）
  const baseFor = (g: number) => (S.tiers.find(([max]) => g <= max) ?? S.tiers[S.tiers.length - 1])[1];
  const isEarly = (checkIn: string, g: number) => g <= 3 && diffDays(today, checkIn) > S.earlyDays;
  function quote(checkIn: string, count: number, g: number): Line[] {
    const early = isEarly(checkIn, g);
    const advance = g >= S.advanceMinGuests && diffDays(today, checkIn) >= S.advanceDays; // 早期割（5名以上・30日以上前）
    const lines: Line[] = [];
    for (let i = 0; i < count; i++) {
      const date = addDays(checkIn, i);
      const n = byDate.get(date);
      const tags: string[] = [];
      let p = baseFor(g);
      if (n?.peak) {
        const rate = g >= 5 ? S.peakRateLarge : S.peakRate;
        p = (p * (100 + rate)) / 100;
        tags.push(`金・土・祝前日 +${rate}%`);
      }
      if (n?.seasonRate) {
        p = (p * (100 + n.seasonRate)) / 100;
        tags.push(`ハイシーズン +${n.seasonRate}%`);
      }
      if (early) {
        p = (p * (100 + S.earlyRate)) / 100;
        tags.push(`${S.earlyDays + 1}日以上前のご予約 +${S.earlyRate}%`);
      }
      if (advance && !n?.peak) {
        p = (p * (100 - S.advanceOff)) / 100;
        tags.push(`早期割 ${S.advanceOff}%オフ`);
      }
      if (i >= 1) {
        p = (p * (100 - S.longOff)) / 100;
        tags.push(`連泊 ${S.longOff}%オフ`);
      }
      lines.push({ date, price: Math.round(p), tags });
    }
    return lines;
  }

  let checkIn: string | null = null;
  let checkOut: string | null = null;

  const months = [...new Set(nights.map((n) => n.date.slice(0, 7)))];
  const firstOpen = nights.find((n) => n.status === "open");
  let monthIndex = Math.max(0, months.indexOf((firstOpen ?? nights[0]).date.slice(0, 7)));
  const monthLabel = $("st-cal-month")!;
  const prevBtn = $<HTMLButtonElement>("st-cal-prev")!;
  const nextBtn = $<HTMLButtonElement>("st-cal-next")!;

  // チェックイン日だけ選んだ状態で、チェックアウト日として選べる日か
  const canCheckOut = (ymd: string) =>
    !!checkIn && !checkOut && ymd > checkIn && diffDays(checkIn, ymd) <= S.maxNights && rangeOpen(checkIn, ymd);

  function renderMonth() {
    const ym = months[monthIndex];
    const [y, mo] = ym.split("-").map(Number);
    const g = guests();
    monthLabel.textContent = `${y}年${mo}月`;
    prevBtn.disabled = monthIndex === 0;
    nextBtn.disabled = monthIndex === months.length - 1;
    calendar!.textContent = "";
    const blank = (cls: string, text = "") => {
      const el = document.createElement("span");
      el.className = `duCal_cell ${cls}`;
      if (text) el.innerHTML = `<span class="duCal_date">${text}</span><span class="duCal_mark">&nbsp;</span><span class="duCal_price">&nbsp;</span>`;
      calendar!.appendChild(el);
    };
    const lead = (new Date(Date.UTC(y, mo - 1, 1)).getUTCDay() + 6) % 7;
    for (let i = 0; i < lead; i++) blank("--blank");
    const inMonth = nights.filter((n) => n.date.startsWith(ym));
    const firstDay = Number(inMonth[0].date.slice(8));
    for (let d = 1; d < firstDay; d++) blank("--closed --past", `${mo}/${d}`);
    inMonth.forEach((night) => {
      const [, m, d] = night.date.split("-").map(Number);
      const open = night.status === "open";
      const upcoming = night.status === "upcoming";
      const asOut = canCheckOut(night.date); // 満室の日でも、チェックアウト日としては選べる
      const isIn = checkIn === night.date;
      const isOut = checkOut === night.date;
      const inRange = !!checkIn && !!checkOut && night.date > checkIn && night.date < checkOut;
      const cell = document.createElement("button");
      cell.type = "button";
      const holidayColor = night.dow === 0 || night.dow === 6 || night.holiday;
      cell.className = `duCal_cell --${night.status}${holidayColor ? " --holiday" : ""}${isIn || isOut ? " --selected" : ""}${inRange ? " --inrange" : ""}${asOut && !open ? " --outonly" : ""}`;
      cell.disabled = !(open || asOut);
      // 満室の日でもチェックアウト日として選べるときは、×ではなく「OUT」と表示する
      const textMark = isIn || isOut || (asOut && !open);
      const mark = isIn ? "IN" : textMark ? "OUT" : open ? "○" : upcoming ? "－" : "×";
      const price = open ? quote(night.date, 1, g)[0].price : 0;
      const state = isIn ? "チェックイン日" : isOut ? "チェックアウト日" : open ? `ご宿泊いただけます ${yen(price)}` : asOut ? "チェックアウト日として選べます" : upcoming ? "受付前" : "ご宿泊いただけません";
      cell.setAttribute("aria-label", `${label(night.date)} ${state}`);
      cell.innerHTML = `<span class="duCal_date">${m}/${d}</span><span class="duCal_mark${textMark ? " --text" : ""}">${mark}</span><span class="duCal_price">${open ? yen(price) : upcoming ? "受付前" : "&nbsp;"}</span>`;
      cell.addEventListener("click", () => pick(night.date));
      calendar!.appendChild(cell);
    });
  }

  const hint = $("st-hint")!;
  const dates = $("st-dates")!;
  const actions = $("st-actions")!;
  const outIn = $("st-in")!;
  const outOut = $("st-out")!;
  const outNights = $("st-nights")!;
  const guestsLabel = $("st-guests-label")!;
  const total = $("st-total")!;
  const breakdown = $("st-breakdown")!;
  const submit = $<HTMLButtonElement>("st-submit")!;
  const petsSmall = $<HTMLSelectElement>("st-pets-small")!;
  const petsLarge = $<HTMLSelectElement>("st-pets-large")!;
  const petAgreeWrap = $("st-agree-pet-wrap")!;
  const petAgree = $<HTMLInputElement>("st-agree-pet")!;
  const earlySel = $<HTMLSelectElement>("st-early")!;
  const earlyNote = $("st-early-note")!;
  const inTime = $("st-in-time")!;
  for (let h = 1; h <= S.earlyMaxHours; h++) earlySel.add(new Option(`${S.checkinHour - h}:00から入室（+${yen(h * S.earlyPerHour)}）`, String(h)));
  let amount = 0;

  function updateTotal() {
    const ps = Number(petsSmall.value), pl = Number(petsLarge.value);
    const hasPets = ps + pl > 0;
    petAgreeWrap.classList.toggle("js--none", !hasPets);
    if (!hasPets) petAgree.checked = false;
    if (!checkIn || !checkOut) return;
    const g = guests();
    const count = diffDays(checkIn, checkOut);
    const lines = quote(checkIn, count, g);
    const petFee = (ps * config.petFee + pl * config.petFeeLarge) * count;
    // アーリーチェックインは、前日にご利用がない日だけ選べる
    const earlyOk = byDate.get(checkIn)?.earlyOk === true;
    if (!earlyOk) earlySel.value = "0";
    earlySel.disabled = !earlyOk;
    earlyNote.classList.toggle("js--none", earlyOk);
    const earlyHours = Number(earlySel.value);
    const earlyFee = earlyHours * S.earlyPerHour;
    inTime.textContent = `${S.checkinHour - earlyHours}:00〜`;
    amount = lines.reduce((sum, l) => sum + l.price, 0) + petFee + earlyFee;
    guestsLabel.textContent = `${g}名`;
    total.textContent = yen(amount);
    breakdown.textContent = "";
    const add = (left: string, right: string, sub = "") => {
      const li = document.createElement("li");
      const a = document.createElement("span");
      a.textContent = left;
      if (sub) {
        const s = document.createElement("small");
        s.textContent = sub;
        a.appendChild(s);
      }
      const b = document.createElement("span");
      b.textContent = right;
      li.append(a, b);
      breakdown.appendChild(li);
    };
    lines.forEach((l, i) => add(`${i + 1}泊目　${label(l.date)}`, yen(l.price), l.tags.join("／")));
    if (earlyFee) add(`アーリーチェックイン　${S.checkinHour - earlyHours}:00から入室`, yen(earlyFee));
    if (petFee) add(`ペット同伴　${ps + pl}頭 × ${count}泊`, yen(petFee));
  }

  function update() {
    const done = !!checkIn && !!checkOut;
    hint.textContent = !checkIn ? "チェックイン日をお選びください。" : !checkOut ? `チェックイン：${label(checkIn)}　つづけて、チェックアウト日をお選びください（最大${S.maxNights}泊）。` : "";
    hint.classList.toggle("js--none", done);
    dates.classList.toggle("js--none", !done);
    actions.classList.toggle("js--none", !done);
    if (done) {
      outIn.textContent = label(checkIn!);
      outOut.textContent = label(checkOut!);
      outNights.textContent = `${diffDays(checkIn!, checkOut!)}泊`;
    }
    const wasHidden = form!.classList.contains("js--none");
    form!.classList.toggle("js--none", !done);
    updateTotal();
    renderMonth();
    if (done && wasHidden) $("st-summary")!.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function pick(ymd: string) {
    if (canCheckOut(ymd)) {
      checkOut = ymd;
    } else if (isOpen(ymd)) {
      // 選びなおし（チェックイン日より前の日、または間に満室の日があるとき）
      checkIn = ymd;
      checkOut = null;
    } else {
      return;
    }
    update();
  }

  prevBtn.addEventListener("click", () => { if (monthIndex > 0) { monthIndex--; renderMonth(); } });
  nextBtn.addEventListener("click", () => { if (monthIndex < months.length - 1) { monthIndex++; renderMonth(); } });
  $("st-reset")!.addEventListener("click", () => {
    checkIn = null;
    checkOut = null;
    update();
  });
  guestsSel.addEventListener("change", () => { updateTotal(); renderMonth(); });
  earlySel.addEventListener("change", updateTotal);
  petsSmall.addEventListener("change", updateTotal);
  petsLarge.addEventListener("change", updateTotal);
  update();
  if (!firstOpen) showMessage(`ただいま、ご宿泊いただける日がありません。${contact}`);

  function setErrors(errors: Record<string, string>) {
    form!.querySelectorAll<HTMLElement>("[data-error]").forEach((el) => {
      el.textContent = errors[el.dataset.error!] ?? "";
    });
  }

  // 予約を送信する。extra は Google Pay・Apple Pay で支払うときの追加項目（トークン・金額）。
  // 成功したら移動先のURLを返す（go が false のときは移動せずに返すだけ。Apple Pay は支払いシートを閉じてから移動する）
  async function send(extra: Record<string, unknown> = {}, go = true): Promise<string | null> {
    if (!checkIn || !checkOut) return null;
    setErrors({});
    const fd = new FormData(form!);
    const payload = {
      kind: "stay",
      date: checkIn,
      nights: diffDays(checkIn, checkOut),
      guests: guests(),
      earlyHours: Number(earlySel.value),
      amount,
      name: String(fd.get("name") ?? "").trim(),
      email: String(fd.get("email") ?? "").trim(),
      phone: String(fd.get("phone") ?? "").trim(),
      address: String(fd.get("address") ?? "").trim(),
      petsSmall: Number(fd.get("petsSmall")),
      petsLarge: Number(fd.get("petsLarge")),
      agreePet: petAgree.checked,
      note: String(fd.get("note") ?? "").trim(),
      agree: $<HTMLInputElement>("st-agree")!.checked,
      preview: preview ?? undefined,
      ...extra,
    };
    submit.disabled = true;
    const text = submit.textContent;
    submit.textContent = "お手続き中です…";
    try {
      const res = await fetch(`${API}/book`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      const data = await res.json();
      if (data.ok && data.redirect) {
        if (go) location.href = data.redirect;
        else {
          submit.disabled = false;
          submit.textContent = text;
        }
        return data.redirect as string;
      }
      setErrors({ ...(data.errors ?? {}), form: data.errors ? "入力内容をご確認ください。" : (data.message ?? "エラーが発生しました。時間をおいてお試しください。") });
      if (data.error === "unavailable") {
        // 埋まった日程を「満室」にして描き直す
        for (let d = checkIn; d < checkOut; d = addDays(d, 1)) {
          const n = byDate.get(d);
          if (n) n.status = "full";
        }
        checkIn = null;
        checkOut = null;
        update();
        message.scrollIntoView({ behavior: "smooth", block: "center" });
        showMessage(data.message ?? "この日程は予約を受け付けられません。別の日程をお選びください。");
      }
    } catch {
      setErrors({ form: "通信エラーが発生しました。時間をおいてお試しください。" });
    }
    submit.disabled = false;
    submit.textContent = text;
    return null;
  }
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void send();
  });

  // 支払い方法の案内に、このページで使えるボタン決済の名前を出す
  fillTransferNotes(config ? (config as { transfer?: TransferConfig }).transfer : null);
  const wallets = [config && config.applePay ? "Apple Pay" : "", config && config.googlePay ? "Google Pay" : ""].filter(Boolean).join("・");
  if (wallets) {
    document.querySelectorAll<HTMLElement>("[data-wallet-note]").forEach((el) => {
      el.textContent = `${wallets} が使える端末では、このページから ${wallets} でもお支払いいただけます。`;
    });
    document.querySelectorAll<HTMLElement>("[data-wallet-list]").forEach((el) => {
      el.textContent = `（${wallets} もご利用いただけます）`;
    });
  }
  // 支払いシートを開く前に、その場で分かる入力の不備を知らせる（細かい確認は送信後にサーバーで行う）。問題なければ金額を返す
  const field = (name: string) => String(new FormData(form).get(name) ?? "").trim();
  const walletAmount = (): number | null => {
    const errors: Record<string, string> = {};
    if (!checkIn || !checkOut) errors.form = "ご宿泊の日程を選択してください。";
    if (!field("name")) errors.name = "お名前を入力してください。";
    if (!field("email")) errors.email = "メールアドレスを入力してください。";
    if (!field("phone")) errors.phone = "電話番号を入力してください。";
    if (!field("address")) errors.address = "ご住所を入力してください。";
    if (Number(new FormData(form).get("petsSmall")) + Number(new FormData(form).get("petsLarge")) > 0 && !petAgree.checked) errors.pets = "ペット同伴規約への同意が必要です。";
    if (!$<HTMLInputElement>("st-agree")!.checked) errors.agree = "利用規約・キャンセル規定への同意が必要です。";
    if (Object.keys(errors).length) {
      setErrors({ ...errors, form: errors.form ?? "入力内容をご確認ください。" });
      return null;
    }
    setErrors({});
    return amount;
  };

  // Google Pay（使えるブラウザのときだけボタンを出す）
  const gpayWrap = $("st-gpay-wrap"), gpayBox = $("st-gpay");
  if (config && config.googlePay && gpayWrap && gpayBox) {
    void mountGooglePay(gpayBox, config.googlePay, {
      amount: walletAmount,
      onToken: async (gpToken, amt) => {
        await send({ pay: "googlepay", gpToken, amount: amt });
      },
      onError: (m) => setErrors({ form: m }),
    }).then((shown) => {
      if (shown) gpayWrap.classList.remove("js--none");
    });
  }

  // Apple Pay（使えるブラウザのときだけボタンを出す）
  const apayBox = $("st-apay");
  if (config && config.applePay && gpayWrap && apayBox) {
    const shown = mountApplePay(apayBox, config.applePay, {
      amount: walletAmount,
      onToken: (gpToken, amt) => send({ pay: "applepay", gpToken, amount: amt }, false),
      onError: (m) => setErrors({ form: m }),
    });
    if (shown) gpayWrap.classList.remove("js--none");
  }
}
