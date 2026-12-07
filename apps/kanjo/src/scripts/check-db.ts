/**
 * Prueba un pedido de punta a punta en la base (catálogo, pedido, pago simulado).
 * Corre sobre una COPIA temporal de DB_PATH (paso 69): antes creaba un pedido "pagado" con un hash falso
 * y descontaba existencias en la base real, así que correrlo en el servidor alteraba la tienda.
 */
import { backup, DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const source = process.env.DB_PATH ?? "data/kanjo.db";
const copy = join(mkdtempSync(join(tmpdir(), "kanjo-dbcheck-")), "kanjo.db");
if (existsSync(source)) {
  const original = new DatabaseSync(source, { readOnly: true });
  await backup(original, copy);
  original.close();
}
process.env.DB_PATH = copy;
console.log(`(sobre una copia temporal de ${source}; la base real no se toca)\n`);

const { createOrder, getOrder, listProducts, listStores, markOrderPaid, upsertCustomer } = await import("../store.js");
const { formatUsdc } = await import("../money.js");

const CUSTOMER = "5215500000000";

/** Una tienda con al menos dos productos con stock: STORE_ID si sirve, si no la primera que sirva (paso 69b). */
function pickStore(): { storeId: string; first: number; second: number } | undefined {
  const preferred = process.env.STORE_ID;
  const ids = [...(preferred ? [preferred] : []), ...listStores().map((s) => s.id).filter((id) => id !== preferred)];
  for (const storeId of ids) {
    const products = listProducts(storeId);
    const first = products.find((p) => p.stock >= 2);
    const second = products.find((p) => p.id !== first?.id && p.stock >= 1);
    if (first && second) return { storeId, first: first.id, second: second.id };
  }
  return undefined;
}

try {
  const pick = pickStore();
  if (!pick) {
    console.log("No hay ninguna tienda con dos productos con stock: no hay pedido que probar (nada que corregir).");
  } else {
    const { storeId } = pick;
    const products = listProducts(storeId);
    console.log(`Catálogo de ${storeId}:`);
    for (const p of products) {
      console.log(`  #${p.id} ${p.name} — ${formatUsdc(p.price_atomic)} USDC (stock ${p.stock})`);
    }

    upsertCustomer(CUSTOMER, "Cliente de prueba");

    const { order, items } = createOrder(storeId, CUSTOMER, [
      { productId: pick.first, quantity: 2 },
      { productId: pick.second, quantity: 1 },
    ]);
    console.log(`\nPedido ${order.id} (${order.status}):`);
    for (const i of items) console.log(`  ${i.quantity} × ${i.name}`);
    console.log(`  Total: ${formatUsdc(order.total_atomic)} USDC`);

    // Simula el pago
    console.log("\n¿Marcado como pagado?:", markOrderPaid(order.id, "0xTEST").updated);
    console.log("¿Segundo intento (debe ser false)?:", markOrderPaid(order.id, "0xTEST").updated);
    console.log("Estado final:", getOrder(order.id)?.order.status);

    const before = products.find((p) => p.id === pick.first)!;
    const after = listProducts(storeId).find((p) => p.id === pick.first)!;
    console.log(`\nStock ${after.name}: ${before.stock} → ${after.stock}`);
  }
} finally {
  rmSync(dirname(copy), { recursive: true, force: true });
}
