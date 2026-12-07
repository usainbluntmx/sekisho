/**
 * Cobro de un pedido, compartido por todos los canales de pago (checkout web y MCP):
 * mismas validaciones, mismo candado de liquidación y mismo registro.
 */
import {
  getOrder,
  getStockShortages,
  getStore,
  isExpired,
  markOrderPaid,
  recordPayment,
  type PaymentRecord,
} from "./store.js";
import { db } from "./db.js";
import { unreconciledPayments } from "./store.js";
import { getPaymentMethod } from "./payments/index.js";
import { sekisho, type UsdcQuoteDetails } from "./payments/usdc-sekisho.js";
import { enqueueDuplicatePayment, enqueueOrderPaid } from "./notify.js";
import { processOutbox } from "./outbox.js";
import { isSettling, tryStartSettlement } from "./settlement-guard.js";
import { safeEqual } from "./security.js";
import { checkAfterPayment } from "./distributor.js";
import { formatQuantity } from "./units.js";
import { enqueueNotification } from "./outbox.js";
import { authorizationOf, recoverSettlement, usdcAuthorizationReader, type AuthorizationReader } from "./settle-recovery.js";

/** Mensaje para un pedido que venció sin pagarse (mismo texto en web, WhatsApp y MCP). */
export const EXPIRED_MESSAGE = "Este pedido venció sin pagarse. Pide al asistente que lo arme de nuevo.";

/** Mensaje para un pedido de una tienda que no está publicada (pedidos de /probar o tienda dada de baja). */
export const UNPUBLISHED_MESSAGE =
  "Esta tienda todavía no está publicada: sus pedidos son de prueba y no se pueden pagar.";

const EXPLORER = sekisho.config.explorer;

/** Cotización del pedido (monto exacto y vault de SU tienda). */
export async function quoteFor(orderId: string): Promise<UsdcQuoteDetails> {
  const found = getOrder(orderId);
  const store = found && getStore(found.order.store_id);
  if (!found || !store) throw new Error(`Pedido no encontrado: ${orderId}`);
  const quote = await getPaymentMethod().createQuote(found.order, store);
  return quote.details as UsdcQuoteDetails;
}

/** true si el token corresponde al pedido (sin token válido, el pedido "no existe"). */
export function hasValidToken(orderId: string, token: string): boolean {
  const found = getOrder(orderId);
  return Boolean(found?.order.pay_token && token && safeEqual(token, found.order.pay_token));
}

export interface BlockReason {
  status: 404 | 409;
  error: string;
}

/** Motivo por el que un pedido no se puede cobrar en este momento, o null si sí se puede. */
export function blockReason(orderId: string, token: string): BlockReason | null {
  if (!hasValidToken(orderId, token)) return { status: 404, error: "Pedido no encontrado." };

  const found = getOrder(orderId)!;
  // Solo cobran las tiendas publicadas: la aprobación del admin es también el permiso para cobrar
  if (getStore(found.order.store_id)?.status !== "published") return { status: 409, error: UNPUBLISHED_MESSAGE };
  if (isExpired(found.order)) return { status: 409, error: EXPIRED_MESSAGE };
  if (found.order.status !== "pending_payment") {
    return { status: 409, error: "Este pedido ya fue pagado o ya no está disponible." };
  }

  if (isSettling(orderId)) {
    return { status: 409, error: "Ya hay un pago en proceso para este pedido. Espera unos segundos." };
  }

  const shortages = getStockShortages(orderId);
  if (shortages.length > 0) {
    const names = shortages.map((s) => `${s.name} (quedan ${formatQuantity(s.available, s.unit)})`).join(", ");
    return {
      status: 409,
      error: `Sin stock suficiente: ${names}. Pide al asistente que ajuste tu pedido.`,
    };
  }

  return null;
}

/**
 * Justo antes de liquidar: revalida el pedido y toma el candado.
 * Devuelve el motivo si NO se debe cobrar; null si el candado quedó tomado (liberarlo con endSettlement).
 */
export function claimForSettlement(orderId: string, token: string): string | null {
  const blocked = blockReason(orderId, token);
  if (blocked) {
    console.warn(`[pago] Liquidación cancelada para ${orderId}: ${blocked.error}`);
    return blocked.error;
  }
  if (!tryStartSettlement(orderId)) return "Ya hay un pago en proceso para este pedido.";
  return null;
}

export interface SettleAbort {
  abort: true;
  reason: string;
}

/**
 * Hook previo a liquidar, compartido por el checkout y MCP. Falla cerrado: x402 solo detiene el
 * cobro con un aborto explícito (si el hook lanza, registra un aviso y liquida igual), así que sin
 * contexto o ante cualquier excepción se aborta. Llama a `claimed` cuando el candado quedó tomado.
 */
