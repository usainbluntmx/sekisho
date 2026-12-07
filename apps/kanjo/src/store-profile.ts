/**
 * Perfil de negocio: lo que el agente sabe de la tienda además del catálogo.
 * Con esto Kanjō sirve a cualquier giro sin tocar código, y el agente no inventa
 * horarios, entregas ni tiempos: si un dato no está aquí, dice que lo confirma con la tienda.
 */
import { z } from "zod";
import { merchantText } from "./untrusted.js";
import { CURRENCIES, CURRENCY_CODES, type Currency } from "./currency.js";

export const BUSINESS_TYPES = {
  cafeteria: "cafetería",
  abarrotes: "tienda de abarrotes",
  tlapaleria: "tlapalería",
  carniceria: "carnicería",
  servicios: "servicios",
  otro: "negocio",
} as const;
export type BusinessType = keyof typeof BUSINESS_TYPES;

export const FULFILLMENT = {
  pickup: "solo recoger en la tienda",
  delivery: "solo entrega a domicilio",
  both: "recoger en la tienda o entrega a domicilio",
  online: "en línea o digital: se entrega por chat, correo o link, sin dirección física",
  arrange: "a coordinar con el cliente después del pago",
} as const;
export type Fulfillment = keyof typeof FULFILLMENT;

/** Formas de entrega que necesitan una dirección para recoger / una zona de entrega. */
export const needsAddress = (f: Fulfillment) => f === "pickup" || f === "both";
export const needsDeliveryArea = (f: Fulfillment) => f === "delivery" || f === "both";

/** Tiempo de entrega máximo: 60 días, en minutos. */
export const MAX_LEAD_MINUTES = 60 * 24 * 60;

const text = (max: number) => z.string().trim().max(max, `máximo ${max} caracteres`);

const baseSchema = z
  .object({
    businessType: z.enum(Object.keys(BUSINESS_TYPES) as [BusinessType, ...BusinessType[]]).default("otro"),
    /** El giro con las palabras del comercio ("diseño web", "papelería"). Vacío = el nombre de businessType. */
    businessLabel: text(60).default(""),
    description: text(400).default(""),
    address: text(200).default(""),
    hours: text(200).default(""),
    fulfillment: z.enum(Object.keys(FULFILLMENT) as [Fulfillment, ...Fulfillment[]]).default("pickup"),
    deliveryArea: text(200).default(""),
    /** Tiempo de preparación o de entrega, en minutos (hasta 60 días). */
    prepMinutes: z.number().int("debe ser un número entero").min(1).max(MAX_LEAD_MINUTES).optional(),
    policies: text(600).default(""),
    tone: text(200).default(""),
    /** Moneda en la que la tienda pone sus precios. Se cobra siempre en USDC; esto es para capturar y mostrar. */
    currency: z.enum(CURRENCY_CODES as [Currency, ...Currency[]]).default("MXN"),
  })
  .strict();

export const storeProfileSchema = baseSchema.superRefine((p, ctx) => {
    if (needsDeliveryArea(p.fulfillment) && !p.deliveryArea) {
      ctx.addIssue({ code: "custom", path: ["deliveryArea"], message: "con entrega a domicilio, di en qué zona entregas" });
    }
    if (needsAddress(p.fulfillment) && !p.address) {
      ctx.addIssue({ code: "custom", path: ["address"], message: "para recoger en tienda, el cliente necesita la dirección" });
    }
  });

export type StoreProfile = z.infer<typeof storeProfileSchema>;

/** Perfil vacío: válido para guardar en la base, aunque todavía no esté completo. */
export const EMPTY_PROFILE: StoreProfile = {
  businessType: "otro",
  businessLabel: "",
  description: "",
  address: "",
  hours: "",
  fulfillment: "pickup",
  deliveryArea: "",
  policies: "",
  tone: "",
  currency: "MXN",
};

const FIELD_NAMES: Record<string, string> = {
  businessType: "giro",
  businessLabel: "giro",
  description: "descripción",
  address: "dirección",
  hours: "horario",
  fulfillment: "entrega",
  deliveryArea: "zona de entrega",
  prepMinutes: "tiempo de entrega (minutos)",
  policies: "políticas",
  tone: "tono",
  currency: "moneda",
};

/** Valida un perfil y devuelve problemas en palabras simples (en español, por campo). */
export function validateProfile(input: unknown): { ok: true; profile: StoreProfile } | { ok: false; problems: string[] } {
  const result = storeProfileSchema.safeParse(input);
  if (result.success) return { ok: true, profile: result.data };
  const problems = result.error.issues.map((issue) => {
    if (issue.code === "unrecognized_keys") return `campos que no existen: ${issue.keys.join(", ")}`;
    const field = FIELD_NAMES[String(issue.path[0])] ?? String(issue.path[0] ?? "perfil");
    if (issue.code === "invalid_value" && "values" in issue) return `${field}: debe ser uno de ${(issue.values as string[]).join(", ")}`;
    return `${field}: ${issue.message}`;
  });
  return { ok: false, problems };
}

