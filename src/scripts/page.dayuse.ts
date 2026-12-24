// 日帰り予約ページ（/dayuse/）の空き状況カレンダーと予約フォーム
import { mountApplePay, type ApplePayConfig } from "./applepay";
import { transferHtml, fillTransferNotes, type TransferConfig } from "./transfer";
import { mountGooglePay, type GooglePayConfig } from "./googlepay";
type Day = { date: string; dow: number; holidayRate: boolean; price: number; status: "open" | "full" | "closed" | "upcoming"; opensOn?: string };
type Config = {
  startHour: number;
  endHour: number;
  earlyPerHour: number;
  earlyMaxHours: number;
  maxGuests: number;
  mode: "test" | "live";
  petFee: number;
  petFeeLarge: number;
  petMax: number;
  petLargeMax: number;
  googlePay?: GooglePayConfig | null;
  applePay?: ApplePayConfig | null;
};

const API = "/dayuse/api";
const DOW = ["日", "月", "火", "水", "木", "金", "土"];
const yen = (n: number) => `${n.toLocaleString("ja-JP")}円`;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;

function dateLabel(day: Day) {
  const [, m, d] = day.date.split("-").map(Number);
  return `${m}月${d}日（${DOW[day.dow]}${day.holidayRate && day.dow !== 0 && day.dow !== 6 ? "・祝" : ""}）`;
}

function showMessage(html: string) {
  const el = $("du-message");
  if (!el) return;
  el.innerHTML = html;
  el.classList.remove("js--none");
}

