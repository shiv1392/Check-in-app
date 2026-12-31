import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { restoreEncryptedBackup } from "../src/server/backup.ts";
import { Store } from "../src/server/store.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index >= 0) return process.argv[index + 1];
  return undefined;
}

const backupFile = arg("--backup");
const outDb = arg("--out") ?? path.join(ROOT, "data", "restored.db");
const dataDir = process.env.DATA_DIR ?? path.join(ROOT, "data");

if (!backupFile) {
  console.error("Usage: npm run restore -- --backup backups/attendance-....db.enc --out data/restored.db");
  process.exit(1);
}

if (fs.existsSync(outDb)) {
  console.error(`Refusing to overwrite existing database: ${outDb}`);
  process.exit(1);
}

restoreEncryptedBackup({ backupFile, outDbPath: outDb, dataDir });
const restored = new Store(outDb);
const counts = restored.counts();
if (counts.students < 0) {
  throw new Error("Restore verification failed.");
}
console.log(`Restored ${outDb}`);
console.log(`Verified roster=${counts.students} visits=${counts.visits} events=${counts.events}`);
restored.close();
