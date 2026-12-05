/** Tests how the runner keeps a skills answer inside the largest frame the controller accepts. */
import { describe, expect, it } from "vitest";
import {
  MAX_CHANGED_FILES,
  MAX_FRAME_BYTES,
  type ChangedFile,
  type RepositorySkillsInspection,
  type WorkspaceChangesReport,
  type WorkspaceFileDiffReport,
} from "@hercule/protocol";
import {
  DIFF_FRAME_BUDGET,
  fitRepositorySkillsInspection,
  fitWorkspaceChangesReport,
  fitWorkspaceFileDiffReport,
  measureFrameBytes,
} from "./frame-size";

const inspectionWith = (
  outcome: RepositorySkillsInspection["outcome"],
): RepositorySkillsInspection => ({
  _tag: "repositorySkillsInspection",
  requestId: "request-1",
  outcome,
});

describe("fitRepositorySkillsInspection", () => {
  it("returns an answer that fits as it is", () => {
    const inspection = inspectionWith({
      status: "listed",
      skills: [],
      skipped: [],
      truncated: false,
    });

    expect(fitRepositorySkillsInspection(inspection)).toBe(inspection);
  });

  it("answers failed, with the size, when the list does not fit in a frame", () => {
    const skills = Array.from({ length: 256 }, () => ({
      checkoutName: "app",
      name: "release",
      // The schema allows 1024 characters, and a lone surrogate takes six bytes in JSON.
      description: "\ud800".repeat(1024),
      path: "x".repeat(2000),
    }));
    // The frame is built without the schema on purpose: the check must hold whatever the list holds.
    const inspection = inspectionWith({ status: "listed", skills, skipped: [], truncated: false });
    expect(measureFrameBytes(inspection)).toBeGreaterThan(MAX_FRAME_BYTES);

    const fitted = fitRepositorySkillsInspection(inspection);

    expect(fitted.requestId).toBe("request-1");
    expect(fitted.outcome.status).toBe("failed");
    expect(fitted.outcome).toHaveProperty("message", expect.stringMatching(/too large to send/));
    expect(measureFrameBytes(fitted)).toBeLessThan(MAX_FRAME_BYTES);
  });
});

// A lone surrogate is one character that JSON writes as six bytes: the worst case per character.
const worstPath = (index: number): string => `${String(index)}${"\ud800".repeat(4090)}`;

const changedFile = (index: number): ChangedFile => ({
  path: worstPath(index),
  previousPath: worstPath(index + 1000),
  change: "renamed",
  additions: 2,
  deletions: 1,
  binary: false,
  // The longest revision the protocol allows.
  revision: "r".repeat(200),
});

const changesReport = (files: ReadonlyArray<ChangedFile>): WorkspaceChangesReport => ({
  _tag: "workspaceChangesReport",
  requestId: "request-1",
  result: {
    _tag: "read",
    changes: {
      checkoutId: "checkout-1",
      scope: { kind: "branch" },
      base: "a".repeat(40),
      head: "b".repeat(40),
      files: [...files],
      additions: files.length * 2,
      deletions: files.length,
      truncated: false,
      commits: Array.from({ length: 100 }, () => ({
        sha: "c".repeat(40),
        subject: "\ud800".repeat(512),
        authoredAt: "2026-12-03T10:00:00.000Z",
      })),
    },
  },
});

describe("fitWorkspaceChangesReport", () => {
  it("returns an answer that fits as it is", () => {
    const report = changesReport([changedFile(1)]);
    expect(fitWorkspaceChangesReport(report)).toBe(report);
  });

  it("drops files from the end until the worst-case answer fits, and recounts the lines", () => {
    const report = changesReport(
      Array.from({ length: MAX_CHANGED_FILES }, (_, index) => changedFile(index)),
    );
    expect(measureFrameBytes(report)).toBeGreaterThan(MAX_FRAME_BYTES);

    const fitted = fitWorkspaceChangesReport(report);

    expect(measureFrameBytes(fitted)).toBeLessThanOrEqual(DIFF_FRAME_BUDGET);
    if (fitted.result._tag !== "read") throw new Error("expected the files that fit");
    const kept = fitted.result.changes.files;
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(MAX_CHANGED_FILES);
    expect(kept.map((file) => file.path)).toEqual(
      report.result._tag === "read"
        ? report.result.changes.files.slice(0, kept.length).map((file) => file.path)
        : [],
    );
    expect(fitted.result.changes).toMatchObject({
      truncated: true,
      additions: kept.length * 2,
      deletions: kept.length,
    });
  });

  it("sends a full list of files with long paths and revisions without dropping any", () => {
    // A path of 200 characters, and a revision of two 64-character sha256 ids
    // and two modes, as a sha256 repository gives.
    const files = Array.from({ length: MAX_CHANGED_FILES }, (_, index): ChangedFile => ({
      path: `${String(index).padStart(4, "0")}/${"p".repeat(195)}`,
      previousPath: null,
      change: "modified",
      additions: 120,
      deletions: 80,
      binary: false,
      revision: `100644:${"a".repeat(64)}:100755:${"b".repeat(64)}`,
    }));
    const report = changesReport(files);

    expect(fitWorkspaceChangesReport(report)).toBe(report);
  });
});

describe("fitWorkspaceFileDiffReport", () => {
  const fileReport = (patch: string): WorkspaceFileDiffReport => ({
    _tag: "workspaceFileDiffReport",
    requestId: "request-1",
    result: { _tag: "read", file: { ...changedFile(1), patch } },
  });

  it("returns an answer that fits as it is", () => {
    const report = fileReport("@@ -1 +1 @@\n-a\n+b\n");
    expect(fitWorkspaceFileDiffReport(report)).toBe(report);
  });

  it("leaves out a patch whose JSON passes the budget, even under 1 MiB of characters", () => {
    const fitted = fitWorkspaceFileDiffReport(fileReport("\ud800".repeat(1024 * 1024)));
    expect(fitted.result).toMatchObject({
      _tag: "read",
      file: { patch: null, patchOmitted: "tooLarge" },
    });
    expect(measureFrameBytes(fitted)).toBeLessThanOrEqual(DIFF_FRAME_BUDGET);
  });
});
