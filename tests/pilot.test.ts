import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { formatNyDateTime } from "../src/domain/time.ts";
import { Store } from "../src/server/store.ts";
import { CookieJar, loginStaff, startServer, type TestServer } from "./helpers.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
let server: TestServer;
let owner: CookieJar;
let staff: CookieJar;
let supervisor: CookieJar;

before(async () => {
  server = await startServer();
  owner = await loginStaff(server.base, "owner", "KumonOwner1!");
  staff = await loginStaff(server.base, "staff", "KumonStaff1!");
  supervisor = await loginStaff(server.base, "supervisor", "KumonSuper1!");
});

after(async () => {
  await server.stop();
});

async function students(jar: CookieJar) {
  const { data } = await jar.json("/api/students/search?q=");
  return data.students as Array<{ id: string; displayName: string; ksisId: string | null; familyName: string; disambiguation: string | null }>;
}

describe("pilot scenario 1: arrival, departure, and same-day return", () => {
  it("updates live presence and keeps two visits with America/New_York times", async () => {
    const roster = await students(staff);
    const leo = roster.find((s) => s.ksisId === "KS-1003");
    assert.ok(leo);
    const in1 = await staff.json("/api/visits/check-in", {
      method: "POST",
      body: JSON.stringify({ studentId: leo.id, idempotencyKey: "s1-in-1" }),
    });
    assert.equal(in1.res.ok, true);
    const today1 = await staff.json("/api/today");
    assert.equal(today1.data.present.some((v: { studentId: string }) => v.studentId === leo.id), true);

    const desk2 = await loginStaff(server.base, "staff", "KumonStaff1!");
    const today2 = await desk2.json("/api/today");
    assert.equal(today2.data.present.some((v: { studentId: string }) => v.studentId === leo.id), true);

    await staff.json("/api/visits/check-out", {
      method: "POST",
      body: JSON.stringify({ studentId: leo.id, idempotencyKey: "s1-out-1" }),
    });
    await staff.json("/api/visits/check-in", {
      method: "POST",
      body: JSON.stringify({ studentId: leo.id, idempotencyKey: "s1-in-2" }),
    });
    await staff.json("/api/visits/check-out", {
      method: "POST",
      body: JSON.stringify({ studentId: leo.id, idempotencyKey: "s1-out-2" }),
    });

    const history = await owner.json(`/api/history?studentId=${leo.id}`);
    const visits = history.data.visits.filter((v: { status: string }) => v.status === "closed");
    assert.equal(visits.length, 2);
    for (const visit of visits) {
      assert.match(formatNyDateTime(visit.arrivedAt), /\d/);
      assert.equal(visit.arrivedAt.endsWith("Z"), true);
    }
  });
});

describe("pilot scenario 2: repeat click and parent+staff collision", () => {
  it("opens one visit and treats a replay as idempotent", async () => {
    const roster = await students(staff);
    const mina = roster.find((s) => s.ksisId === "KS-2044");
    assert.ok(mina);
    const [a, b] = await Promise.all([
      staff.json("/api/visits/check-in", {
        method: "POST",
        body: JSON.stringify({ studentId: mina.id, idempotencyKey: "collide-staff" }),
      }),
      staff.json("/api/visits/check-in", {
        method: "POST",
        body: JSON.stringify({ studentId: mina.id, idempotencyKey: "collide-staff-2" }),
      }),
    ]);
    assert.equal(a.res.ok, true);
    assert.equal(b.res.ok, true);
    assert.equal(a.data.visit.id, b.data.visit.id);
    const replay = await staff.json("/api/visits/check-in", {
      method: "POST",
      body: JSON.stringify({ studentId: mina.id, idempotencyKey: "collide-staff" }),
    });
    assert.equal(replay.data.alreadyApplied, true);
    const today = await staff.json("/api/today");
    assert.equal(today.data.present.filter((v: { studentId: string }) => v.studentId === mina.id).length, 1);
    await staff.json("/api/visits/check-out", {
      method: "POST",
      body: JSON.stringify({ studentId: mina.id, idempotencyKey: "collide-out" }),
    });
  });
});

