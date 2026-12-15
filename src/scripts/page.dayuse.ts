// 日帰り予約ページ（/dayuse/）の空き状況カレンダーと予約フォーム
type Day = { date: string; dow: number; holidayRate: boolean; price: number; status: "open" | "full" | "closed" };
type Config = {
  startHour: number;
  endHour: number;
  earlyPerHour: number;
  earlyMaxHours: number;
  maxGuests: number;
  mode: "test" | "live";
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
  const contact = `ご予約・お問い合わせは <a href="mailto:contact@koma-house.com">contact@koma-house.com</a> までご連絡ください。`;

  // 決済画面から戻ってきたときの案内
  const pay = params.get("pay");
  if (pay === "canceled") {
    showMessage("お支払いを中止しました。ご予約は確定していません。もう一度お手続きいただく場合は、下のカレンダーから日付をお選びください。");
  } else if (pay === "conflict") {
    showMessage(`お支払いは完了しましたが、ご予約の確定ができませんでした。担当者よりご連絡いたします。お急ぎの場合は <a href="mailto:contact@koma-house.com">contact@koma-house.com</a> までご連絡ください。`);
  } else if (pay === "pending" && params.get("b") && params.get("k")) {
    try {
      const r = await fetch(`${API}/booking?b=${encodeURIComponent(params.get("b")!)}&k=${encodeURIComponent(params.get("k")!)}`);
      const data = await r.json();
      if (data.ok && data.booking.status === "confirmed") {
        location.replace(`/dayuse/thanks/?b=${data.booking.id}&k=${params.get("k")}`);
        return;
      }
      const resume = data.ok && data.booking.resumeUrl ? `<br /><a href="${data.booking.resumeUrl}">お支払いを続ける</a>` : "";
      showMessage(`お支払いの完了を確認できませんでした。ご予約はまだ確定していません。${resume}`);
    } catch {
      showMessage("お支払いの完了を確認できませんでした。ご予約はまだ確定していません。");
    }
  }

  let days: Day[] = [];
  let config: Config | null = null;
  try {
    const res = await fetch(`${API}/availability`, { headers: { accept: "application/json" } });
    const data = await res.json();
    config = data.config ?? null;
    if (!data.ok || !data.ready) throw new Error("not ready");
    days = data.days;
  } catch {
    loading.classList.add("js--none");
    showMessage(`オンラインでのご予約は、ただいま準備中です。${contact}`);
    return;
  }
  loading.classList.add("js--none");

  // テスト環境で動いている間は、確認用のURL（?preview）でだけ予約画面を出す
  if (config && config.mode === "test") {
    if (!params.has("preview")) {
      showMessage(`オンラインでのご予約は、ただいま準備中です。${contact}`);
      return;
    }
    showMessage("【確認用】テスト環境で表示しています。実際の決済は行われません。");
  }
  booking.classList.remove("js--none");

  // ---- カレンダー（月曜はじまり）
  const lead = (days[0].dow + 6) % 7;
  for (let i = 0; i < lead; i++) calendar.appendChild(Object.assign(document.createElement("span"), { className: "duCal_cell --blank" }));
  let selected: Day | null = null;
  const buttons: HTMLButtonElement[] = [];
  days.forEach((day) => {
    const [, m, d] = day.date.split("-").map(Number);
    const cell = document.createElement("button");
    cell.type = "button";
    cell.className = `duCal_cell --${day.status}${day.holidayRate ? " --holiday" : ""}`;
    cell.disabled = day.status !== "open";
    cell.dataset.date = day.date;
    cell.setAttribute("aria-label", `${dateLabel(day)} ${day.status === "open" ? `予約できます ${yen(day.price)}` : "予約できません"}`);
    cell.innerHTML = `<span class="duCal_date">${m}/${d}</span><span class="duCal_mark">${day.status === "open" ? "○" : "×"}</span><span class="duCal_price">${day.status === "open" ? `${day.price / 10000}万円` : "&nbsp;"}</span>`;
    cell.addEventListener("click", () => select(day));
    calendar.appendChild(cell);
    buttons.push(cell);
  });
  if (!days.some((d) => d.status === "open")) {
    showMessage(`ただいま、ご予約いただける日がありません。日帰りプランは、ご利用日の14日前から受付を開始します。`);
  }

  const early = $<HTMLSelectElement>("du-early")!;
  const guests = $<HTMLInputElement>("du-guests")!;
  const total = $("du-total")!;
  const dateOut = $("du-date-label")!;
  const submit = $<HTMLButtonElement>("du-submit")!;
  if (config) guests.max = String(config.maxGuests);

  function updateTotal() {
    if (!selected || !config) return;
    const hours = Number(early.value);
    const start = config.startHour - hours;
    dateOut.textContent = `${dateLabel(selected)} ${start}:00〜${config.endHour}:00`;
    total.textContent = yen(selected.price + hours * config.earlyPerHour);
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

  function setErrors(errors: Record<string, string>) {
    form!.querySelectorAll<HTMLElement>("[data-error]").forEach((el) => {
      el.textContent = errors[el.dataset.error!] ?? "";
    });
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!selected) return;
    setErrors({});
    const fd = new FormData(form);
    const payload = {
      date: selected.date,
      earlyHours: Number(fd.get("earlyHours")),
      guests: Number(fd.get("guests")),
      name: String(fd.get("name") ?? "").trim(),
      email: String(fd.get("email") ?? "").trim(),
      phone: String(fd.get("phone") ?? "").trim(),
      note: String(fd.get("note") ?? "").trim(),
      agree: $<HTMLInputElement>("du-agree")!.checked,
    };
    submit.disabled = true;
    const label = submit.textContent;
    submit.textContent = "お手続き中です…";
    try {
      const res = await fetch(`${API}/book`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      const data = await res.json();
      if (data.ok && data.redirect) {
        location.href = data.redirect;
        return;
      }
      setErrors({ ...(data.errors ?? {}), form: data.errors ? "入力内容をご確認ください。" : (data.message ?? "エラーが発生しました。時間をおいてお試しください。") });
      if (data.error === "unavailable") {
        const b = buttons.find((x) => x.dataset.date === selected!.date);
        if (b) {
          b.disabled = true;
          b.className = "duCal_cell --full";
          b.querySelector(".duCal_mark")!.textContent = "×";
          b.querySelector(".duCal_price")!.innerHTML = "&nbsp;";
        }
      }
    } catch {
      setErrors({ form: "通信エラーが発生しました。時間をおいてお試しください。" });
    }
    submit.disabled = false;
    submit.textContent = label;
  });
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
    set("du-t-date", `${y}年${m}月${d}日（${DOW[bk.dow]}）`);
    set("du-t-time", `${bk.startHour}:00〜${bk.endHour}:00`);
    set("du-t-guests", `${bk.guests}名`);
    set("du-t-name", `${bk.name} 様`);
    set("du-t-amount", `${yen(bk.amount)}（税込）`);
    set("du-t-email", bk.email);
    box.classList.remove("js--none");
  } catch {
    fallback.classList.remove("js--none");
  }
}
