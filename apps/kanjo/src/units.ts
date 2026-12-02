/**
 * Unidades de venta: por pieza o por kilo.
 * Por dentro, las cantidades son enteros en "unidades base": piezas, o GRAMOS para lo que se vende por kg.
 * Así el stock y los pedidos nunca acumulan errores de decimales.
 */
import { formatUsdc } from "./money.js";

export type Unit = "pieza" | "kg";
export const UNITS: readonly Unit[] = ["pieza", "kg"];

export const MAX_PIECES = 100;
/** Mínimo por línea de un producto por kilo: 50 g. */
export const MIN_GRAMS = 50;
/** Máximo por línea de un producto por kilo: 100 kg. */
export const MAX_GRAMS = 100_000;

/** Un centavo de USDC en unidades atómicas. */
const CENT = 10_000;

export function isUnit(value: unknown): value is Unit {
  return value === "pieza" || value === "kg";
}

/**
 * Cantidad como la dice el cliente (piezas, o kg con decimales) → unidades base.
 * Lanza un error en palabras simples si no es válida.
 */
export function toBase(quantity: number, unit: Unit): number {
  if (typeof quantity !== "number" || !Number.isFinite(quantity) || quantity <= 0) {
    throw new Error("Cantidad inválida");
  }
  if (unit === "pieza") {
    if (!Number.isInteger(quantity)) throw new Error("Cantidad inválida: las piezas van en números enteros (1, 2, 3…)");
    if (quantity > MAX_PIECES) throw new Error(`Cantidad inválida: máximo ${MAX_PIECES} piezas por producto`);
    return quantity;
  }
  const grams = Math.round(quantity * 1000);
  if (Math.abs(quantity * 1000 - grams) > 1e-6) throw new Error("Peso inválido: usa hasta 3 decimales (0.25 kg = 250 g)");
  if (grams < MIN_GRAMS) throw new Error(`Peso inválido: el mínimo es ${MIN_GRAMS} g (${MIN_GRAMS / 1000} kg)`);
  if (grams > MAX_GRAMS) throw new Error(`Peso inválido: el máximo es ${MAX_GRAMS / 1000} kg por producto`);
  return grams;
}

/** Unidades base → cantidad para mostrar (piezas, o kg con decimales). */
export function fromBase(base: number, unit: Unit): number {
  return unit === "kg" ? base / 1000 : base;
}

/** 3 → "3" · 250 g → "250 g" · 1500 g → "1.5 kg" */
export function formatQuantity(base: number, unit: Unit): string {
  if (unit === "pieza") return String(base);
  return base < 1000 ? `${base} g` : `${Number((base / 1000).toFixed(3))} kg`;
}

/** Línea de un pedido: "2 × Americano" · "Arrachera · 750 g" */
export function itemLabel(name: string, base: number, unit: Unit): string {
  return unit === "kg" ? `${name} · ${formatQuantity(base, unit)}` : `${base} × ${name}`;
}

/** "2.43 USDC" · "8.11 USDC / kg" · "32.26 USDC / hora" */
export function priceLabel(priceAtomic: number, unit: Unit, label = ""): string {
  const per = unit === "kg" ? " / kg" : label && label !== "pieza" ? ` / ${label}` : "";
  return `${formatUsdc(priceAtomic)} USDC${per}`;
}

/**
 * Cómo se nombra lo que se vende por pieza (se guarda aparte de `unit`, que solo dice si se cuenta
 * en piezas o en gramos). Las que no son cosas físicas no se agotan por defecto.
 */
export const UNIT_LABELS = ["pieza", "servicio", "hora", "sesión", "paquete", "día", "mes", "persona"] as const;
export type UnitLabel = (typeof UNIT_LABELS)[number];
const NOT_PHYSICAL = new Set<string>(["servicio", "hora", "sesión", "día", "mes", "persona"]);
export const isNotPhysical = (label: string) => NOT_PHYSICAL.has(label);

/** Existencias de un producto que no se agota: alcanzan para siempre y no se muestran como número. */
export const UNLIMITED_STOCK = 1_000_000;

const LABEL_WORDS: Record<string, UnitLabel> = {
  pieza: "pieza", piezas: "pieza", pza: "pieza", pzas: "pieza",
  servicio: "servicio", servicios: "servicio",
  hora: "hora", horas: "hora", hr: "hora", hrs: "hora",
  sesion: "sesión", sesiones: "sesión",
  paquete: "paquete", paquetes: "paquete", pack: "paquete",
  dia: "día", dias: "día",
  mes: "mes", meses: "mes", mensual: "mes",
  persona: "persona", personas: "persona",
};

/** "Horas", "sesion", "pzas" → la etiqueta; undefined si no es una de las que conocemos. */
export function toUnitLabel(word: string): UnitLabel | undefined {
  const key = word.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return LABEL_WORDS[key];
}

/** Lo que hay de un producto, para mostrar: "sin límite", "agotado", "3" o "1.25 kg". */
export function stockText(p: { stock: number; unit: Unit; unlimited?: number | boolean }): string {
  if (p.unlimited) return "sin límite";
  if (p.stock <= 0) return "agotado";
  return formatQuantity(p.stock, p.unit);
}

/**
 * Importe de una línea en unidades atómicas.
 * Por kilo se redondea al centavo: así cada línea que dice el agente suma exactamente el total que se cobra.
 */
export function lineTotalAtomic(priceAtomic: number, base: number, unit: Unit): number {
  if (unit === "pieza") return priceAtomic * base;
  return Math.max(CENT, Math.round((priceAtomic * base) / 1000 / CENT) * CENT);
}
