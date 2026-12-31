import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyCommandCopy,
  classifyPresence,
  emptyState,
  isPriorDayUnresolved,
} from "../src/domain/attendance.ts";
import { formatNyDateTime, nyCalendarDate } from "../src/domain/time.ts";
import type { Actor, AttendanceState } from "../src/domain/types.ts";

const staff: Actor = { kind: "staff", id: "staff-1", name: "Front Desk" };
const parent: Actor = { kind: "parent", id: "fam-1", name: "Chen family" };
const owner: Actor = { kind: "owner", id: "owner-1", name: "Center Owner" };

function apply(state: AttendanceState, command: Parameters<typeof applyCommandCopy>[1]) {
  return applyCommandCopy(state, command);
}

describe("attendance domain", () => {
  it("records arrival, departure, and a same-day return as two visits", () => {
    let state = emptyState();
    const t1 = "2026-12-31T20:00:00.000Z";
    const t2 = "2026-12-31T21:00:00.000Z";
    const t3 = "2026-12-31T21:30:00.000Z";
    const t4 = "2026-12-31T22:15:00.000Z";
    let result = apply(state, {
      type: "check_in",
      studentId: "s1",
      studentArchived: false,
      source: "staff",
      actor: staff,
      now: t1,
      idempotencyKey: "a1",
    });
    assert.equal(result.result.ok, true);
    state = result.state;
    result = apply(state, {
      type: "check_out",
      studentId: "s1",
      source: "staff",
      actor: staff,
      now: t2,
      idempotencyKey: "a2",
    });
    state = result.state;
    result = apply(state, {
      type: "check_in",
      studentId: "s1",
      studentArchived: false,
      source: "staff",
      actor: staff,
      now: t3,
      idempotencyKey: "a3",
    });
    state = result.state;
    result = apply(state, {
      type: "check_out",
      studentId: "s1",
      source: "staff",
      actor: staff,
      now: t4,
      idempotencyKey: "a4",
    });
    state = result.state;
    const visits = state.visits.filter((v) => v.studentId === "s1");
    assert.equal(visits.length, 2);
    assert.equal(visits[0]?.arrivedAt, t1);
    assert.equal(visits[1]?.arrivedAt, t3);
    assert.match(formatNyDateTime(t1), /3:00:00 PM/);
    assert.equal(nyCalendarDate(t1), "2026-12-31");
  });

  it("opens one visit when two check-ins collide and replays the same idempotency key", () => {
    let state = emptyState();
    const now = "2026-12-31T20:05:00.000Z";
    const first = apply(state, {
      type: "check_in",
      studentId: "s1",
      studentArchived: false,
      source: "staff",
      actor: staff,
      now,
      idempotencyKey: "desk-a",
    });
    state = first.state;
    const second = apply(state, {
      type: "check_in",
      studentId: "s1",
      studentArchived: false,
      source: "parent",
      actor: parent,
      now,
      idempotencyKey: "parent-a",
    });
    assert.equal(second.result.ok, true);
    if (second.result.ok) {
      assert.equal(second.result.alreadyApplied, true);
      assert.equal(second.result.visit.id, first.result.ok ? first.result.visit.id : "");
    }
    state = second.state;
    const replay = apply(state, {
      type: "check_in",
      studentId: "s1",
      studentArchived: false,
      source: "staff",
      actor: staff,
      now,
      idempotencyKey: "desk-a",
    });
    assert.equal(replay.result.ok, true);
    if (replay.result.ok) assert.equal(replay.result.alreadyApplied, true);
    assert.equal(replay.state.visits.filter((v) => v.status === "open").length, 1);
  });

  it("keeps prior-day open visits unresolved across midnight and blocks a new visit", () => {
    let state = emptyState();
    const arrived = "2026-12-30T22:00:00.000Z";
    const nextMorning = "2026-12-31T14:00:00.000Z";
    const opened = apply(state, {
      type: "check_in",
      studentId: "s1",
      studentArchived: false,
      source: "staff",
      actor: staff,
      now: arrived,
      idempotencyKey: "y1",
    });
    state = opened.state;
    const visit = state.visits[0]!;
    assert.equal(isPriorDayUnresolved(visit, nextMorning), true);
    const classified = classifyPresence(state.visits, nextMorning);
    assert.equal(classified.present.length, 0);
    assert.equal(classified.priorDayUnresolved.length, 1);
    const blocked = apply(state, {
      type: "check_in",
      studentId: "s1",
      studentArchived: false,
      source: "staff",
      actor: staff,
      now: nextMorning,
      idempotencyKey: "y2",
    });
    assert.equal(blocked.result.ok, false);
    if (!blocked.result.ok) assert.equal(blocked.result.code, "PRIOR_DAY_UNRESOLVED");
    assert.equal(blocked.state.visits[0]?.status, "open");
  });

  it("labels missed desk arrival unknown and records correction actor and reason", () => {
    let state = emptyState();
    const now = "2026-12-31T20:10:00.000Z";
    const missed = apply(state, {
      type: "missed_desk",
      studentId: "s1",
      studentArchived: false,
      actor: staff,
      now,
      idempotencyKey: "m1",
    });
    state = missed.state;
    assert.equal(state.visits[0]?.arrivalUnknown, true);
    assert.equal(state.visits[0]?.arrivedAt, null);
    const edited = apply(state, {
      type: "edit_visit",
      visitId: state.visits[0]!.id,
      arrivedAt: "2026-12-31T19:50:00.000Z",
      arrivalUnknown: false,
      expectedVersion: 1,
      reason: "Parent confirmed arrival at 2:50pm",
      actor: owner,
      now: "2026-12-31T21:00:00.000Z",
      idempotencyKey: "m2",
    });
    assert.equal(edited.result.ok, true);
    const event = edited.state.events.find((e) => e.action === "edit_visit");
    assert.equal(event?.actor.kind, "owner");
    assert.equal(event?.reason, "Parent confirmed arrival at 2:50pm");
    assert.equal(edited.state.visits[0]?.corrected, true);
  });

  it("rejects overlapping visits and inverted times", () => {
    let state = emptyState();
    const added = apply(state, {
      type: "add_missed_visit",
      studentId: "s1",
      arrivedAt: "2026-12-31T18:00:00.000Z",
      arrivalUnknown: false,
      departedAt: "2026-12-31T19:00:00.000Z",
      departureUnknown: false,
      stillOpen: false,
      reason: "Forgot to record morning visit",
      actor: owner,
      now: "2026-12-31T22:00:00.000Z",
      idempotencyKey: "c1",
    });
    state = added.state;
    const overlap = apply(state, {
      type: "add_missed_visit",
      studentId: "s1",
      arrivedAt: "2026-12-31T18:30:00.000Z",
      arrivalUnknown: false,
      departedAt: "2026-12-31T19:30:00.000Z",
      departureUnknown: false,
      stillOpen: false,
      reason: "Duplicate mistaken window",
      actor: owner,
      now: "2026-12-31T22:00:00.000Z",
      idempotencyKey: "c2",
    });
    assert.equal(overlap.result.ok, false);
    if (!overlap.result.ok) assert.equal(overlap.result.code, "OVERLAPPING_VISIT");
    const inverted = apply(state, {
      type: "add_missed_visit",
      studentId: "s1",
      arrivedAt: "2026-12-31T21:00:00.000Z",
      arrivalUnknown: false,
      departedAt: "2026-12-31T20:00:00.000Z",
      departureUnknown: false,
      stillOpen: false,
      reason: "Bad times",
      actor: owner,
      now: "2026-12-31T22:00:00.000Z",
      idempotencyKey: "c3",
    });
    assert.equal(inverted.result.ok, false);
    if (!inverted.result.ok) assert.equal(inverted.result.code, "INVALID_TIME_ORDER");
  });

  it("lets staff override a parent check-in", () => {
    let state = emptyState();
    const now = "2026-12-31T20:00:00.000Z";
    state = apply(state, {
      type: "check_in",
      studentId: "s1",
      studentArchived: false,
      source: "parent",
      actor: parent,
      now,
      idempotencyKey: "p1",
    }).state;
    const out = apply(state, {
      type: "check_out",
      studentId: "s1",
      source: "staff",
      actor: staff,
      now: "2026-12-31T21:00:00.000Z",
      idempotencyKey: "p2",
    });
    assert.equal(out.result.ok, true);
    assert.equal(out.state.visits[0]?.status, "closed");
    assert.equal(out.state.visits[0]?.source, "parent");
    assert.equal(out.state.visits[0]?.closeSource, "staff");
  });
});
