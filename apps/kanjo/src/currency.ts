/**
 * Moneda en la que cada tienda captura sus precios.
 *
 * Lo que se cobra siempre es USDC. La moneda local solo sirve para capturar (el comercio escribe
 * "600" en su moneda y se convierte UNA vez a USDC) y para mostrar un aproximado. Así el precio
 * que ve el cliente no cambia solo de un día a otro.
 *
 * Los tipos de cambio los mantiene el admin a mano en FX_RATES ("MXN:19.67,COP:4100,…"), con la
 * fecha en FX_RATES_DATE. USD va fijo en 1. FX_MXN_PER_USDC se sigue leyendo para MXN.
 */
export const CURRENCIES = {
  MXN: { name: "pesos mexicanos", maxAgeDays: 7 },
  ARS: { name: "pesos argentinos", maxAgeDays: 2 },
  COP: { name: "pesos colombianos", maxAgeDays: 7 },
  BRL: { name: "reales brasileños", maxAgeDays: 7 },
  VES: { name: "bolívares", maxAgeDays: 2 },
  PEN: { name: "soles", maxAgeDays: 7 },
  USD: { name: "dólares", maxAgeDays: Infinity },
} as const;

export type Currency = keyof typeof CURRENCIES;
export const CURRENCY_CODES = Object.keys(CURRENCIES) as Currency[];

export function isCurrency(value: unknown): value is Currency {
  return typeof value === "string" && value in CURRENCIES;
}

/** "MXN:19.67, COP=4100" → { MXN: 19.67, COP: 4100 }. Entradas mal escritas se reportan en `problems`. */
export function parseFxRates(raw: string | undefined): { rates: Partial<Record<Currency, number>>; problems: string[] } {
  const rates: Partial<Record<Currency, number>> = {};
  const problems: string[] = [];
  for (const part of (raw ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
    const m = part.match(/^([A-Za-z]{3})\s*[:=]\s*(\d+(?:\.\d+)?)$/);
    const code = m?.[1].toUpperCase();
    if (!m || !isCurrency(code) || code === "USD" || !(Number(m[2]) > 0)) {
      problems.push(`"${part}" (usa CÓDIGO:valor con ${CURRENCY_CODES.filter((c) => c !== "USD").join(", ")})`);
      continue;
    }
    rates[code] = Number(m[2]);
  }
  return { rates, problems };
}

/** Unidades de la moneda por 1 USDC. USD = 1. undefined si no hay tipo de cambio. */
export function rateFor(code: string, env: NodeJS.ProcessEnv = process.env): number | undefined {
  const c = code.toUpperCase();
  if (c === "USD" || c === "USDC") return 1;
  if (!isCurrency(c)) return undefined;
  const fromTable = parseFxRates(env.FX_RATES).rates[c];
  if (fromTable) return fromTable;
  if (c === "MXN" && Number(env.FX_MXN_PER_USDC) > 0) return Number(env.FX_MXN_PER_USDC);
  return undefined;
}

/** Monedas que hoy se pueden elegir (las que tienen tipo de cambio). */
export function availableCurrencies(env: NodeJS.ProcessEnv = process.env): Currency[] {
  return CURRENCY_CODES.filter((c) => rateFor(c, env) !== undefined);
}

/** FX_RATES_DATE como fecha, o null si no está o no es una fecha. */
export function fxDate(env: NodeJS.ProcessEnv = process.env): Date | null {
  const raw = env.FX_RATES_DATE?.trim();
  if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const date = new Date(`${raw}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Monedas en uso cuyo tipo de cambio ya está viejo: más de 7 días (2 para ARS y VES, que se mueven
 * rápido), o sin fecha registrada. USD nunca.
 */
export function staleCurrencies(used: Iterable<string>, now = new Date(), env: NodeJS.ProcessEnv = process.env): Currency[] {
  const date = fxDate(env);
  const ageDays = date ? (now.getTime() - date.getTime()) / 86_400_000 : Infinity;
  return [...new Set(used)].filter((c): c is Currency => isCurrency(c) && c !== "USD" && ageDays > CURRENCIES[c].maxAgeDays);
}

/** Precio en USDC (atómico) → "≈ 600 MXN" en la moneda de la tienda. Vacío para USD o sin tipo de cambio. */
export function approxLocal(atomic: number, code: string, env: NodeJS.ProcessEnv = process.env): string {
  const c = code.toUpperCase();
  if (c === "USD" || c === "USDC") return "";
  const rate = rateFor(c, env);
  if (!rate) return "";
  const value = (atomic / 1_000_000) * rate;
  const shown = value >= 100 ? Math.round(value).toLocaleString("en-US") : Number(value.toFixed(2)).toString();
  return `≈ ${shown} ${c}`;
}