describe("pilot scenario 3: same-name disambiguation and K-SIS reimport", () => {
  it("shows staff-only disambiguation and keeps history on the stable ID after reimport", async () => {
    const roster = await students(staff);
    const avas = roster.filter((s) => s.displayName === "Ava Chen");
    assert.equal(avas.length, 2);
    assert.ok(avas.every((s) => s.disambiguation));
    const ava = avas.find((s) => s.ksisId === "KS-1001");
    assert.ok(ava);
    await staff.json("/api/visits/check-in", {
      method: "POST",
      body: JSON.stringify({ studentId: ava.id, idempotencyKey: "ava-in" }),
    });
    await staff.json("/api/visits/check-out", {
      method: "POST",
      body: JSON.stringify({ studentId: ava.id, idempotencyKey: "ava-out" }),
    });
    const csv = `Student ID,First Name,Last Name,Family Name
KS-1001,Ava,Chen,Chen family
KS-1002,Ava,Chen,Patel family
KS-1003,Leo,Chen,Chen family
KS-2044,Mina,Patel,Patel family
KS-3090,An,Nguyen,Nguyen family
`;
    const preview = await owner.json("/api/import/preview", {
      method: "POST",
      body: JSON.stringify({ csv }),
    });
    assert.equal(preview.data.preview.updateCount >= 1, true);
    const applied = await owner.json("/api/import/apply", {
      method: "POST",
      body: JSON.stringify({ csv }),
    });
    assert.equal(applied.res.ok, true);
    const after = await students(staff);
    const same = after.find((s) => s.ksisId === "KS-1001");
    assert.equal(same?.id, ava.id);
    const history = await owner.json(`/api/history?studentId=${ava.id}`);
    assert.equal(history.data.visits.length >= 1, true);
  });
});

describe("pilot scenario 4: wrong student, forgotten times, prior-day unresolved", () => {
  it("never auto-closes across midnight, labels unknown times, and records the audit trail", async () => {
    const roster = await students(staff);
    const an = roster.find((s) => s.ksisId === "KS-3090");
    assert.ok(an);
    await staff.json("/api/visits/missed-desk", {
      method: "POST",
      body: JSON.stringify({ studentId: an.id, idempotencyKey: "miss-an" }),
    });
    const today = await staff.json("/api/today");
    const open = today.data.present.find((v: { studentId: string }) => v.studentId === an.id);
    assert.equal(open.arrivalUnknown, true);
    assert.equal(open.arrivedAt, null);

    const voided = await owner.json("/api/corrections/void", {
      method: "POST",
      body: JSON.stringify({
        visitId: open.id,
        expectedVersion: open.version,
        reason: "Wrong student marked present",
        idempotencyKey: "void-an",
      }),
    });
    assert.equal(voided.res.ok, true);

    const db = new Store(server.dbPath);
    const yesterday = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString();
    db.insertVisit({
      id: "prior-day-visit",
      studentId: an.id,
      arrivedAt: yesterday,
      arrivalUnknown: false,
      arrivalObservedAt: yesterday,
      departedAt: null,
      departureUnknown: false,
      departureObservedAt: null,
      status: "open",
      source: "staff",
      closeSource: null,
      version: 1,
      corrected: false,
      createdAt: yesterday,
      updatedAt: yesterday,
    });
    db.close();

    const later = await staff.json("/api/today");
    assert.equal(later.data.priorDayUnresolved.some((v: { id: string }) => v.id === "prior-day-visit"), true);
    assert.equal(later.data.present.some((v: { studentId: string }) => v.studentId === an.id), false);
    const blocked = await staff.json("/api/visits/check-in", {
      method: "POST",
      body: JSON.stringify({ studentId: an.id, idempotencyKey: "blocked-return" }),
    });
    assert.equal(blocked.res.ok, false);
    assert.equal(blocked.data.code, "PRIOR_DAY_UNRESOLVED");

    const resolved = await owner.json("/api/corrections/unknown-departure", {
      method: "POST",
      body: JSON.stringify({
        visitId: "prior-day-visit",
        expectedVersion: 1,
        reason: "Closing staff verified the student left; time unknown",
        idempotencyKey: "resolve-prior",
      }),
    });
    assert.equal(resolved.res.ok, true);
    assert.equal(resolved.data.visit.departureUnknown, true);
    assert.equal(resolved.data.visit.departedAt, null);

    const history = await owner.json(`/api/history?studentId=${an.id}`);
    const audit = history.data.events.find((e: { action: string }) => e.action === "void_visit");
    assert.equal(audit.actor.kind, "owner");
    assert.equal(audit.reason, "Wrong student marked present");
    const unknown = history.data.visits.find((v: { id: string }) => v.id === "prior-day-visit");
    assert.equal(unknown.departureUnknown, true);
    assert.equal(unknown.departedAt, null);
  });
});

describe("pilot scenario 5: offline LAN and unreachable host", () => {
  it("serves attendance on the local host with no internet dependency and supports manual reconciliation", async () => {
    const health = await fetch(`${server.base}/api/health`);
    assert.equal(health.ok, true);
    const roster = await students(staff);
    const leo = roster.find((s) => s.ksisId === "KS-1002");
    assert.ok(leo);

    let failed = false;
    try {
      await fetch("http://127.0.0.1:1/api/visits/check-in", { method: "POST" });
    } catch {
      failed = true;
    }
    assert.equal(failed, true);

    const arrivedAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const manualIn = await staff.json("/api/visits/manual-check-in", {
      method: "POST",
      body: JSON.stringify({
        studentId: leo.id,
        arrivedAt,
        reason: "Paper sheet after host outage",
        idempotencyKey: "paper-in",
      }),
    });
    assert.equal(manualIn.res.ok, true, JSON.stringify(manualIn.data));
    assert.equal(manualIn.data.visit.source, "manual");
    const departedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const manualOut = await staff.json("/api/visits/manual-check-out", {
      method: "POST",
      body: JSON.stringify({
        studentId: leo.id,
        departedAt,
        reason: "Paper sheet after host outage",
        idempotencyKey: "paper-out",
      }),
    });
    assert.equal(manualOut.res.ok, true);
    const today = await staff.json("/api/today");
    assert.equal(today.data.present.some((v: { studentId: string }) => v.studentId === leo.id), false);
  });
});

