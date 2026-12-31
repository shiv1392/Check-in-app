import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { previewImport, parseCsv, suggestMapping, type ColumnMapping } from "../domain/rosterImport.ts";
import { formatNyDateTime, nyDayEndUtc, nyDayStartUtc, utcNow } from "../domain/time.ts";
import type { Actor, StaffRole, Visit } from "../domain/types.ts";
import { runEncryptedBackup, startBackupScheduler } from "./backup.ts";
import { seedIfEmpty } from "./seed.ts";
import { Store, type SessionRecord, type VisitView } from "./store.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PUBLIC_DIR = path.join(ROOT, "public");
const DATA_DIR = process.env.DATA_DIR ?? path.join(ROOT, "data");
const DB_PATH = process.env.DB_PATH ?? path.join(DATA_DIR, "attendance.db");
const BACKUP_DIR = process.env.BACKUP_DIR ?? path.join(ROOT, "backups");
const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "0.0.0.0";
const COOKIE = "kumon_session";

type Authed =
  | { kind: "staff"; session: SessionRecord; user: NonNullable<ReturnType<Store["getStaffUser"]>> }
  | { kind: "parent"; session: SessionRecord; familyId: string };

const store = new Store(DB_PATH);
const seed = seedIfEmpty(store);
if (seed.seeded) {
  console.log("Seeded demo accounts and sample roster.");
  console.log("Staff logins: owner / KumonOwner1!  supervisor / KumonSuper1!  staff / KumonStaff1!");
  for (const [family, pin] of Object.entries(seed.familyPins)) {
    console.log(`Family PIN for ${family}: ${pin}`);
  }
}

const sseClients = new Set<http.ServerResponse>();

function nowIso(): string {
  return process.env.ATTENDANCE_NOW ?? utcNow();
}

function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(payload);
}

function sendHtml(res: http.ServerResponse, status: number, html: string): void {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(html);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const [rawKey, ...rest] = part.trim().split("=");
    if (!rawKey) continue;
    out[rawKey] = decodeURIComponent(rest.join("="));
  }
  return out;
}

