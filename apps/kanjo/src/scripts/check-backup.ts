/**
 * Paso 67: respaldo de la base, conciliación de cobros y apagado ordenado.
 * Base temporal aislada de data/kanjo.db; nada toca la cadena.
 */
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey } from "viem/accounts";

const TEST_DB = "data/test-backup.db";
const cleanup = () => {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(TEST_DB + suffix, { force: true });
};
cleanup();
process.env.DB_PATH = TEST_DB;
process.env.OPERATOR_PRIVATE_KEY ??= generatePrivateKey();
process.env.NOTIFY_CHANNEL = "console";
const BACKUPS = mkdtempSync(join(tmpdir(), "kanjo-backups-"));
process.env.BACKUP_DIR = BACKUPS;

const { db } = await import("../db.js");
const store = await import("../store.js");
const { reconcileRecordedPayments } = await import("../order-payment.js");
const { backupNow, checkBackup, listBackups, backupHealth } = await import("../backup.js");
const { kanjoStatus } = await import("../status.js");

let failures = 0;
function check(label: string, condition: boolean): void {
  console.log(`${condition ? "✔" : "✘"} ${label}`);
  if (!condition) failures++;
}

db.prepare("INSERT INTO stores (id, name, merchant_address) VALUES ('tienda', 'Tienda', '0x0000000000000000000000000000000000000001')").run();
const productId = Number(db.prepare("INSERT INTO products (store_id, name, price_atomic, stock) VALUES ('tienda', 'Pan', 1000000, 5)").run().lastInsertRowid);
store.upsertCustomer("tg-1", "Ana");

console.log("─── Conciliación de cobros ───");
{
  // Un cobro que se registró en payments, pero marcar el pedido falló (como si la base estuviera ocupada)
  const order = store.createOrder("tienda", "tg-1", [{ productId, quantity: 2 }]).order;
  store.recordPayment({ tx: "0xaaa", orderId: order.id, payer: "0x00000000000000000000000000000000000000aa", amountAtomic: order.total_atomic, kind: "order" });
  check("Antes: el pedido sigue sin pagar aunque el cobro está registrado", store.getOrder(order.id)!.order.status === "pending_payment" && store.unreconciledPayments() === 1);
  check("/status lo cuenta para el monitor", kanjoStatus({ network: "avalancheFuji", chainId: 43113, operator: "0x0" }).payments.unreconciled === 1);

  const ran: string[] = [];
  const result = reconcileRecordedPayments(async (id) => void ran.push(id));
  const after = store.getOrder(order.id)!.order;
  check("La conciliación lo marca pagado con esa transacción", after.status === "paid" && after.payment_tx === "0xaaa" && result.fixed.includes(order.id));
  check("…descuenta el stock (5 → 3)", (db.prepare("SELECT stock FROM products WHERE id = ?").get(productId) as { stock: number }).stock === 3);
  check("…y lanza los avisos y el reparto", ran.includes(order.id));
  check("Correrla otra vez no cambia nada", reconcileRecordedPayments(async () => {}).fixed.length === 0 && result.pending === 0);

  // Un pedido que venció mientras tanto también se honra (el dinero ya se movió)
  const late = store.createOrder("tienda", "tg-1", [{ productId, quantity: 1 }]).order;
  db.prepare("UPDATE orders SET status = 'cancelled', cancel_reason = 'expired' WHERE id = ?").run(late.id);
  store.recordPayment({ tx: "0xbbb", orderId: late.id, payer: "0x00000000000000000000000000000000000000aa", amountAtomic: late.total_atomic, kind: "order" });
  reconcileRecordedPayments(async () => {});
  check("Un pedido vencido con su cobro registrado → pagado igual", store.getOrder(late.id)!.order.status === "paid");

  // Un pago duplicado no se toca: su pedido ya estaba pagado con otra transacción
  store.recordPayment({ tx: "0xccc", orderId: order.id, payer: "0x00000000000000000000000000000000000000aa", amountAtomic: order.total_atomic, kind: "duplicate" });
  check("Un pago duplicado no cuenta como pendiente de conciliar", store.unreconciledPayments() === 0 && store.getOrder(order.id)!.order.payment_tx === "0xaaa");
}

