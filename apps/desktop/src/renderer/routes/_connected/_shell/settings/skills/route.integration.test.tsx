/**
 * Tests Settings > Skills: the list with the built-in skill first, the empty
 * library, a skill's page, Delete, Import from a folder through each of its
 * steps, Upload new version, and updates: the badges, Check now, Update,
 * What it changes and Update all. Each test counts the reads it sends: the
 * section reads again on its own writes and on the `skill` topic's pushes,
 * and never on a timer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toIdTail } from "@hercule/contract";
import type { Skill, SkillApplyUpdatesInput, SkillDetail, SkillRevision } from "@hercule/contract";
import type {
  SkillArchiveBuildOutcome,
  SkillFoldersPickOutcome,
} from "../../../../../../ipc/contract";
import { forgetLastSettingsSection } from "../../../../../app/last-settings-section";
import {
  buildErrorBody,
  buildSidebarHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_THREAD_IDS,
  holdAnswer,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  stubElementSize,
  type Answer,
  type Call,
  type Handler,
} from "../../../../../app/testing";

// The Office draws a 3D scene, which jsdom cannot, so a stub stands in for it.
vi.mock("../../../../../office/office-screen", () => ({ OfficeScreen: () => <p>The Office</p> }));

// The sidebar's thread list draws only the rows that fit its height.
beforeEach(() => {
  stubElementSize(272, 800);
});

afterEach(forgetLastSettingsSection);

const LIST_PATH = "/settings/skills";

const buildSkill = (over: Partial<Skill> & Pick<Skill, "name">): Skill => ({
  source: { kind: "upload" },
  currentRevisionHash: "a".repeat(64),
  currentApprovalEffects: null,
  currentFileCount: 2,
  currentSizeBytes: 6656,
  availableRevisionHash: null,
  availableApprovalEffects: null,
  proposedCount: 0,
  proposedBy: null,
  lastCheckedAt: null,
  checkError: null,
  createdAt: "2026-09-28T10:15:00.000Z",
  createdBy: "user",
  updatedAt: "2026-09-28T10:15:00.000Z",
  updatedBy: "user",
  ...over,
});

const buildRevision = (over: Partial<SkillRevision> & Pick<SkillRevision, "revisionHash">) => ({
  origin: "import" as const,
  fileCount: 2,
  sizeBytes: 6656,
  description: "Grills you about a plan until it holds.",
  approvalEffects: { allowedTools: null, hooks: null },
  createdAt: "2026-09-28T10:15:00.000Z",
  createdBy: "user" as const,
  appliedAt: "2026-09-28T10:15:00.000Z",
  appliedBy: "user" as const,
  includesThirdPartyContent: false,
  ...over,
});

const GRILLING = buildSkill({
  name: "grilling",
  source: { kind: "github", repo: "mattpocock/skills", path: "skills/grilling", branch: null },
  currentRevisionHash: "c".repeat(64),
  currentApprovalEffects: { allowedTools: "Bash(git:*) Read", hooks: "{}" },
});
const TEACH = buildSkill({ name: "teach", currentFileCount: 1, currentSizeBytes: 812 });

const GRILLING_DETAIL: SkillDetail = {
  skill: GRILLING,
  files: [
    { path: "SKILL.md", mode: "644", sizeBytes: 2150 },
    { path: "scripts/run.sh", mode: "755", sizeBytes: 4506 },
  ],
  skillMd: [
    "---",
    "name: grilling",
    "description: Grills you about a plan until it holds.",
    "---",
    "## Steps",
    "",
    "Read [the reference](reference.md), then [the docs](https://example.com/docs).",
  ].join("\n"),
  history: [
    buildRevision({
      revisionHash: "c".repeat(64),
      approvalEffects: GRILLING.currentApprovalEffects!,
      appliedAt: "2026-09-29T10:15:00.000Z",
    }),
    buildRevision({
      revisionHash: "d".repeat(64),
      description: "An older description.",
      appliedAt: "2026-09-28T10:15:00.000Z",
    }),
  ],
  availableRevision: null,
  proposedRevisions: [],
};

/** Returns the bytes main hands over as `name`'s archive in these tests. */
const buildArchive = (name: string): SkillArchiveBuildOutcome => ({
  _tag: "Archive",
  // Built from char codes rather than with TextEncoder, whose array comes from
  // Node's realm and fails the client's `instanceof Uint8Array` under jsdom.
  archive: Uint8Array.from(`tar of ${name}`, (char) => char.charCodeAt(0)),
});

/** Returns the `Picked` answer for `~/.agents/skills` holding `skills`. */
const buildPicked = (
  skills: Extract<SkillFoldersPickOutcome, { _tag: "Picked" }>["skills"],
  lockFileProblem: string | null = null,
): SkillFoldersPickOutcome => ({
  _tag: "Picked",
  displayPath: "~/.agents/skills",
  lockFileProblem,
  skills,
});