function cookieHeader(sessionId: string | null, secure: boolean): string {
  if (!sessionId) {
    return `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? "; Secure" : ""}`;
  }
  return `${COOKIE}=${encodeURIComponent(sessionId)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=57600${secure ? "; Secure" : ""}`;
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 2_000_000) throw new Error("Request body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const text = await readBody(req);
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

function getAuth(req: http.IncomingMessage): Authed | null {
  const cookies = parseCookies(req.headers.cookie);
  const sessionId = cookies[COOKIE];
  if (!sessionId) return null;
  const session = store.getSession(sessionId, nowIso());
  if (!session) return null;
  if (session.kind === "staff") {
    const user = store.getStaffUser(session.subjectId);
    if (!user || !user.active) return null;
    return { kind: "staff", session, user };
  }
  return { kind: "parent", session, familyId: session.subjectId };
}

function requireStaff(auth: Authed | null, roles?: StaffRole[]): Extract<Authed, { kind: "staff" }> | null {
  if (!auth || auth.kind !== "staff") return null;
  if (roles && !roles.includes(auth.user.role)) return null;
  return auth;
}

function actorFromStaff(auth: Extract<Authed, { kind: "staff" }>): Actor {
  return { kind: auth.user.role, id: auth.user.id, name: auth.user.displayName };
}

function actorFromParent(familyId: string): Actor {
  const family = store.getFamily(familyId);
  return { kind: "parent", id: familyId, name: family?.name ?? "Parent" };
}

function broadcast(): void {
  const payload = `data: ${JSON.stringify({ type: "update", at: nowIso() })}\n\n`;
  for (const client of sseClients) {
    client.write(payload);
  }
}

function statusFor(result: { ok: boolean; code?: string }): number {
  if (result.ok) return 200;
  if (result.code === "VERSION_CONFLICT") return 409;
  if (result.code === "FORBIDDEN") return 403;
  if (result.code === "VISIT_NOT_FOUND") return 404;
  return 400;
}

function csvEscape(value: string): string {
  if (/[",\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

function visitTimeLabel(iso: string | null, unknown: boolean, unknownLabel: string): string {
  if (unknown || !iso) return unknownLabel;
  return formatNyDateTime(iso);
}

function historyCsv(visits: VisitView[]): string {
  const header = [
    "student_id",
    "ksis_id",
    "student_name",
    "family",
    "visit_id",
    "status",
    "arrival_america_new_york",
    "arrival_unknown",
    "departure_america_new_york",
    "departure_unknown",
    "source",
    "close_source",
    "corrected",
    "version",
  ];
  const lines = [header.join(",")];
  for (const visit of visits) {
    lines.push(
      [
        visit.studentId,
        visit.student.ksisId ?? "",
        visit.student.displayName,
        visit.student.familyName,
        visit.id,
        visit.status,
        visit.arrivalUnknown ? "" : formatNyDateTime(visit.arrivedAt),
        visit.arrivalUnknown ? "yes" : "no",
        visit.departureUnknown || visit.status === "open" ? "" : formatNyDateTime(visit.departedAt),
        visit.departureUnknown ? "yes" : "no",
        visit.source,
        visit.closeSource ?? "",
        visit.corrected ? "yes" : "no",
        String(visit.version),
      ]
        .map((cell) => csvEscape(cell))
        .join(","),
    );
  }
  return lines.join("\n") + "\n";
}

function printHistoryHtml(visits: VisitView[], events: { visitId: string; action: string; actor: Actor; reason: string | null; createdAt: string; source: string }[], from: string, to: string): string {
  const rows = visits
    .map((visit) => {
      const flags = [
        visit.corrected ? "CORRECTED" : "",
        visit.arrivalUnknown ? "ARRIVAL TIME UNKNOWN" : "",
        visit.departureUnknown ? "DEPARTURE TIME UNKNOWN" : "",
        visit.status === "voided" ? "VOIDED" : "",
      ]
        .filter(Boolean)
        .join(" · ");
      return `<tr>
        <td>${escapeHtml(visit.student.displayName)}${visit.student.ksisId ? ` (${escapeHtml(visit.student.ksisId)})` : ""}</td>
        <td>${escapeHtml(visitTimeLabel(visit.arrivedAt, visit.arrivalUnknown, "Unknown"))}</td>
        <td>${visit.status === "open" ? "Still open" : escapeHtml(visitTimeLabel(visit.departedAt, visit.departureUnknown, "Unknown"))}</td>
        <td>${escapeHtml(visit.status)}</td>
        <td>${escapeHtml(visit.source)}${visit.closeSource ? ` → ${escapeHtml(visit.closeSource)}` : ""}</td>
        <td>${escapeHtml(flags)}</td>
      </tr>`;
    })
    .join("");
  const audit = events
    .map(
      (event) => `<tr>
        <td>${escapeHtml(formatNyDateTime(event.createdAt))}</td>
        <td>${escapeHtml(event.action)}</td>
        <td>${escapeHtml(event.actor.name)} (${escapeHtml(event.actor.kind)})</td>
        <td>${escapeHtml(event.source)}</td>
        <td>${escapeHtml(event.reason ?? "")}</td>
      </tr>`,
    )
    .join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Attendance history print view</title>
<style>
  body { font-family: Georgia, serif; margin: 24px; color: #1b2430; }
  h1 { margin-bottom: 4px; }
  table { border-collapse: collapse; width: 100%; margin: 16px 0 28px; }
  th, td { border: 1px solid #c5c0b5; padding: 6px 8px; text-align: left; font-size: 13px; }
  th { background: #efeae0; }
  .note { color: #5b564c; }
  @media print { button { display: none; } }
</style></head>
<body>
  <button onclick="window.print()">Print</button>
  <h1>Kumon Winter Garden attendance</h1>
  <p class="note">Times shown in America/New_York. Range: ${escapeHtml(from || "start")} to ${escapeHtml(to || "now")}. Corrected events, unknown times, and source/actor are marked.</p>
  <table>
    <thead><tr><th>Student</th><th>Arrival</th><th>Departure</th><th>Status</th><th>Source</th><th>Flags</th></tr></thead>
    <tbody>${rows || `<tr><td colspan="6">No visits in this range.</td></tr>`}</tbody>
  </table>
  <h2>Correction and event audit</h2>
  <table>
    <thead><tr><th>When (ET)</th><th>Action</th><th>Actor</th><th>Source</th><th>Reason</th></tr></thead>
    <tbody>${audit || `<tr><td colspan="5">No events.</td></tr>`}</tbody>
  </table>
</body></html>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function mime(filePath: string): string {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (filePath.endsWith(".svg")) return "image/svg+xml";
  if (filePath.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

function serveStatic(urlPath: string, res: http.ServerResponse): boolean {
  const safe = urlPath === "/" ? "/index.html" : urlPath;
  const filePath = path.normalize(path.join(PUBLIC_DIR, safe));
  if (!filePath.startsWith(PUBLIC_DIR)) return false;
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) return false;
  res.writeHead(200, { "Content-Type": mime(filePath) });
  fs.createReadStream(filePath).pipe(res);
  return true;
}

function parentOwnsStudent(familyId: string, studentId: string): boolean {
  const student = store.getStudent(studentId);
  return Boolean(student && student.familyId === familyId && !student.archived);
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, secure: boolean): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const method = req.method ?? "GET";
  const auth = getAuth(req);

  if (method === "GET" && url.pathname === "/api/health") {
    send(res, 200, { ok: true, now: nowIso(), timeZone: "America/New_York" });
    return;
  }

  if (method === "GET" && url.pathname === "/api/stream") {
    if (!auth) {
      send(res, 401, { error: "Sign in required." });
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ type: "hello", at: nowIso() })}\n\n`);
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }

  if (method === "POST" && url.pathname === "/api/login") {
    const body = await readJson(req);
    const user = store.authenticateStaff(String(body.username ?? ""), String(body.password ?? ""));
    if (!user) {
      send(res, 401, { error: "Invalid username or password." });
      return;
    }
    const session = store.createSession("staff", user.id, nowIso());
    send(res, 200, { user }, { "Set-Cookie": cookieHeader(session.id, secure) });
    return;
  }

  if (method === "POST" && url.pathname === "/api/parent/login") {
    const body = await readJson(req);
    const family = store.findFamilyByPin(String(body.pin ?? "").trim());
    if (!family) {
      send(res, 401, { error: "Invalid family PIN." });
      return;
    }
    const session = store.createSession("parent", family.id, nowIso());
    send(res, 200, { family: { id: family.id, name: family.name } }, { "Set-Cookie": cookieHeader(session.id, secure) });
    return;
  }

  if (method === "GET" && url.pathname.startsWith("/api/parent/link/")) {
    const token = decodeURIComponent(url.pathname.slice("/api/parent/link/".length));
    const family = store.findFamilyByLinkToken(token);
    if (!family) {
      send(res, 401, { error: "This family link is invalid or was rotated." });
      return;
    }
    const session = store.createSession("parent", family.id, nowIso());
    send(res, 200, { family: { id: family.id, name: family.name } }, { "Set-Cookie": cookieHeader(session.id, secure) });
    return;
  }

  if (method === "POST" && url.pathname === "/api/logout") {
    if (auth) store.deleteSession(auth.session.id);
    send(res, 200, { ok: true }, { "Set-Cookie": cookieHeader(null, secure) });
    return;
  }

  if (method === "GET" && url.pathname === "/api/me") {
    if (!auth) {
      send(res, 401, { error: "Sign in required." });
      return;
    }
    if (auth.kind === "staff") {
      send(res, 200, { kind: "staff", user: auth.user });
      return;
    }
    const family = store.getFamily(auth.familyId);
    send(res, 200, { kind: "parent", family: family ? { id: family.id, name: family.name } : null });
    return;
  }

  if (method === "GET" && url.pathname === "/api/today") {
    const staff = requireStaff(auth);
    if (!staff) {
      send(res, auth?.kind === "parent" ? 403 : 401, { error: "Staff access required." });
      return;
    }
    send(res, 200, store.todaySnapshot(nowIso()));
    return;
  }

  if (method === "GET" && url.pathname === "/api/students/search") {
    const staff = requireStaff(auth);
    if (!staff) {
      send(res, auth?.kind === "parent" ? 403 : 401, { error: "Staff access required." });
      return;
    }
    send(res, 200, { students: store.searchStudents(url.searchParams.get("q") ?? "") });
    return;
  }

  if (method === "GET" && url.pathname === "/api/parent/children") {
    if (!auth || auth.kind !== "parent") {
      send(res, auth ? 403 : 401, { error: "Parent family access required." });
      return;
    }
    send(res, 200, store.familyToday(auth.familyId, nowIso()));
    return;
  }

  if (method === "POST" && (url.pathname === "/api/visits/check-in" || url.pathname === "/api/parent/check-in")) {
    const body = await readJson(req);
    const studentId = String(body.studentId ?? "");
    const student = store.getStudent(studentId);
    if (!student) {
      send(res, 404, { error: "Student not found." });
      return;
    }
    let actor: Actor;
    let source: Visit["source"] = "staff";
    if (url.pathname.startsWith("/api/parent/")) {
      if (!auth || auth.kind !== "parent") {
        send(res, auth ? 403 : 401, { error: "Parent family access required." });
        return;
      }
      if (!parentOwnsStudent(auth.familyId, studentId)) {
        send(res, 403, { error: "Parents can only check in their own children." });
        return;
      }
      actor = actorFromParent(auth.familyId);
      source = "parent";
    } else {
      const staff = requireStaff(auth);
      if (!staff) {
        send(res, auth ? 403 : 401, { error: "Staff access required." });
        return;
      }
      actor = actorFromStaff(staff);
      source = "staff";
    }
    const result = store.applyAttendance({
      type: "check_in",
      studentId,
      studentArchived: student.archived,
      source,
      actor,
      now: nowIso(),
      idempotencyKey: String(body.idempotencyKey ?? crypto.randomUUID()),
      expectedVersion: typeof body.expectedVersion === "number" ? body.expectedVersion : undefined,
    });
    if (result.ok) broadcast();
    send(res, statusFor(result), result);
    return;
  }

  if (method === "POST" && (url.pathname === "/api/visits/check-out" || url.pathname === "/api/parent/check-out")) {
    const body = await readJson(req);
    const studentId = String(body.studentId ?? "");
    let actor: Actor;
    let source: Visit["source"] = "staff";
    if (url.pathname.startsWith("/api/parent/")) {
      if (!auth || auth.kind !== "parent") {
        send(res, auth ? 403 : 401, { error: "Parent family access required." });
        return;
      }
      if (!parentOwnsStudent(auth.familyId, studentId)) {
        send(res, 403, { error: "Parents can only check out their own children." });
        return;
      }
      actor = actorFromParent(auth.familyId);
      source = "parent";
    } else {
      const staff = requireStaff(auth);
      if (!staff) {
        send(res, auth ? 403 : 401, { error: "Staff access required." });
        return;
      }
      actor = actorFromStaff(staff);
    }
    const result = store.applyAttendance({
      type: "check_out",
      studentId,
      source,
      actor,
      now: nowIso(),
      idempotencyKey: String(body.idempotencyKey ?? crypto.randomUUID()),
      expectedVersion: typeof body.expectedVersion === "number" ? body.expectedVersion : undefined,
    });
    if (result.ok) broadcast();
    send(res, statusFor(result), result);
    return;
  }

  if (method === "POST" && url.pathname === "/api/visits/missed-desk") {
    const staff = requireStaff(auth);
    if (!staff) {
      send(res, auth ? 403 : 401, { error: "Staff access required." });
      return;
    }
    const body = await readJson(req);
    const student = store.getStudent(String(body.studentId ?? ""));
    if (!student) {
      send(res, 404, { error: "Student not found." });
      return;
    }
    const result = store.applyAttendance({
      type: "missed_desk",
      studentId: student.id,
      studentArchived: student.archived,
      actor: actorFromStaff(staff),
      now: nowIso(),
      idempotencyKey: String(body.idempotencyKey ?? crypto.randomUUID()),
    });
    if (result.ok) broadcast();
    send(res, statusFor(result), result);
    return;
  }

  if (method === "POST" && url.pathname === "/api/visits/manual-check-in") {
    const staff = requireStaff(auth);
    if (!staff) {
      send(res, auth ? 403 : 401, { error: "Staff access required." });
      return;
    }
    const body = await readJson(req);
    const student = store.getStudent(String(body.studentId ?? ""));
    if (!student) {
      send(res, 404, { error: "Student not found." });
      return;
    }
    const result = store.applyAttendance({
      type: "manual_check_in",
      studentId: student.id,
      studentArchived: student.archived,
      arrivedAt: String(body.arrivedAt ?? ""),
      reason: String(body.reason ?? "Paper fallback reconciliation"),
      actor: actorFromStaff(staff),
      now: nowIso(),
      idempotencyKey: String(body.idempotencyKey ?? crypto.randomUUID()),
    });
    if (result.ok) broadcast();
    send(res, statusFor(result), result);
    return;
  }

  if (method === "POST" && url.pathname === "/api/visits/manual-check-out") {
    const staff = requireStaff(auth);
    if (!staff) {
      send(res, auth ? 403 : 401, { error: "Staff access required." });
      return;
    }
    const body = await readJson(req);
    const result = store.applyAttendance({
      type: "manual_check_out",
      studentId: String(body.studentId ?? ""),
      departedAt: String(body.departedAt ?? ""),
      reason: String(body.reason ?? "Paper fallback reconciliation"),
      actor: actorFromStaff(staff),
      now: nowIso(),
      idempotencyKey: String(body.idempotencyKey ?? crypto.randomUUID()),
    });
    if (result.ok) broadcast();
    send(res, statusFor(result), result);
    return;
  }

  if (method === "POST" && url.pathname === "/api/visits/unknown-departure") {
    const staff = requireStaff(auth);
    if (!staff) {
      send(res, auth ? 403 : 401, { error: "Staff access required." });
      return;
    }
    const body = await readJson(req);
    const result = store.applyAttendance({
      type: "unknown_departure",
      visitId: String(body.visitId ?? ""),
      expectedVersion: Number(body.expectedVersion ?? 0),
      reason: String(body.reason ?? "Departure verified; time unknown"),
      actor: actorFromStaff(staff),
      now: nowIso(),
      idempotencyKey: String(body.idempotencyKey ?? crypto.randomUUID()),
    });
    if (result.ok) broadcast();
    send(res, statusFor(result), result);
    return;
  }

  const elevated = requireStaff(auth, ["supervisor", "owner"]);

  if (method === "GET" && url.pathname === "/api/roster") {
    if (!elevated) {
      send(res, auth ? 403 : 401, { error: "Owner or supervisor access required." });
      return;
    }
    send(res, 200, { students: store.studentViews(true), families: store.listFamilies() });
    return;
  }

  if (method === "POST" && url.pathname === "/api/roster/students") {
    if (!elevated) {
      send(res, auth ? 403 : 401, { error: "Owner or supervisor access required." });
      return;
    }
    const body = await readJson(req);
    let familyId = String(body.familyId ?? "");
    if (!familyId && body.familyName) {
      const existing = store.findFamilyByName(String(body.familyName));
      familyId = existing ? existing.id : store.createFamily(String(body.familyName)).family.id;
    }
    const student = store.upsertStudent({
      ksisId: body.ksisId ? String(body.ksisId) : null,
      firstName: String(body.firstName ?? ""),
      lastName: String(body.lastName ?? ""),
      familyId,
    });
    broadcast();
    send(res, 200, { student: store.toStudentView(student) });
    return;
  }

  if (method === "PATCH" && url.pathname.startsWith("/api/roster/students/")) {
    if (!elevated) {
      send(res, auth ? 403 : 401, { error: "Owner or supervisor access required." });
      return;
    }
    const id = url.pathname.slice("/api/roster/students/".length);
    const existing = store.getStudent(id);
    if (!existing) {
      send(res, 404, { error: "Student not found." });
      return;
    }
    const body = await readJson(req);
    const student = store.upsertStudent({
      id,
      ksisId: body.ksisId === undefined ? existing.ksisId : body.ksisId ? String(body.ksisId) : null,
      firstName: body.firstName ? String(body.firstName) : existing.firstName,
      lastName: body.lastName ? String(body.lastName) : existing.lastName,
      familyId: body.familyId ? String(body.familyId) : existing.familyId,
      archived: body.archived === undefined ? existing.archived : Boolean(body.archived),
    });
    broadcast();
    send(res, 200, { student: store.toStudentView(student) });
    return;
  }

  if (method === "POST" && url.pathname === "/api/import/preview") {
    if (!elevated) {
      send(res, auth ? 403 : 401, { error: "Owner or supervisor access required." });
      return;
    }
    const body = await readJson(req);
    const parsed = parseCsv(String(body.csv ?? ""));
    const mapping = (body.mapping as ColumnMapping | undefined) ?? suggestMapping(parsed.headers);
    send(res, 200, { suggestedMapping: suggestMapping(parsed.headers), preview: previewImport(parsed, mapping, store.listStudents(true)) });
    return;
  }

  if (method === "POST" && url.pathname === "/api/import/apply") {
    if (!elevated) {
      send(res, auth ? 403 : 401, { error: "Owner or supervisor access required." });
      return;
    }
    const body = await readJson(req);
    const parsed = parseCsv(String(body.csv ?? ""));
    const mapping = (body.mapping as ColumnMapping | undefined) ?? suggestMapping(parsed.headers);
    const preview = previewImport(parsed, mapping, store.listStudents(true));
    const applied: { added: number; updated: number; skipped: number } = { added: 0, updated: 0, skipped: 0 };
    store.transaction(() => {
      for (const row of preview.rows) {
        if (row.status === "add") {
          const family = store.findFamilyByName(row.familyName) ?? store.createFamily(row.familyName).family;
          store.upsertStudent({
            ksisId: row.ksisId,
            firstName: row.firstName,
            lastName: row.lastName,
            familyId: family.id,
          });
          applied.added += 1;
        } else if (row.status === "update" && row.matchedStudentId) {
          const existing = store.getStudent(row.matchedStudentId);
          if (!existing) {
            applied.skipped += 1;
            continue;
          }
          const family = store.findFamilyByName(row.familyName) ?? store.getFamily(existing.familyId);
          store.upsertStudent({
            id: existing.id,
            ksisId: row.ksisId ?? existing.ksisId,
            firstName: row.firstName,
            lastName: row.lastName,
            familyId: family?.id ?? existing.familyId,
            archived: false,
          });
          applied.updated += 1;
        } else {
          applied.skipped += 1;
        }
      }
    });
    broadcast();
    send(res, 200, { preview, applied });
    return;
  }

  if (method === "GET" && url.pathname === "/api/families") {
    if (!elevated) {
      send(res, auth ? 403 : 401, { error: "Owner or supervisor access required." });
      return;
    }
    send(res, 200, {
      families: store.listFamilies().map((family) => ({
        ...family,
        children: store.familyChildren(family.id),
      })),
    });
    return;
  }

  if (method === "POST" && url.pathname === "/api/families") {
    if (!elevated) {
      send(res, auth ? 403 : 401, { error: "Owner or supervisor access required." });
      return;
    }
    const body = await readJson(req);
    const created = store.createFamily(String(body.name ?? "New family"));
    send(res, 200, created);
    return;
  }

  if (method === "POST" && url.pathname.match(/^\/api\/families\/[^/]+\/rotate-pin$/)) {
    if (!elevated) {
      send(res, auth ? 403 : 401, { error: "Owner or supervisor access required." });
      return;
    }
    const familyId = url.pathname.split("/")[3] ?? "";
    if (!store.getFamily(familyId)) {
      send(res, 404, { error: "Family not found." });
      return;
    }
    send(res, 200, { pin: store.rotateFamilyPin(familyId) });
    return;
  }

  if (method === "POST" && url.pathname.match(/^\/api\/families\/[^/]+\/rotate-link$/)) {
    if (!elevated) {
      send(res, auth ? 403 : 401, { error: "Owner or supervisor access required." });
      return;
    }
    const familyId = url.pathname.split("/")[3] ?? "";
    if (!store.getFamily(familyId)) {
      send(res, 404, { error: "Family not found." });
      return;
    }
    const token = store.rotateFamilyLink(familyId);
    send(res, 200, { token, path: `/parent.html?link=${token}` });
    return;
  }

  if (method === "GET" && (url.pathname === "/api/history" || url.pathname === "/api/history.csv" || url.pathname === "/print/history")) {
    if (!elevated) {
      send(res, auth ? 403 : 401, { error: "Owner or supervisor access required." });
      return;
    }
    const studentId = url.searchParams.get("studentId") ?? undefined;
    const fromDate = url.searchParams.get("from") ?? "";
    const toDate = url.searchParams.get("to") ?? "";
    const from = fromDate ? nyDayStartUtc(fromDate) : undefined;
    const to = toDate ? nyDayEndUtc(toDate) : undefined;
    const history = store.history({ studentId, from, to });
    if (url.pathname === "/api/history.csv") {
      res.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": "attachment; filename=attendance-history.csv",
      });
      res.end(historyCsv(history.visits));
      return;
    }
    if (url.pathname === "/print/history") {
      sendHtml(res, 200, printHistoryHtml(history.visits, history.events, fromDate, toDate));
      return;
    }
    send(res, 200, history);
    return;
  }

  if (method === "POST" && url.pathname === "/api/corrections/add") {
    if (!elevated) {
      send(res, auth ? 403 : 401, { error: "Owner or supervisor access required." });
      return;
    }
    const body = await readJson(req);
    const result = store.applyAttendance({
      type: "add_missed_visit",
      studentId: String(body.studentId ?? ""),
      arrivedAt: body.arrivedAt ? String(body.arrivedAt) : null,
      arrivalUnknown: Boolean(body.arrivalUnknown),
      departedAt: body.departedAt ? String(body.departedAt) : null,
      departureUnknown: Boolean(body.departureUnknown),
      stillOpen: Boolean(body.stillOpen),
      reason: String(body.reason ?? ""),
      actor: actorFromStaff(elevated),
      now: nowIso(),
      idempotencyKey: String(body.idempotencyKey ?? crypto.randomUUID()),
    });
    if (result.ok) broadcast();
    send(res, statusFor(result), result);
    return;
  }

  if (method === "POST" && url.pathname === "/api/corrections/edit") {
    if (!elevated) {
      send(res, auth ? 403 : 401, { error: "Owner or supervisor access required." });
      return;
    }
    const body = await readJson(req);
    const result = store.applyAttendance({
      type: "edit_visit",
      visitId: String(body.visitId ?? ""),
      arrivedAt: body.arrivedAt === undefined ? undefined : body.arrivedAt === null ? null : String(body.arrivedAt),
      arrivalUnknown: body.arrivalUnknown === undefined ? undefined : Boolean(body.arrivalUnknown),
      departedAt: body.departedAt === undefined ? undefined : body.departedAt === null ? null : String(body.departedAt),
      departureUnknown: body.departureUnknown === undefined ? undefined : Boolean(body.departureUnknown),
      expectedVersion: Number(body.expectedVersion ?? 0),
      reason: String(body.reason ?? ""),
      actor: actorFromStaff(elevated),
      now: nowIso(),
      idempotencyKey: String(body.idempotencyKey ?? crypto.randomUUID()),
    });
    if (result.ok) broadcast();
    send(res, statusFor(result), result);
    return;
  }

  if (method === "POST" && url.pathname === "/api/corrections/unknown-departure") {
    if (!elevated) {
      send(res, auth ? 403 : 401, { error: "Owner or supervisor access required." });
      return;
    }
    const body = await readJson(req);
    const result = store.applyAttendance({
      type: "unknown_departure",
      visitId: String(body.visitId ?? ""),
      expectedVersion: Number(body.expectedVersion ?? 0),
      reason: String(body.reason ?? ""),
      actor: actorFromStaff(elevated),
      now: nowIso(),
      idempotencyKey: String(body.idempotencyKey ?? crypto.randomUUID()),
    });
    if (result.ok) broadcast();
    send(res, statusFor(result), result);
    return;
  }

  if (method === "POST" && url.pathname === "/api/corrections/void") {
    if (!elevated) {
      send(res, auth ? 403 : 401, { error: "Owner or supervisor access required." });
      return;
    }
    const body = await readJson(req);
    const result = store.applyAttendance({
      type: "void_visit",
      visitId: String(body.visitId ?? ""),
      expectedVersion: Number(body.expectedVersion ?? 0),
      reason: String(body.reason ?? ""),
      actor: actorFromStaff(elevated),
      now: nowIso(),
      idempotencyKey: String(body.idempotencyKey ?? crypto.randomUUID()),
    });
    if (result.ok) broadcast();
    send(res, statusFor(result), result);
    return;
  }

  if (method === "GET" && url.pathname === "/api/backup") {
    const owner = requireStaff(auth, ["owner", "supervisor"]);
    if (!owner) {
      send(res, auth ? 403 : 401, { error: "Owner or supervisor access required." });
      return;
    }
    send(res, 200, { ...store.backupStatus(), backupDir: BACKUP_DIR });
    return;
  }

  if (method === "POST" && url.pathname === "/api/backup/run") {
    const owner = requireStaff(auth, ["owner"]);
    if (!owner) {
      send(res, auth ? 403 : 401, { error: "Owner access required." });
      return;
    }
    try {
      const file = await runEncryptedBackup(store, { dataDir: DATA_DIR, backupDir: BACKUP_DIR });
      send(res, 200, { ok: true, file, status: store.backupStatus() });
    } catch (error) {
      send(res, 500, { error: error instanceof Error ? error.message : String(error), status: store.backupStatus() });
    }
    return;
  }

  if (method === "GET" && url.pathname === "/api/users") {
    const owner = requireStaff(auth, ["owner"]);
    if (!owner) {
      send(res, auth ? 403 : 401, { error: "Owner access required." });
      return;
    }
    send(res, 200, { users: store.listStaffUsers() });
    return;
  }

  if (method === "POST" && url.pathname === "/api/users") {
    const owner = requireStaff(auth, ["owner"]);
    if (!owner) {
      send(res, auth ? 403 : 401, { error: "Owner access required." });
      return;
    }
    const body = await readJson(req);
    const user = store.createStaffUser({
      username: String(body.username ?? ""),
      displayName: String(body.displayName ?? body.username ?? ""),
      password: String(body.password ?? ""),
      role: (body.role as StaffRole) ?? "staff",
    });
    send(res, 200, { user });
    return;
  }

  if (method === "GET" && url.pathname.startsWith("/parent/link/")) {
    const token = url.pathname.slice("/parent/link/".length);
    res.writeHead(302, { Location: `/parent.html?link=${encodeURIComponent(token)}` });
    res.end();
    return;
  }

  if (method === "GET" && serveStatic(url.pathname, res)) return;

  send(res, 404, { error: "Not found." });
}

function createServer() {
  const certPath = process.env.TLS_CERT;
  const keyPath = process.env.TLS_KEY;
  const secure = Boolean(certPath && keyPath && fs.existsSync(certPath) && fs.existsSync(keyPath));
  const listener = (req: http.IncomingMessage, res: http.ServerResponse) => {
    handle(req, res, secure).catch((error) => {
      console.error(error);
      if (!res.headersSent) send(res, 500, { error: "Server error." });
    });
  };
  if (secure) {
    return https.createServer(
      { cert: fs.readFileSync(certPath!), key: fs.readFileSync(keyPath!) },
      listener,
    );
  }
  return http.createServer(listener);
}

if (process.env.ATTENDANCE_NO_LISTEN !== "1") {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  startBackupScheduler(store, { dataDir: DATA_DIR, backupDir: BACKUP_DIR });
  const server = createServer();
  server.listen(PORT, HOST, () => {
    const proto = process.env.TLS_CERT ? "https" : "http";
    console.log(`Kumon attendance listening on ${proto}://${HOST}:${PORT}`);
    console.log(`Database: ${DB_PATH}`);
    console.log(`Backups: ${BACKUP_DIR}`);
  });
}

export { store, handle, createServer };
