import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface TestServer {
  base: string;
  dir: string;
  dbPath: string;
  backupDir: string;
  child: ChildProcess;
  stop: () => Promise<void>;
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not allocate a test port"));
        return;
      }
      const port = address.port;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

export async function startServer(port?: number): Promise<TestServer> {
  const chosenPort = port ?? (await freePort());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kumon-att-"));
  const dbPath = path.join(dir, "attendance.db");
  const backupDir = path.join(dir, "backups");
  fs.mkdirSync(backupDir, { recursive: true });
  const child = spawn(process.execPath, ["--import", "tsx", "src/server/index.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(chosenPort),
      HOST: "127.0.0.1",
      DATA_DIR: dir,
      DB_PATH: dbPath,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: "a".repeat(64),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const base = `http://127.0.0.1:${chosenPort}`;
  const started = Date.now();
  while (Date.now() - started < 15000) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) break;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  const health = await fetch(`${base}/api/health`);
  if (!health.ok) {
    child.kill("SIGTERM");
    throw new Error("Test server failed to start");
  }
  return {
    base,
    dir,
    dbPath,
    backupDir,
    child,
    stop: async () => {
      child.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 250));
      child.kill("SIGKILL");
    },
  };
}

export class CookieJar {
  cookie = "";
  constructor(private base: string) {}

  async fetch(pathname: string, options: RequestInit = {}) {
    const headers = new Headers(options.headers);
    if (this.cookie) headers.set("cookie", this.cookie);
    if (options.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    const res = await fetch(`${this.base}${pathname}`, { ...options, headers });
    const setCookie = res.headers.getSetCookie?.() ?? [];
    for (const entry of setCookie) {
      const pair = entry.split(";")[0];
      if (pair) this.cookie = pair;
    }
    return res;
  }

  async json(pathname: string, options: RequestInit = {}) {
    const res = await this.fetch(pathname, options);
    const data = await res.json();
    return { res, data };
  }
}

export async function loginStaff(base: string, username: string, password: string): Promise<CookieJar> {
  const jar = new CookieJar(base);
  const { res, data } = await jar.json("/api/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) throw new Error(`Login failed for ${username}: ${JSON.stringify(data)}`);
  return jar;
}
