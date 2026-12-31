import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseCsv, previewImport, suggestMapping } from "../src/domain/rosterImport.ts";
import type { Student } from "../src/domain/types.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("K-SIS CSV import preview", () => {
  it("maps headers, flags duplicates, skipped rows, and matches updates by stable ID", () => {
    const csv = fs.readFileSync(path.join(ROOT, "fixtures/ksis-sample.csv"), "utf8");
    const parsed = parseCsv(csv);
    const mapping = suggestMapping(parsed.headers);
    assert.equal(mapping.ksisId, "Student ID");
    const existing: Student[] = [
      {
        id: "stable-ava",
        ksisId: "KS-1001",
        firstName: "Ava",
        lastName: "Chen",
        familyId: "fam",
        archived: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const preview = previewImport(parsed, mapping, existing);
    assert.equal(preview.rows.find((r) => r.ksisId === "KS-1001" && r.rowNumber === 2)?.status, "update");
    assert.equal(preview.rows.find((r) => r.ksisId === "KS-1001" && r.rowNumber === 2)?.matchedStudentId, "stable-ava");
    assert.equal(preview.duplicateCount >= 1, true);
    assert.equal(preview.skipCount >= 1, true);
    assert.equal(preview.addCount >= 1, true);
  });
});