console.log("─── Respaldo de la base ───");
{
  const first = await backupNow({ now: new Date("2026-12-01T08:00:00Z") });
  check("Hace una copia en BACKUP_DIR con fecha en el nombre", first.startsWith(BACKUPS) && /kanjo-2026-12-01T08-00-00Z\.db$/.test(first));
  let ok = true;
  try {
    checkBackup(first);
  } catch {
    ok = false;
  }
  check("La copia pasa integrity_check y trae los pedidos", ok);
  await backupNow({ now: new Date("2026-12-02T08:00:00Z"), keep: 2 });
  await backupNow({ now: new Date("2026-12-03T08:00:00Z"), keep: 2 });
  const names = readdirSync(BACKUPS).sort();
  check("Conserva solo las últimas BACKUP_KEEP (2): se borra la más vieja", names.length === 2 && !names.some((n) => n.includes("2026-12-01")));
  check("listBackups: de la más nueva a la más vieja", listBackups().length === 2 && listBackups()[0].at >= listBackups()[1].at);

  const broken = join(BACKUPS, "dañada.db");
  writeFileSync(broken, "esto no es una base");
  let rejected = false;
  try {
    checkBackup(broken);
  } catch {
    rejected = true;
  }
  check("Una copia dañada no pasa la revisión", rejected);
  rmSync(broken);

  const health = backupHealth();
  const status = kanjoStatus({ network: "avalancheFuji", chainId: 43113, operator: "0x0" });
  check("/status trae backup { enabled, lastAt, lastError } y nunca la ruta", health.lastAt !== null && status.backup.enabled && status.backup.lastAt === health.lastAt && !JSON.stringify(status).includes(BACKUPS));
}

db.close();
cleanup();
rmSync(BACKUPS, { recursive: true, force: true });

console.log("─── Apagado ordenado (SIGTERM) ───");
{
  // El servidor real, con una base temporal: al recibir SIGTERM debe cerrar y salir con 0 (antes, como
  // proceso 1 del contenedor, ignoraba la señal y Docker lo mataba a los 10 s)
  const SERVER_DB = join(mkdtempSync(join(tmpdir(), "kanjo-sigterm-")), "kanjo.db");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", "tsx", "src/index.ts"], {
    env: {
      ...process.env,
      DB_PATH: SERVER_DB,
      PORT: "0",
      NETWORK: "avalancheFuji",
      OPERATOR_PRIVATE_KEY: generatePrivateKey(),
      MERCHANT_ADDRESS: "0x0000000000000000000000000000000000000001",
      PUBLIC_BASE_URL: "http://localhost:3999",
      ANTHROPIC_API_KEY: "x",
      NOTIFY_CHANNEL: "console",
      AVALANCHE_RPC_URL: "http://127.0.0.1:1",
      AVALANCHE_FUJI_RPC_URL: "",
      BACKUP: "off",
      TELEGRAM_CHANNEL: "off",
      MCP_CHANNEL: "off",
      VOICE_WEB: "off",
      MERCHANT_ONBOARDING: "off",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const started = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 60_000);
    const poll = setInterval(() => {
      if (output.includes("Servidor en")) {
        clearTimeout(timer);
        clearInterval(poll);
        resolve(true);
      }
    }, 100);
    child.on("exit", () => resolve(false));
  });
  check("El servidor arranca", started);
  const t0 = Date.now();
  child.kill("SIGTERM");
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(null);
    }, 10_000);
    child.on("exit", (c) => {
      clearTimeout(timer);
      resolve(c);
    });
  });
  check("SIGTERM → deja de aceptar cobros, cierra la base y sale con 0 en menos de 10 s", code === 0 && Date.now() - t0 < 10_000 && /SIGTERM: dejo de aceptar cobros/.test(output) && /Apagado/.test(output));
  if (!started || code !== 0) console.log(output.split("\n").slice(-15).join("\n"));
}

console.log(failures === 0 ? "\n✅ Todas las pruebas pasaron" : `\n❌ ${failures} prueba(s) fallaron`);
process.exit(failures === 0 ? 0 : 1);
