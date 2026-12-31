import path from "node:path";
import { fileURLToPath } from "node:url";
import { runEncryptedBackup } from "../src/server/backup.ts";
import { Store } from "../src/server/store.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = process.env.DATA_DIR ?? path.join(ROOT, "data");
const DB_PATH = process.env.DB_PATH ?? path.join(DATA_DIR, "attendance.db");
const BACKUP_DIR = process.env.BACKUP_DIR ?? path.join(ROOT, "backups");

const store = new Store(DB_PATH);
const file = await runEncryptedBackup(store, { dataDir: DATA_DIR, backupDir: BACKUP_DIR });
console.log(`Encrypted backup written to ${file}`);
store.close();
