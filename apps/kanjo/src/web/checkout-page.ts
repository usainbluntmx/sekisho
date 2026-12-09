import { isExpired, lineTotal, type Order, type OrderItem, type Store } from "../store.js";
import { itemLabel } from "../units.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { formatUsdc } from "../money.js";
import { PRIVACY_URL } from "../privacy.js";

/** Huella del bundle del checkout: cambia en cada build, así el navegador no usa una versión vieja. */
const CHECKOUT_JS_VERSION = (() => {
  try {
    return createHash("sha256").update(readFileSync("public/checkout.js")).digest("hex").slice(0, 12);
  } catch {
    return String(Date.now());
  }
})();

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #f6f6f4; color: #1a1a1a; margin: 0; }
    main { max-width: 420px; margin: 40px auto; padding: 0 16px; }
    .card { background: #fff; border-radius: 16px; padding: 24px; box-shadow: 0 2px 12px rgba(0,0,0,.06); }
    h1 { font-size: 20px; margin: 0 0 4px; }
    .muted { color: #666; font-size: 14px; }
    table { width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 15px; }
    td { padding: 6px 0; } td:last-child { text-align: right; }
    .total td { border-top: 1px solid #eee; font-weight: 700; padding-top: 12px; }
    button { width: 100%; padding: 14px; border: 0; border-radius: 12px; background: #e84142; color: #fff; font-size: 16px; font-weight: 600; cursor: pointer; }
    button:disabled { opacity: .6; cursor: default; }
    #status { margin-top: 16px; font-size: 14px; line-height: 1.5; word-break: break-word; }
    a { color: #e84142; }
    .no-wallet { margin-top: 4px; font-size: 14px; line-height: 1.5; }
    .no-wallet p { margin: 0 0 12px; }
    .btn-link { display: block; box-sizing: border-box; width: 100%; padding: 14px; border-radius: 12px; background: #e84142; color: #fff; font-size: 16px; font-weight: 600; text-align: center; text-decoration: none; }
    button.btn-outline { margin-top: 10px; background: #fff; color: #1a1a1a; border: 1px solid #ddd; }
    .legal { text-align: center; font-size: 12px; color: #888; margin: 16px 0; }
    .legal a { color: #888; }
  </style>
</head>
<body><main>${body}<p class="legal"><a href="${escapeHtml(PRIVACY_URL)}" target="_blank" rel="noopener noreferrer">Aviso de privacidad</a></p></main></body>
</html>`;
}

export interface CheckoutPageData {
  store: Store;
  order: Order;
  items: OrderItem[];
  usdc: string;
  chainId: number;
  explorer: string;
  payToken: string;
}

export function renderCheckoutPage({ store, order, items, usdc, chainId, explorer, payToken }: CheckoutPageData): string {
  const rows = items
    .map(
      (i) =>
        `<tr><td>${escapeHtml(itemLabel(i.name, i.quantity, i.unit))}</td><td>${formatUsdc(lineTotal(i))} USDC</td></tr>`
    )
    .join("");

  const paid = order.status === "paid";

  const action = paid
    ? `<p>✅ Este pedido ya está pagado.</p>
       ${order.payment_tx ? `<p class="muted"><a href="${explorer}/tx/${escapeHtml(order.payment_tx)}" target="_blank" rel="noopener noreferrer">Ver transacción</a></p>` : ""}`
    : isExpired(order)
      ? `<p>⏰ Este pedido venció sin pagarse. Pide al asistente que lo arme de nuevo.</p>`
      : order.status === "cancelled"
      ? `<p>Este pedido fue cancelado.</p>`
      : store.status !== "published"
      ? `<p>🧪 Esta tienda todavía está en pruebas: este pedido no se puede pagar.</p>`
      : `<button id="pay-button">Pagar ${formatUsdc(order.total_atomic)} USDC</button>
          <div id="no-wallet" class="no-wallet" hidden>
           <p><b>Para pagar necesitas una wallet.</b> Abre este pedido en el navegador de tu wallet:</p>
           <a id="open-metamask" class="btn-link" href="#">Abrir en MetaMask</a>
           <button id="copy-link" type="button" class="btn-outline">Copiar link de pago</button>
           <p class="muted" style="margin-top:12px">¿Usas Core? Copia el link y pégalo en su navegador (botón <b>Browser</b>).</p>
         </div>
         <div id="status" class="muted">Paga con tu wallet en Avalanche. Solo firmas, sin pagar gas.</div>
         <script type="module" src="/public/checkout.js?v=${CHECKOUT_JS_VERSION}"></script>`;

  return layout(
    `Pagar pedido ${order.id}`,
    `<div class="card" id="checkout"
        data-order-id="${order.id}"
        data-pay-token="${escapeHtml(payToken)}"
        data-amount="${order.total_atomic}"
        data-asset="${usdc}"
        data-chain-id="${chainId}"
        data-explorer="${explorer}">
      <h1>${escapeHtml(store.name)}</h1>
      <div class="muted">Pedido ${order.id}</div>
      <table>
        ${rows}
        <tr class="total"><td>Total</td><td>${formatUsdc(order.total_atomic)} USDC</td></tr>
      </table>
      ${action}
    </div>`
  );
}

export function renderNotFound(): string {
  return layout(
    "Pedido no encontrado",
    `<div class="card"><h1>Pedido no encontrado</h1><p class="muted">Revisa el link que te enviamos por WhatsApp.</p></div>`
  );
}