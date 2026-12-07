import type { Address, Hash } from "viem";

export interface EndpointExpect {
  status?: number;
  /** Fragmento que debe aparecer en el Content-Type, p. ej. "text/html". */
  contentType?: string;
}

export type Net = "avalanche" | "avalancheFuji";

export const NET_LABEL: Record<Net, string> = { avalanche: "mainnet", avalancheFuji: "Fuji" };

/**
 * Una instancia de Kanjō. El monitor lee su `GET /status` y de ahí saca el operador y las tiendas
 * publicadas, así cada tienda nueva queda vigilada sin editar watch.json. `active: false` = todavía
 * no se lanza: se muestra en el reporte pero no se lee ni alerta.
 */
export interface KanjoWatch {
  label: string;
  url: string;
  network: Net;
  minAvax: string;
  splitAtUsdc: string;
  active?: boolean;
}

/** Lo que responde `GET /status` de Kanjō. */
export interface KanjoStatusJson {
  service: string;
  network: string;
  chainId: number;
  operator: Address;
  stores: { id: string; merchant: Address; lastPaidAt: string | null }[];
  outbox: { pending: number; oldestPendingMinutes: number | null; failed24h: number };
  distributor: { lastRunAt: string | null; lastError: { at: string; message: string } | null };
  paidOrders24h: number;
  /** Desde el paso 61 de Kanjō (instancias viejas no lo mandan). */
  fx?: { date: string | null; inUse: string[]; stale: string[]; missing: string[] };
  /** Desde el paso 63: salud de la RPC propia de esa instancia (nunca su URL). */
  rpc?: { custom: boolean; ok: boolean | null; checkedAt: string | null; failingSince: string | null; lastError: string | null };
  /** Desde el paso 67: respaldo diario de la base (nunca su ruta). */
  backup?: { enabled: boolean; lastAt: string | null; lastError: { at: string; message: string } | null };
  /** Desde el paso 67: cobros registrados cuyo pedido aún no quedó pagado. */
  payments?: { unreconciled: number };
}

/** watch.json: qué se vigila. Solo direcciones públicas. */
export interface Watch {
  networks: Partial<
    Record<
      Net,
      {
        operators: { label: string; address: Address; minAvax: string }[];
        merchants: { label: string; address: Address; splitAtUsdc: string }[];
        admin?: { factory: Address; safe: Address };
      }
    >
  >;
  /**
   * `expect` es opcional: por defecto basta un 2xx. Sirve para vigilar rutas que deben
   * responder algo concreto, p. ej. la página de pago de Kanjō con un pedido falso
   * (404 en HTML = la ruta existe; 404 en texto plano = la ruta desapareció).
   */
  endpoints: { label: string; url: string; expect?: EndpointExpect }[];
  kanjo?: KanjoWatch[];
  metricsUrl: string;
  /** Directorio publicado en el sitio (ruta relativa a ops/). */
  servicesFile: string;
  github: string;
  rules: {
    pendingMaxHours: number;
    pendingAgeMinUsdc: string;
    metricsMaxLagBlocks: number;
    adminLookbackBlocks: number;
    remindEveryHours: number;
    /** Minutos que puede esperar un aviso de Kanjō antes de alertar (default 30). */
    kanjoOutboxMaxMinutes: number;
    /** Minutos sin revisión del repartidor de Kanjō antes de alertar (default 60). */
    kanjoDistributorMaxMinutes: number;
    /** Minutos que puede fallar la RPC propia de Kanjō antes de alertar (default 15). */
    kanjoRpcMaxMinutes?: number;
    /** Horas sin una copia nueva de la base antes de alertar (por defecto 26: se respalda cada 24 h). */
    kanjoBackupMaxHours?: number;
  };
}

/** Todo lo que se leyó en un chequeo. Lo que no se pudo leer queda en `errors`. */
export interface Facts {
  at: Date;
  balances: { network: Net; label: string; address: Address; wei: bigint; minWei: bigint }[];
  vaults: {
    network: Net;
    label: string;
    merchant: Address;
    vault: Address;
    deployed: boolean;
    pending: bigint; // USDC atómico (6 decimales)
    splitAt: bigint;
    lastPaymentAt: Date | null; // solo mainnet (sale de /v1/metrics)
  }[];
  endpoints: { label: string; url: string; ok: boolean; status?: number; ms?: number; error?: string }[];
  /** Cada instancia de Kanjō: su /status si está activa y se pudo leer. */
  kanjo: { label: string; url: string; network: Net; active: boolean; status?: KanjoStatusJson }[];
  metrics?: {
    syncing: boolean;
    syncedBlock: bigint | null;
    chainHead: bigint | null;
    totalPayments: number;
    x402Payments: number;
    externalPayments: number;
    last24h: { payments: number; external: number; x402: number; capped: boolean };
  };
  admin: { network: Net; contract: "factory" | "safe"; event: string; tx: Hash; block: bigint }[];
  /** Último bloque revisado por red para eventos de administración (se guarda en el estado). */
  adminScannedTo: Partial<Record<Net, bigint>>;
  /** Cada servicio del directorio, pedido sin pagar: debe responder el 402 prometido. */
  services: { id: string; name: string; problems: string[] }[];
  ci?: { id: number; status: string; conclusion: string | null; title: string; sha: string; url: string };
  errors: { key: string; text: string }[];
}

export interface Alert {
  key: string;
  text: string;
}
