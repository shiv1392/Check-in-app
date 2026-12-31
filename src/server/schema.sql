PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS staff_users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('staff', 'supervisor', 'owner')),
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS families (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  pin_hash TEXT,
  link_token_hash TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS students (
  id TEXT PRIMARY KEY,
  ksis_id TEXT UNIQUE,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  family_id TEXT NOT NULL REFERENCES families(id),
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS visits (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id),
  arrived_at TEXT,
  arrival_unknown INTEGER NOT NULL,
  arrival_observed_at TEXT NOT NULL,
  departed_at TEXT,
  departure_unknown INTEGER NOT NULL,
  departure_observed_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('open', 'closed', 'voided')),
  source TEXT NOT NULL CHECK (source IN ('parent', 'staff', 'manual')),
  close_source TEXT CHECK (close_source IN ('parent', 'staff', 'manual')),
  version INTEGER NOT NULL,
  corrected INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS one_open_visit_per_student
  ON visits(student_id) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS visit_events (
  id TEXT PRIMARY KEY,
  visit_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  action TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  source TEXT NOT NULL,
  reason TEXT,
  before_json TEXT,
  after_json TEXT,
  idempotency_key TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('staff', 'parent')),
  subject_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS backup_status (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_success_at TEXT,
  last_success_path TEXT,
  last_failure_at TEXT,
  last_error TEXT,
  last_attempt_at TEXT
);

INSERT OR IGNORE INTO backup_status (id) VALUES (1);

CREATE INDEX IF NOT EXISTS visits_student_idx ON visits(student_id);
CREATE INDEX IF NOT EXISTS visit_events_visit_idx ON visit_events(visit_id);
CREATE INDEX IF NOT EXISTS visit_events_created_idx ON visit_events(created_at);
CREATE INDEX IF NOT EXISTS students_family_idx ON students(family_id);
CREATE INDEX IF NOT EXISTS students_name_idx ON students(last_name, first_name);