export async function dayuse_init() {
  const calendar = $("du-calendar");
  const form = $<HTMLFormElement>("du-form");
  const booking = $("du-booking");
  const loading = $("du-loading");
  if (!calendar || !form || !booking || !loading) return;

  const params = new URLSearchParams(location.search);
  const contact = `ご予約・お問い合わせは <a href="mailto:info@koma-house.com">info@koma-house.com</a> または<a href="https://lin.ee/tYnh42z" target="_blank" rel="noopener noreferrer">公式LINE</a>までご連絡ください。`;

  // 決済画面から戻ってきたときの案内
  const pay = params.get("pay");
  if (pay === "canceled") {
    showMessage("お支払いを中止しました。ご予約は確定していません。もう一度お手続きいただく場合は、下のカレンダーから日付をお選びください。");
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
        location.replace(`/dayuse/thanks/?b=${d.booking.id}&k=${params.get("k")}`);
        return;
      }
      if (d.ok && d.booking.transfer) showMessage(transferHtml(d.booking.transfer));
      else if (d.ok && d.booking.status === "expired") showMessage("お振込期限までにご入金を確認できなかったため、このお申込みはキャンセルとなりました。あらためてご利用をご希望の場合は、下のカレンダーから日付をお選びください。");
      else showMessage(lost);
    } catch {
      showMessage(lost);
    }
  } else if ((pay === "pending" || pay === "processing") && params.get("b") && params.get("k")) {
    const statusUrl = `${API}/booking?b=${encodeURIComponent(params.get("b")!)}&k=${encodeURIComponent(params.get("k")!)}`;
    const toThanks = (id: string) => location.replace(`/dayuse/thanks/?b=${id}&k=${params.get("k")}`);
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
  if (pay) window.setTimeout(() => document.getElementById("du-message")?.scrollIntoView({ block: "center" }), 300);

  let days: Day[] = [];
  let config: Config | null = null;
  // 一般公開の前は、確認用のURL（?preview）でだけ予約画面を出す。本番環境では合言葉つきのURLが必要（サーバー側で確かめる）
  const preview = params.get("preview");
  let access: "open" | "preview" | "closed" = "closed";
  try {
    const res = await fetch(`${API}/availability${preview === null ? "" : `?preview=${encodeURIComponent(preview)}`}`, { headers: { accept: "application/json" } });
    const data = await res.json();
    config = data.config ?? null;
    access = data.access ?? "closed";
    if (!data.ok || !data.ready) throw new Error("not ready");
    days = data.days;
  } catch {
    loading.classList.add("js--none");
    showMessage(`オンラインでのご予約は、ただいま準備中です。${contact}`);
    return;
  }
  loading.classList.add("js--none");

  if (access === "closed") {
    if (!pay) showMessage(`オンラインでのご予約は、ただいま準備中です。${contact}`);
    return;
  }
  if (access === "preview" && !pay) {
    showMessage(config && config.mode === "live" ? "【確認用】一般公開前の確認用ページです。<strong>実際に決済されます。</strong>" : "【確認用】テスト環境で表示しています。実際の決済は行われません。");
  }
  booking.classList.remove("js--none");

  // ---- カレンダー（月ごとに表示・月曜はじまり）。今月から翌々月まで切り替えられる
  let selected: Day | null = null;
  let buttons: HTMLButtonElement[] = [];
  const months = [...new Set(days.map((d) => d.date.slice(0, 7)))];
  const firstOpen = days.find((d) => d.status === "open");
  let monthIndex = Math.max(0, months.indexOf((firstOpen ?? days[0]).date.slice(0, 7)));
  const monthLabel = $("du-cal-month")!;
  const prevBtn = $<HTMLButtonElement>("du-cal-prev")!;
  const nextBtn = $<HTMLButtonElement>("du-cal-next")!;

  function renderMonth() {
    const ym = months[monthIndex];
    const [y, mo] = ym.split("-").map(Number);
    monthLabel.textContent = `${y}年${mo}月`;
    prevBtn.disabled = monthIndex === 0;
    nextBtn.disabled = monthIndex === months.length - 1;
    calendar!.textContent = "";
    buttons = [];
    const blank = (cls: string, text = "") => {
      const el = document.createElement("span");
      el.className = `duCal_cell ${cls}`;
      if (text) el.innerHTML = `<span class="duCal_date">${text}</span><span class="duCal_mark">&nbsp;</span><span class="duCal_price">&nbsp;</span>`;
      calendar!.appendChild(el);
    };
    const lead = (new Date(Date.UTC(y, mo - 1, 1)).getUTCDay() + 6) % 7;
    for (let i = 0; i < lead; i++) blank("--blank");
    const inMonth = days.filter((d) => d.date.startsWith(ym));
    // 今月の、すでに過ぎた日は日付だけ薄く表示する
    const firstDay = Number(inMonth[0].date.slice(8));
    for (let d = 1; d < firstDay; d++) blank("--closed --past", `${mo}/${d}`);
    inMonth.forEach((day) => {
      const [, m, d] = day.date.split("-").map(Number);
      const open = day.status === "open";
      const upcoming = day.status === "upcoming";
      const cell = document.createElement("button");
      cell.type = "button";
      cell.className = `duCal_cell --${day.status}${day.holidayRate ? " --holiday" : ""}${selected && selected.date === day.date ? " --selected" : ""}`;
      cell.disabled = !open;
      cell.dataset.date = day.date;
      let opens = "";
      if (upcoming && day.opensOn) {
        const [, om, od] = day.opensOn.split("-").map(Number);
        opens = `${om}月${od}日から受付`;
      }
      cell.setAttribute("aria-label", `${dateLabel(day)} ${open ? `予約できます ${yen(day.price)}` : upcoming ? `受付前 ${opens}` : "予約できません"}`);
      if (opens) cell.title = opens;
      cell.innerHTML = `<span class="duCal_date">${m}/${d}</span><span class="duCal_mark">${open ? "○" : upcoming ? "－" : "×"}</span><span class="duCal_price">${open ? yen(day.price) : upcoming ? "受付前" : "&nbsp;"}</span>`;
      cell.addEventListener("click", () => select(day));
      calendar!.appendChild(cell);
      buttons.push(cell);
    });
  }
  prevBtn.addEventListener("click", () => { if (monthIndex > 0) { monthIndex--; renderMonth(); } });
  nextBtn.addEventListener("click", () => { if (monthIndex < months.length - 1) { monthIndex++; renderMonth(); } });
  renderMonth();
  if (!days.some((d) => d.status === "open")) {
    showMessage(`ただいま、ご予約いただける日がありません。日帰りプランは、ご利用日の14日前から受付を開始します。`);
  }

  const early = $<HTMLSelectElement>("du-early")!;
  const guests = $<HTMLInputElement>("du-guests")!;
  const total = $("du-total")!;
  const dateOut = $("du-date-label")!;
  const submit = $<HTMLButtonElement>("du-submit")!;
  if (config) guests.max = String(config.maxGuests);

  const petsSmall = $<HTMLSelectElement>("du-pets-small")!;
  const petsLarge = $<HTMLSelectElement>("du-pets-large")!;
  const petAgreeWrap = $("du-agree-pet-wrap")!;
  const petAgree = $<HTMLInputElement>("du-agree-pet")!;
  const breakdown = $("du-breakdown")!;

  let amount = 0; // 画面に出している合計（Google Pay の支払いシートに出す金額）
  function updateTotal() {
    if (!selected || !config) return;
    const hours = Number(early.value);
    const start = config.startHour - hours;
    const ps = Number(petsSmall.value), pl = Number(petsLarge.value);
    const earlyFee = hours * config.earlyPerHour;
    const petFee = ps * config.petFee + pl * config.petFeeLarge;
    amount = selected.price + earlyFee + petFee;
    dateOut.textContent = `${dateLabel(selected)} ${start}:00〜${config.endHour}:00`;
    total.textContent = yen(selected.price + earlyFee + petFee);
    const parts = [`基本料金 ${yen(selected.price)}`];
    if (earlyFee) parts.push(`アーリーチェックイン ${yen(earlyFee)}`);
    if (petFee) parts.push(`ペット同伴 ${yen(petFee)}`);
    breakdown.textContent = parts.length > 1 ? `内訳：${parts.join(" ＋ ")}` : "";
    const hasPets = ps + pl > 0;
    petAgreeWrap.classList.toggle("js--none", !hasPets);
    if (!hasPets) petAgree.checked = false;
  }
  function select(day: Day) {
    selected = day;
    buttons.forEach((b) => b.classList.toggle("--selected", b.dataset.date === day.date));
    const wasHidden = form!.classList.contains("js--none");
    form!.classList.remove("js--none");
    updateTotal();
    if (wasHidden) form!.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  early.addEventListener("change", updateTotal);
  petsSmall.addEventListener("change", updateTotal);
  petsLarge.addEventListener("change", updateTotal);

  function setErrors(errors: Record<string, string>) {
    form!.querySelectorAll<HTMLElement>("[data-error]").forEach((el) => {
      el.textContent = errors[el.dataset.error!] ?? "";
    });
  }

  // 予約を送信する。extra は Google Pay・Apple Pay で支払うときの追加項目（トークン・金額）。
  // 成功したら移動先のURLを返す（go が false のときは移動せずに返すだけ。Apple Pay は支払いシートを閉じてから移動する）
  async function send(extra: Record<string, unknown> = {}, go = true): Promise<string | null> {
    if (!selected) return null;
    setErrors({});
    const fd = new FormData(form!);
    const payload = {
      date: selected.date,
      earlyHours: Number(fd.get("earlyHours")),
      guests: Number(fd.get("guests")),
      name: String(fd.get("name") ?? "").trim(),
      email: String(fd.get("email") ?? "").trim(),
      phone: String(fd.get("phone") ?? "").trim(),
      address: String(fd.get("address") ?? "").trim(),
      petsSmall: Number(fd.get("petsSmall")),
      petsLarge: Number(fd.get("petsLarge")),
      agreePet: petAgree.checked,
      note: String(fd.get("note") ?? "").trim(),
      agree: $<HTMLInputElement>("du-agree")!.checked,
      preview: preview ?? undefined,
      ...extra,
    };
    submit.disabled = true;
    const label = submit.textContent;
    submit.textContent = "お手続き中です…";
    try {
      const res = await fetch(`${API}/book`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      const data = await res.json();
      if (data.ok && data.redirect) {
        if (go) location.href = data.redirect;
        else {
          submit.disabled = false;
          submit.textContent = label;
        }
        return data.redirect as string;
      }
      setErrors({ ...(data.errors ?? {}), form: data.errors ? "入力内容をご確認ください。" : (data.message ?? "エラーが発生しました。時間をおいてお試しください。") });
      if (data.error === "unavailable") {
        // 埋まった日を「満室」にして描き直す
        const taken = days.find((x) => x.date === selected!.date);
        if (taken) taken.status = "full";
        selected = null;
        renderMonth();
      }
    } catch {
      setErrors({ form: "通信エラーが発生しました。時間をおいてお試しください。" });
    }
    submit.disabled = false;
    submit.textContent = label;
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
    if (!selected) errors.form = "ご利用日を選択してください。";
    if (!field("name")) errors.name = "お名前を入力してください。";
    if (!field("email")) errors.email = "メールアドレスを入力してください。";
    if (!field("phone")) errors.phone = "電話番号を入力してください。";
    if (!field("address")) errors.address = "ご住所を入力してください。";
    if (Number(petsSmall.value) + Number(petsLarge.value) > 0 && !petAgree.checked) errors.pets = "ペット同伴規約への同意が必要です。";
    if (!$<HTMLInputElement>("du-agree")!.checked) errors.agree = "利用規約・キャンセル規定への同意が必要です。";
    if (Object.keys(errors).length) {
      setErrors({ ...errors, form: errors.form ?? "入力内容をご確認ください。" });
      return null;
    }
    setErrors({});
    return amount;
  };

  // Google Pay（使えるブラウザのときだけボタンを出す）
  const gpayWrap = $("du-gpay-wrap"), gpayBox = $("du-gpay");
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
  const apayBox = $("du-apay");
  if (config && config.applePay && gpayWrap && apayBox) {
    const shown = mountApplePay(apayBox, config.applePay, {
      amount: walletAmount,
      onToken: (gpToken, amt) => send({ pay: "applepay", gpToken, amount: amt }, false),
      onError: (m) => setErrors({ form: m }),
    });
    if (shown) gpayWrap.classList.remove("js--none");
  }
}

// 予約完了ページ（/dayuse/thanks/）
export async function dayuseThanks_init() {
  const box = $("du-thanks");
  const fallback = $("du-thanks-fallback");
  if (!box || !fallback) return;
  const params = new URLSearchParams(location.search);
  const b = params.get("b"), k = params.get("k");
  try {
    if (!b || !k) throw new Error("no id");
    const res = await fetch(`${API}/booking?b=${encodeURIComponent(b)}&k=${encodeURIComponent(k)}`);
    const data = await res.json();
    if (!data.ok || data.booking.status !== "confirmed") throw new Error("not confirmed");
    const bk = data.booking;
    const [y, m, d] = bk.date.split("-").map(Number);
    const set = (id: string, text: string) => { const el = $(id); if (el) el.textContent = text; };
    set("du-t-id", bk.id);
    // 宿泊（/stay/thanks/）のときは、サーバーが作った文言（期間・チェックイン／アウト）を使う
    set("du-t-date", bk.dateText ?? `${y}年${m}月${d}日（${DOW[bk.dow]}）`);
    set("du-t-time", bk.timeText ?? `${bk.startHour}:00〜${bk.endHour}:00`);
    set("du-t-guests", `${bk.guests}名`);
    set("du-t-pets", bk.pets ?? "なし");
    const roster = $<HTMLAnchorElement>("du-t-roster");
    if (roster) {
      roster.href = `/${bk.kind === "stay" ? "stay" : "dayuse"}/guests/?b=${encodeURIComponent(b)}&k=${encodeURIComponent(k)}`;
      if (bk.rosterDone) roster.textContent = "ご利用者情報を確認・修正する";
    }
    if (bk.petRequired && !bk.petDone) $("du-t-pet")?.classList.remove("js--none");
    set("du-t-name", `${bk.name} 様`);
    set("du-t-amount", `${yen(bk.amount)}（税込）`);
    set("du-t-email", bk.email);
    box.classList.remove("js--none");
  } catch {
    fallback.classList.remove("js--none");
  }
}

// ご利用者情報の入力ページ（/dayuse/guests/）
type Person = { name: string; address: string; phone: string };

export async function dayuseGuests_init() {
  const box = $("du-roster");
  const fallback = $("du-roster-fallback");
  const form = $<HTMLFormElement>("du-r-form");
  const rowsEl = $("du-r-rows");
  if (!box || !fallback || !form || !rowsEl) return;
  const params = new URLSearchParams(location.search);
  const b = params.get("b"), k = params.get("k");
  const url = `${API}/roster?b=${encodeURIComponent(b ?? "")}&k=${encodeURIComponent(k ?? "")}`;
  const message = $("du-r-message")!;
  const say = (text: string) => { message.textContent = text; message.classList.toggle("js--none", !text); };

  let data: any;
  try {
    if (!b || !k) throw new Error("no id");
    const res = await fetch(url, { headers: { accept: "application/json" } });
    data = await res.json();
    if (!data.ok) {
      const t = $("du-r-fallback-text");
      if (t && data.message) t.textContent = data.message;
      throw new Error("not ok");
    }
  } catch {
    fallback.classList.remove("js--none");
    return;
  }

  const bk = data.booking;
  const [y, m, d] = bk.date.split("-").map(Number);
  const set = (id: string, text: string) => { const el = $(id); if (el) el.textContent = text; };
  set("du-r-id", bk.id);
  set("du-r-date", bk.dateText ?? `${y}年${m}月${d}日（${DOW[bk.dow]}）`);
  set("du-r-time", bk.timeText ?? `${bk.startHour}:00〜${bk.endHour}:00`);
  set("du-r-guests", `${bk.guests}名`);

  const saved: Person[] = data.guests ?? [];
  const lead: Person = saved[0] ?? { name: bk.name, address: bk.address, phone: bk.phone };
  const people: HTMLFieldSetElement[] = [];
  const field = (fs: HTMLFieldSetElement, name: string) => fs.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  const same = (fs: HTMLFieldSetElement) => fs.querySelector<HTMLInputElement>("input[data-same]");

  function syncSame() {
    const first = people[0];
    if (!first) return;
    people.slice(1).forEach((fs) => {
      const box = same(fs);
      const on = Boolean(box && box.checked);
      ["address", "phone"].forEach((n) => {
        const input = field(fs, n);
        input.readOnly = on;
        if (on) input.value = field(first, n).value;
      });
    });
  }

  function addPerson(p?: Person, required = true) {
    const i = people.length;
    const fs = document.createElement("fieldset");
    fs.className = "duRoster_person";
    const legend = document.createElement("legend");
    legend.textContent = i === 0 ? "ご利用者 1（代表者）" : `ご利用者 ${i + 1}${required ? "" : "（追加）"}`;
    fs.appendChild(legend);
    const dl = document.createElement("dl");
    const row = (label: string, name: string, type: string, max: number, auto: string) => {
      const div = document.createElement("div");
      div.className = "duForm_row";
      const dt = document.createElement("dt");
      const lab = document.createElement("label");
      const id = `du-r-${name}-${i}`;
      lab.htmlFor = id;
      lab.textContent = label;
      dt.appendChild(lab);
      const dd = document.createElement("dd");
      const input = document.createElement("input");
      Object.assign(input, { id, name, type, maxLength: max, autocomplete: i === 0 ? auto : "off" });
      input.value = p ? (p as any)[name] ?? "" : "";
      dd.appendChild(input);
      div.append(dt, dd);
      return div;
    };
    dl.appendChild(row("氏名", "name", "text", 60, "name"));
    if (i > 0) {
      const div = document.createElement("div");
      div.className = "duForm_row --same";
      const dt = document.createElement("dt");
      const dd = document.createElement("dd");
      const lab = document.createElement("label");
      lab.className = "duForm_agree --inline";
      const box = document.createElement("input");
      box.type = "checkbox";
      box.dataset.same = "1";
      box.checked = p ? p.address === lead.address && p.phone === lead.phone : false;
      box.addEventListener("change", syncSame);
      const span = document.createElement("span");
      span.textContent = "住所・電話番号は代表者と同じ";
      lab.append(box, span);
      dd.appendChild(lab);
      div.append(dt, dd);
      dl.appendChild(div);
    }
    dl.appendChild(row("住所", "address", "text", 200, "street-address"));
    dl.appendChild(row("電話番号", "phone", "tel", 20, "tel"));
    fs.appendChild(dl);
    const err = document.createElement("p");
    err.className = "duForm_error";
    err.dataset.rowError = "1";
    fs.appendChild(err);
    rowsEl!.appendChild(fs);
    people.push(fs);
    if (i === 0) fs.addEventListener("input", syncSame);
  }

  const count = Math.max(bk.guests, saved.length);
  for (let i = 0; i < count; i++) addPerson(i === 0 ? lead : saved[i], i < bk.guests);
  syncSame();

  const addBtn = $<HTMLButtonElement>("du-r-add")!;
  const submit = $<HTMLButtonElement>("du-r-submit")!;
  addBtn.addEventListener("click", () => {
    if (people.length >= (data.maxGuests ?? 30)) return;
    addPerson(undefined, false);
    syncSame();
    field(people[people.length - 1], "name").focus();
  });

  if (!data.editable) {
    form.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button").forEach((el) => { el.disabled = true; });
    say(bk.kind === "stay" ? "チェックアウト日を過ぎたため、内容の変更はできません。" : "ご利用日を過ぎたため、内容の変更はできません。");
  } else if (data.done) {
    say("ご利用者情報は登録済みです。内容を修正する場合は、書き換えて「この内容で登録する」を押してください。");
    submit.textContent = "修正した内容で登録する";
  }
  box.classList.remove("js--none");
  if (data.pet) pets_init(data.pet as PetState, { b, k, editable: Boolean(data.editable), stay: bk.kind === "stay" });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    syncSame();
    const formErr = form.querySelector<HTMLElement>('[data-error="form"]')!;
    formErr.textContent = "";
    people.forEach((fs) => { fs.querySelector<HTMLElement>("[data-row-error]")!.textContent = ""; });
    // 追加した欄で、何も入力していないものは送らない
    const list: Person[] = [];
    const index: number[] = [];
    people.forEach((fs, i) => {
      const p = { name: field(fs, "name").value.trim(), address: field(fs, "address").value.trim(), phone: field(fs, "phone").value.trim() };
      const untouched = !p.name && (same(fs)?.checked || (!p.address && !p.phone));
      if (i >= bk.guests && untouched) return;
      list.push(p);
      index.push(i);
    });
    submit.disabled = true;
    const label = submit.textContent;
    submit.textContent = "登録しています…";
    try {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ guests: list }) });
      const out = await res.json();
      if (out.ok) {
        say(out.done ? "ご利用者情報を登録しました。事前チェックインが完了しました。玄関の暗証番号は、メールでお送りします。当日お会いできることを、楽しみにしております。" : `ご利用者情報を登録しました（${out.count}名／${out.required}名）。全員分の入力が完了すると、玄関の暗証番号をお送りします。残りの方の情報も、チェックインまでにご入力ください。`);
        submit.textContent = "修正した内容で登録する";
        submit.disabled = false;
        message.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
      Object.entries(out.errors ?? {}).forEach(([i, text]) => {
        const fs = people[index[Number(i)]];
        if (fs) fs.querySelector<HTMLElement>("[data-row-error]")!.textContent = String(text);
      });
      formErr.textContent = out.message ?? "登録できませんでした。時間をおいてお試しください。";
    } catch {
      formErr.textContent = "通信エラーが発生しました。時間をおいてお試しください。";
    }
    submit.disabled = false;
    submit.textContent = label;
  });
}

