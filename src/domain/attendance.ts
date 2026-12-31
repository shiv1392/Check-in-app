/**
 * Pure attendance domain. Staff UI, parent UI, and a future QR kiosk all
 * call these functions. No I/O, no SQLite, no clocks except `command.now`.
 */
import { nyCalendarDate, parseIso } from "./time.ts";
import type {
  Actor,
  AddMissedVisitCommand,
  AttendanceCommand,
  AttendanceState,
  CheckInCommand,
  CheckOutCommand,
  CommandFailure,
  CommandResult,
  CommandSuccess,
  EditVisitCommand,
  ManualCheckInCommand,
  ManualCheckOutCommand,
  MissedDeskCommand,
  PresenceSnapshot,
  Source,
  UnknownDepartureCommand,
  Visit,
  VisitAction,
  VisitEvent,
  VoidVisitCommand,
} from "./types.ts";

export function emptyState(): AttendanceState {
  return { visits: [], events: [], idempotency: {} };
}

export function cloneVisit(visit: Visit): Visit {
  return { ...visit };
}

export function openVisitFor(state: AttendanceState, studentId: string): Visit | null {
  return state.visits.find((v) => v.studentId === studentId && v.status === "open") ?? null;
}

export function visitAnchorTime(visit: Visit): string {
  return visit.arrivedAt ?? visit.arrivalObservedAt;
}

export function isPriorDayUnresolved(visit: Visit, now: string): boolean {
  if (visit.status !== "open") return false;
  return nyCalendarDate(visitAnchorTime(visit)) < nyCalendarDate(now);
}

export function classifyPresence(visits: Visit[], now: string): PresenceSnapshot {
  const present: Visit[] = [];
  const priorDayUnresolved: Visit[] = [];
  for (const visit of visits) {
    if (visit.status !== "open") continue;
    if (isPriorDayUnresolved(visit, now)) priorDayUnresolved.push(visit);
    else present.push(visit);
  }
  return { present, priorDayUnresolved };
}

export function canCorrect(actor: Actor): boolean {
  return actor.kind === "owner" || actor.kind === "supervisor";
}

export function canRecordAttendance(actor: Actor): boolean {
  return (
    actor.kind === "staff" ||
    actor.kind === "supervisor" ||
    actor.kind === "owner" ||
    actor.kind === "parent"
  );
}

function fail(
  code: CommandFailure["code"],
  message: string,
  visit: Visit | null = null,
): CommandFailure {
  return { ok: false, code, message, visit };
}

function succeed(visit: Visit, event: VisitEvent | null, alreadyApplied: boolean): CommandSuccess {
  return { ok: true, alreadyApplied, visit, event };
}

function newId(): string {
  return crypto.randomUUID();
}

function requireReason(reason: string | undefined): CommandFailure | null {
  if (!reason || !reason.trim()) {
    return fail("REASON_REQUIRED", "A reason is required for this change.");
  }
  return null;
}

function effectiveStart(visit: Visit): number {
  return parseIso(visit.arrivedAt ?? visit.arrivalObservedAt);
}

function effectiveEnd(visit: Visit): number {
  if (visit.status === "open") return Number.POSITIVE_INFINITY;
  if (visit.departedAt) return parseIso(visit.departedAt);
  if (visit.departureObservedAt) return parseIso(visit.departureObservedAt);
  return parseIso(visit.updatedAt);
}

export function visitsOverlap(a: Visit, b: Visit): boolean {
  if (a.id === b.id) return false;
  if (a.status === "voided" || b.status === "voided") return false;
  if (a.studentId !== b.studentId) return false;
  return effectiveStart(a) < effectiveEnd(b) && effectiveStart(b) < effectiveEnd(a);
}

export function validateVisitTimes(visit: Visit): CommandFailure | null {
  if (visit.arrivedAt && visit.departedAt && parseIso(visit.arrivedAt) > parseIso(visit.departedAt)) {
    return fail("INVALID_TIME_ORDER", "Arrival must be at or before departure.", visit);
  }
  const start = visit.arrivedAt ?? (visit.arrivalUnknown ? visit.arrivalObservedAt : visit.arrivedAt);
  const end = visit.departedAt;
  if (start && end && parseIso(start) > parseIso(end)) {
    return fail("INVALID_TIME_ORDER", "Arrival must be at or before departure.", visit);
  }
  if (
    visit.status !== "open" &&
    visit.departureUnknown &&
    visit.arrivedAt &&
    visit.departureObservedAt &&
    parseIso(visit.arrivedAt) > parseIso(visit.departureObservedAt)
  ) {
    return fail("INVALID_TIME_ORDER", "Arrival must be at or before the observed departure.", visit);
  }
  return null;
}

