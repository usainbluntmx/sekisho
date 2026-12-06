import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const DB_PATH = process.env.DB_PATH ?? "data/kanjo.db";
mkdirSync(dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);

// busy_timeout primero: si otro proceso escribe (un script desde la consola del contenedor), SQLite
// espera hasta 5 s en lugar de fallar al instante con "database is locked" (p. ej. al registrar un cobro)
db.exec("PRAGMA busy_timeout = 5000;");

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS stores (
    id               TEXT PRIMARY KEY,
    name             TEXT NOT NULL,
    merchant_address TEXT NOT NULL,
    created_at       TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS products (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id     TEXT NOT NULL REFERENCES stores(id),
    name         TEXT NOT NULL,
    description  TEXT NOT NULL DEFAULT '',
    price_atomic INTEGER NOT NULL CHECK (price_atomic > 0),
    stock        INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
    active       INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS customers (
    wa_id      TEXT PRIMARY KEY,
    name       TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS orders (
    id             TEXT PRIMARY KEY,
    store_id       TEXT NOT NULL REFERENCES stores(id),
    customer_wa_id TEXT NOT NULL REFERENCES customers(wa_id),
    status         TEXT NOT NULL CHECK (status IN ('pending_payment', 'paid', 'cancelled')),
    total_atomic   INTEGER NOT NULL,
    payment_tx     TEXT,
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    paid_at        TEXT
  );

  CREATE TABLE IF NOT EXISTS order_items (
    order_id          TEXT NOT NULL REFERENCES orders(id),
    product_id        INTEGER NOT NULL REFERENCES products(id),
    name              TEXT NOT NULL,
    unit_price_atomic INTEGER NOT NULL,
    quantity          INTEGER NOT NULL CHECK (quantity > 0)
  );

  -- Registro de cada liquidación on-chain (una fila por transacción)
  CREATE TABLE IF NOT EXISTS payments (
    tx            TEXT PRIMARY KEY,
    order_id      TEXT NOT NULL REFERENCES orders(id),
    payer         TEXT,
    amount_atomic INTEGER NOT NULL,
    kind          TEXT NOT NULL CHECK (kind IN ('order', 'duplicate')),
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// ─────────────── Migraciones ligeras ───────────────

function hasColumn(table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[];
  return columns.some((c) => c.name === column);
}

// Catálogo importado: sección del menú y foto del producto (opcionales)
if (!hasColumn("products", "category")) {
  db.exec("ALTER TABLE products ADD COLUMN category TEXT NOT NULL DEFAULT ''");
}
if (!hasColumn("products", "image_url")) {
  db.exec("ALTER TABLE products ADD COLUMN image_url TEXT");
}

// Faltantes de stock detectados al pagar (JSON), o NULL si no hubo
if (!hasColumn("orders", "stock_issue")) {
  db.exec("ALTER TABLE orders ADD COLUMN stock_issue TEXT");
}

// Perfil de negocio (JSON validado en store-profile.ts): giro, horario, entrega, políticas…
if (!hasColumn("stores", "profile")) {
  db.exec("ALTER TABLE stores ADD COLUMN profile TEXT NOT NULL DEFAULT '{}'");
}

// Tienda con la que está hablando cada cliente (un solo bot para muchas tiendas)
if (!hasColumn("customers", "store_id")) {
  db.exec("ALTER TABLE customers ADD COLUMN store_id TEXT REFERENCES stores(id)");
}

// Alta por chat: estado de la tienda (las existentes quedan publicadas), dueño y a quién avisarle de sus pedidos
if (!hasColumn("stores", "status")) {
  db.exec("ALTER TABLE stores ADD COLUMN status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('draft', 'pending', 'published'))");
}
if (!hasColumn("stores", "owner")) {
  db.exec("ALTER TABLE stores ADD COLUMN owner TEXT");
}
if (!hasColumn("stores", "contact")) {
  db.exec("ALTER TABLE stores ADD COLUMN contact TEXT");
}

// Venta por pieza o por kilo. En productos por kg, stock y cantidades van en GRAMOS (enteros)
if (!hasColumn("products", "unit")) {
  db.exec("ALTER TABLE products ADD COLUMN unit TEXT NOT NULL DEFAULT 'pieza' CHECK (unit IN ('pieza', 'kg'))");
}
// Paso 60: cómo se nombra la unidad ("hora", "servicio"…) y productos que no se agotan (servicios)
if (!hasColumn("products", "unit_label")) db.exec("ALTER TABLE products ADD COLUMN unit_label TEXT NOT NULL DEFAULT ''");
if (!hasColumn("products", "unlimited")) db.exec("ALTER TABLE products ADD COLUMN unlimited INTEGER NOT NULL DEFAULT 0");
if (!hasColumn("order_items", "unit")) {
  db.exec("ALTER TABLE order_items ADD COLUMN unit TEXT NOT NULL DEFAULT 'pieza' CHECK (unit IN ('pieza', 'kg'))");
}

// Caducidad de pedidos sin pagar: hora de vencimiento (UTC, formato de SQLite) y motivo de cancelación
if (!hasColumn("orders", "expires_at")) {
  db.exec("ALTER TABLE orders ADD COLUMN expires_at TEXT");
}
if (!hasColumn("orders", "cancel_reason")) {
  db.exec("ALTER TABLE orders ADD COLUMN cancel_reason TEXT");
}

// Token secreto del link de pago (128 bits)
if (!hasColumn("orders", "pay_token")) {
  db.exec("ALTER TABLE orders ADD COLUMN pay_token TEXT");
}

// Comentarios de usuarios (/feedback): le llegan al admin y se guardan para revisarlos.
// /olvidarme quita el id del cliente y conserva el texto, que no lleva su nombre.
db.exec(`
  CREATE TABLE IF NOT EXISTS feedback (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id TEXT,
    store_id    TEXT,
    text        TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_feedback_customer ON feedback (customer_id, created_at);
`);

// Reembolsos que el comercio hizo desde su propia wallet, verificados en la cadena (una fila por transacción).
// Kanjō nunca mueve el dinero: solo comprueba la transferencia de USDC hacia quien pagó y le avisa al cliente.
db.exec(`
  CREATE TABLE IF NOT EXISTS refunds (
    tx            TEXT PRIMARY KEY,
    order_id      TEXT NOT NULL REFERENCES orders(id),
    store_id      TEXT NOT NULL,
    amount_atomic INTEGER NOT NULL CHECK (amount_atomic > 0),
    from_address  TEXT NOT NULL,
    to_address    TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_refunds_order ON refunds (order_id);
  CREATE INDEX IF NOT EXISTS idx_refunds_store ON refunds (store_id, created_at);
`);

// Índices (SEKISHO-PERF-002): los barridos de cada minuto y las búsquedas por tienda o cliente
// dejan de recorrer las tablas completas. Van después de las migraciones (usan columnas nuevas).
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_orders_status_expires ON orders (status, expires_at);
  CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders (customer_wa_id, status);
  CREATE INDEX IF NOT EXISTS idx_orders_store_status ON orders (store_id, status);
  CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items (order_id);
  CREATE INDEX IF NOT EXISTS idx_payments_order ON payments (order_id);
  CREATE INDEX IF NOT EXISTS idx_products_store_active ON products (store_id, active);
  CREATE INDEX IF NOT EXISTS idx_stores_owner ON stores (owner);
  CREATE INDEX IF NOT EXISTS idx_stores_status ON stores (status);
`);


/**
 * Pedidos pendientes creados antes de que existiera pay_token: se les asigna uno para que
 * el agente pueda volver a mandar un link válido (order_status). Devuelve cuántos actualizó.
 */
export function backfillPayTokens(): number {
  const missing = db
    .prepare("SELECT id FROM orders WHERE pay_token IS NULL AND status = 'pending_payment'")
    .all() as { id: string }[];
  const update = db.prepare("UPDATE orders SET pay_token = ? WHERE id = ? AND pay_token IS NULL");
  for (const { id } of missing) update.run(randomBytes(16).toString("base64url"), id);
  return missing.length;
}

const backfilled = backfillPayTokens();
if (backfilled > 0) console.log(`[db] ${backfilled} pedido(s) pendiente(s) recibieron su token de pago`);