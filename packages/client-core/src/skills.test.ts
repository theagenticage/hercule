import { describe, expect, it } from "vitest";
import type { Skill, SkillDetail, SkillImportInput, SkillRevision } from "@hercule/contract";
import type { SenderReading } from "./threads/sender";
import { createClient, type HerculeClient } from "./client";
import { ApiError, ConnectionError } from "./errors";
import {
  buildSkillImportQuery,
  countSkillImportOutcomes,
  countSkillPatchLines,
  describeFolderWithoutSkills,
  describeLockedSkillSource,
  describeSkillFileChange,
  describeSkillImportSummary,
  describeSkillProposal,
  describeSkillProposedBadge,
  describeSkillProposer,
  describeSkillRevisionApplied,
  describeSkillRevisionOrigin,
  describeSkillSource,
  describeSkillSourceInFull,
  describeSkillThirdPartyContent,
  describeSkillTooLarge,
  describeSkillUpdateBadge,
  describeUpdateAll,
  describeUploadFolderProblem,
  findCurrentSkillRevision,
  findSkillMdSize,
  formatSkillSize,
  importSkillArchive,
  isExecutableSkillFile,
  isSkillImportRefusal,
  listSkillApprovalEffectLines,
  listSkillApprovalWarnings,
  listSkillUpdates,
  listSkillUpdateWarnings,
  mayUpdateChangeApprovals,
  readSkillPatchLines,
  splitAllowedTools,
  stripFrontmatter,
} from "./skills";

const GITHUB = {
  kind: "github",
  repo: "mattpocock/skills",
  path: "skills/grilling",
  branch: null,
} as const;

const SESSION = "session:0199a3c2-7b41-7e2a-9c3d-5f1e2a2a8b4c60";
const SESSION_LABEL = "session 2a8b4c60";

/** How the app reads the agent of `SESSION`, as `describeSender` returns it, with `name`. */
const senderNamed = (name: string): SenderReading => ({
  label: name,
  name,
  face: { kind: "assistant", seed: "a1" },
  link: { kind: "assistant", assistantId: "a1" },
});

const SKILL: Skill = {
  name: "teach",
  source: { kind: "upload" },
  currentRevisionHash: "b".repeat(64),
  currentApprovalEffects: null,
  currentFileCount: 2,
  currentSizeBytes: 6656,
  availableRevisionHash: null,
  availableApprovalEffects: null,
  proposedCount: 0,
  proposedBy: null,
  lastCheckedAt: null,
  checkError: null,
  createdAt: "2026-10-18T10:00:00Z",
  createdBy: "user",
  updatedAt: "2026-10-18T14:02:00Z",
  updatedBy: "user",
};

const revision = (hash: string, description: string): SkillRevision => ({
  revisionHash: hash,
  origin: "import",
  fileCount: 2,
  sizeBytes: 6656,
  description,
  approvalEffects: { allowedTools: null, hooks: null },
  createdAt: "2026-10-18T10:00:00Z",
  createdBy: "user",
  appliedAt: "2026-10-18T10:00:00Z",
  appliedBy: "user",
  includesThirdPartyContent: false,
});

describe("skill approval effects and tool splitting", () => {
  it("formats approval effect lines, approval warnings, and allowed-tools tokens", () => {
    expect(listSkillApprovalEffectLines(null, "current")).toEqual([]);
    expect(
      listSkillApprovalEffectLines({ allowedTools: null, hooks: null }, "afterUpdate"),
    ).toEqual([]);

    const effects = { allowedTools: "Bash(git tag:*) Read", hooks: "{}" };
    expect(listSkillApprovalEffectLines(effects, "current")).toEqual([
      { text: "Lets tools run without asking:", tools: ["Bash(git tag:*)", "Read"] },
      { text: "Has hooks, which run without asking", tools: [] },
    ]);
    expect(listSkillApprovalEffectLines(effects, "afterUpdate")).toEqual([
      {
        text: "After the update, lets tools run without asking:",
        tools: ["Bash(git tag:*)", "Read"],
      },
      { text: "After the update, has hooks, which run without asking", tools: [] },
    ]);
    expect(listSkillApprovalEffectLines(effects, "afterApply")).toEqual([
      {
        text: "After you apply it, lets tools run without asking:",
        tools: ["Bash(git tag:*)", "Read"],
      },
      { text: "After you apply it, has hooks, which run without asking", tools: [] },
    ]);

    expect(listSkillApprovalWarnings("grilling", null)).toEqual([]);
    expect(listSkillApprovalWarnings("grilling", { allowedTools: null, hooks: null })).toEqual([]);
    expect(
      listSkillApprovalWarnings("grilling", { allowedTools: "Bash(git:*) Read", hooks: "{}" }),
    ).toEqual([
      "`grilling` lets tools run without asking: `Bash(git:*) Read`",
      "`grilling` has hooks, which run without asking",
    ]);
    expect(listSkillApprovalWarnings("grilling", { allowedTools: null, hooks: "{}" })).toEqual([
      "`grilling` has hooks, which run without asking",
    ]);

    expect(splitAllowedTools("Bash(git tag:*) Read  Bash(npx:*)")).toEqual([
      "Bash(git tag:*)",
      "Read",
      "Bash(npx:*)",
    ]);
    expect(splitAllowedTools("  ")).toEqual([]);
  });
});

