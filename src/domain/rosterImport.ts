import type { Student } from "./types.ts";

export interface ColumnMapping {
  ksisId?: string;
  firstName?: string;
  lastName?: string;
  fullName?: string;
  familyName?: string;
  familyKey?: string;
}

export interface ParsedCsv {
  headers: string[];
  rows: Record<string, string>[];
}

export type ImportRowStatus = "add" | "update" | "skip" | "duplicate" | "ambiguous";

export interface ImportPreviewRow {
  rowNumber: number;
  status: ImportRowStatus;
  reason: string;
  ksisId: string | null;
  firstName: string;
  lastName: string;
  familyName: string;
  matchedStudentId: string | null;
  raw: Record<string, string>;
}

export interface ImportPreview {
  mapping: ColumnMapping;
  headers: string[];
  rows: ImportPreviewRow[];
  addCount: number;
  updateCount: number;
  skipCount: number;
  duplicateCount: number;
  ambiguousCount: number;
}

export function parseCsv(text: string): ParsedCsv {
  const rows: string[][] = [];
  let current: string[] = [];
  let field = "";
  let inQuotes = false;
  const input = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      current.push(field.trim());
      field = "";
    } else if (ch === "\n") {
      current.push(field.trim());
      rows.push(current);
      current = [];
      field = "";
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (field.length > 0 || current.length > 0) {
    current.push(field.trim());
    rows.push(current);
  }
  const nonEmpty = rows.filter((row) => row.some((cell) => cell.length > 0));
  if (nonEmpty.length === 0) return { headers: [], rows: [] };
  const headers = (nonEmpty[0] ?? []).map((h) => h.trim());
  const data = nonEmpty.slice(1).map((cells) => {
    const record: Record<string, string> = {};
    headers.forEach((header, index) => {
      record[header] = cells[index] ?? "";
    });
    return record;
  });
  return { headers, rows: data };
}

const HEADER_ALIASES: Record<keyof ColumnMapping, string[]> = {
  ksisId: ["ksis id", "ksis_id", "ksisid", "student id", "student_id", "id", "sis id", "sis_id"],
  firstName: ["first name", "first_name", "firstname", "given name", "given_name"],
  lastName: ["last name", "last_name", "lastname", "surname", "family name student"],
  fullName: ["name", "student name", "student_name", "full name", "full_name"],
  familyName: ["family", "family name", "family_name", "household", "parent"],
  familyKey: ["family id", "family_id", "family key", "family_key", "household id"],
};

export function suggestMapping(headers: string[]): ColumnMapping {
  const mapping: ColumnMapping = {};
  const normalized = headers.map((header) => ({ header, key: header.trim().toLowerCase() }));
  (Object.keys(HEADER_ALIASES) as (keyof ColumnMapping)[]).forEach((field) => {
    const match = normalized.find((entry) => HEADER_ALIASES[field].includes(entry.key));
    if (match) mapping[field] = match.header;
  });
  return mapping;
}

function cell(row: Record<string, string>, header: string | undefined): string {
  if (!header) return "";
  return (row[header] ?? "").trim();
}

function splitName(fullName: string): { firstName: string; lastName: string } {
  const parts = fullName.trim().split(/\s+/);
  if (parts.length === 1) return { firstName: parts[0] ?? "", lastName: "" };
  return { firstName: parts.slice(0, -1).join(" "), lastName: parts[parts.length - 1] ?? "" };
}

function normalizeName(first: string, last: string): string {
  return `${first} ${last}`.trim().toLowerCase().replace(/\s+/g, " ");
}

export function previewImport(
  parsed: ParsedCsv,
  mapping: ColumnMapping,
  existing: Student[],
): ImportPreview {
  const seenIds = new Map<string, number>();
  const previewRows: ImportPreviewRow[] = [];
  const active = existing.filter((s) => !s.archived);
  const byKsis = new Map<string, Student>();
  for (const student of existing) {
    if (student.ksisId) byKsis.set(student.ksisId.toLowerCase(), student);
  }

  parsed.rows.forEach((raw, index) => {
    const rowNumber = index + 2;
    let firstName = cell(raw, mapping.firstName);
    let lastName = cell(raw, mapping.lastName);
    const fullName = cell(raw, mapping.fullName);
    if ((!firstName || !lastName) && fullName) {
      const split = splitName(fullName);
      firstName = firstName || split.firstName;
      lastName = lastName || split.lastName;
    }
    const ksisId = cell(raw, mapping.ksisId) || null;
    const familyName =
      cell(raw, mapping.familyName) ||
      cell(raw, mapping.familyKey) ||
      (lastName ? `${lastName} family` : "Unassigned family");

    const base = {
      rowNumber,
      ksisId,
      firstName,
      lastName,
      familyName,
      matchedStudentId: null as string | null,
      raw,
    };

    if (!firstName || !lastName) {
      previewRows.push({
        ...base,
        status: "skip",
        reason: "Missing student first or last name.",
      });
      return;
    }

    if (ksisId) {
      const prior = seenIds.get(ksisId.toLowerCase());
      if (prior !== undefined) {
        previewRows.push({
          ...base,
          status: "duplicate",
          reason: `Duplicate K-SIS ID ${ksisId} also appears on row ${prior}.`,
        });
        return;
      }
      seenIds.set(ksisId.toLowerCase(), rowNumber);
      const matched = byKsis.get(ksisId.toLowerCase());
      if (matched) {
        previewRows.push({
          ...base,
          status: "update",
          reason: matched.archived
            ? "Matches an archived student by K-SIS ID; import will restore and update the same stable ID."
            : "Matches existing student by K-SIS ID.",
          matchedStudentId: matched.id,
        });
        return;
      }
      previewRows.push({
        ...base,
        status: "add",
        reason: "New student with unused K-SIS ID.",
      });
      return;
    }

    const nameMatches = active.filter(
      (student) => normalizeName(student.firstName, student.lastName) === normalizeName(firstName, lastName),
    );
    if (nameMatches.length > 1) {
      previewRows.push({
        ...base,
        status: "ambiguous",
        reason: "No K-SIS ID and more than one active student has this name.",
      });
      return;
    }
    if (nameMatches.length === 1) {
      previewRows.push({
        ...base,
        status: "ambiguous",
        reason:
          "No K-SIS ID. A same-name student already exists; map a stable ID or add the student manually.",
        matchedStudentId: nameMatches[0]?.id ?? null,
      });
      return;
    }
    previewRows.push({
      ...base,
      status: "add",
      reason: "New student without a K-SIS ID; a stable internal ID will be assigned.",
    });
  });

  return {
    mapping,
    headers: parsed.headers,
    rows: previewRows,
    addCount: previewRows.filter((r) => r.status === "add").length,
    updateCount: previewRows.filter((r) => r.status === "update").length,
    skipCount: previewRows.filter((r) => r.status === "skip").length,
    duplicateCount: previewRows.filter((r) => r.status === "duplicate").length,
    ambiguousCount: previewRows.filter((r) => r.status === "ambiguous").length,
  };
}

export function displayName(student: Pick<Student, "firstName" | "lastName">): string {
  return `${student.firstName} ${student.lastName}`.trim();
}

export function needsDisambiguation(student: Student, roster: Student[]): boolean {
  const name = normalizeName(student.firstName, student.lastName);
  return (
    roster.filter(
      (other) =>
        !other.archived && normalizeName(other.firstName, other.lastName) === name,
    ).length > 1
  );
}