interface OpenOptions {
  readonly handlers?: Readonly<Record<string, Handler>>;
  readonly skills?: ReadonlyArray<Skill>;
  readonly pickSkillFolders?: () => Promise<SkillFoldersPickOutcome>;
  readonly buildSkillArchive?: (name: string) => Promise<SkillArchiveBuildOutcome>;
}

/** Opens the app at `path`, with `skills` in the library, and `handlers` on top. */
const openAt = async (path: string, options: OpenOptions = {}) => {
  const { handlers = {}, skills = [GRILLING, TEACH], ...bridge } = options;
  const calls = stubApi({
    ...buildSidebarHandlers(SIDEBAR_FIXTURE),
    "GET /api/v1/skills": { body: { items: skills } },
    "GET /api/v1/skills/grilling": { body: GRILLING_DETAIL },
    ...handlers,
  });
  const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer", ...bridge });
  const app = await renderApp(fake, { path });
  // The reads the controller's first push on each topic causes, the `skill`
  // topic's among them, are not the test's own.
  await app.live.waitForFirstPushes();
  return { calls, fake, ...app };
};

const openList = async (options: OpenOptions = {}) => {
  const app = await openAt(LIST_PATH, options);
  await screen.findByRole("heading", { level: 1, name: "Skills" });
  return app;
};

const openGrilling = async (options: OpenOptions = {}) => {
  const app = await openAt(`${LIST_PATH}/grilling`, options);
  await screen.findByRole("heading", { level: 1, name: "grilling" });
  return app;
};

/** Counts the reads of the list among `calls`. */
const countListReads = (calls: readonly Call[]): number =>
  calls.filter((call) => call.method === "GET" && call.path === "/api/v1/skills").length;

/** Returns the imports among `calls`, each as its query and its archive's text. */
const listImports = (calls: readonly Call[]) =>
  calls
    .filter((call) => call.method === "POST" && call.path === "/api/v1/skills/import")
    .map((call) => ({
      query: Object.fromEntries(new URLSearchParams(call.search)),
      archive: call.body,
    }));

/** Returns an import's answer for `name`: `result`, with the skill as now stored. */
const answerImport = (name: string, result: "created" | "revised" | "unchanged"): Answer => ({
  body: { result, skill: buildSkill({ name }) },
});

/** Returns the handler of `skill.import` that answers each name from `answers`. */
const answerImports =
  (answers: Readonly<Record<string, (call: Call) => Answer>>) =>
  (call: Call): Answer => {
    const name = new URLSearchParams(call.search).get("name")!;
    return answers[name]!(call);
  };

