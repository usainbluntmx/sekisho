/**
 * Respaldo de la base (paso 67): la base es el registro de ventas de los comercios (pedidos pagados,
 * pagos, reembolsos y repartos). Los fondos están en la cadena, pero sin la base no hay historial.
 *
 * Cada BACKUP_HOURS (24) copia la base viva con la API de respaldo de SQLite (consistente aunque haya
 * escrituras), revisa la copia con `PRAGMA integrity_check` y conserva las últimas BACKUP_KEEP (7).
 * Las copias quedan en BACKUP_DIR (por defecto `<carpeta de la base>/backups`, en el mismo volumen):
 * protegen de un error o una base dañada, no de perder el disco. Para eso, cópialas fuera del servidor.
 */
import { backup, DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { db } from "./db.js";

const PREFIX = "kanjo-";
const SUFFIX = ".db";

export interface BackupHealth {
  enabled: boolean;
  /** Fecha de la copia más reciente que pasó la revisión. */
  lastAt: string | null;
  /** Último error al respaldar, en una línea (se limpia con la siguiente copia buena). */
  lastError: { at: string; message: string } | null;
}

const health: BackupHealth = { enabled: true, lastAt: null, lastError: null };

export function backupEnabled(): boolean {
  return process.env.BACKUP !== "off";
}

export function backupDir(): string {
  return process.env.BACKUP_DIR?.trim() || join(dirname(process.env.DB_PATH ?? "data/kanjo.db"), "backups");
}

function keep(): number {
  return Math.max(1, Math.floor(Number(process.env.BACKUP_KEEP ?? 7)) || 7);
}

function everyMs(): number {
  return (Number(process.env.BACKUP_HOURS ?? 24) || 24) * 3_600_000;
}

/** Copias existentes, de la más nueva a la más vieja. */
export function listBackups(dir = backupDir()): { file: string; at: Date; bytes: number }[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.startsWith(PREFIX) && n.endsWith(SUFFIX))
    .sort()
    .reverse() // el nombre lleva la fecha ISO: ordenar por nombre es ordenar por fecha
    .map((n) => {
      const file = join(dir, n);
      const st = statSync(file);
      return { file, at: atFromName(n) ?? st.mtime, bytes: st.size };
    });
}

/** Fecha de una copia a partir de su nombre ("kanjo-2026-12-06T08-30-00Z.db"), o null. */
function atFromName(name: string): Date | null {
  const m = /^kanjo-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z\.db$/.exec(name);
  return m ? new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`) : null;
}

/** "kanjo-2026-12-06T08-30-00Z.db": ordena por nombre y no tiene ":" (válido en cualquier disco). */
function fileName(now: Date): string {
  return `${PREFIX}${now.toISOString().slice(0, 19).replaceAll(":", "-")}Z${SUFFIX}`;
}

function removeBackup(file: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(file + suffix, { force: true });
}

/** Revisa una copia: se abre solo para leer y SQLite debe responder "ok". */
export function checkBackup(file: string): void {
  const copy = new DatabaseSync(file, { readOnly: true });
  try {
    const row = copy.prepare("PRAGMA integrity_check").get() as Record<string, unknown> | undefined;
    const result = row ? String(Object.values(row)[0]) : "sin respuesta";
    if (result !== "ok") throw new Error(`integrity_check: ${result}`);
    copy.prepare("SELECT COUNT(*) FROM orders").get();
  } finally {
    copy.close();
  }
}

/** Hace una copia ahora, la revisa y borra las viejas. Devuelve la ruta. Lanza si algo falla. */
export async function backupNow(options: { source?: DatabaseSync; dir?: string; now?: Date; keep?: number } = {}): Promise<string> {
  const dir = options.dir ?? backupDir();
  const now = options.now ?? new Date();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, fileName(now));
  try {
    await backup(options.source ?? db, file);
    // La copia hereda el modo WAL de la base; en modo DELETE queda en un solo archivo, fácil de mover
    const copy = new DatabaseSync(file);
    copy.exec("PRAGMA journal_mode = DELETE");
    copy.close();
    chmodSync(file, 0o600); // trae conversaciones y datos de clientes: solo para el usuario del proceso
    checkBackup(file);
  } catch (error) {
    removeBackup(file); // una copia que no pasó la revisión no cuenta como respaldo
    throw error;
  }
  for (const old of listBackups(dir).slice(options.keep ?? keep())) removeBackup(old.file);
  return file;
}

/** Estado para /status y el monitor. */
export function backupHealth(): BackupHealth {
  const latest = listBackups()[0];
  return { ...health, enabled: backupEnabled(), lastAt: latest ? latest.at.toISOString() : health.lastAt };
}

async function runIfDue(): Promise<void> {
  const latest = listBackups()[0];
  if (latest && Date.now() - latest.at.getTime() < everyMs()) return;
  try {
    const file = await backupNow();
    health.lastError = null;
    console.log(`[respaldo] Copia de la base lista: ${file}`);
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 300);
    health.lastError = { at: new Date().toISOString(), message };
    console.error(`[respaldo] No se pudo respaldar la base: ${message}`);
  }
}

/** Al arrancar (si toca) y luego cada hora revisa si ya pasaron BACKUP_HOURS desde la última copia. */
export function startBackupScheduler(): void {
  if (!backupEnabled()) {
    console.warn("[respaldo] BACKUP=off: la base no se respalda");
    return;
  }
  void runIfDue();
  setInterval(() => void runIfDue(), 3_600_000).unref();
  console.log(`[respaldo] Copia de la base cada ${everyMs() / 3_600_000} h en ${backupDir()} (se conservan ${keep()})`);
}
