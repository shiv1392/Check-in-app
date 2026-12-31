import fs from "node:fs";
import path from "node:path";
import { backup } from "node:sqlite";
import { utcNow } from "../domain/time.ts";
import { decryptBuffer, encryptBuffer, loadOrCreateBackupKey } from "./crypto.ts";
import type { Store } from "./store.ts";

export interface BackupConfig {
  dataDir: string;
  backupDir: string;
  encryptionKey?: Buffer;
}

export async function runEncryptedBackup(store: Store, config: BackupConfig): Promise<string> {
  const now = utcNow();
  fs.mkdirSync(config.backupDir, { recursive: true });
  const stamp = now.replace(/[:.]/g, "-");
  const tempPlain = path.join(config.dataDir, `backup-plain-${stamp}.db`);
  const dest = path.join(config.backupDir, `attendance-${stamp}.db.enc`);
  try {
    await backup(store.db, tempPlain);
    const key = config.encryptionKey ?? loadOrCreateBackupKey(config.dataDir);
    const encrypted = encryptBuffer(fs.readFileSync(tempPlain), key);
    fs.writeFileSync(dest, encrypted);
    store.recordBackupSuccess(dest, now);
    return dest;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    store.recordBackupFailure(message, now);
    throw error;
  } finally {
    if (fs.existsSync(tempPlain)) fs.unlinkSync(tempPlain);
  }
}

export function restoreEncryptedBackup(options: {
  backupFile: string;
  outDbPath: string;
  dataDir: string;
  encryptionKey?: Buffer;
}): { students: number; visits: number; events: number } {
  const key = options.encryptionKey ?? loadOrCreateBackupKey(options.dataDir);
  const plain = decryptBuffer(fs.readFileSync(options.backupFile), key);
  fs.mkdirSync(path.dirname(options.outDbPath), { recursive: true });
  if (fs.existsSync(options.outDbPath)) {
    throw new Error(`Restore target already exists: ${options.outDbPath}`);
  }
  fs.writeFileSync(options.outDbPath, plain);
  return { students: 0, visits: 0, events: 0 };
}

export function startBackupScheduler(store: Store, config: BackupConfig, intervalMs = 60 * 60 * 1000): NodeJS.Timeout {
  const tick = () => {
    const status = store.backupStatus();
    const last = status.lastSuccessAt ? Date.parse(status.lastSuccessAt) : 0;
    if (Date.now() - last >= 24 * 60 * 60 * 1000) {
      runEncryptedBackup(store, config).catch((error) => {
        console.error("Scheduled backup failed:", error);
      });
    }
  };
  tick();
  return setInterval(tick, intervalMs);
}