function findOverlap(state: AttendanceState, candidate: Visit): Visit | null {
  return (
    state.visits.find((other) => other.id !== candidate.id && visitsOverlap(candidate, other)) ?? null
  );
}

function recordEvent(
  state: AttendanceState,
  visit: Visit,
  action: VisitAction,
  actor: Actor,
  source: Source,
  reason: string | null,
  before: Visit | null,
  now: string,
  idempotencyKey: string,
): VisitEvent {
  const event: VisitEvent = {
    id: newId(),
    visitId: visit.id,
    studentId: visit.studentId,
    action,
    actor,
    source,
    reason,
    before: before ? cloneVisit(before) : null,
    after: cloneVisit(visit),
    idempotencyKey,
    createdAt: now,
  };
  state.events.push(event);
  return event;
}

function remember(state: AttendanceState, key: string, result: CommandSuccess): CommandSuccess {
  state.idempotency[key] = result;
  return result;
}

function replay(state: AttendanceState, key: string): CommandSuccess | null {
  const prior = state.idempotency[key];
  if (!prior) return null;
  return { ...prior, alreadyApplied: true, event: prior.event };
}

function replaceVisit(state: AttendanceState, visit: Visit): void {
  const index = state.visits.findIndex((v) => v.id === visit.id);
  if (index >= 0) state.visits[index] = visit;
  else state.visits.push(visit);
}

function checkExpectedVersion(visit: Visit, expectedVersion: number | undefined): CommandFailure | null {
  if (expectedVersion === undefined) return null;
  if (visit.version !== expectedVersion) {
    return fail(
      "VERSION_CONFLICT",
      "This visit changed on another screen. Refresh and try again.",
      visit,
    );
  }
  return null;
}

function applyCheckIn(state: AttendanceState, command: CheckInCommand): CommandResult {
  if (!canRecordAttendance(command.actor)) {
    return fail("FORBIDDEN", "This account cannot record attendance.");
  }
  if (command.studentArchived) {
    return fail("STUDENT_ARCHIVED", "Archived students cannot be checked in.");
  }
  const open = openVisitFor(state, command.studentId);
  if (open) {
    if (isPriorDayUnresolved(open, command.now)) {
      return fail(
        "PRIOR_DAY_UNRESOLVED",
        "This student has an unresolved visit from a prior day. Resolve it before starting a new visit.",
        open,
      );
    }
    return remember(state, command.idempotencyKey, succeed(open, null, true));
  }
  const visit: Visit = {
    id: command.visitId ?? newId(),
    studentId: command.studentId,
    arrivedAt: command.now,
    arrivalUnknown: false,
    arrivalObservedAt: command.now,
    departedAt: null,
    departureUnknown: false,
    departureObservedAt: null,
    status: "open",
    source: command.source,
    closeSource: null,
    version: 1,
    corrected: false,
    createdAt: command.now,
    updatedAt: command.now,
  };
  const overlap = findOverlap(state, visit);
  if (overlap) {
    return fail("OVERLAPPING_VISIT", "This arrival overlaps another visit for the student.", overlap);
  }
  replaceVisit(state, visit);
  const event = recordEvent(
    state,
    visit,
    "check_in",
    command.actor,
    command.source,
    null,
    null,
    command.now,
    command.idempotencyKey,
  );
  return remember(state, command.idempotencyKey, succeed(visit, event, false));
}

function applyCheckOut(state: AttendanceState, command: CheckOutCommand): CommandResult {
  if (!canRecordAttendance(command.actor)) {
    return fail("FORBIDDEN", "This account cannot record attendance.");
  }
  const open = openVisitFor(state, command.studentId);
  if (!open) {
    const lastClosed = [...state.visits]
      .reverse()
      .find((v) => v.studentId === command.studentId && v.status === "closed");
    if (lastClosed) {
      return remember(state, command.idempotencyKey, succeed(lastClosed, null, true));
    }
    return fail("NOT_PRESENT", "This student does not have an open visit.");
  }
  const versionError = checkExpectedVersion(open, command.expectedVersion);
  if (versionError) return versionError;
  const before = cloneVisit(open);
  const visit: Visit = {
    ...open,
    departedAt: command.now,
    departureUnknown: false,
    departureObservedAt: command.now,
    status: "closed",
    closeSource: command.source,
    version: open.version + 1,
    updatedAt: command.now,
  };
  const timeError = validateVisitTimes(visit);
  if (timeError) return timeError;
  replaceVisit(state, visit);
  const event = recordEvent(
    state,
    visit,
    "check_out",
    command.actor,
    command.source,
    null,
    before,
    command.now,
    command.idempotencyKey,
  );
  return remember(state, command.idempotencyKey, succeed(visit, event, false));
}

