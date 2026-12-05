/**
 * Normalización del catálogo extraído (sin red ni base de datos: se prueba offline).
 */

import type { Unit } from "./units.js";
import { isCurrency, rateFor } from "./currency.js";

/** Explica qué tipo de cambio falta (MXN también puede venir de FX_MXN_PER_USDC). */
export function missingRate(code: string): string {
  return code === "MXN"
    ? "falta el tipo de cambio de MXN: ponlo en FX_RATES (MXN:19.67) o en FX_MXN_PER_USDC"
    : `falta el tipo de cambio de ${code}: ponlo en FX_RATES (por ejemplo ${code}:123.45)`;
}

export interface CatalogItem {
  name: string;
  description: string;
  /** Precio por pieza, o por kg si `unit` es "kg". */
  price_atomic: number;
  unit: Unit;
  category: string;
  image_url: string | null;
  /** Existencias en unidades base (piezas o gramos). Solo vienen de un archivo; la importación web no las trae. */
  stock?: number;
  /** Cómo se nombra la unidad ("hora", "servicio"); vacío o ausente = pieza o kg. */
  unit_label?: string;
  /** No se agota (servicios). */
  unlimited?: boolean;
}

/** Mínimo por producto: 0.01 USDC. */
export const MIN_ATOMIC = 10_000;

/** Minúsculas, sin acentos ni puntuación: compara nombres entre importaciones. */
export function normalizeName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Precio en la moneda de la tienda → unidades atómicas de USDC (6 decimales). Lanza si no es convertible.
 * `fx` (unidades por 1 USDC) reemplaza al de FX_RATES cuando se pasa (pruebas y vistas previas).
 */
export function toAtomic(price: number, currency: string, fx?: number): number {
  if (!Number.isFinite(price) || price <= 0) throw new Error(`Precio inválido: ${price}`);
  const code = currency.toUpperCase();
  let usd = price;
  if (code !== "USD" && code !== "USDC") {
    if (!isCurrency(code)) throw new Error(`Moneda no soportada: ${code}`);
    const rate = fx !== undefined ? fx : rateFor(code);
    if (!(rate !== undefined && rate > 0)) throw new Error(missingRate(code));
    usd = price / rate;
  }
  // Redondeo a centavos: así los subtotales que dice el agente suman exactamente el total cobrado
  const atomic = Math.round(usd * 100) * 10_000;
  if (atomic < MIN_ATOMIC) throw new Error(`Precio por debajo de 0.01 USDC: ${price} ${code}`);
  return atomic;
}

/** Solo URLs http(s); las relativas se resuelven contra la página de origen. */
export function resolveImageUrl(value: unknown, sourceUrl: string): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim(), sourceUrl);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

interface RawItem {
  name?: unknown;
  description?: unknown;
  price?: unknown;
  unit?: unknown;
  category?: unknown;
  image_url?: unknown;
  available?: unknown;
}

export interface NormalizeOptions {
  currency: string;
  sourceUrl: string;
  maxItems: number;
  /** Unidades de `currency` por 1 USDC; sin él se usa FX_RATES. */
  fx?: number;
}

/** "kg", "kilo", "por kg", "/kg" → kg; cualquier otra cosa (o nada) → pieza. */
export function normalizeUnit(value: unknown): Unit {
  if (typeof value !== "string") return "pieza";
  const v = normalizeName(value);
  return v === "kg" || v === "kilo" || v === "kilogramo" || v === "por kg" || v === "por kilo" ? "kg" : "pieza";
}

export function normalizeItems(raw: RawItem[], options: NormalizeOptions): { items: CatalogItem[]; warnings: string[] } {
  const warnings: string[] = [];
  const byName = new Map<string, CatalogItem>();

  for (const item of raw) {
    if (typeof item?.name !== "string" || typeof item?.price !== "number") {
      warnings.push(`Item descartado (sin nombre o precio): ${JSON.stringify(item).slice(0, 80)}`);
      continue;
    }
    if (item.available === false) {
      warnings.push(`Omitido por agotado: ${item.name}`);
      continue;
    }
    const name = item.name.trim().slice(0, 120);
    const key = normalizeName(name);
    if (!key) continue;
    if (byName.has(key)) {
      warnings.push(`Duplicado omitido: ${name}`);
      continue;
    }
    try {
      byName.set(key, {
        name,
        description: typeof item.description === "string" ? item.description.trim().slice(0, 400) : "",
        price_atomic: toAtomic(item.price, options.currency, options.fx),
        unit: normalizeUnit(item.unit),
        category: typeof item.category === "string" ? item.category.trim().slice(0, 60) : "",
        image_url: resolveImageUrl(item.image_url, options.sourceUrl),
      });
    } catch (error) {
      warnings.push(`${name}: ${(error as Error).message}`);
    }
  }

  const items = [...byName.values()];
  if (items.length > options.maxItems) {
    warnings.push(`Recortado a ${options.maxItems} items (llegaron ${items.length})`);
  }
  return { items: items.slice(0, options.maxItems), warnings };
}
