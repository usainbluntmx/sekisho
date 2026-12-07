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

const { createOrder, getOrder, listProducts, markOrderPaid, upsertCustomer } = await import("../store.js");
const { formatUsdc } = await import("../money.js");

const STORE_ID = process.env.STORE_ID ?? "cafe-kanjo";
const CUSTOMER = "5215500000000";

const products = listProducts(STORE_ID);
console.log("Catálogo:");
for (const p of products) {
  console.log(`  #${p.id} ${p.name} — ${formatUsdc(p.price_atomic)} USDC (stock ${p.stock})`);
}

upsertCustomer(CUSTOMER, "Cliente de prueba");

// Pedido: 2 americanos + 1 croissant
const { order, items } = createOrder(STORE_ID, CUSTOMER, [
  { productId: products[0].id, quantity: 2 },
  { productId: products[2].id, quantity: 1 },
]);
console.log(`\nPedido ${order.id} (${order.status}):`);
for (const i of items) console.log(`  ${i.quantity} × ${i.name}`);
console.log(`  Total: ${formatUsdc(order.total_atomic)} USDC`);

// Simula el pago
console.log("\n¿Marcado como pagado?:", markOrderPaid(order.id, "0xTEST").updated);
console.log("¿Segundo intento (debe ser false)?:", markOrderPaid(order.id, "0xTEST").updated);
console.log("Estado final:", getOrder(order.id)?.order.status);

const after = listProducts(STORE_ID);
console.log(`\nStock ${after[0].name}: ${products[0].stock} → ${after[0].stock}`);

rmSync(dirname(copy), { recursive: true, force: true });