describe("Settings > Skills, the list", () => {
  it("lists the built-in skill and library skills, and opens a skill's page from its row", async () => {
    const { calls, router } = await openList();

    const table = screen.getByRole("region", { name: "Skills" });
    expect(within(table).getByText("hercule")).toBeTruthy();
    expect(within(table).getAllByRole("link")).toHaveLength(2);
    expect(countListReads(calls)).toBe(2);

    await userEvent.click(screen.getByRole("link", { name: /grilling/ }));

    expect(await screen.findByRole("heading", { level: 1, name: "grilling" })).toBeTruthy();
    expect(router.state.location.pathname).toBe(`${LIST_PATH}/grilling`);
  });

  it("shows the empty block under the built-in row while the library is empty", async () => {
    const { fake } = await openList({ skills: [] });

    expect(screen.getByText("No skills yet")).toBeTruthy();
    const buttons = screen.getAllByRole("button", { name: "Import from a folder" });
    expect(buttons).toHaveLength(2);
    await userEvent.click(buttons[1]!);

    expect(fake.skillArchiveBuilds).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("Settings > Skills, a skill's page", () => {
  it("draws the lead, warnings, SKILL.md without frontmatter, files and History", async () => {
    const { calls } = await openGrilling();

    expect(screen.getByText("Grills you about a plan until it holds.")).toBeTruthy();
    expect(screen.getByText("mattpocock/skills · skills/grilling")).toBeTruthy();
    expect(screen.getByText(/Lets tools run without asking:/)).toBeTruthy();
    expect(screen.getByText("Has hooks, which run without asking")).toBeTruthy();

    expect(screen.queryByText(/name: grilling/)).toBeNull();
    expect(screen.getByRole("heading", { name: "Steps" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "the reference" })).toBeNull();
    expect(screen.getByRole("link", { name: "the docs" })).toBeTruthy();

    expect(
      calls.filter((call) => call.method === "GET" && call.path === "/api/v1/skills/grilling"),
    ).toHaveLength(2);
  });

  it("goes back to the list when deleted while open, and reopens if imported again", async () => {
    let deleted = false;
    const { live, router } = await openGrilling({
      handlers: {
        "GET /api/v1/skills": () => ({ body: { items: deleted ? [TEACH] : [GRILLING, TEACH] } }),
        "GET /api/v1/skills/grilling": () =>
          deleted
            ? { status: 404, body: buildErrorBody("not_found", "No skill is named grilling.") }
            : { body: GRILLING_DETAIL },
      },
    });
    deleted = true;
    act(() => {
      live.pushInvalidation("skill", ["grilling"]);
    });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(LIST_PATH);
    });
    expect(await screen.findByRole("heading", { level: 1, name: "Skills" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /grilling/ })).toBeNull();

    deleted = false;
    act(() => {
      live.pushInvalidation("skill", ["grilling"]);
    });
    fireEvent.click(await screen.findByRole("link", { name: /grilling/ }));

    expect(await screen.findByRole("heading", { level: 1, name: "grilling" })).toBeTruthy();
    expect(router.state.location.pathname).toBe(`${LIST_PATH}/grilling`);
  });

  it("goes back to the list for a name that names no skill", async () => {
    const { router } = await openAt(`${LIST_PATH}/gone`);

    expect(await screen.findByRole("heading", { level: 1, name: "Skills" })).toBeTruthy();
    expect(router.state.location.pathname).toBe(LIST_PATH);
  });
});

describe("Settings > Skills, Delete", () => {
  it("keeps a refusal in the confirmation, then deletes and returns to the list", async () => {
    let skills = [GRILLING, TEACH];
    let refuse = true;
    const { calls, router } = await openGrilling({
      handlers: {
        "GET /api/v1/skills": () => ({ body: { items: skills } }),
        "DELETE /api/v1/skills/grilling": () => {
          if (refuse) {
            refuse = false;
            return {
              status: 404,
              body: buildErrorBody("not_found", "No skill is named grilling."),
            };
          }
          skills = [TEACH];
          return { body: {} };
        },
      },
    });

    await userEvent.click(screen.getByRole("button", { name: "Delete skill" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete grilling?" });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "Could not delete: No skill is named grilling.",
    );

    const readsBefore = countListReads(calls);
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

    expect(await screen.findByRole("heading", { level: 1, name: "Skills" })).toBeTruthy();
    expect(router.state.location.pathname).toBe(LIST_PATH);
    await waitFor(() => {
      expect(screen.queryByRole("link", { name: /grilling/ })).toBeNull();
    });
    expect(countListReads(calls)).toBe(readsBefore + 1);
  });
});

describe("Settings > Skills, Import from a folder", () => {
  it("reports unreadable and empty folders without sending any import", async () => {
    let outcome: SkillFoldersPickOutcome = {
      _tag: "Unreadable",
      reason: "~/secret cannot be read.",
    };
    await openList({ pickSkillFolders: () => Promise.resolve(outcome) });

    await userEvent.click(screen.getByRole("button", { name: "Import from a folder" }));
    expect((await screen.findByRole("alert")).textContent).toBe("~/secret cannot be read.");
    expect(screen.queryByRole("dialog")).toBeNull();

    outcome = buildPicked([]);
    await userEvent.click(screen.getByRole("button", { name: "Import from a folder" }));
    const dialog = await screen.findByRole("dialog", { name: "Import from ~/.agents/skills" });
    expect(dialog.textContent).toContain("No skills in ~/.agents/skills.");
    expect(
      within(dialog)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Done"]);
  });

  it("imports the checked skills one at a time, with their sources, and ends on a summary", async () => {
    const { calls, fake } = await openList({
      pickSkillFolders: () =>
        Promise.resolve(
          buildPicked(
            [
              { name: "grilling", source: { repo: "mattpocock/skills", path: "skills/grilling" } },
              { name: "notes", source: null },
              { name: "teach", source: null },
            ],
            "The lock file ~/.agents/.skill-lock.json is not valid JSON.",
          ),
        ),
      buildSkillArchive: (name) => Promise.resolve(buildArchive(name)),
      handlers: {
        "POST /api/v1/skills/import": answerImports({
          grilling: () => answerImport("grilling", "revised"),
          teach: () => answerImport("teach", "unchanged"),
        }),
      },
    });

    await userEvent.click(screen.getByRole("button", { name: "Import from a folder" }));
    const dialog = await screen.findByRole("dialog", { name: "Import from ~/.agents/skills" });
    expect(
      within(dialog).getByText("The lock file ~/.agents/.skill-lock.json is not valid JSON."),
    ).toBeTruthy();
    await userEvent.click(within(dialog).getAllByRole("checkbox")[1]!);
    expect(within(dialog).getByText("2 of 3 selected")).toBeTruthy();
    const readsBefore = countListReads(calls);

    await userEvent.click(within(dialog).getByRole("button", { name: "Import 2" }));

    expect(await within(dialog).findByText("Imported 1, 1 unchanged, 0 refused")).toBeTruthy();
    expect(fake.skillArchiveBuilds).toEqual(["grilling", "teach"]);
    expect(listImports(calls)).toEqual([
      {
        query: {
          name: "grilling",
          sourceRepo: "mattpocock/skills",
          sourcePath: "skills/grilling",
        },
        archive: "tar of grilling",
      },
      { query: { name: "teach" }, archive: "tar of teach" },
    ]);
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Done" }));
    expect(countListReads(calls)).toBe(readsBefore + 1);
  });

  it("marks each refused skill under its row, sends none of main's refusals, and goes on", async () => {
    const { calls } = await openList({
      pickSkillFolders: () =>
        Promise.resolve(
          buildPicked([
            { name: "big", source: null },
            { name: "broken", source: null },
            { name: "link", source: null },
            { name: "teach", source: null },
          ]),
        ),
      buildSkillArchive: (name) =>
        Promise.resolve(
          name === "big"
            ? { _tag: "TooLarge" }
            : name === "link"
              ? { _tag: "Unreadable", reason: "link/out points outside the skill." }
              : buildArchive(name),
        ),
      handlers: {
        "POST /api/v1/skills/import": answerImports({
          broken: () => ({
            status: 400,
            body: buildErrorBody("validation", "`SKILL.md` has no `description`."),
          }),
          teach: () => answerImport("teach", "created"),
        }),
      },
    });
    await userEvent.click(screen.getByRole("button", { name: "Import from a folder" }));
    const dialog = await screen.findByRole("dialog", { name: "Import from ~/.agents/skills" });

    await userEvent.click(within(dialog).getByRole("button", { name: "Import 4" }));

    expect(await within(dialog).findByText("Imported 1, 0 unchanged, 3 refused")).toBeTruthy();
    expect(listImports(calls).map(({ query }) => query.name)).toEqual(["broken", "teach"]);
    expect(within(dialog).getByText(/over 10 MiB/)).toBeTruthy();
    expect(within(dialog).getByText(/link\/out points outside/)).toBeTruthy();
  });

  it("asks about conflicting skills, skips unchecked ones, and resends confirmed ones with replace", async () => {
    const { calls, fake } = await openList({
      pickSkillFolders: () =>
        Promise.resolve(
          buildPicked([
            { name: "grilling", source: { repo: "mattpocock/skills", path: "skills/grilling" } },
            { name: "notes", source: null },
            { name: "teach", source: null },
          ]),
        ),
      buildSkillArchive: (name) => Promise.resolve(buildArchive(name)),
      handlers: {
        "POST /api/v1/skills/import": (call) => {
          const query = new URLSearchParams(call.search);
          const name = query.get("name")!;
          if (name === "notes") return answerImport("notes", "created");
          if (query.get("replace") === "true") return answerImport(name, "revised");
          return {
            status: 409,
            body: buildErrorBody("conflict", `${name} exists with other content.`),
          };
        },
      },
    });
    await userEvent.click(screen.getByRole("button", { name: "Import from a folder" }));
    const dialog = await screen.findByRole("dialog", { name: "Import from ~/.agents/skills" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Import 3" }));

    await within(dialog).findByRole("button", { name: "Import as new revisions" });
    const readsBefore = countListReads(calls);
    await userEvent.click(within(dialog).getAllByRole("checkbox")[1]!);
    await userEvent.click(within(dialog).getByRole("button", { name: "Import as new revisions" }));

    expect(
      await within(dialog).findByText("Imported 2, 0 unchanged, 0 refused, 1 skipped"),
    ).toBeTruthy();
    expect(fake.skillArchiveBuilds).toEqual(["grilling", "notes", "teach", "grilling"]);
    expect(listImports(calls).at(-1)).toEqual({
      query: {
        name: "grilling",
        replace: "true",
        sourceRepo: "mattpocock/skills",
        sourcePath: "skills/grilling",
      },
      archive: "tar of grilling",
    });
    expect(countListReads(calls)).toBe(readsBefore + 1);
  });

  it("stops on a 403 refusal, keeps prior rows, and shows the error once", async () => {
    const { calls, fake } = await openList({
      pickSkillFolders: () =>
        Promise.resolve(
          buildPicked([
            { name: "broken", source: null },
            { name: "teach", source: null },
            { name: "triage", source: null },
          ]),
        ),
      buildSkillArchive: (name) => Promise.resolve(buildArchive(name)),
      handlers: {
        "POST /api/v1/skills/import": answerImports({
          broken: () => ({
            status: 400,
            body: buildErrorBody("validation", "`SKILL.md` has no `description`."),
          }),
          teach: () => ({
            status: 403,
            body: {
              error: {
                code: "forbidden",
                message: "You lack skill.write.",
                details: { grant: "skill.write" },
              },
            },
          }),
          triage: () => answerImport("triage", "created"),
        }),
      },
    });
    await userEvent.click(screen.getByRole("button", { name: "Import from a folder" }));
    const dialog = await screen.findByRole("dialog", { name: "Import from ~/.agents/skills" });
    const readsBefore = countListReads(calls);

    await userEvent.click(within(dialog).getByRole("button", { name: "Import 3" }));

    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "The import stopped at teach: You lack skill.write.",
    );
    expect(within(dialog).getAllByRole("alert")).toHaveLength(1);
    expect(fake.skillArchiveBuilds).toEqual(["broken", "teach"]);
    expect(listImports(calls).map(({ query }) => query.name)).toEqual(["broken", "teach"]);
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(countListReads(calls)).toBe(readsBefore + 1);
    });
  });

  it("stops after the skill being sent when the dialog closes, and reads the list again", async () => {
    const held = holdAnswer();
    const { calls, fake } = await openList({
      pickSkillFolders: () =>
        Promise.resolve(
          buildPicked([
            { name: "grilling", source: null },
            { name: "teach", source: null },
          ]),
        ),
      buildSkillArchive: (name) => Promise.resolve(buildArchive(name)),
      handlers: { "POST /api/v1/skills/import": held.handler },
    });
    await userEvent.click(screen.getByRole("button", { name: "Import from a folder" }));
    const dialog = await screen.findByRole("dialog", { name: "Import from ~/.agents/skills" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Import 2" }));
    await waitFor(() => {
      expect(listImports(calls)).toHaveLength(1);
    });
    const readsBefore = countListReads(calls);

    await userEvent.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    held.answer(answerImport("grilling", "created"));

    await waitFor(() => {
      expect(countListReads(calls)).toBe(readsBefore + 1);
    });
    expect(fake.skillArchiveBuilds).toEqual(["grilling"]);
    expect(listImports(calls)).toHaveLength(1);
  });
});

describe("Settings > Skills, Upload new version", () => {
  it("refuses a mismatched folder, then confirms and replaces a GitHub skill", async () => {
    let picked: SkillFoldersPickOutcome = buildPicked([{ name: "teaching", source: null }]);
    const { calls, fake } = await openGrilling({
      pickSkillFolders: () => Promise.resolve(picked),
      buildSkillArchive: (name) => Promise.resolve(buildArchive(name)),
      handlers: { "POST /api/v1/skills/import": answerImport("grilling", "revised") },
    });

    await userEvent.click(screen.getByRole("button", { name: "Upload new version" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The folder holds teaching, not grilling.",
    );
    expect(fake.skillArchiveBuilds).toEqual([]);

    picked = buildPicked([{ name: "grilling", source: null }]);
    const readsBefore = calls.filter((call) => call.path === "/api/v1/skills/grilling").length;
    await userEvent.click(screen.getByRole("button", { name: "Upload new version" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Upload a new version of grilling?",
    });
    await userEvent.click(within(dialog).getByRole("button", { name: "Upload" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(listImports(calls)).toEqual([
      { query: { name: "grilling", replace: "true" }, archive: "tar of grilling" },
    ]);
    await waitFor(() => {
      expect(calls.filter((call) => call.path === "/api/v1/skills/grilling")).toHaveLength(
        readsBefore + 1,
      );
    });
  });

  it("shows main's refusal under the header, and uploads an uploaded skill without asking", async () => {
    const teach: SkillDetail = {
      ...GRILLING_DETAIL,
      skill: TEACH,
      history: [buildRevision({ revisionHash: TEACH.currentRevisionHash! })],
    };
    let archiveOutcome: SkillArchiveBuildOutcome = { _tag: "TooLarge" };
    const { calls } = await openAt(`${LIST_PATH}/teach`, {
      pickSkillFolders: () => Promise.resolve(buildPicked([{ name: "teach", source: null }])),
      buildSkillArchive: () => Promise.resolve(archiveOutcome),
      handlers: {
        "GET /api/v1/skills/teach": { body: teach },
        "POST /api/v1/skills/import": answerImport("teach", "unchanged"),
      },
    });
    await screen.findByRole("heading", { level: 1, name: "teach" });

    await userEvent.click(screen.getByRole("button", { name: "Upload new version" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Not uploaded: teach is over 10 MiB, the most a skill can hold.",
    );
    expect(listImports(calls)).toEqual([]);

    archiveOutcome = buildArchive("teach");
    await userEvent.click(screen.getByRole("button", { name: "Upload new version" }));
    expect((await screen.findByRole("status")).textContent).toBe(
      "No new revision: these files are the current revision.",
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(listImports(calls)).toEqual([
      { query: { name: "teach", replace: "true" }, archive: "tar of teach" },
    ]);
  });
});

describe("Settings > Skills, updates", () => {
  const UPDATE = "e".repeat(64);
  const NEWER = "f".repeat(64);
  const GITHUB = {
    kind: "github",
    repo: "mattpocock/skills",
    path: "skills/x",
    branch: null,
  } as const;
  const GRILLING_UPDATED: Skill = {
    ...GRILLING,
    availableRevisionHash: UPDATE,
    availableApprovalEffects: GRILLING.currentApprovalEffects,
  };
  const REVIEW = buildSkill({ name: "code-review", source: GITHUB, availableRevisionHash: UPDATE });
  const FAILED = buildSkill({
    name: "triage",
    source: GITHUB,
    checkError: "GitHub has no folder `skills/x` in mattpocock/skills.",
  });

  const DIFF_PATH = `/api/v1/skills/grilling/revisions/${UPDATE}/diff`;
  const GRILLING_DIFF = {
    approvalEffects: { allowedTools: "Bash(git:*) Read", hooks: "{}" },
    files: [
      {
        path: "SKILL.md",
        change: "modified",
        mode: "644",
        patch: "@@ -1,2 +1,2 @@\n ## Steps\n-Ask once.\n+Ask until it holds.\n",
        patchOmitted: null,
      },
      { path: "big.md", change: "added", mode: "644", patch: null, patchOmitted: "tooLarge" },
      { path: "logo.png", change: "added", mode: "644", patch: null, patchOmitted: "binary" },
      { path: "scripts/run.sh", change: "modeChanged", mode: "755", patch: "", patchOmitted: null },
    ],
  };

  const openUpdatedGrilling = (handlers: Readonly<Record<string, Handler>> = {}) =>
    openGrilling({
      skills: [GRILLING_UPDATED],
      handlers: {
        "GET /api/v1/skills/grilling": {
          body: {
            ...GRILLING_DETAIL,
            skill: GRILLING_UPDATED,
            availableRevision: buildRevision({
              revisionHash: UPDATE,
              origin: "github",
              approvalEffects: GRILLING_UPDATED.availableApprovalEffects!,
              appliedAt: null,
              appliedBy: null,
            }),
          },
        },
        [`GET ${DIFF_PATH}`]: { body: GRILLING_DIFF },
        ...handlers,
      },
    });

  const countReads = (calls: readonly Call[], path: string): number =>
    calls.filter((call) => call.method === "GET" && call.path === path).length;

  it("badges updates and failed checks, and shows Check now and Update all when GitHub skills exist", async () => {
    const { calls, live } = await openList({
      skills: [REVIEW, GRILLING_UPDATED, FAILED, TEACH],
      handlers: { "POST /api/v1/skills/check": { body: {} } },
    });

    expect(screen.getByText("Update available")).toBeTruthy();
    expect(screen.getByText("Update may change approvals")).toBeTruthy();
    expect(screen.getByText("Check failed").title).toBe(FAILED.checkError);
    expect(screen.getByRole("button", { name: "Update all 2" })).toBeTruthy();

    const readsBefore = countListReads(calls);
    await userEvent.click(screen.getByRole("button", { name: "Check now" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Check now" }).ariaDisabled).toBe("false");
    });
    expect(calls.filter((call) => call.path === "/api/v1/skills/check").map((c) => c.body)).toEqual(
      [{}],
    );
    expect(countListReads(calls)).toBe(readsBefore);

    act(() => {
      live.pushInvalidation("skill", ["grilling"]);
    });
    await waitFor(() => {
      expect(countListReads(calls)).toBe(readsBefore + 1);
    });
  });

  it("shows Check now on a GitHub skill's page with check status and sends a scoped check", async () => {
    const checked = {
      ...GRILLING,
      lastCheckedAt: new Date(Date.now() - 2 * 60 * 60 * 1000 - 60_000).toISOString(),
      checkError: "GitHub answered 403: rate limited.",
    };
    const { calls } = await openGrilling({
      skills: [checked],
      handlers: {
        "GET /api/v1/skills/grilling": { body: { ...GRILLING_DETAIL, skill: checked } },
        "POST /api/v1/skills/check": { body: {} },
      },
    });

    expect(screen.getByText(/^Last check failed:/).textContent).toBe(
      "Last check failed: GitHub answered 403: rate limited.",
    );
    await userEvent.click(screen.getByRole("button", { name: "Check now" }));
    await waitFor(() => {
      expect(calls.filter((call) => call.path === "/api/v1/skills/check")).toHaveLength(1);
    });
    expect(calls.find((call) => call.path === "/api/v1/skills/check")!.body).toEqual({
      name: "grilling",
    });
  });

  it("shows what the update changes, applies it on Update, and refreshes on push", async () => {
    const applyPath = `/api/v1/skills/grilling/revisions/${UPDATE}/apply`;
    const { calls, live } = await openUpdatedGrilling({
      [`POST ${applyPath}`]: { body: GRILLING },
    });

    const section = screen.getByRole("heading", { name: "What it changes" }).parentElement!;
    expect(
      within(section).getByText("After the update, has hooks, which run without asking"),
    ).toBeTruthy();
    const readsBefore = countReads(calls, "/api/v1/skills/grilling");
    const diffReadsBefore = countReads(calls, DIFF_PATH);

    await userEvent.click(screen.getByRole("button", { name: "Update" }));
    await waitFor(() => {
      expect(countReads(calls, "/api/v1/skills/grilling")).toBe(readsBefore + 1);
    });
    expect(calls.filter((call) => call.path === applyPath)).toHaveLength(1);
    expect(countReads(calls, DIFF_PATH)).toBe(diffReadsBefore + 1);

    act(() => {
      live.pushInvalidation("skill", ["grilling"]);
    });
    await waitFor(() => {
      expect(countReads(calls, "/api/v1/skills/grilling")).toBe(readsBefore + 2);
    });
  });

  it("confirms Update all with approval warnings, recovers from a 409 conflict, and sends the newer revision", async () => {
    const message =
      "`code-review` has a newer update than the one you confirmed. Read the updates again and confirm.";
    let checkedAgain = false;
    const newer = { ...REVIEW, availableRevisionHash: NEWER };
    const { calls } = await openList({
      handlers: {
        "GET /api/v1/skills": () => ({
          body: { items: [checkedAgain ? newer : REVIEW, GRILLING_UPDATED] },
        }),
        "POST /api/v1/skills/apply-updates": (call) => {
          const [update] = (call.body as SkillApplyUpdatesInput).updates;
          if (update?.revisionHash === NEWER) return { body: { items: [] } };
          checkedAgain = true;
          return { status: 409, body: buildErrorBody("conflict", message) };
        },
      },
    });

    await userEvent.click(screen.getByRole("button", { name: "Update all 2" }));
    const dialog = await screen.findByRole("dialog", { name: "Update 2 skills?" });
    expect(within(dialog).getByText("One update may change approvals:")).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "Update all" }));

    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "code-review has a newer update than the one you confirmed. Read the updates again and confirm.",
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "Update all" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    const sent = calls.filter((call) => call.path === "/api/v1/skills/apply-updates");
    expect(sent.map((call) => call.body)).toEqual([
      {
        updates: [
          { name: "code-review", revisionHash: UPDATE },
          { name: "grilling", revisionHash: UPDATE },
        ],
      },
      {
        updates: [
          { name: "code-review", revisionHash: NEWER },
          { name: "grilling", revisionHash: UPDATE },
        ],
      },
    ]);
  });
});

describe("Settings > Skills, proposed revisions", () => {
  const PROPOSER = `session:${FIXTURE_THREAD_IDS.runbook}`;
  const PROPOSER_NAME = `Write the retry runbook, session ${toIdTail(FIXTURE_THREAD_IDS.runbook)}`;
  const UNLISTED = "session:01a06d02-7400-7000-8000-0000000000ff";
  const FIRST = "1".repeat(64);
  const SECOND = "2".repeat(64);
  const SHIP = buildSkill({
    name: "ship",
    currentRevisionHash: "c".repeat(64),
    proposedCount: 2,
  });
  const NEW_SKILL = buildSkill({
    name: "release-checklist",
    currentRevisionHash: null,
    currentFileCount: null,
    currentSizeBytes: null,
    proposedCount: 1,
    proposedBy: PROPOSER,
    createdBy: PROPOSER,
  });
  const SHIP_EFFECTS = { allowedTools: "Bash(git tag:*)", hooks: null };
  const NEW_EFFECTS = { allowedTools: null, hooks: "{}" };
  const proposal = (revisionHash: string, over: Partial<SkillRevision> = {}) =>
    buildRevision({
      revisionHash,
      origin: "session",
      createdBy: PROPOSER,
      createdAt: "2026-09-29T14:02:00.000Z",
      appliedAt: null,
      appliedBy: null,
      description: "Takes a branch to a merged pull request.",
      approvalEffects: SHIP_EFFECTS,
      ...over,
    });
  const SHIP_DETAIL: SkillDetail = {
    ...GRILLING_DETAIL,
    skill: SHIP,
    proposedRevisions: [
      proposal(SECOND, { includesThirdPartyContent: true }),
      proposal(FIRST, { createdBy: UNLISTED }),
    ],
  };
  const NEW_DETAIL: SkillDetail = {
    skill: NEW_SKILL,
    files: [],
    skillMd: null,
    history: [],
    availableRevision: null,
    proposedRevisions: [
      proposal(FIRST, {
        description: "Walks through a release.",
        fileCount: 2,
        sizeBytes: 2316,
        approvalEffects: NEW_EFFECTS,
      }),
    ],
  };
  const diffPath = (name: string, revisionHash: string) =>
    `/api/v1/skills/${name}/revisions/${revisionHash}/diff`;
  const SHIP_DIFF = {
    approvalEffects: SHIP_EFFECTS,
    files: [
      {
        path: "SKILL.md",
        change: "modified",
        mode: "644",
        patch: "@@ -1,1 +1,2 @@\n ## Steps\n+Publish with npm.\n",
        patchOmitted: null,
      },
    ],
  };
  const NEW_DIFF = {
    approvalEffects: NEW_EFFECTS,
    files: [
      {
        path: "SKILL.md",
        change: "added",
        mode: "644",
        patch: "@@ -0,0 +1,1 @@\n+Cut it.\n",
        patchOmitted: null,
      },
    ],
  };
  const SHIP_HANDLERS: Readonly<Record<string, Handler>> = {
    "GET /api/v1/skills/ship": { body: SHIP_DETAIL },
    [`GET ${diffPath("ship", FIRST)}`]: { body: SHIP_DIFF },
    [`GET ${diffPath("ship", SECOND)}`]: { body: SHIP_DIFF },
    "GET /api/v1/sessions/01a06d02-7400-7000-8000-0000000000ff": {
      status: 404,
      body: buildErrorBody("not_found", "No session."),
    },
  };
  const NEW_HANDLERS: Readonly<Record<string, Handler>> = {
    "GET /api/v1/skills/release-checklist": { body: NEW_DETAIL },
    [`GET ${diffPath("release-checklist", FIRST)}`]: { body: NEW_DIFF },
  };

  const openShip = async (handlers: Readonly<Record<string, Handler>> = {}) => {
    const app = await openAt(`${LIST_PATH}/ship`, {
      skills: [SHIP],
      handlers: { ...SHIP_HANDLERS, ...handlers },
    });
    await screen.findByRole("heading", { level: 1, name: "ship" });
    return app;
  };
  const openNewSkill = async (handlers: Readonly<Record<string, Handler>> = {}) => {
    const app = await openAt(`${LIST_PATH}/release-checklist`, {
      skills: [NEW_SKILL],
      handlers: { ...NEW_HANDLERS, ...handlers },
    });
    await screen.findByRole("heading", { level: 1, name: "release-checklist" });
    return app;
  };
  const countReads = (calls: readonly Call[], path: string): number =>
    calls.filter((call) => call.method === "GET" && call.path === path).length;
  const findBand = async (text: RegExp): Promise<HTMLElement> =>
    (await screen.findByText(text)).closest<HTMLElement>(".skill-band")!;

  it("draws proposal bands with third-party badge and loads an older proposal's diff on demand", async () => {
    const { calls } = await openShip();

    const second = await findBand(new RegExp(`^Proposed by ${PROPOSER_NAME}, 29 Sep 14:02`));
    expect(within(second).getByText("Includes third-party content")).toBeTruthy();
    const first = await findBand(/^Proposed by Another agent, session 000000ff, 29 Sep 14:02/);
    expect(within(first).queryByText("Includes third-party content")).toBeNull();
    expect(countReads(calls, diffPath("ship", SECOND))).toBe(2);
    expect(countReads(calls, diffPath("ship", FIRST))).toBe(0);

    await userEvent.click(await screen.findByRole("button", { name: "Show what it changes" }));
    expect(await screen.findAllByRole("heading", { name: "What it changes" })).toHaveLength(2);
    expect(countReads(calls, diffPath("ship", FIRST))).toBe(1);
  });

  it("applies and rejects proposals, and surfaces 403/409 refusals under the band", async () => {
    const applyPath = `/api/v1/skills/ship/revisions/${SECOND}/apply`;
    const rejectPath = `/api/v1/skills/ship/revisions/${SECOND}/reject`;
    let refuseApply = true;
    let refuseReject = true;
    const { calls } = await openShip({
      [`POST ${applyPath}`]: () => {
        if (refuseApply) {
          refuseApply = false;
          return {
            status: 403,
            body: {
              error: {
                code: "forbidden",
                message: "The session is tainted.",
                details: { grant: "skill.apply" },
              },
            },
          };
        }
        return { body: SHIP };
      },
      [`POST ${rejectPath}`]: () => {
        if (refuseReject) {
          refuseReject = false;
          return { status: 409, body: buildErrorBody("invalid_state", "Already applied.") };
        }
        return { body: {} };
      },
    });
    const band = await findBand(new RegExp(`^Proposed by ${PROPOSER_NAME}`));

    await userEvent.click(within(band).getByRole("button", { name: "Apply" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not apply: The session is tainted.",
    );
    await userEvent.click(within(band).getByRole("button", { name: "Reject" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe("Could not reject: Already applied.");
    });

    const pageReads = countReads(calls, "/api/v1/skills/ship");
    await userEvent.click(within(band).getByRole("button", { name: "Apply" }));
    await waitFor(() => {
      expect(countReads(calls, "/api/v1/skills/ship")).toBe(pageReads + 1);
    });
    await userEvent.click(within(band).getByRole("button", { name: "Reject" }));
    await waitFor(() => {
      expect(countReads(calls, "/api/v1/skills/ship")).toBe(pageReads + 2);
    });
  });

  it("draws a new proposed skill without installed sections, and returns to the list when rejected", async () => {
    let rejected = false;
    const { router } = await openNewSkill({
      "GET /api/v1/skills": () => ({ body: { items: rejected ? [] : [NEW_SKILL] } }),
      "GET /api/v1/skills/release-checklist": () =>
        rejected
          ? {
              status: 404,
              body: buildErrorBody("not_found", "No skill is named release-checklist."),
            }
          : { body: NEW_DETAIL },
      [`POST /api/v1/skills/release-checklist/revisions/${FIRST}/reject`]: () => {
        rejected = true;
        return { body: {} };
      },
    });

    const band = await findBand(new RegExp(`^Proposed by ${PROPOSER_NAME}, 29 Sep 14:02`));
    expect(screen.getByRole("heading", { name: "What it adds" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Upload new version" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "History" })).toBeNull();

    await userEvent.click(within(band).getByRole("button", { name: "Reject" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(LIST_PATH);
    });
    expect(await screen.findByRole("heading", { level: 1, name: "Skills" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /release-checklist/ })).toBeNull();
  });
});