// ---------------------------------------------------------------- ペット同伴のお手続き（名簿と同じページ）
type PetInfo = { name: string; breed: string; sex: string; age: string; weight: number | null; rabies: boolean; mixed: boolean };
type PetState = { required: number; small: number; large: number; mode: "form" | "paper"; pets: PetInfo[]; consent: boolean; done: boolean; doneAt: number | null; maxBytes: number; purgeDays: number };

// 写真を縮小して JPEG にする（長辺 1800px まで。上限を超えるときは、画質と大きさを順に下げる）
async function shrinkPhoto(file: File, maxBytes: number): Promise<Blob> {
  const src = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise<void>((ok, ng) => {
      img.onload = () => ok();
      img.onerror = () => ng(new Error("decode"));
      img.src = src;
    });
    const w = img.naturalWidth, h = img.naturalHeight;
    if (!w || !h) throw new Error("decode");
    for (const [side, quality] of [[1800, 0.82], [1800, 0.68], [1400, 0.7], [1100, 0.65]]) {
      const scale = Math.min(1, side / Math.max(w, h));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("decode");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", quality));
      if (blob && blob.size <= maxBytes) return blob;
    }
    throw new Error("too_large");
  } finally {
    URL.revokeObjectURL(src);
  }
}

function pets_init(state: PetState, ctx: { b: string | null; k: string | null; editable: boolean; stay: boolean }) {
  const box = $("du-pets");
  const form = $<HTMLFormElement>("du-p-form");
  const rowsEl = $("du-p-rows");
  const paper = $("du-p-paper");
  const consentCell = $("du-p-consent");
  const agree = $<HTMLInputElement>("du-p-agree");
  const agreeWrap = $("du-p-agree-wrap");
  const submit = $<HTMLButtonElement>("du-p-submit");
  const message = $("du-p-message");
  if (!box || !form || !rowsEl || !paper || !consentCell || !agree || !agreeWrap || !submit || !message) return;
  const q = `b=${encodeURIComponent(ctx.b ?? "")}&k=${encodeURIComponent(ctx.k ?? "")}`;
  const say = (text: string) => { message.textContent = text; message.classList.toggle("js--none", !text); };
  let uploading = 0;

  // 写真を選ぶ欄。選んだらすぐ縮小して送信し、結果をその場に表示する
  function photoField(kind: "rabies" | "mixed" | "consent", idx: number, has: boolean, label: string) {
    const wrap = document.createElement("div");
    wrap.className = "duPets_file";
    wrap.dataset.has = has ? "1" : "";
    const pick = document.createElement("label");
    pick.className = "duPets_pick";
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.setAttribute("aria-label", `${label}の写真を選ぶ`);
    const text = document.createElement("span");
    text.textContent = has ? "写真を選び直す" : "写真を選ぶ";
    pick.append(input, text);
    const status = document.createElement("span");
    status.className = "duPets_status";
    status.setAttribute("role", "status");
    const setStatus = (t: string, cls = "") => { status.textContent = t; status.className = `duPets_status${cls ? ` --${cls}` : ""}`; };
    setStatus(has ? "提出済み" : "未提出", has ? "ok" : "");
    const thumb = document.createElement("img");
    thumb.className = "duPets_thumb js--none";
    thumb.alt = "";
    wrap.append(pick, status, thumb);
    input.addEventListener("change", async () => {
      const file = input.files && input.files[0];
      input.value = "";
      if (!file) return;
      uploading++;
      setStatus("送信しています…");
      try {
        const blob = await shrinkPhoto(file, state.maxBytes);
        const res = await fetch(`${API}/pets/file?${q}&idx=${idx}&type=${kind}`, { method: "POST", headers: { "content-type": "image/jpeg" }, body: blob });
        const out = await res.json();
        if (!out.ok) throw new Error(out.message || "send");
        wrap.dataset.has = "1";
        text.textContent = "写真を選び直す";
        setStatus("送信しました", "ok");
        if (thumb.src) URL.revokeObjectURL(thumb.src);
        thumb.src = URL.createObjectURL(blob);
        thumb.classList.remove("js--none");
      } catch (err) {
        const code = err instanceof Error ? err.message : "";
        setStatus(
          code === "decode" ? "この写真を読み込めませんでした。JPEG または PNG の写真をお選びください。"
            : code === "too_large" ? "写真のサイズが大きすぎます。別の写真でお試しください。"
            : code && code !== "send" && code !== "Failed to fetch" ? code
            : "送信できませんでした。通信環境をご確認のうえ、もう一度お選びください。",
          "ng",
        );
      } finally {
        uploading--;
      }
    });
    return wrap;
  }

  const blocks: HTMLFieldSetElement[] = [];
  state.pets.forEach((p, i) => {
    const fs = document.createElement("fieldset");
    fs.className = "duRoster_person";
    const legend = document.createElement("legend");
    legend.textContent = state.required > 1 ? `ペット ${i + 1}` : "同伴するペット";
    fs.appendChild(legend);
    const dl = document.createElement("dl");
    const row = (label: string, control: HTMLElement, info: boolean, note = "") => {
      const div = document.createElement("div");
      div.className = "duForm_row";
      if (info) div.dataset.info = "1";
      const dt = document.createElement("dt");
      if (control instanceof HTMLInputElement || control instanceof HTMLSelectElement) {
        const lab = document.createElement("label");
        lab.htmlFor = control.id;
        lab.textContent = label;
        dt.appendChild(lab);
      } else dt.textContent = label;
      if (note) { const sm = document.createElement("small"); sm.textContent = ` ${note}`; dt.appendChild(sm); }
      const dd = document.createElement("dd");
      dd.appendChild(control);
      div.append(dt, dd);
      return div;
    };
    const input = (name: string, type: string, max: number, value: string, placeholder = "") => {
      const el = document.createElement("input");
      Object.assign(el, { id: `du-p-${name}-${i}`, name, type, maxLength: max, autocomplete: "off", placeholder });
      el.value = value;
      return el;
    };
    const sex = document.createElement("select");
    sex.id = `du-p-sex-${i}`;
    sex.name = "sex";
    [["", "選択してください"], ["オス", "オス"], ["メス", "メス"]].forEach(([v, t]) => {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = t;
      sex.appendChild(o);
    });
    sex.value = p.sex;
    const weight = input("weight", "text", 6, p.weight ? String(p.weight) : "", "例：8.5");
    weight.inputMode = "decimal";
    const weightWrap = document.createElement("span");
    weightWrap.className = "duPets_unit";
    weightWrap.append(weight, document.createTextNode("kg"));
    dl.appendChild(row("お名前", input("name", "text", 40, p.name), true));
    dl.appendChild(row("犬種", input("breed", "text", 40, p.breed), true));
    dl.appendChild(row("性別", sex, true));
    dl.appendChild(row("年齢", input("age", "text", 20, p.age, "例：3歳"), true));
    const wRow = row("体重", weightWrap, true);
    wRow.querySelector("dt")!.innerHTML = `<label for="du-p-weight-${i}">体重</label>`;
    dl.appendChild(wRow);
    dl.appendChild(row("狂犬病予防注射済証", photoField("rabies", i + 1, p.rabies, "狂犬病予防注射済証"), false, "（必須）"));
    dl.appendChild(row("混合ワクチンの接種証明書", photoField("mixed", i + 1, p.mixed, "混合ワクチンの接種証明書"), false, "（お持ちの場合）"));
    fs.appendChild(dl);
    const err = document.createElement("p");
    err.className = "duForm_error";
    err.dataset.rowError = "1";
    fs.appendChild(err);
    rowsEl.appendChild(fs);
    blocks.push(fs);
  });
  consentCell.appendChild(photoField("consent", 0, state.consent, "記入済みの同意書"));

  const modeOf = () => (form.querySelector<HTMLInputElement>('input[name="petMode"]:checked')?.value === "paper" ? "paper" : "form");
  function syncMode() {
    const isPaper = modeOf() === "paper";
    paper!.classList.toggle("js--none", !isPaper);
    agreeWrap!.classList.toggle("js--none", isPaper);
    rowsEl!.querySelectorAll<HTMLElement>("[data-info]").forEach((el) => el.classList.toggle("js--none", isPaper));
  }
  form.querySelectorAll<HTMLInputElement>('input[name="petMode"]').forEach((r) => {
    r.checked = r.value === state.mode;
    r.addEventListener("change", syncMode);
  });
  syncMode();

  if (!ctx.editable) {
    form.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement>("input, button, select").forEach((el) => { el.disabled = true; });
    say(state.done ? "ペット同伴のお手続きは、提出済みです。" : ctx.stay ? "チェックアウト日を過ぎたため、提出できません。" : "ご利用日を過ぎたため、提出できません。");
  } else if (state.done) {
    say("ペット同伴のお手続きは、提出済みです。内容を修正する場合は、書き換えて「修正した内容で提出する」を押してください。");
    submit.textContent = "修正した内容で提出する";
    agree.checked = true;
  }
  box.classList.remove("js--none");

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const formErr = form.querySelector<HTMLElement>('[data-error="form"]')!;
    formErr.textContent = "";
    blocks.forEach((fs) => { fs.querySelector<HTMLElement>("[data-row-error]")!.textContent = ""; });
    if (uploading > 0) { formErr.textContent = "写真を送信しています。送信が終わってから、もう一度押してください。"; return; }
    const mode = modeOf();
    const val = (fs: HTMLFieldSetElement, name: string) => (fs.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`)?.value ?? "").trim();
    const pets = blocks.map((fs) => ({ name: val(fs, "name"), breed: val(fs, "breed"), sex: val(fs, "sex"), age: val(fs, "age"), weight: val(fs, "weight") }));
    submit.disabled = true;
    const label = submit.textContent;
    submit.textContent = "提出しています…";
    try {
      const res = await fetch(`${API}/pets?${q}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode, pets, agree: agree.checked }) });
      const out = await res.json();
      if (out.ok) {
        say("ペット同伴のお手続きを受け付けました。ご協力ありがとうございます。内容を確認のうえ、不備がある場合のみご連絡いたします。");
        submit.textContent = "修正した内容で提出する";
        submit.disabled = false;
        message.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
      Object.entries(out.errors ?? {}).forEach(([i, text]) => {
        const fs = blocks[Number(i)];
        if (fs) fs.querySelector<HTMLElement>("[data-row-error]")!.textContent = String(text);
      });
      formErr.textContent = out.message ?? "提出できませんでした。時間をおいてお試しください。";
    } catch {
      formErr.textContent = "通信エラーが発生しました。時間をおいてお試しください。";
    }
    submit.disabled = false;
    submit.textContent = label;
  });
}
