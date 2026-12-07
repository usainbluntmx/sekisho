/**
 * Estado público de Kanjō (GET /status) para el monitor de ops.
 *
 * Solo datos públicos o agregados: la red, la dirección del operador (pública), las tiendas
 * publicadas con su wallet de cobro (sus pagos ya son públicos en la cadena), conteos de avisos y
 * la salud del repartidor. Nunca ids de Telegram, nombres, pedidos ni llaves.
 */
import { db } from "./db.js";
import { fxDate, rateFor, staleCurrencies, type Currency } from "./currency.js";
import { rpcHealth, type RpcHealth } from "./rpc-health.js";
import { backupHealth, type BackupHealth } from "./backup.js";
import { unreconciledPayments } from "./store.js";

export interface KanjoStatus {
  service: "Kanjō";
  network: string;
  chainId: number;
  operator: string;
  stores: { id: string; merchant: string; lastPaidAt: string | null }[];
  outbox: { pending: number; oldestPendingMinutes: number | null; failed24h: number };
  distributor: { lastRunAt: string | null; lastError: { at: string; message: string } | null };
  paidOrders24h: number;
  /** Tipos de cambio: fecha de FX_RATES_DATE, monedas de las tiendas publicadas, cuáles están viejas y cuáles no tienen tipo de cambio. */
  fx: { date: string | null; inUse: string[]; stale: Currency[]; missing: string[] };
  /** RPC propia: si responde y desde cuándo falla (nunca su URL). */
  rpc: RpcHealth;
  /** Respaldo de la base: si está activo, la copia más reciente y el último error (nunca la ruta). */
  backup: Pick<BackupHealth, "enabled" | "lastAt" | "lastError">;
  /** Cobros registrados cuyo pedido aún no quedó pagado (la conciliación los resuelve cada 5 min). */
  payments: { unreconciled: number };
}

const health: { lastRunAt: string | null; lastError: { at: string; message: string } | null } = { lastRunAt: null, lastError: null };

/** El repartidor terminó una revisión (con o sin repartos). */
export function noteDistributorRun(at = new Date()): void {
  health.lastRunAt = at.toISOString();
}

/** El repartidor falló al revisar o repartir un vault. Se guarda solo el último error, en una línea. */
export function noteDistributorError(message: string, at = new Date()): void {
  health.lastError = { at: at.toISOString(), message: message.split("\n")[0].slice(0, 300) };
}

/** "YYYY-MM-DD HH:MM:SS" (UTC de SQLite) → ISO. */
const iso = (value: string | null) => (value ? new Date(`${value.replace(" ", "T")}Z`).toISOString() : null);

export function kanjoStatus(info: { network: string; chainId: number; operator: string }): KanjoStatus {
  const stores = db
    .prepare(
      `SELECT s.id, s.merchant_address AS merchant,
              (SELECT MAX(o.paid_at) FROM orders o WHERE o.store_id = s.id AND o.status = 'paid') AS lastPaidAt,
              COALESCE(json_extract(CASE WHEN json_valid(s.profile) THEN s.profile ELSE '{}' END, '$.currency'), 'MXN') AS currency
       FROM stores s WHERE s.status = 'published' ORDER BY s.id`
    )
    .all() as { id: string; merchant: string; lastPaidAt: string | null; currency: string }[];
  const outbox = db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM outbox WHERE status = 'pending') AS pending,
         (SELECT MIN(created_at) FROM outbox WHERE status = 'pending') AS oldest,
         (SELECT COUNT(*) FROM outbox WHERE status = 'failed' AND created_at > datetime('now', '-1 day')) AS failed24h`
    )
    .get() as { pending: number; oldest: string | null; failed24h: number };
  const paid = db.prepare("SELECT COUNT(*) AS n FROM orders WHERE status = 'paid' AND paid_at > datetime('now', '-1 day')").get() as { n: number };
  const oldest = iso(outbox.oldest);
  return {
    service: "Kanjō",
    network: info.network,
    chainId: info.chainId,
    operator: info.operator,
    stores: stores.map((s) => ({ id: s.id, merchant: s.merchant, lastPaidAt: iso(s.lastPaidAt) })),
    outbox: {
      pending: Number(outbox.pending),
      oldestPendingMinutes: oldest ? Math.floor((Date.now() - Date.parse(oldest)) / 60_000) : null,
      failed24h: Number(outbox.failed24h),
    },
    distributor: { lastRunAt: health.lastRunAt, lastError: health.lastError },
    paidOrders24h: Number(paid.n),
    fx: (() => {
      const inUse = [...new Set(stores.map((s) => s.currency))].sort();
      return { date: fxDate() ? process.env.FX_RATES_DATE!.trim() : null, inUse, stale: staleCurrencies(inUse), missing: inUse.filter((c) => rateFor(c) === undefined) };
    })(),
    rpc: rpcHealth(),
    backup: (({ enabled, lastAt, lastError }) => ({ enabled, lastAt, lastError }))(backupHealth()),
    payments: { unreconciled: unreconciledPayments() },
  };
}
