import { CENTER_TIME_ZONE } from "./types.ts";

export function utcNow(date = new Date()): string {
  return date.toISOString();
}

export function nyCalendarDate(isoUtc: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: CENTER_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(isoUtc));
}

export function formatNyDateTime(isoUtc: string | null): string {
  if (!isoUtc) return "";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: CENTER_TIME_ZONE,
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  }).format(new Date(isoUtc));
}

export function formatNyTime(isoUtc: string | null): string {
  if (!isoUtc) return "";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: CENTER_TIME_ZONE,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(new Date(isoUtc));
}

export function formatNyDate(isoUtc: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: CENTER_TIME_ZONE,
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(new Date(isoUtc));
}

export function parseIso(value: string): number {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new Error(`Invalid timestamp: ${value}`);
  }
  return ms;
}

export function isValidIso(value: string | null | undefined): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

/** Inclusive start of an America/New_York calendar day, as UTC ISO. */
export function nyDayStartUtc(yyyyMmDd: string): string {
  return zonedLocalToUtc(yyyyMmDd, "00:00:00");
}

/** Exclusive end of an America/New_York calendar day, as UTC ISO. */
export function nyDayEndUtc(yyyyMmDd: string): string {
  const [y, m, d] = yyyyMmDd.split("-").map(Number);
  const next = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + 1));
  const nextDay = next.toISOString().slice(0, 10);
  return zonedLocalToUtc(nextDay, "00:00:00");
}

function zonedLocalToUtc(yyyyMmDd: string, hms: string): string {
  const guess = new Date(`${yyyyMmDd}T${hms}Z`);
  const asNy = new Date(
    guess.toLocaleString("en-US", { timeZone: CENTER_TIME_ZONE }),
  );
  const offset = asNy.getTime() - guess.getTime();
  return new Date(guess.getTime() - offset).toISOString();
}

export function durationLabel(fromIso: string, toIso: string): string {
  const ms = Math.max(0, parseIso(toIso) - parseIso(fromIso));
  const totalMinutes = Math.floor(ms / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours <= 0) return `${minutes}m`;
  return `${hours}h ${minutes}m`;
}
