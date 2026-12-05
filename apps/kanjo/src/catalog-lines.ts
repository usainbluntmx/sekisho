/**
 * Catálogo escrito en el chat, un producto por renglón:
 *   Nombre, precio[, unidad][, existencias o "sin límite"][ | descripción]
 *   Arrachera, 380, kg, 10
 *   Martillo de uña, 185, 6
 *   Asesoría, 600, hora | Videollamada de 60 min
 *   Página web básica, 4500, servicio, sin límite | Sitio de una página con dominio
 * Unidades: kg (por kilo) o pieza, servicio, hora, sesión, paquete, día, mes, persona.
 * Lo que no es una cosa física (servicio, hora…) no se agota si no se dicen existencias.
 * Se convierte al formato de archivo y se valida con las mismas reglas (parseCatalogFile).
 */
import { parseCatalogFile, type CatalogFileResult } from "./catalog-file.js";
import { isNotPhysical, toUnitLabel } from "./units.js";

const UNLIMITED_WORDS = /^(sin limite|sin límite|ilimitado|ilimitada|ilimitados|ilimitadas|∞)$/i;

export const MAX_LINES = 100;

/** "$1,200.50" no se acepta (la coma separa campos); "$180", "180 mxn", "180.5" sí. */
function cleanPrice(raw: string): number | string {
  const value = raw.replace(/\$|mxn|ars|cop|brl|ves|pen|usd|pesos|reales|soles|bol[ií]vares|d[oó]lares|r\$|s\//gi, "").trim();
  return /^\d+(\.\d+)?$/.test(value) ? Number(value) : raw.trim();
}

/** `currency`: la moneda en la que la tienda pone sus precios (MXN por defecto). */
export function parseCatalogLines(text: string, fx?: number, currency = "MXN"): CatalogFileResult {
  const lines = text
    .split("\n")
    .map((l) => l.trim().replace(/^[-•*]\s*/, ""))
    .filter(Boolean);
  if (lines.length === 0) return { ok: false, problems: ["no encontré productos: manda uno por renglón"] };
  if (lines.length > MAX_LINES) return { ok: false, problems: [`máximo ${MAX_LINES} productos por mensaje`] };

  const problems: string[] = [];
  const items = lines.map((line, index) => {
    // Todo lo que va después de "|" es la descripción (puede llevar comas)
    const bar = line.indexOf("|");
    const head = bar >= 0 ? line.slice(0, bar) : line;
    const description = bar >= 0 ? line.slice(bar + 1).trim() : "";
    const [name, price, ...rest] = head.split(",").map((f) => f.trim());
    const item: Record<string, unknown> = { name: name ?? "", price: price === undefined ? undefined : cleanPrice(price) };
    if (description) item.description = description;
    for (const token of rest.filter(Boolean)) {
      const t = token.toLowerCase();
      const label = toUnitLabel(t);
      if (["kg", "kilo", "kilos", "por kg", "por kilo"].includes(t)) item.unit = "kg";
      else if (label) {
        item.unit = "pieza";
        if (label !== "pieza") item.unit_label = label;
      } else if (UNLIMITED_WORDS.test(t)) item.unlimited = true;
      else if (/^\d+(\.\d+)?$/.test(t)) item.stock = Number(t);
      else
        problems.push(
          `producto ${index + 1} (${name}) · no entendí "${token}" (va kg, pieza, servicio, hora, sesión, paquete, día, mes, persona, un número de existencias o "sin límite")`
        );
    }
    if (price === undefined) problems.push(`producto ${index + 1} (${name}) · falta el precio: Nombre, precio`);
    if (item.unlimited && item.stock !== undefined) problems.push(`producto ${index + 1} (${name}) · pon existencias o "sin límite", no las dos`);
    return item;
  });
  if (problems.length) return { ok: false, problems };

  // Sin existencias: un servicio (hora, sesión…) no se agota; lo demás lleva las de siempre (CATALOG_DEFAULT_STOCK)
  const stock = Number(process.env.CATALOG_DEFAULT_STOCK ?? 20);
  for (const item of items) {
    if (item.unlimited || item.stock !== undefined) continue;
    if (typeof item.unit_label === "string" && isNotPhysical(item.unit_label)) item.unlimited = true;
    else item.stock = stock;
  }
  return parseCatalogFile({ currency, items }, fx);
}

/** Las líneas de ejemplo de una plantilla, listas para copiar y editar. */
export function linesFromTemplate(items: { name: string; price: number; unit?: string; stock?: number }[]): string {
  return items.map((i) => [i.name, i.price, i.unit === "kg" ? "kg" : null, i.stock ?? null].filter((x) => x !== null).join(", ")).join("\n");
}
