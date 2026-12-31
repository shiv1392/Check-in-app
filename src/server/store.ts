import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { applyCommandCopy, classifyPresence } from "../domain/attendance.ts";
import { displayName, needsDisambiguation } from "../domain/rosterImport.ts";
import { utcNow } from "../domain/time.ts";
import type {
  Actor,
  AttendanceCommand,
  AttendanceState,
  CommandResult,
  Family,
  StaffRole,
  StaffUser,
  Student,
  Visit,
  VisitEvent,
} from "../domain/types.ts";
import { hashSecret, hashToken, randomPin, randomToken, verifySecret } from "./crypto.ts";

const SCHEMA_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "schema.sql");

export interface SessionRecord {
  id: string;
  kind: "staff" | "parent";
  subjectId: string;
  createdAt: string;
  expiresAt: string;
}

export interface StudentView extends Student {
  displayName: string;
  disambiguation: string | null;
  familyName: string;
}

export interface VisitView extends Visit {
  student: StudentView;
}

function asBool(value: unknown): boolean {
  return Number(value) === 1;
}

function rowStudent(row: Record<string, unknown>): Student {
  return {
    id: String(row.id),
    ksisId: row.ksis_id == null ? null : String(row.ksis_id),
    firstName: String(row.first_name),
    lastName: String(row.last_name),
    familyId: String(row.family_id),
    archived: asBool(row.archived),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function rowVisit(row: Record<string, unknown>): Visit {
  return {
    id: String(row.id),
    studentId: String(row.student_id),
    arrivedAt: row.arrived_at == null ? null : String(row.arrived_at),
    arrivalUnknown: asBool(row.arrival_unknown),
    arrivalObservedAt: String(row.arrival_observed_at),
    departedAt: row.departed_at == null ? null : String(row.departed_at),
    departureUnknown: asBool(row.departure_unknown),
    departureObservedAt: row.departure_observed_at == null ? null : String(row.departure_observed_at),
    status: row.status as Visit["status"],
    source: row.source as Visit["source"],
    closeSource: row.close_source == null ? null : (row.close_source as Visit["closeSource"]),
    version: Number(row.version),
    corrected: asBool(row.corrected),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function rowEvent(row: Record<string, unknown>): VisitEvent {
  return {
    id: String(row.id),
    visitId: String(row.visit_id),
    studentId: String(row.student_id),
    action: row.action as VisitEvent["action"],
    actor: {
      kind: row.actor_kind as Actor["kind"],
      id: String(row.actor_id),
      name: String(row.actor_name),
    },
    source: row.source as VisitEvent["source"],
    reason: row.reason == null ? null : String(row.reason),
    before: row.before_json ? (JSON.parse(String(row.before_json)) as Visit) : null,
    after: row.after_json ? (JSON.parse(String(row.after_json)) as Visit) : null,
    idempotencyKey: row.idempotency_key == null ? null : String(row.idempotency_key),
    createdAt: String(row.created_at),
  };
}

export class Store {
  readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(fs.readFileSync(SCHEMA_PATH, "utf8"));
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  loadAttendanceState(): AttendanceState {
    const visits = this.db.prepare("SELECT * FROM visits").all().map((row) => rowVisit(row as Record<string, unknown>));
    const events = this.db
      .prepare("SELECT * FROM visit_events ORDER BY created_at ASC")
      .all()
      .map((row) => rowEvent(row as Record<string, unknown>));
    const idempotency: AttendanceState["idempotency"] = {};
    for (const row of this.db.prepare("SELECT key, result_json FROM idempotency_keys").all() as Record<string, unknown>[]) {
      idempotency[String(row.key)] = JSON.parse(String(row.result_json));
    }
    return { visits, events, idempotency };
  }

  persistAttendance(before: AttendanceState, after: AttendanceState, result: CommandResult): void {
    if (!result.ok) return;
    const beforeIds = new Set(before.visits.map((v) => v.id));
    for (const visit of after.visits) {
      if (!beforeIds.has(visit.id)) this.insertVisit(visit);
      else {
        const prior = before.visits.find((v) => v.id === visit.id);
        if (prior && JSON.stringify(prior) !== JSON.stringify(visit)) this.updateVisit(visit);
      }
    }
    const beforeEventIds = new Set(before.events.map((e) => e.id));
    for (const event of after.events) {
      if (!beforeEventIds.has(event.id)) this.insertEvent(event);
    }
    for (const [key, value] of Object.entries(after.idempotency)) {
      if (!before.idempotency[key]) {
        this.db
          .prepare("INSERT INTO idempotency_keys (key, result_json, created_at) VALUES (?, ?, ?)")
          .run(key, JSON.stringify(value), utcNow());
      }
    }
  }

  applyAttendance(command: AttendanceCommand): CommandResult {
    return this.transaction(() => {
      const before = this.loadAttendanceState();
      const { state, result } = applyCommandCopy(before, command);
      this.persistAttendance(before, state, result);
      return result;
    });
  }

  insertVisit(visit: Visit): void {
    this.db
      .prepare(
        `INSERT INTO visits (
          id, student_id, arrived_at, arrival_unknown, arrival_observed_at,
          departed_at, departure_unknown, departure_observed_at, status, source,
          close_source, version, corrected, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        visit.id,
        visit.studentId,
        visit.arrivedAt,
        visit.arrivalUnknown ? 1 : 0,
        visit.arrivalObservedAt,
        visit.departedAt,
        visit.departureUnknown ? 1 : 0,
        visit.departureObservedAt,
        visit.status,
        visit.source,
        visit.closeSource,
        visit.version,
        visit.corrected ? 1 : 0,
        visit.createdAt,
        visit.updatedAt,
      );
  }

  updateVisit(visit: Visit): void {
    this.db
      .prepare(
        `UPDATE visits SET
          arrived_at = ?, arrival_unknown = ?, arrival_observed_at = ?,
          departed_at = ?, departure_unknown = ?, departure_observed_at = ?,
          status = ?, source = ?, close_source = ?, version = ?, corrected = ?,
          updated_at = ?
        WHERE id = ?`,
      )
      .run(
        visit.arrivedAt,
        visit.arrivalUnknown ? 1 : 0,
        visit.arrivalObservedAt,
        visit.departedAt,
        visit.departureUnknown ? 1 : 0,
        visit.departureObservedAt,
        visit.status,
        visit.source,
        visit.closeSource,
        visit.version,
        visit.corrected ? 1 : 0,
        visit.updatedAt,
        visit.id,
      );
  }

  insertEvent(event: VisitEvent): void {
    this.db
      .prepare(
        `INSERT INTO visit_events (
          id, visit_id, student_id, action, actor_kind, actor_id, actor_name,
          source, reason, before_json, after_json, idempotency_key, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.id,
        event.visitId,
        event.studentId,
        event.action,
        event.actor.kind,
        event.actor.id,
        event.actor.name,
        event.source,
        event.reason,
        event.before ? JSON.stringify(event.before) : null,
        event.after ? JSON.stringify(event.after) : null,
        event.idempotencyKey,
        event.createdAt,
      );
  }

  listStudents(includeArchived = false): Student[] {
    const sql = includeArchived
      ? "SELECT * FROM students ORDER BY last_name, first_name"
      : "SELECT * FROM students WHERE archived = 0 ORDER BY last_name, first_name";
    return this.db.prepare(sql).all().map((row) => rowStudent(row as Record<string, unknown>));
  }

  getStudent(id: string): Student | null {
    const row = this.db.prepare("SELECT * FROM students WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? rowStudent(row) : null;
  }

  listFamilies(): Family[] {
    return (this.db.prepare("SELECT * FROM families ORDER BY name").all() as Record<string, unknown>[]).map((row) => ({
      id: String(row.id),
      name: String(row.name),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }));
  }

  getFamily(id: string): (Family & { pinHash: string | null; linkTokenHash: string | null }) | null {
    const row = this.db.prepare("SELECT * FROM families WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      name: String(row.name),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      pinHash: row.pin_hash == null ? null : String(row.pin_hash),
      linkTokenHash: row.link_token_hash == null ? null : String(row.link_token_hash),
    };
  }

  studentViews(includeArchived = false): StudentView[] {
    const students = this.listStudents(includeArchived);
    const families = new Map(this.listFamilies().map((f) => [f.id, f]));
    const active = this.listStudents(false);
    return students.map((student) => this.toStudentView(student, families, active));
  }

  toStudentView(
    student: Student,
    families = new Map(this.listFamilies().map((f) => [f.id, f])),
    active = this.listStudents(false),
  ): StudentView {
    const family = families.get(student.familyId);
    const disambiguation = needsDisambiguation(student, active)
      ? student.ksisId
        ? `K-SIS ${student.ksisId}`
        : `ID ${student.id.slice(0, 8)}`
      : null;
    return {
      ...student,
      displayName: displayName(student),
      disambiguation,
      familyName: family?.name ?? "Unknown family",
    };
  }

  searchStudents(query: string): StudentView[] {
    const q = query.trim().toLowerCase();
    return this.studentViews(false).filter((student) => {
      if (!q) return true;
      return (
        student.displayName.toLowerCase().includes(q) ||
        (student.ksisId ?? "").toLowerCase().includes(q) ||
        student.familyName.toLowerCase().includes(q) ||
        student.id.toLowerCase().includes(q)
      );
    });
  }

  todaySnapshot(now: string) {
    const visits = this.loadAttendanceState().visits;
    const classified = classifyPresence(visits, now);
    const views = new Map(this.studentViews(true).map((s) => [s.id, s]));
    const decorate = (visit: Visit): VisitView | null => {
      const student = views.get(visit.studentId);
      if (!student) return null;
      return { ...visit, student };
    };
    return {
      now,
      present: classified.present.map(decorate).filter((v): v is VisitView => v !== null),
      priorDayUnresolved: classified.priorDayUnresolved.map(decorate).filter((v): v is VisitView => v !== null),
      openCount: classified.present.length,
    };
  }

  familyChildren(familyId: string): StudentView[] {
    return this.studentViews(false).filter((student) => student.familyId === familyId);
  }

  familyToday(familyId: string, now: string) {
    const children = this.familyChildren(familyId);
    const ids = new Set(children.map((c) => c.id));
    const snapshot = this.todaySnapshot(now);
    return {
      now,
      children: children.map((child) => {
        const open =
          snapshot.present.find((v) => v.studentId === child.id) ??
          snapshot.priorDayUnresolved.find((v) => v.studentId === child.id) ??
          null;
        return {
          student: child,
          openVisit: open && ids.has(open.studentId) ? open : null,
          priorDayUnresolved: Boolean(open && snapshot.priorDayUnresolved.some((v) => v.id === open.id)),
        };
      }),
    };
  }

  createFamily(name: string, now = utcNow()): { family: Family; pin: string; linkToken: string } {
    const pin = randomPin();
    const linkToken = randomToken();
    const family: Family = { id: crypto.randomUUID(), name, createdAt: now, updatedAt: now };
    this.db
      .prepare(
        "INSERT INTO families (id, name, pin_hash, link_token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(family.id, family.name, hashSecret(pin), hashToken(linkToken), now, now);
    return { family, pin, linkToken };
  }

  rotateFamilyPin(familyId: string, now = utcNow()): string {
    const pin = randomPin();
    this.db
      .prepare("UPDATE families SET pin_hash = ?, updated_at = ? WHERE id = ?")
      .run(hashSecret(pin), now, familyId);
    return pin;
  }

  rotateFamilyLink(familyId: string, now = utcNow()): string {
    const token = randomToken();
    this.db
      .prepare("UPDATE families SET link_token_hash = ?, updated_at = ? WHERE id = ?")
      .run(hashToken(token), now, familyId);
    return token;
  }

  findFamilyByPin(pin: string): Family | null {
    const rows = this.db.prepare("SELECT * FROM families").all() as Record<string, unknown>[];
    for (const row of rows) {
      if (verifySecret(pin, row.pin_hash == null ? null : String(row.pin_hash))) {
        return {
          id: String(row.id),
          name: String(row.name),
          createdAt: String(row.created_at),
          updatedAt: String(row.updated_at),
        };
      }
    }
    return null;
  }

  findFamilyByLinkToken(token: string): Family | null {
    const hashed = hashToken(token);
    const row = this.db.prepare("SELECT * FROM families WHERE link_token_hash = ?").get(hashed) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      name: String(row.name),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  upsertStudent(input: {
    id?: string;
    ksisId: string | null;
    firstName: string;
    lastName: string;
    familyId: string;
    archived?: boolean;
    now?: string;
  }): Student {
    const now = input.now ?? utcNow();
    if (input.id) {
      const existing = this.getStudent(input.id);
      if (!existing) throw new Error("Student not found");
      this.db
        .prepare(
          `UPDATE students SET ksis_id = ?, first_name = ?, last_name = ?, family_id = ?, archived = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.ksisId,
          input.firstName,
          input.lastName,
          input.familyId,
          input.archived ? 1 : 0,
          now,
          input.id,
        );
      return this.getStudent(input.id)!;
    }
    const student: Student = {
      id: crypto.randomUUID(),
      ksisId: input.ksisId,
      firstName: input.firstName,
      lastName: input.lastName,
      familyId: input.familyId,
      archived: Boolean(input.archived),
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(
        `INSERT INTO students (id, ksis_id, first_name, last_name, family_id, archived, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        student.id,
        student.ksisId,
        student.firstName,
        student.lastName,
        student.familyId,
        student.archived ? 1 : 0,
        student.createdAt,
        student.updatedAt,
      );
    return student;
  }

  archiveStudent(id: string, now = utcNow()): Student {
    const student = this.getStudent(id);
    if (!student) throw new Error("Student not found");
    this.db.prepare("UPDATE students SET archived = 1, updated_at = ? WHERE id = ?").run(now, id);
    return this.getStudent(id)!;
  }

  findFamilyByName(name: string): Family | null {
    const row = this.db.prepare("SELECT * FROM families WHERE lower(name) = lower(?)").get(name) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      name: String(row.name),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  createStaffUser(input: {
    username: string;
    displayName: string;
    password: string;
    role: StaffRole;
    now?: string;
  }): StaffUser {
    const user: StaffUser = {
      id: crypto.randomUUID(),
      username: input.username,
      displayName: input.displayName,
      role: input.role,
      active: true,
    };
    this.db
      .prepare(
        `INSERT INTO staff_users (id, username, display_name, password_hash, role, active, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(user.id, user.username, user.displayName, hashSecret(input.password), user.role, input.now ?? utcNow());
    return user;
  }

  listStaffUsers(): StaffUser[] {
    return (this.db.prepare("SELECT * FROM staff_users ORDER BY username").all() as Record<string, unknown>[]).map(
      (row) => ({
        id: String(row.id),
        username: String(row.username),
        displayName: String(row.display_name),
        role: row.role as StaffRole,
        active: asBool(row.active),
      }),
    );
  }

  authenticateStaff(username: string, password: string): StaffUser | null {
    const row = this.db.prepare("SELECT * FROM staff_users WHERE username = ? AND active = 1").get(username) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    if (!verifySecret(password, String(row.password_hash))) return null;
    return {
      id: String(row.id),
      username: String(row.username),
      displayName: String(row.display_name),
      role: row.role as StaffRole,
      active: true,
    };
  }

  getStaffUser(id: string): StaffUser | null {
    const row = this.db.prepare("SELECT * FROM staff_users WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      username: String(row.username),
      displayName: String(row.display_name),
      role: row.role as StaffRole,
      active: asBool(row.active),
    };
  }

  createSession(kind: "staff" | "parent", subjectId: string, now = utcNow()): SessionRecord {
    const created = new Date(now);
    const expires = new Date(created.getTime() + 1000 * 60 * 60 * 16);
    const session: SessionRecord = {
      id: randomToken(24),
      kind,
      subjectId,
      createdAt: created.toISOString(),
      expiresAt: expires.toISOString(),
    };
    this.db
      .prepare("INSERT INTO sessions (id, kind, subject_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(session.id, session.kind, session.subjectId, session.createdAt, session.expiresAt);
    return session;
  }

  getSession(id: string, now = utcNow()): SessionRecord | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (String(row.expires_at) < now) {
      this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
      return null;
    }
    return {
      id: String(row.id),
      kind: row.kind as SessionRecord["kind"],
      subjectId: String(row.subject_id),
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
    };
  }

  deleteSession(id: string): void {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  history(filters: { studentId?: string; from?: string; to?: string }): { visits: VisitView[]; events: VisitEvent[] } {
    let visits = this.loadAttendanceState().visits;
    if (filters.studentId) visits = visits.filter((v) => v.studentId === filters.studentId);
    if (filters.from) visits = visits.filter((v) => (v.arrivedAt ?? v.arrivalObservedAt) >= filters.from!);
    if (filters.to) visits = visits.filter((v) => (v.arrivedAt ?? v.arrivalObservedAt) < filters.to!);
    visits.sort((a, b) => (a.arrivedAt ?? a.arrivalObservedAt).localeCompare(b.arrivedAt ?? b.arrivalObservedAt));
    const views = new Map(this.studentViews(true).map((s) => [s.id, s]));
    const visitViews = visits
      .map((visit) => {
        const student = views.get(visit.studentId);
        return student ? { ...visit, student } : null;
      })
      .filter((v): v is VisitView => v !== null);
    const visitIds = new Set(visitViews.map((v) => v.id));
    const events = this.loadAttendanceState().events.filter((event) => visitIds.has(event.visitId));
    return { visits: visitViews, events };
  }

  backupStatus() {
    const row = this.db.prepare("SELECT * FROM backup_status WHERE id = 1").get() as Record<string, unknown>;
    return {
      lastSuccessAt: row.last_success_at == null ? null : String(row.last_success_at),
      lastSuccessPath: row.last_success_path == null ? null : String(row.last_success_path),
      lastFailureAt: row.last_failure_at == null ? null : String(row.last_failure_at),
      lastError: row.last_error == null ? null : String(row.last_error),
      lastAttemptAt: row.last_attempt_at == null ? null : String(row.last_attempt_at),
    };
  }

  recordBackupSuccess(filePath: string, now = utcNow()): void {
    this.db
      .prepare(
        `UPDATE backup_status SET last_success_at = ?, last_success_path = ?, last_attempt_at = ?, last_error = NULL WHERE id = 1`,
      )
      .run(now, filePath, now);
  }

  recordBackupFailure(error: string, now = utcNow()): void {
    this.db
      .prepare(`UPDATE backup_status SET last_failure_at = ?, last_error = ?, last_attempt_at = ? WHERE id = 1`)
      .run(now, error, now);
  }

  counts() {
    const students = Number((this.db.prepare("SELECT COUNT(*) AS n FROM students").get() as { n: number }).n);
    const visits = Number((this.db.prepare("SELECT COUNT(*) AS n FROM visits").get() as { n: number }).n);
    const events = Number((this.db.prepare("SELECT COUNT(*) AS n FROM visit_events").get() as { n: number }).n);
    return { students, visits, events };
  }
}
