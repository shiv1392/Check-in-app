/** Data shapes for Kumon Center Attendance. All timestamps are UTC ISO-8601. */

export const CENTER_TIME_ZONE = "America/New_York";

export type StaffRole = "staff" | "supervisor" | "owner";
export type Source = "parent" | "staff" | "manual";
export type ActorKind = "parent" | "staff" | "supervisor" | "owner";
export type VisitStatus = "open" | "closed" | "voided";

export interface Actor {
  kind: ActorKind;
  id: string;
  name: string;
}

export interface Student {
  id: string;
  ksisId: string | null;
  firstName: string;
  lastName: string;
  familyId: string;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Family {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface StaffUser {
  id: string;
  username: string;
  displayName: string;
  role: StaffRole;
  active: boolean;
}

export interface Visit {
  id: string;
  studentId: string;
  arrivedAt: string | null;
  arrivalUnknown: boolean;
  arrivalObservedAt: string;
  departedAt: string | null;
  departureUnknown: boolean;
  departureObservedAt: string | null;
  status: VisitStatus;
  source: Source;
  closeSource: Source | null;
  version: number;
  corrected: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface VisitEvent {
  id: string;
  visitId: string;
  studentId: string;
  action: VisitAction;
  actor: Actor;
  source: Source;
  reason: string | null;
  before: Visit | null;
  after: Visit | null;
  idempotencyKey: string | null;
  createdAt: string;
}

export type VisitAction =
  | "check_in"
  | "check_out"
  | "missed_desk"
  | "manual_check_in"
  | "manual_check_out"
  | "add_missed_visit"
  | "edit_visit"
  | "unknown_departure"
  | "void_visit";

export interface CommandSuccess {
  ok: true;
  alreadyApplied: boolean;
  visit: Visit;
  event: VisitEvent | null;
}

export type CommandErrorCode =
  | "STUDENT_ARCHIVED"
  | "PRIOR_DAY_UNRESOLVED"
  | "NOT_PRESENT"
  | "VERSION_CONFLICT"
  | "INVALID_TIME_ORDER"
  | "OVERLAPPING_VISIT"
  | "VISIT_NOT_FOUND"
  | "REASON_REQUIRED"
  | "FORBIDDEN"
  | "INVALID_COMMAND"
  | "OPEN_VISIT_EXISTS";

export interface CommandFailure {
  ok: false;
  code: CommandErrorCode;
  message: string;
  visit: Visit | null;
}

export type CommandResult = CommandSuccess | CommandFailure;

export interface IdempotencyRecord {
  key: string;
  result: CommandSuccess;
}

export interface AttendanceState {
  visits: Visit[];
  events: VisitEvent[];
  idempotency: Record<string, CommandSuccess>;
}

interface CommandBase {
  actor: Actor;
  now: string;
  idempotencyKey: string;
}

export interface CheckInCommand extends CommandBase {
  type: "check_in";
  studentId: string;
  studentArchived: boolean;
  source: Source;
  expectedVersion?: number;
  visitId?: string;
}

export interface CheckOutCommand extends CommandBase {
  type: "check_out";
  studentId: string;
  source: Source;
  expectedVersion?: number;
}

export interface MissedDeskCommand extends CommandBase {
  type: "missed_desk";
  studentId: string;
  studentArchived: boolean;
}

export interface ManualCheckInCommand extends CommandBase {
  type: "manual_check_in";
  studentId: string;
  studentArchived: boolean;
  arrivedAt: string;
  reason: string;
}

export interface ManualCheckOutCommand extends CommandBase {
  type: "manual_check_out";
  studentId: string;
  departedAt: string;
  reason: string;
}

export interface AddMissedVisitCommand extends CommandBase {
  type: "add_missed_visit";
  studentId: string;
  arrivedAt: string | null;
  arrivalUnknown: boolean;
  departedAt: string | null;
  departureUnknown: boolean;
  stillOpen: boolean;
  reason: string;
}

export interface EditVisitCommand extends CommandBase {
  type: "edit_visit";
  visitId: string;
  arrivedAt?: string | null;
  arrivalUnknown?: boolean;
  departedAt?: string | null;
  departureUnknown?: boolean;
  expectedVersion: number;
  reason: string;
}

export interface UnknownDepartureCommand extends CommandBase {
  type: "unknown_departure";
  visitId: string;
  expectedVersion: number;
  reason: string;
}

export interface VoidVisitCommand extends CommandBase {
  type: "void_visit";
  visitId: string;
  expectedVersion: number;
  reason: string;
}

export type AttendanceCommand =
  | CheckInCommand
  | CheckOutCommand
  | MissedDeskCommand
  | ManualCheckInCommand
  | ManualCheckOutCommand
  | AddMissedVisitCommand
  | EditVisitCommand
  | UnknownDepartureCommand
  | VoidVisitCommand;

export interface PresenceSnapshot {
  present: Visit[];
  priorDayUnresolved: Visit[];
}