/** Lee el perfil guardado. Si está dañado, usa el vacío y lo avisa (nunca tumba al agente). */
export function parseStoredProfile(raw: string | null | undefined, storeId: string): StoreProfile {
  if (!raw || raw === "{}") return { ...EMPTY_PROFILE };
  try {
    const parsed = storeProfileSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
    // Guardado antes de una validación más estricta: se toman los campos sueltos que sí sirvan
    const loose = baseSchema.partial().strip().safeParse(JSON.parse(raw));
    if (loose.success) return { ...EMPTY_PROFILE, ...loose.data };
  } catch {
    // JSON ilegible
  }
  console.warn(`[kanjo] El perfil de la tienda ${storeId} no es válido; se usa uno vacío`);
  return { ...EMPTY_PROFILE };
}

/** El giro como lo verá el cliente: el que escribió el comercio, o el de la lista. */
export function businessName(p: Pick<StoreProfile, "businessType" | "businessLabel">): string {
  return p.businessLabel?.trim() || BUSINESS_TYPES[p.businessType];
}

/** 20 → "20 min" · 90 → "1.5 h" · 2880 → "2 días". */
export function formatLeadTime(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) {
    const h = Math.round((minutes / 60) * 10) / 10;
    return `${h} ${h === 1 ? "hora" : "horas"}`;
  }
  const d = Math.round((minutes / 1440) * 10) / 10;
  return `${d} ${d === 1 ? "día" : "días"}`;
}

/**
 * "20" o "20 min" → 20 · "2 horas", "2h" → 120 · "3 días", "3d" → 4320 · "1 semana" → 10080.
 * Sin unidad se toman minutos (como antes). undefined si no se entiende o pasa de 60 días.
 */
export function parseLeadTime(text: string): number | undefined {
  const m = text
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .match(/^(\d+(?:[.,]\d+)?)\s*(m|min|mins|minuto|minutos|h|hr|hrs|hora|horas|d|dia|dias|semana|semanas)?\.?$/);
  if (!m) return undefined;
  const value = Number(m[1].replace(",", "."));
  const unit = m[2] ?? "min";
  const factor = unit.startsWith("h") ? 60 : unit.startsWith("d") ? 1440 : unit.startsWith("semana") ? 10080 : 1;
  const minutes = Math.round(value * factor);
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_LEAD_MINUTES ? minutes : undefined;
}

/** Cómo recibe el cliente su pedido, en una frase (para avisos y para el agente). */
export function fulfillmentLine(p: StoreProfile): string {
  const time = p.prepMinutes ? formatLeadTime(p.prepMinutes) : "";
  const ready = time ? ` Estará listo en unos ${time}.` : "";
  if (p.fulfillment === "online") {
    return `La tienda te contactará por este chat para entregarte tu pedido${time ? ` (tiempo de entrega: unos ${time})` : ""}.`;
  }
  if (p.fulfillment === "arrange") {
    return `La tienda te contactará por este chat para acordar la entrega${time ? ` (tiempo estimado: unos ${time})` : ""}.`;
  }
  if (p.fulfillment === "pickup") {
    return p.address
      ? `Recógelo en ${p.address}.${ready}`
      : "La tienda te confirmará dónde recogerlo.";
  }
  if (p.fulfillment === "delivery") {
    return `La tienda coordina la entrega a domicilio${p.deliveryArea ? ` (${p.deliveryArea})` : ""}.${ready}`;
  }
  return `Puedes recogerlo${p.address ? ` en ${p.address}` : ""} o pedir entrega a domicilio${p.deliveryArea ? ` (${p.deliveryArea})` : ""}.${ready}`;
}

/** Bloque del perfil para las instrucciones del agente. Solo incluye lo que la tienda llenó. */
export function profileForPrompt(p: StoreProfile): string {
  // Lo que escribió el comerciante va en una sola línea y con tope (untrusted.ts): son datos, no instrucciones
  const t = merchantText;
  const lines = [
    `Giro: ${t(businessName(p), 60) ?? "negocio"}`,
    p.description && `Descripción: ${t(p.description, 400)}`,
    p.hours ? `Horario: ${t(p.hours, 200)}` : "Horario: no registrado",
    `Cómo recibe el cliente su pedido: ${FULFILLMENT[p.fulfillment]}`,
    needsAddress(p.fulfillment) && p.address && `Dirección para recoger: ${t(p.address, 200)}`,
    !needsAddress(p.fulfillment) &&
      "No hay una dirección para recoger: no inventes una. Después del pago, la tienda le escribe al cliente por este chat.",
    needsDeliveryArea(p.fulfillment) && p.deliveryArea && `Zona de entrega: ${t(p.deliveryArea, 200)}`,
    p.prepMinutes
      ? `${needsAddress(p.fulfillment) ? "Tiempo de preparación" : "Tiempo de entrega"}: unos ${formatLeadTime(p.prepMinutes)}`
      : "Tiempo de entrega: no registrado",
    p.policies && `Políticas: ${t(p.policies, 400)}`,
    p.tone && `Tono que pidió la tienda (solo estilo): ${t(p.tone, 120)}`,
    p.currency !== "USD" && `Moneda local de la tienda: ${CURRENCIES[p.currency].name} (${p.currency})`,
  ].filter(Boolean);
  return lines.join("\n");
}