describe("skill sources, size, and frontmatter", () => {
  it("formats skill size, sources, locked sources, and strips frontmatter", () => {
    expect(formatSkillSize(2, 6656)).toBe("2 files · 6.5 KiB");
    expect(formatSkillSize(1, 812)).toBe("1 file · 812 B");
    expect(formatSkillSize(0, 0)).toBe("0 files · 0 B");

    expect(describeSkillSource(GITHUB)).toBe("GitHub: mattpocock/skills");
    expect(describeSkillSource({ kind: "upload" })).toBe("Uploaded");

    expect(describeSkillSourceInFull(GITHUB)).toBe("mattpocock/skills · skills/grilling");
    expect(describeSkillSourceInFull({ ...GITHUB, branch: "next" })).toBe(
      "mattpocock/skills · skills/grilling · branch next",
    );
    expect(describeSkillSourceInFull({ kind: "upload" })).toBe("Uploaded");

    expect(describeLockedSkillSource({ repo: "mattpocock/skills", path: "skills/grilling" })).toBe(
      "GitHub: mattpocock/skills",
    );
    expect(describeLockedSkillSource(null)).toBe("Uploaded");

    expect(stripFrontmatter("---\nname: teach\ndescription: x\n---\n# Teach\n\nBody")).toBe(
      "# Teach\n\nBody",
    );
    expect(stripFrontmatter("---\r\nname: teach\r\n---\r\n# Teach")).toBe("# Teach");
    expect(stripFrontmatter("\uFEFF---\nname: teach\n---\n# Teach")).toBe("# Teach");
    expect(stripFrontmatter("# Teach\n---\nname: x\n---")).toBe("# Teach\n---\nname: x\n---");
    expect(stripFrontmatter("---\nname: teach\n# Teach")).toBe("---\nname: teach\n# Teach");
  });
});

describe("skill revision and proposal descriptions", () => {
  const now = new Date("2026-10-18T16:00:00Z");

  it("describes revision origin, applied metadata, proposals, badges, and third-party notices", () => {
    expect(describeSkillRevisionOrigin("import")).toBe("Imported");
    expect(describeSkillRevisionOrigin("github")).toBe("Updated from GitHub");
    expect(describeSkillRevisionOrigin("session")).toBe("Proposed by a session");

    expect(
      describeSkillRevisionApplied(
        { appliedAt: "2026-10-18T14:02:00Z", appliedBy: "user" },
        undefined,
        now,
        "UTC",
      ),
    ).toBe("applied by you, 14:02");
    expect(
      describeSkillRevisionApplied(
        { appliedAt: "2026-09-28T10:15:00Z", appliedBy: "user" },
        undefined,
        now,
        "UTC",
      ),
    ).toBe("applied by you, 28 Sep 10:15");
    expect(
      describeSkillRevisionApplied(
        { appliedAt: "2026-10-18T14:02:00Z", appliedBy: SESSION },
        senderNamed("Ada"),
        now,
        "UTC",
      ),
    ).toBe("applied by Ada, session 2a8b4c60, 14:02");
    expect(
      describeSkillRevisionApplied(
        { appliedAt: "2026-10-18T14:02:00Z", appliedBy: SESSION },
        undefined,
        now,
        "UTC",
      ),
    ).toBe("applied by session 2a8b4c60, 14:02");
    expect(
      describeSkillRevisionApplied(
        { appliedAt: "2026-10-18T14:02:00Z", appliedBy: SESSION },
        senderNamed(SESSION_LABEL),
        now,
        "UTC",
      ),
    ).toBe("applied by session 2a8b4c60, 14:02");
    expect(
      describeSkillRevisionApplied({ appliedAt: null, appliedBy: "user" }, undefined, now, "UTC"),
    ).toBe("applied by you");
    expect(
      describeSkillRevisionApplied({ appliedAt: null, appliedBy: null }, undefined, now, "UTC"),
    ).toBe("applied");

    expect(describeSkillProposedBadge({ proposedCount: 0 })).toBeNull();
    expect(describeSkillProposedBadge({ proposedCount: 1 })).toBe("Proposed");
    expect(describeSkillProposedBadge({ proposedCount: 2 })).toBe("Proposed 2");

    const proposed = { createdBy: SESSION, createdAt: "2026-10-18T14:02:00Z" };
    expect(describeSkillProposer(SESSION, senderNamed("Ada"))).toBe(
      "Proposed by Ada, session 2a8b4c60",
    );
    expect(describeSkillProposal(proposed, senderNamed("Ada"), now, "UTC")).toBe(
      "Proposed by Ada, session 2a8b4c60, 14:02",
    );
    expect(describeSkillProposal(proposed, undefined, now, "UTC")).toBe(
      "Proposed by session 2a8b4c60, 14:02",
    );
    expect(describeSkillProposer(SESSION, senderNamed(SESSION_LABEL))).toBe(
      "Proposed by session 2a8b4c60",
    );

    expect(describeSkillThirdPartyContent(SESSION, senderNamed("Milo"))).toBe(
      "Milo's session had read third-party messages when it proposed this revision, so the changes may carry their words. Read them before you apply.",
    );
    expect(describeSkillThirdPartyContent(SESSION, undefined)).toMatch(/^The session had read/);
    expect(describeSkillThirdPartyContent(SESSION, senderNamed(SESSION_LABEL))).toMatch(
      /^The session had read/,
    );
  });
});