export function beforeSettleGuard(
  ctx: { orderId: string; token: string } | undefined,
  claimed: () => void,
  claim: (orderId: string, token: string) => string | null = claimForSettlement
): SettleAbort | undefined {
  if (!ctx) {
    console.error("[pago] Liquidación sin pedido asociado: se cancela");
    return { abort: true, reason: "Pago sin pedido asociado." };
  }
  try {
    const refused = claim(ctx.orderId, ctx.token);
    if (refused) return { abort: true, reason: refused };
    claimed();
    return undefined;
  } catch (error) {
    console.error(`[pago] No se pudo revalidar el pedido ${ctx.orderId}; no se cobra:`, error);
    return { abort: true, reason: "No pudimos validar el pedido. No se hizo ningún cargo; intenta de nuevo." };
  }
}

function recordSafely(payment: PaymentRecord): void {
  try {
    recordPayment(payment);
  } catch (error) {
    console.error(`[pago] No se pudo registrar el pago ${payment.tx}:`, error);
  }
}

/** Procesa la bandeja de salida en segundo plano; si falla, se registra y el worker reintenta. */
function kickOutbox(): void {
  processOutbox().catch((error) => console.error("[pago] Error al procesar avisos (el worker reintenta):", error));
}

/** Tareas posteriores al pago: reparto (según el modo) y avisos por la bandeja de salida. */
export async function afterOrderPaid(orderId: string, tx: string): Promise<void> {
  const found = getOrder(orderId);
  const store = found && getStore(found.order.store_id);
  if (!found || !store) return;

  try {
    enqueueOrderPaid(orderId);
    kickOutbox();
  } catch (error) {
    console.error("[pago] No se pudieron encolar los avisos (se recuperan al reiniciar):", error);
  }

  try {
    await getPaymentMethod().afterPaid?.(found.order, store, tx);
  } catch (error) {
    console.error("[pago] El reparto falló (el distributor lo recupera):", error);
  }

  // Por lotes: revisa la política en cuanto entra el pago (sin esperar la revisión periódica)
  checkAfterPayment(store.merchant_address as `0x${string}`);
}

export interface SettledPayment {
  tx: string;
  payer?: string;
  amountAtomic: number;
}

/**
 * Después de liquidar: el dinero ya se movió, así que esto nunca debe perder el registro.
 * Marca el pedido como pagado (o registra un pago duplicado) y lanza las tareas posteriores.
 */
export function recordSettledOrder(
  orderId: string,
  payment: SettledPayment,
  after: (orderId: string, tx: string) => Promise<void> = afterOrderPaid
): { updated: boolean } {
  const base = { tx: payment.tx, orderId, payer: payment.payer, amountAtomic: payment.amountAtomic };

  let result: ReturnType<typeof markOrderPaid>;
  try {
    result = markOrderPaid(orderId, payment.tx);
  } catch (error) {
    console.error(`[pago] CRÍTICO: el pago ${payment.tx} se liquidó pero el pedido ${orderId} no se pudo actualizar`, error);
    recordSafely({ ...base, kind: "order" });
    // El pago quedó en payments: la conciliación (al arrancar y cada 5 min) marca el pedido como pagado
    // y lanza los avisos. Mientras, el admin se entera
    alertAdmin(
      `settle-unrecorded:${orderId}:${payment.tx}`,
      `⚠️ Pedido *${orderId}*: el cobro entró (${EXPLORER}/tx/${payment.tx}) pero no pude marcar el pedido como pagado. Lo reintento cada 5 minutos; si sigue así, revisa los logs.`
    );
    return { updated: false };
  }

  if (!result.updated) {
    recordSafely({ ...base, kind: "duplicate" });
    console.warn(`[pago] Pago duplicado del pedido ${orderId} → ${EXPLORER}/tx/${payment.tx}`);
    try {
      enqueueDuplicatePayment(orderId, payment.tx, base.amountAtomic);
      kickOutbox();
    } catch (error) {
      console.error("[pago] No se pudo encolar el aviso de duplicado:", error);
    }
    return { updated: false };
  }

  recordSafely({ ...base, kind: "order" });
  console.log(`[pago] Pedido ${orderId} pagado → ${EXPLORER}/tx/${payment.tx}`);
  if (result.shortages.length > 0) console.warn(`[pago] Pedido ${orderId} pagado SIN stock suficiente:`, result.shortages);

  after(orderId, payment.tx).catch((error) =>
    console.error(`[pago] Error en tareas posteriores al pago del pedido ${orderId}:`, error)
  );
  return { updated: true };
}

export interface RescueOptions {
  reader?: AuthorizationReader;
  attempts?: number;
  delayMs?: number;
  /** Revisiones tardías (por si la transacción se queda en el mempool): 2 y 10 min. */
  lateChecksMs?: number[];
  after?: (orderId: string, tx: string) => Promise<void>;
}