function applyMissedDesk(state: AttendanceState, command: MissedDeskCommand): CommandResult {
  if (command.actor.kind === "parent") {
    return fail("FORBIDDEN", "Parents cannot record a missed desk entry.");
  }
  if (!canRecordAttendance(command.actor)) {
    return fail("FORBIDDEN", "This account cannot record attendance.");
  }
  if (command.studentArchived) {
    return fail("STUDENT_ARCHIVED", "Archived students cannot be marked present.");
  }
  const open = openVisitFor(state, command.studentId);
  if (open) {
    if (isPriorDayUnresolved(open, command.now)) {
      return fail(
        "PRIOR_DAY_UNRESOLVED",
        "This student has an unresolved visit from a prior day. Resolve it before starting a new visit.",
        open,
      );
    }
    return remember(state, command.idempotencyKey, succeed(open, null, true));
  }
  const visit: Visit = {
    id: newId(),
    studentId: command.studentId,
    arrivedAt: null,
    arrivalUnknown: true,
    arrivalObservedAt: command.now,
    departedAt: null,
    departureUnknown: false,
    departureObservedAt: null,
    status: "open",
    source: "staff",
    closeSource: null,
    version: 1,
    corrected: false,
    createdAt: command.now,
    updatedAt: command.now,
  };
  replaceVisit(state, visit);
  const event = recordEvent(
    state,
    visit,
    "missed_desk",
    command.actor,
    "staff",
    "Observed present; arrival time unknown",
    null,
    command.now,
    command.idempotencyKey,
  );
  return remember(state, command.idempotencyKey, succeed(visit, event, false));
}

function applyManualCheckIn(state: AttendanceState, command: ManualCheckInCommand): CommandResult {
  if (command.actor.kind === "parent") {
    return fail("FORBIDDEN", "Parents cannot enter manual attendance.");
  }
  const reasonError = requireReason(command.reason);
  if (reasonError) return reasonError;
  if (command.studentArchived) {
    return fail("STUDENT_ARCHIVED", "Archived students cannot be checked in.");
  }
  const open = openVisitFor(state, command.studentId);
  if (open) {
    if (isPriorDayUnresolved(open, command.now)) {
      return fail(
        "PRIOR_DAY_UNRESOLVED",
        "This student has an unresolved visit from a prior day. Resolve it before starting a new visit.",
        open,
      );
    }
    return remember(state, command.idempotencyKey, succeed(open, null, true));
  }
  const visit: Visit = {
    id: newId(),
    studentId: command.studentId,
    arrivedAt: command.arrivedAt,
    arrivalUnknown: false,
    arrivalObservedAt: command.now,
    departedAt: null,
    departureUnknown: false,
    departureObservedAt: null,
    status: "open",
    source: "manual",
    closeSource: null,
    version: 1,
    corrected: true,
    createdAt: command.now,
    updatedAt: command.now,
  };
  const timeError = validateVisitTimes(visit);
  if (timeError) return timeError;
  if (parseIso(command.arrivedAt) > parseIso(command.now)) {
    return fail("INVALID_TIME_ORDER", "Manual arrival cannot be in the future.", visit);
  }
  const overlap = findOverlap(state, visit);
  if (overlap) {
    return fail("OVERLAPPING_VISIT", "This arrival overlaps another visit for the student.", overlap);
  }
  replaceVisit(state, visit);
  const event = recordEvent(
    state,
    visit,
    "manual_check_in",
    command.actor,
    "manual",
    command.reason.trim(),
    null,
    command.now,
    command.idempotencyKey,
  );
  return remember(state, command.idempotencyKey, succeed(visit, event, false));
}