describe("skill upload validation and import helpers", () => {
  const folder = (skillNames: ReadonlyArray<string>) => ({ displayPath: "~/skills", skillNames });

  it("validates upload folders, size limits, import queries, and outcome summaries", () => {
    expect(describeSkillTooLarge("teach")).toBe(
      "`teach` is over 10 MiB, the most a skill can hold.",
    );
    expect(describeUploadFolderProblem("teach", folder(["teach"]))).toBeNull();
    expect(describeUploadFolderProblem("teach", folder(["teaching"]))).toBe(
      "The folder holds `teaching`, not `teach`.",
    );
    expect(describeUploadFolderProblem("teach", folder(["grilling", "teach", "triage"]))).toBe(
      "The folder holds 3 skills, not `teach`.",
    );
    expect(describeUploadFolderProblem("teach", folder([]))).toBe(
      describeFolderWithoutSkills("~/skills"),
    );
    expect(describeFolderWithoutSkills("~/skills")).toBe(
      "No skills in `~/skills`. A skill is a folder that holds a `SKILL.md`.",
    );

    expect(describeSkillImportSummary({ imported: 21, unchanged: 2, refused: 1, skipped: 0 })).toBe(
      "Imported 21, 2 unchanged, 1 refused",
    );
    expect(describeSkillImportSummary({ imported: 19, unchanged: 2, refused: 1, skipped: 2 })).toBe(
      "Imported 19, 2 unchanged, 1 refused, 2 skipped",
    );

    const source = { repo: "mattpocock/skills", path: "skills/grilling" };
    expect(buildSkillImportQuery({ name: "grilling", source }, true)).toEqual({
      name: "grilling",
      replace: true,
      sourceRepo: "mattpocock/skills",
      sourcePath: "skills/grilling",
    });
    expect(buildSkillImportQuery({ name: "grilling", source: null }, false)).toEqual({
      name: "grilling",
    });

    expect(
      countSkillImportOutcomes([
        { kind: "imported" },
        { kind: "imported" },
        { kind: "unchanged" },
        { kind: "refused", reason: "no" },
        { kind: "skipped" },
        { kind: "conflict" },
      ]),
    ).toEqual({ imported: 2, unchanged: 1, refused: 1, skipped: 2 });
  });

  it("imports skill archives, maps conflicts and refusals, and rethrows connection or credential errors", async () => {
    const fakeClient = (settle: () => Promise<unknown>) => {
      const requests: Array<unknown> = [];
      const client = {
        skill: {
          import: (request: unknown) => {
            requests.push(request);
            return settle();
          },
        },
      } as unknown as HerculeClient;
      return { client, requests };
    };
    const query: SkillImportInput = { name: "teach", replace: true };
    const archive = new Uint8Array([1, 2, 3]);
    const importAnswered = (result: "created" | "revised" | "unchanged") =>
      importSkillArchive(
        fakeClient(() => Promise.resolve({ result, skill: SKILL })).client,
        query,
        archive,
      );
    const importFailing = (error: Error) =>
      importSkillArchive(fakeClient(() => Promise.reject(error)).client, query, archive);

    const { client, requests } = fakeClient(() =>
      Promise.resolve({ result: "revised", skill: SKILL }),
    );
    expect(await importSkillArchive(client, query, archive)).toEqual({ kind: "imported" });
    expect(requests).toEqual([{ query, payload: archive }]);

    expect(await importAnswered("created")).toEqual({ kind: "imported" });
    expect(await importAnswered("revised")).toEqual({ kind: "imported" });
    expect(await importAnswered("unchanged")).toEqual({ kind: "unchanged" });

    expect(await importFailing(new ApiError("conflict", "`teach` differs"))).toEqual({
      kind: "conflict",
    });

    expect(
      await importFailing(
        new ApiError("validation", "the skill's content is not valid", {
          issues: [
            { path: [], message: "`teach` has no `SKILL.md` at its root." },
            { path: [], message: "`name` must be `teach`." },
          ],
        }),
      ),
    ).toEqual({
      kind: "refused",
      reason: "`teach` has no `SKILL.md` at its root. `name` must be `teach`.",
    });

    expect(
      await importFailing(
        new ApiError("validation", "the query is invalid", {
          issues: [{ path: ["sourceRepo"], message: "Expected a GitHub repository" }],
        }),
      ),
    ).toEqual({
      kind: "refused",
      reason: "sourceRepo: Expected a GitHub repository",
    });

    expect(await importFailing(new ApiError("cap_exceeded", "the library is full"))).toEqual({
      kind: "refused",
      reason: "the library is full",
    });
    expect(await importFailing(new ApiError("validation", "no issues"))).toEqual({
      kind: "refused",
      reason: "no issues",
    });

    const unreachable = new ConnectionError({
      operation: "skill.import",
      url: "http://controller.test",
      reason: "cannot connect to http://controller.test",
      cause: undefined,
    });
    const forbidden = new ApiError("forbidden", "you lack skill.write");
    await expect(importFailing(unreachable)).rejects.toBe(unreachable);
    await expect(importFailing(forbidden)).rejects.toBe(forbidden);
  });

  it("classifies controller refusals vs credential, connection, and proxy errors", async () => {
    expect(isSkillImportRefusal(new ApiError("validation", "not valid"))).toBe(true);
    expect(isSkillImportRefusal(new ApiError("conflict", "differs"))).toBe(true);
    expect(isSkillImportRefusal(new ApiError("forbidden", "no grant"))).toBe(false);
    expect(isSkillImportRefusal(new ApiError("unauthenticated", "signed out"))).toBe(false);
    expect(
      isSkillImportRefusal(
        new ConnectionError({
          operation: "skill.import",
          url: "http://controller.test",
          reason: "cannot connect to http://controller.test",
          cause: undefined,
        }),
      ),
    ).toBe(false);
    expect(isSkillImportRefusal(new Error("anything else"))).toBe(false);

    const client = createClient({
      baseUrl: "http://controller.test",
      fetch: () =>
        Promise.resolve(
          new Response("<html>Bad Gateway</html>", {
            status: 502,
            headers: { "content-type": "text/html" },
          }),
        ),
    });
    const error = await client.skill
      .import({ query: { name: "teach" }, payload: new Uint8Array() })
      .catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(ApiError);
    expect(isSkillImportRefusal(error)).toBe(false);
  });
});