/** Aviso al admin por la bandeja de salida; nunca lanza (se llama justo cuando algo ya falló). */
function alertAdmin(key: string, text: string): void {
  const admin = process.env.KANJO_ADMIN_ID?.trim();
  if (!admin) return;
  try {
    enqueueNotification(key, admin, text);
    kickOutbox();
  } catch (error) {
    console.error("[pago] No se pudo avisar al admin:", error);
  }
}

export interface ReconcileResult {
  /** Pedidos que se marcaron pagados en esta pasada. */
  fixed: string[];
  /** Pagos que siguen sin poder aplicarse a su pedido. */
  pending: number;
}

/**
 * Conciliación: un cobro registrado en payments (kind "order") cuyo pedido no quedó pagado, porque
 * marcarlo falló justo después de liquidar (la base ocupada, el proceso que se cayó…). Se marca pagado
 * con esa transacción, como cualquier pago (también si el pedido venció o la tienda se dio de baja), y
 * corren los avisos y el reparto. Idempotente: un pedido ya pagado no vuelve a salir.
 */
export function reconcileRecordedPayments(after: (orderId: string, tx: string) => Promise<void> = afterOrderPaid): ReconcileResult {
  const rows = db
    .prepare(
      `SELECT p.tx, p.order_id AS orderId FROM payments p JOIN orders o ON o.id = p.order_id
       WHERE p.kind = 'order' AND o.status <> 'paid' AND p.created_at > datetime('now', '-30 days')
       ORDER BY p.created_at`
    )
    .all() as { tx: string; orderId: string }[];
  const fixed: string[] = [];
  for (const { tx, orderId } of rows) {
    try {
      const result = markOrderPaid(orderId, tx);
      if (!result.updated) continue;
      fixed.push(orderId);
      console.log(`[pago] Conciliación: el pedido ${orderId} quedó pagado con ${EXPLORER}/tx/${tx}`);
      after(orderId, tx).catch((error) => console.error(`[pago] Error en tareas posteriores al pago del pedido ${orderId}:`, error));
    } catch (error) {
      console.error(`[pago] Conciliación: el pedido ${orderId} todavía no se pudo marcar como pagado:`, error);
    }
  }
  return { fixed, pending: unreconciledPayments() };
}

function warnAdmin(orderId: string, from: string): void {
  console.error(`[pago] CRÍTICO: la autorización de ${from} para el pedido ${orderId} ya se usó en la cadena, pero no encontré su transacción. Revísalo en ${EXPLORER}/address/${from}`);
  const admin = process.env.KANJO_ADMIN_ID?.trim();
  if (!admin) return;
  try {
    enqueueNotification(
      `settle-unknown:${orderId}:${from}`,
      admin,
      `⚠️ Pedido *${orderId}*: el cobro marcó error, pero la autorización de pago de ${from} ya se usó en la cadena y no encontré la transacción. Revisa la wallet en ${EXPLORER}/address/${from} y, si el pago llegó, márcalo a mano.`
    );
    kickOutbox();
  } catch (error) {
    console.error("[pago] No se pudo avisar al admin:", error);
  }
}

/**
 * Una liquidación reportó error: revisa en la cadena si el cobro sí ocurrió (ver settle-recovery.ts).
 * Si ocurrió, registra el pedido como pagado y devuelve la transacción; si no, deja revisiones tardías
 * por si la transacción todavía entra. Nunca lanza.
 */
export async function rescueFailedSettlement(orderId: string, payload: unknown, amountAtomic: number, opts: RescueOptions = {}): Promise<string | null> {
  const auth = authorizationOf(payload);
  if (!auth) return null;
  const reader = opts.reader ?? usdcAuthorizationReader(sekisho.publicClient, sekisho.config.usdc);
  const record = (tx: string) => recordSettledOrder(orderId, { tx, payer: auth.from, amountAtomic }, opts.after);

  try {
    const result = await recoverSettlement(reader, auth, { attempts: opts.attempts, delayMs: opts.delayMs });
    if (result.status === "settled") {
      console.warn(`[pago] La liquidación del pedido ${orderId} reportó error, pero el cobro sí entró en la cadena (${result.tx}): lo registro.`);
      record(result.tx);
      return result.tx;
    }
    if (result.status === "used-no-tx") {
      warnAdmin(orderId, auth.from);
      return null;
    }
  } catch (error) {
    console.error(`[pago] No pude revisar en la cadena el cobro del pedido ${orderId}:`, error);
  }

  for (const ms of opts.lateChecksMs ?? [120_000, 600_000]) {
    setTimeout(() => {
      recoverSettlement(reader, auth, { attempts: 1 })
        .then((late) => {
          if (late.status === "settled") {
            console.warn(`[pago] El cobro del pedido ${orderId} entró tarde (${late.tx}): lo registro.`);
            record(late.tx); // si el pedido ya se pagó con otro intento, queda como pago duplicado y se avisa
          } else if (late.status === "used-no-tx") warnAdmin(orderId, auth.from);
        })
        .catch(() => {});
    }, ms).unref();
  }
  return null;
}
