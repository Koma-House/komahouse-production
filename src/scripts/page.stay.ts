// 宿泊予約ページ（/stay/）。空き状況カレンダーで日程を選び、その日程の予約画面（AirHost）へ進む。
// 予約・決済そのものは AirHost で行うため、このページでは個人情報を扱わない。
type Night = { date: string; dow: number; holiday: boolean; status: "open" | "full" | "closed" | "upcoming" };

const API = "/dayuse/api/stay";
const DOW = ["日", "月", "火", "水", "木", "金", "土"];
const MAX_NIGHTS = 14;
const WEEKDAY_PLAN_LAST = "2027-03-31"; // Weekday プランの対象期間（この日の宿泊まで）
const LAST_MINUTE_DAYS = 14; // 少人数直前割引プランは、宿泊日の14日前から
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
  if (!page || !calendar || !booking || !loading) return;
  const engine = page.dataset.engine || "https://komahouse.airhost.co/ja";

  const message = $("st-message")!;
  const showMessage = (html: string) => {
    message.innerHTML = html;
    message.classList.remove("js--none");
  };

  let nights: Night[] = [];
  let today = "";
  try {
    const res = await fetch(API, { headers: { accept: "application/json" } });
    const data = await res.json();
    if (!data.ok || !data.ready || !data.nights.length) throw new Error("not ready");
    nights = data.nights;
    today = data.today;
  } catch {
    // 空き状況が取れないときも、予約そのものは止めない
    loading.classList.add("js--none");
    showMessage(`ただいま、空き状況を表示できません。お手数ですが、予約画面で日程をお選びください。<br /><a class="mainButton --bg_black --border_black duForm_submit" href="${engine}" target="_blank" rel="noopener noreferrer">予約画面を開く</a>`);
    return;
  }
  loading.classList.add("js--none");
  booking.classList.remove("js--none");

  const byDate = new Map(nights.map((n) => [n.date, n]));
  const isOpen = (ymd: string) => byDate.get(ymd)?.status === "open";
  // チェックイン日 from から to までの各夜がすべて空いているか
  const rangeOpen = (from: string, to: string) => {
    for (let d = from; d < to; d = addDays(d, 1)) if (!isOpen(d)) return false;
    return true;
  };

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
    !!checkIn && !checkOut && ymd > checkIn && diffDays(checkIn, ymd) <= MAX_NIGHTS && rangeOpen(checkIn, ymd);

  function renderMonth() {
    const ym = months[monthIndex];
    const [y, mo] = ym.split("-").map(Number);
    monthLabel.textContent = `${y}年${mo}月`;
    prevBtn.disabled = monthIndex === 0;
    nextBtn.disabled = monthIndex === months.length - 1;
    calendar!.textContent = "";
    const blank = (cls: string, text = "") => {
      const el = document.createElement("span");
      el.className = `duCal_cell ${cls}`;
      if (text) el.innerHTML = `<span class="duCal_date">${text}</span><span class="duCal_mark">&nbsp;</span>`;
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
      const mark = isIn ? "IN" : isOut || (asOut && !open) ? "OUT" : open ? "○" : upcoming ? "－" : "×";
      const state = isIn ? "チェックイン日" : isOut ? "チェックアウト日" : open ? "ご宿泊いただけます" : asOut ? "チェックアウト日として選べます" : upcoming ? "受付前" : "ご宿泊いただけません";
      cell.setAttribute("aria-label", `${label(night.date)} ${state}`);
      cell.innerHTML = `<span class="duCal_date">${m}/${d}</span><span class="duCal_mark${isIn || isOut || (asOut && !open) ? " --text" : ""}">${mark}</span>`;
      cell.addEventListener("click", () => pick(night.date));
      calendar!.appendChild(cell);
    });
  }

  const hint = $("st-hint")!;
  const dates = $("st-dates")!;
  const actions = $("st-actions")!;
  const note = $("st-note")!;
  const outIn = $("st-in")!;
  const outOut = $("st-out")!;
  const outNights = $("st-nights")!;
  const ctaText = $("st-cta-text")!;
  const ctaButton = $<HTMLAnchorElement>("st-cta-button")!;
  const goLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>("#st-actions .stGo"));

  function updatePlans() {
    document.querySelectorAll<HTMLElement>(".stPlan").forEach((card) => {
      const off = card.querySelector<HTMLElement>("[data-off]")!;
      let reason = "";
      if (checkIn && checkOut) {
        if (card.dataset.rule === "weekday") {
          let ok = true;
          for (let d = checkIn; d < checkOut; d = addDays(d, 1)) {
            const dow = new Date(toMs(d)).getUTCDay();
            const next = byDate.get(addDays(d, 1));
            if (dow === 5 || dow === 6 || d > WEEKDAY_PLAN_LAST || next?.holiday) ok = false;
          }
          if (!ok) reason = "この日程は対象外です（日曜〜木曜のご宿泊・祝前日を除く・2027年3月31日まで）。";
        } else if (card.dataset.rule === "last") {
          if (diffDays(today, checkIn) > LAST_MINUTE_DAYS) reason = `この日程は、${label(addDays(checkIn, -LAST_MINUTE_DAYS))}からご予約いただけます。`;
        }
      }
      card.classList.toggle("--off", !!reason);
      off.textContent = reason;
      off.classList.toggle("js--none", !reason);
    });
  }

  function update() {
    const done = !!checkIn && !!checkOut;
    hint.textContent = !checkIn ? "チェックイン日をお選びください。" : !checkOut ? `チェックイン：${label(checkIn)}　つづけて、チェックアウト日をお選びください。` : "";
    hint.classList.toggle("js--none", done);
    dates.classList.toggle("js--none", !done);
    actions.classList.toggle("js--none", !done);
    note.classList.toggle("js--none", !done);
    if (done) {
      const n = diffDays(checkIn!, checkOut!);
      const url = `${engine}?start_date=${checkIn}&end_date=${checkOut}`;
      outIn.textContent = label(checkIn!);
      outOut.textContent = label(checkOut!);
      outNights.textContent = `${n}泊`;
      goLinks.forEach((a) => { a.href = url; });
      ctaText.textContent = `${label(checkIn!)}〜${label(checkOut!)}・${n}泊`;
      ctaButton.textContent = "この日程で予約へ進む";
      ctaButton.href = url;
      ctaButton.target = "_blank";
      ctaButton.rel = "noopener noreferrer";
    } else {
      ctaText.textContent = "日程を選ぶと、その日程の予約画面へ進めます。";
      ctaButton.textContent = "日程を選ぶ";
      ctaButton.href = "#dates";
      ctaButton.removeAttribute("target");
      ctaButton.removeAttribute("rel");
    }
    updatePlans();
    renderMonth();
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
  update();
  if (!firstOpen) showMessage(`ただいま、ご宿泊いただける日がありません。お問い合わせは <a href="mailto:info@koma-house.com">info@koma-house.com</a> までご連絡ください。`);
}