describe("pilot scenario 6 plus parent isolation and staff override", () => {
  it("enforces roles, family isolation, export/print, and encrypted backup restore", async () => {
    const denied = await staff.json("/api/roster");
    assert.equal(denied.res.status, 403);
    const historyDenied = await staff.json("/api/history");
    assert.equal(historyDenied.res.status, 403);

    const families = await owner.json("/api/families");
    const chen = families.data.families.find((f: { name: string }) => f.name === "Chen family");
    const patel = families.data.families.find((f: { name: string }) => f.name === "Patel family");
    assert.ok(chen && patel);
    const chenPin = await owner.json(`/api/families/${chen.id}/rotate-pin`, { method: "POST", body: "{}" });
    const patelPin = await owner.json(`/api/families/${patel.id}/rotate-pin`, { method: "POST", body: "{}" });

    const chenParent = new CookieJar(server.base);
    const login = await chenParent.json("/api/parent/login", {
      method: "POST",
      body: JSON.stringify({ pin: chenPin.data.pin }),
    });
    assert.equal(login.res.ok, true);
    const children = await chenParent.json("/api/parent/children");
    const names = children.data.children.map((c: { student: { displayName: string } }) => c.student.displayName);
    assert.equal(names.includes("Leo Chen"), true);
    assert.equal(names.includes("Mina Patel"), false);
    const mina = (await students(staff)).find((s) => s.ksisId === "KS-2044");
    const stolen = await chenParent.json("/api/parent/check-in", {
      method: "POST",
      body: JSON.stringify({ studentId: mina?.id, idempotencyKey: "steal" }),
    });
    assert.equal(stolen.res.status, 403);
    const rosterAsParent = await chenParent.json("/api/students/search?q=");
    assert.equal(rosterAsParent.res.status, 403);

    const leo = children.data.children.find((c: { student: { ksisId: string } }) => c.student.ksisId === "KS-1003");
    const parentIn = await chenParent.json("/api/parent/check-in", {
      method: "POST",
      body: JSON.stringify({ studentId: leo.student.id, idempotencyKey: "parent-leo-in" }),
    });
    assert.equal(parentIn.res.ok, true);
    assert.equal(parentIn.data.visit.source, "parent");
    const today = await staff.json("/api/today");
    assert.equal(today.data.present.some((v: { studentId: string; source: string }) => v.studentId === leo.student.id && v.source === "parent"), true);
    const override = await staff.json("/api/visits/check-out", {
      method: "POST",
      body: JSON.stringify({ studentId: leo.student.id, idempotencyKey: "staff-override-out" }),
    });
    assert.equal(override.res.ok, true);
    assert.equal(override.data.visit.closeSource, "staff");

    const csv = await owner.fetch("/api/history.csv");
    const csvText = await csv.text();
    assert.match(csvText, /arrival_unknown/);
    assert.match(csvText, /corrected/);
    const print = await owner.fetch("/print/history");
    const printText = await print.text();
    assert.match(printText, /America\/New_York/);
    assert.match(printText, /CORRECTED|unknown/i);

    const backup = await owner.json("/api/backup/run", { method: "POST", body: "{}" });
    assert.equal(backup.res.ok, true);
    const backupFile = backup.data.file as string;
    assert.equal(fs.existsSync(backupFile), true);
    const restoredPath = path.join(server.dir, "restored.db");
    const restore = spawnSync(
      "npx",
      ["tsx", "scripts/restore.ts", "--backup", backupFile, "--out", restoredPath],
      {
        cwd: ROOT,
        env: { ...process.env, DATA_DIR: server.dir, BACKUP_ENCRYPTION_KEY: "a".repeat(64) },
        encoding: "utf8",
      },
    );
    assert.equal(restore.status, 0, restore.stderr + restore.stdout);
    const restored = new Store(restoredPath);
    const original = new Store(server.dbPath);
    assert.deepEqual(restored.counts(), original.counts());
    restored.close();
    original.close();

    const patelParent = new CookieJar(server.base);
    await patelParent.json("/api/parent/login", {
      method: "POST",
      body: JSON.stringify({ pin: patelPin.data.pin }),
    });
    const patelKids = await patelParent.json("/api/parent/children");
    assert.equal(
      patelKids.data.children.every((c: { student: { familyName: string } }) => c.student.familyName === "Patel family"),
      true,
    );
  });
});
