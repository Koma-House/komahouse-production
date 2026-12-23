// Apple Pay ボタン（予約ページ用）。Apple Pay が使えるブラウザ（Safari など）のときだけボタンを出す。
// ボタンを押すと Apple の支払いシートが開く。シートが求める「店舗の確認」はサーバー（/dayuse/api/applepay/validate）に問い合わせ、
// 受け取ったトークンを呼び出し元（予約の送信）に渡す。決済そのものはサーバー側で fincode に渡して行う。
export type ApplePayConfig = {
  merchantId: string;
  merchantName: string;
  networks: string[];
};
type Handlers = {
  /** 押された時点の金額を返す。入力に不備があるときは、案内を出して null を返す（支払いシートは開かない） */
  amount: () => number | null;
  /** トークン（Base64 済み）を受け取って予約を送信する。成功したら移動先のURL、失敗したら null を返す */
  onToken: (token: string, amount: number) => Promise<string | null>;
  onError: (message: string) => void;
};

const API = "/dayuse/api";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyWindow = Window & { ApplePaySession?: any };

/** 使えるときだけ target に Apple Pay ボタンを入れて true を返す */
export function mountApplePay(target: HTMLElement, cfg: ApplePayConfig, handlers: Handlers): boolean {
  const Session = (window as AnyWindow).ApplePaySession;
  try {
    if (!Session || !Session.canMakePayments()) return false;
  } catch {
    return false;
  }
  const button = document.createElement("button");
  button.type = "button";
  button.className = "duForm_apayButton";
  button.lang = "ja";
  button.setAttribute("aria-label", "Apple Pay で支払う");
  let busy = false;
  button.addEventListener("click", () => {
    if (busy) return;
    const amount = handlers.amount();
    if (amount === null) return;
    busy = true;
    let session;
    try {
      // 支払いシートは、ボタンを押した流れの中で（待ちを挟まずに）開く
      session = new Session(3, {
        countryCode: "JP",
        currencyCode: "JPY",
        supportedNetworks: cfg.networks,
        merchantCapabilities: ["supports3DS"],
        total: { label: cfg.merchantName, amount: String(amount) },
      });
    } catch {
      busy = false;
      handlers.onError("Apple Pay を開始できませんでした。「お支払いへ進む」からお手続きください。");
      return;
    }
    // 店舗の確認（支払いシートが開いた直後に求められる）
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    session.onvalidatemerchant = async (event: any) => {
      try {
        const res = await fetch(`${API}/applepay/validate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ validationURL: event.validationURL }) });
        const data = await res.json();
        if (!data.ok || !data.session) throw new Error("validate");
        session.completeMerchantValidation(data.session);
      } catch {
        try {
          session.abort();
        } catch {
          /* すでに閉じている */
        }
        busy = false;
        handlers.onError("Apple Pay を開始できませんでした。「お支払いへ進む」からお手続きください。");
      }
    };
    // 購入者が支払いを承認したとき。予約を送信し、決済まで済んだら完了ページへ進む
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    session.onpaymentauthorized = async (event: any) => {
      let next: string | null = null;
      try {
        const token = btoa(unescape(encodeURIComponent(JSON.stringify(event.payment.token.paymentData))));
        next = await handlers.onToken(token, amount);
      } catch {
        next = null;
      }
      session.completePayment(next ? Session.STATUS_SUCCESS : Session.STATUS_FAILURE);
      busy = false;
      if (next) location.href = next;
    };
    session.oncancel = () => {
      busy = false;
    };
    session.begin();
  });
  target.textContent = "";
  target.appendChild(button);
  return true;
}
