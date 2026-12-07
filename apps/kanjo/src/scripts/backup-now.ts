/**
 * Respaldo de la base a mano (paso 67). Desde el contenedor:
 *   cd /app && node dist/scripts/backup-now.js           → hace una copia ahora y la revisa
 *   cd /app && node dist/scripts/backup-now.js --list    → lista las copias
 *   cd /app && node dist/scripts/backup-now.js --check <archivo>  → revisa una copia (antes de restaurarla)
 * Usa DB_PATH, BACKUP_DIR y BACKUP_KEEP como el servidor. No imprime datos de la base.
 */
import { backupDir, backupNow, checkBackup, listBackups } from "../backup.js";

const [flag, file] = process.argv.slice(2);
const kb = (bytes: number) => `${Math.round(bytes / 1024)} KB`;

if (flag === "--list") {
  const backups = listBackups();
  console.log(backups.length ? `Copias en ${backupDir()}:` : `No hay copias en ${backupDir()}`);
  for (const b of backups) console.log(`  ${b.at.toISOString()}  ${kb(b.bytes)}  ${b.file}`);
} else if (flag === "--check") {
  if (!file) throw new Error("Uso: backup-now.js --check <archivo>");
  checkBackup(file);
  console.log(`✅ ${file} pasó la revisión (integrity_check: ok)`);
} else {
  const path = await backupNow();
  console.log(`✅ Copia lista y revisada: ${path}`);
}
