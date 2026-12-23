// Google Pay ボタン（予約ページ用）。Google Pay が使えるブラウザのときだけボタンを出す。
// ボタンを押すと Google の支払いシートが開き、受け取ったトークンを呼び出し元（予約の送信）に渡す。
// 決済そのものはサーバー側で fincode に渡して行う（worker/index.js の payWithGoogle）。
export type GooglePayConfig = {
  environment: "TEST" | "PRODUCTION";
  gateway: string;
  gatewayMerchantId: string;
  merchantId?: string;
  merchantName: string;
  networks: string[];
};
type Handlers = {
  /** 押された時点の金額を返す。入力に不備があるときは、案内を出して null を返す（支払いシートは開かない） */
  amount: () => number | null;
  /** トークン（Base64 済み）を受け取って予約を送信する */
  onToken: (token: string, amount: number) => Promise<void>;
  onError: (message: string) => void;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const google: any;
let loading: Promise<void> | null = null;
function loadScript() {
  loading ??= new Promise<void>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://pay.google.com/gp/p/js/pay.js";
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("pay.js"));
    document.head.appendChild(s);
  });
  return loading;
}

/** 使えるときだけ target に Google Pay ボタンを入れて true を返す */
export async function mountGooglePay(target: HTMLElement, cfg: GooglePayConfig, handlers: Handlers): Promise<boolean> {
  try {
    await loadScript();
    const client = new google.payments.api.PaymentsClient({ environment: cfg.environment });
    const base = { apiVersion: 2, apiVersionMinor: 0 };
    // fincode の Google Pay は PAN_ONLY のみ対応（3Dセキュア認証は fincode の画面で行う）
    const card = { type: "CARD", parameters: { allowedAuthMethods: ["PAN_ONLY"], allowedCardNetworks: cfg.networks } };
    const ready = await client.isReadyToPay({ ...base, allowedPaymentMethods: [card] });
    if (!ready || !ready.result) return false;
    let busy = false;
    const button = client.createButton({
      buttonColor: "black",
      buttonType: "pay",
      buttonLocale: "ja",
      buttonSizeMode: "fill",
      onClick: () => {
        if (busy) return;
        const amount = handlers.amount();
        if (amount === null) return;
        busy = true;
        // 支払いシートは、ボタンを押した流れの中で（待ちを挟まずに）開く
        client
          .loadPaymentData({
            ...base,
            allowedPaymentMethods: [{ ...card, tokenizationSpecification: { type: "PAYMENT_GATEWAY", parameters: { gateway: cfg.gateway, gatewayMerchantId: cfg.gatewayMerchantId } } }],
            transactionInfo: { currencyCode: "JPY", countryCode: "JP", totalPrice: String(amount), totalPriceStatus: "FINAL" },
            merchantInfo: { merchantId: cfg.merchantId, merchantName: cfg.merchantName },
          })
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .then((data: any) => handlers.onToken(btoa(unescape(encodeURIComponent(data.paymentMethodData.tokenizationData.token))), amount))
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .catch((err: any) => {
            // 利用者が支払いシートを閉じたときは何もしない
            if (!err || err.statusCode !== "CANCELED") handlers.onError("Google Pay を開始できませんでした。「お支払いへ進む」からお手続きください。");
          })
          .finally(() => {
            busy = false;
          });
      },
    });
    target.textContent = "";
    target.appendChild(button);
    return true;
  } catch {
    return false;
  }
}