describe("skill details, updates, and patches", () => {
  const UPDATE = "e".repeat(64);
  const withUpdate = (over: Partial<Skill>): Skill => ({
    ...SKILL,
    availableRevisionHash: UPDATE,
    ...over,
  });

  it("inspects current revision, SKILL.md size, executable mode, and update badges/warnings", () => {
    const detail: SkillDetail = {
      skill: SKILL,
      files: [],
      skillMd: "# Teach",
      history: [
        revision("a".repeat(64), "newer, not current"),
        revision("b".repeat(64), "current"),
      ],
      availableRevision: null,
      proposedRevisions: [],
    };
    expect(findCurrentSkillRevision(detail)?.description).toBe("current");
    expect(
      findCurrentSkillRevision({ ...detail, skill: { ...SKILL, currentRevisionHash: null } }),
    ).toBeUndefined();

    const files = [
      { path: "docs/SKILL.md", mode: "644", sizeBytes: 10 },
      { path: "SKILL.md", mode: "644", sizeBytes: 812 },
    ] as const;
    expect(findSkillMdSize(files)).toBe(812);
    expect(findSkillMdSize(files.slice(0, 1))).toBe(0);

    expect(isExecutableSkillFile({ path: "run.sh", mode: "755", sizeBytes: 1 })).toBe(true);
    expect(isExecutableSkillFile({ path: "SKILL.md", mode: "644", sizeBytes: 1 })).toBe(false);

    expect(mayUpdateChangeApprovals(SKILL)).toBe(false);
    expect(describeSkillUpdateBadge(SKILL)).toBeNull();
    expect(describeSkillUpdateBadge(withUpdate({}))).toBe("Update available");
    const none = { allowedTools: null, hooks: null };
    expect(
      describeSkillUpdateBadge(
        withUpdate({ currentApprovalEffects: none, availableApprovalEffects: none }),
      ),
    ).toBe("Update available");

    const added = withUpdate({ availableApprovalEffects: { allowedTools: "Read", hooks: null } });
    const changed = withUpdate({
      currentApprovalEffects: { allowedTools: "Read", hooks: null },
      availableApprovalEffects: { allowedTools: "Bash(git:*)", hooks: null },
    });
    const dropped = withUpdate({ currentApprovalEffects: { allowedTools: "Read", hooks: null } });
    for (const skill of [added, changed, dropped]) {
      expect(describeSkillUpdateBadge(skill)).toBe("Update may change approvals");
    }

    for (const effects of [
      { allowedTools: null, hooks: "{}" },
      { allowedTools: "Bash(./scripts/run.sh:*)", hooks: null },
    ]) {
      const skill = withUpdate({
        currentApprovalEffects: effects,
        availableApprovalEffects: effects,
      });
      expect(mayUpdateChangeApprovals(skill)).toBe(true);
    }

    const grilling = { ...SKILL, name: "grilling", availableRevisionHash: UPDATE };
    expect(listSkillUpdates([grilling, SKILL])).toEqual([
      { name: "grilling", revisionHash: UPDATE },
    ]);

    expect(
      listSkillUpdateWarnings({
        ...SKILL,
        availableRevisionHash: UPDATE,
        availableApprovalEffects: { allowedTools: "Bash(git tag:*) Read", hooks: "{}" },
      }),
    ).toEqual([
      { text: "Lets tools run without asking:", tools: ["Bash(git tag:*)", "Read"] },
      { text: "Has hooks, which run without asking", tools: [] },
    ]);

    expect(
      listSkillUpdateWarnings({
        ...SKILL,
        currentApprovalEffects: { allowedTools: "Read", hooks: null },
        availableRevisionHash: UPDATE,
      }),
    ).toEqual([{ text: "No longer lets tools run without asking", tools: [] }]);

    expect(describeUpdateAll(["code-review", "triage"])).toBe(
      "code-review and triage take the revision GitHub has now. New Threads use it; running Threads keep the copy they started with.",
    );
    expect(describeUpdateAll(["triage"])).toMatch(/^triage takes the revision/);
  });

  it("counts and classifies patch lines and describes file mode changes", () => {
    const patch =
      "@@ -1,3 +1,3 @@\n name: triage\n-old\n+new\n+--- a rule\n\\ No newline at end of file\n";

    expect(countSkillPatchLines(patch)).toEqual({ lines: 6, added: 2, removed: 1 });
    expect(countSkillPatchLines("@@ -1 +1 @@\n-old\n+new")).toEqual({
      lines: 3,
      added: 1,
      removed: 1,
    });
    expect(countSkillPatchLines("")).toEqual({ lines: 0, added: 0, removed: 0 });

    expect(readSkillPatchLines(patch, Infinity)).toEqual([
      { text: "@@ -1,3 +1,3 @@", kind: "hunk" },
      { text: " name: triage", kind: "context" },
      { text: "-old", kind: "removed" },
      { text: "+new", kind: "added" },
      { text: "+--- a rule", kind: "added" },
      { text: "\\ No newline at end of file", kind: "note" },
    ]);
    expect(readSkillPatchLines(patch, 2).map(({ text }) => text)).toEqual([
      "@@ -1,3 +1,3 @@",
      " name: triage",
    ]);

    const change = { path: "run.sh", patch: "", patchOmitted: null } as const;
    expect(describeSkillFileChange({ ...change, change: "modeChanged", mode: "755" })).toBe(
      "Now executable",
    );
    expect(describeSkillFileChange({ ...change, change: "modeChanged", mode: "644" })).toBe(
      "No longer executable",
    );
  });
});