function applyManualCheckOut(state: AttendanceState, command: ManualCheckOutCommand): CommandResult {
  if (command.actor.kind === "parent") {
    return fail("FORBIDDEN", "Parents cannot enter manual attendance.");
  }
  const reasonError = requireReason(command.reason);
  if (reasonError) return reasonError;
  const open = openVisitFor(state, command.studentId);
  if (!open) {
    return fail("NOT_PRESENT", "This student does not have an open visit.");
  }
  const before = cloneVisit(open);
  const visit: Visit = {
    ...open,
    departedAt: command.departedAt,
    departureUnknown: false,
    departureObservedAt: command.now,
    status: "closed",
    closeSource: "manual",
    version: open.version + 1,
    corrected: true,
    updatedAt: command.now,
  };
  const timeError = validateVisitTimes(visit);
  if (timeError) return timeError;
  if (parseIso(command.departedAt) > parseIso(command.now)) {
    return fail("INVALID_TIME_ORDER", "Manual departure cannot be in the future.", visit);
  }
  const overlap = findOverlap(
    { ...state, visits: state.visits.map((v) => (v.id === visit.id ? visit : v)) },
    visit,
  );
  if (overlap) {
    return fail("OVERLAPPING_VISIT", "This departure overlaps another visit for the student.", overlap);
  }
  replaceVisit(state, visit);
  const event = recordEvent(
    state,
    visit,
    "manual_check_out",
    command.actor,
    "manual",
    command.reason.trim(),
    before,
    command.now,
    command.idempotencyKey,
  );
  return remember(state, command.idempotencyKey, succeed(visit, event, false));
}

function applyAddMissedVisit(state: AttendanceState, command: AddMissedVisitCommand): CommandResult {
  if (!canCorrect(command.actor)) {
    return fail("FORBIDDEN", "Only an owner or supervisor can add a missed visit.");
  }
  const reasonError = requireReason(command.reason);
  if (reasonError) return reasonError;
  if (command.stillOpen && openVisitFor(state, command.studentId)) {
    return fail("OPEN_VISIT_EXISTS", "This student already has an open visit.", openVisitFor(state, command.studentId));
  }
  const visit: Visit = {
    id: newId(),
    studentId: command.studentId,
    arrivedAt: command.arrivalUnknown ? null : command.arrivedAt,
    arrivalUnknown: command.arrivalUnknown,
    arrivalObservedAt: command.arrivedAt ?? command.now,
    departedAt: command.stillOpen || command.departureUnknown ? null : command.departedAt,
    departureUnknown: command.stillOpen ? false : command.departureUnknown,
    departureObservedAt: command.stillOpen ? null : (command.departedAt ?? command.now),
    status: command.stillOpen ? "open" : "closed",
    source: "manual",
    closeSource: command.stillOpen ? null : "manual",
    version: 1,
    corrected: true,
    createdAt: command.now,
    updatedAt: command.now,
  };
  if (!command.arrivalUnknown && !command.arrivedAt) {
    return fail("INVALID_COMMAND", "Provide an arrival time or mark the arrival unknown.");
  }
  if (!command.stillOpen && !command.departureUnknown && !command.departedAt) {
    return fail("INVALID_COMMAND", "Provide a departure time, mark it unknown, or leave the visit open.");
  }
  const timeError = validateVisitTimes(visit);
  if (timeError) return timeError;
  const overlap = findOverlap(state, visit);
  if (overlap) {
    return fail("OVERLAPPING_VISIT", "This visit overlaps another visit for the student.", overlap);
  }
  replaceVisit(state, visit);
  const event = recordEvent(
    state,
    visit,
    "add_missed_visit",
    command.actor,
    "manual",
    command.reason.trim(),
    null,
    command.now,
    command.idempotencyKey,
  );
  return remember(state, command.idempotencyKey, succeed(visit, event, false));
}

function applyEditVisit(state: AttendanceState, command: EditVisitCommand): CommandResult {
  if (!canCorrect(command.actor)) {
    return fail("FORBIDDEN", "Only an owner or supervisor can edit a visit.");
  }
  const reasonError = requireReason(command.reason);
  if (reasonError) return reasonError;
  const current = state.visits.find((v) => v.id === command.visitId);
  if (!current) return fail("VISIT_NOT_FOUND", "Visit not found.");
  if (current.status === "voided") {
    return fail("INVALID_COMMAND", "A voided visit cannot be edited.", current);
  }
  const versionError = checkExpectedVersion(current, command.expectedVersion);
  if (versionError) return versionError;
  const before = cloneVisit(current);
  const arrivalUnknown = command.arrivalUnknown ?? current.arrivalUnknown;
  const departureUnknown = command.departureUnknown ?? current.departureUnknown;
  const visit: Visit = {
    ...current,
    arrivalUnknown,
    arrivedAt: arrivalUnknown ? null : (command.arrivedAt === undefined ? current.arrivedAt : command.arrivedAt),
    departureUnknown,
    departedAt:
      current.status === "open"
        ? null
        : departureUnknown
          ? null
          : command.departedAt === undefined
            ? current.departedAt
            : command.departedAt,
    version: current.version + 1,
    corrected: true,
    updatedAt: command.now,
  };
  const timeError = validateVisitTimes(visit);
  if (timeError) return timeError;
  const overlap = findOverlap(
    { ...state, visits: state.visits.map((v) => (v.id === visit.id ? visit : v)) },
    visit,
  );
  if (overlap) {
    return fail("OVERLAPPING_VISIT", "This edit overlaps another visit for the student.", overlap);
  }
  replaceVisit(state, visit);
  const event = recordEvent(
    state,
    visit,
    "edit_visit",
    command.actor,
    "manual",
    command.reason.trim(),
    before,
    command.now,
    command.idempotencyKey,
  );
  return remember(state, command.idempotencyKey, succeed(visit, event, false));
}

function applyUnknownDeparture(state: AttendanceState, command: UnknownDepartureCommand): CommandResult {
  if (!canCorrect(command.actor) && command.actor.kind !== "staff") {
    return fail("FORBIDDEN", "This account cannot mark an unknown departure.");
  }
  const reasonError = requireReason(command.reason);
  if (reasonError) return reasonError;
  const current = state.visits.find((v) => v.id === command.visitId);
  if (!current) return fail("VISIT_NOT_FOUND", "Visit not found.");
  if (current.status !== "open") {
    return fail("INVALID_COMMAND", "Only an open visit can be closed with an unknown departure time.", current);
  }
  const versionError = checkExpectedVersion(current, command.expectedVersion);
  if (versionError) return versionError;
  const before = cloneVisit(current);
  const visit: Visit = {
    ...current,
    departedAt: null,
    departureUnknown: true,
    departureObservedAt: command.now,
    status: "closed",
    closeSource: command.actor.kind === "staff" ? "staff" : "manual",
    version: current.version + 1,
    corrected: true,
    updatedAt: command.now,
  };
  replaceVisit(state, visit);
  const event = recordEvent(
    state,
    visit,
    "unknown_departure",
    command.actor,
    visit.closeSource ?? "staff",
    command.reason.trim(),
    before,
    command.now,
    command.idempotencyKey,
  );
  return remember(state, command.idempotencyKey, succeed(visit, event, false));
}

function applyVoidVisit(state: AttendanceState, command: VoidVisitCommand): CommandResult {
  if (!canCorrect(command.actor)) {
    return fail("FORBIDDEN", "Only an owner or supervisor can void a visit.");
  }
  const reasonError = requireReason(command.reason);
  if (reasonError) return reasonError;
  const current = state.visits.find((v) => v.id === command.visitId);
  if (!current) return fail("VISIT_NOT_FOUND", "Visit not found.");
  if (current.status === "voided") {
    return remember(state, command.idempotencyKey, succeed(current, null, true));
  }
  const versionError = checkExpectedVersion(current, command.expectedVersion);
  if (versionError) return versionError;
  const before = cloneVisit(current);
  const visit: Visit = {
    ...current,
    status: "voided",
    version: current.version + 1,
    corrected: true,
    updatedAt: command.now,
  };
  replaceVisit(state, visit);
  const event = recordEvent(
    state,
    visit,
    "void_visit",
    command.actor,
    "manual",
    command.reason.trim(),
    before,
    command.now,
    command.idempotencyKey,
  );
  return remember(state, command.idempotencyKey, succeed(visit, event, false));
}

export function applyCommand(state: AttendanceState, command: AttendanceCommand): CommandResult {
  const replayed = replay(state, command.idempotencyKey);
  if (replayed) return replayed;

  switch (command.type) {
    case "check_in":
      return applyCheckIn(state, command);
    case "check_out":
      return applyCheckOut(state, command);
    case "missed_desk":
      return applyMissedDesk(state, command);
    case "manual_check_in":
      return applyManualCheckIn(state, command);
    case "manual_check_out":
      return applyManualCheckOut(state, command);
    case "add_missed_visit":
      return applyAddMissedVisit(state, command);
    case "edit_visit":
      return applyEditVisit(state, command);
    case "unknown_departure":
      return applyUnknownDeparture(state, command);
    case "void_visit":
      return applyVoidVisit(state, command);
    default:
      return fail("INVALID_COMMAND", "Unknown attendance command.");
  }
}

/** Apply a command to a copied state so callers can persist only on success. */
export function applyCommandCopy(
  state: AttendanceState,
  command: AttendanceCommand,
): { state: AttendanceState; result: CommandResult } {
  const next: AttendanceState = {
    visits: state.visits.map(cloneVisit),
    events: state.events.map((event) => ({
      ...event,
      actor: { ...event.actor },
      before: event.before ? cloneVisit(event.before) : null,
      after: event.after ? cloneVisit(event.after) : null,
    })),
    idempotency: { ...state.idempotency },
  };
  const result = applyCommand(next, command);
  return { state: next, result };
}
