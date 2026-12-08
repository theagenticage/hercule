/**
 * Tests the cleanup logic of the Fleet screen through its interface: which
 * workspaces are candidates, the dialog's groups and the button's words, the
 * archive-then-remove call against a stub controller.
 */
import type { Session, Workspace } from "@hercule/contract";
import { describe, expect, it } from "vitest";
import { buildErrorBody, createApiStub, type Handler } from "../api-stub";
import { createClient } from "../client";
import { buildSession, buildWorkspace } from "../threads/workspaces.testing";
import {
  archiveAndRemoveWorkspaces,
  buildCleanupSnapshot,
  describeCleanUpDisabledHint,
  describeCleanupDialog,
  listCleanupCandidates,
  requestRemovals,
  type CleanupPlan,
} from "./cleanup";

const GB = 1e9;
const NOW = new Date("2026-11-03T12:00:00.000Z");

/** Returns the instant `days` days before `NOW`. */
const daysAgo = (days: number): string => new Date(NOW.getTime() - days * 86_400_000).toISOString();

/** Returns the canonical id the client accepts for the thing numbered `number`. */
const uuid = (number: number): string =>
  `01a06d02-7400-7000-8000-${String(number).padStart(12, "0")}`;

const RUNNER = uuid(1);

/** Returns an idle ephemeral workspace on the machine, last used `usedDaysAgo` days ago, that frees `freesGb` GB. */
const buildIdle = (
  number: number,
  freesGb: number | null,
  over: Partial<Workspace> = {},
  usedDaysAgo = 10,
): Workspace =>
  buildWorkspace({
    id: uuid(number),
    runnerId: RUNNER,
    kind: "ephemeral",
    lastUsedAt: daysAgo(usedDaysAgo),
    diskUsage:
      freesGb === null
        ? null
        : { sizeBytes: freesGb * 2 * GB, freesBytes: freesGb * GB, measuredAt: daysAgo(1) },
    ...over,
  });

/**
 * Returns a Thread placed in `workspace`. It is Done unless `isDone` is false,
 * and archived when `isArchived` is true (an archived Thread is Done too).
 */
const buildThread = (
  number: number,
  workspace: Workspace,
  { isDone = true, isArchived = false } = {},
): Session =>
  buildSession({
    id: uuid(number),
    workspaceId: workspace.id,
    title: `Thread ${String(number)}`,
    createdAt: daysAgo(20 - number / 1000),
    ...(isDone || isArchived ? { done: { at: daysAgo(9), by: "user" } } : {}),
    ...(isArchived ? { archived: { at: daysAgo(8), by: "user" } } : {}),
  });

describe("describeCleanUpDisabledHint and listCleanupCandidates", () => {
  it("returns disabled hint only when offline, and lists idle ephemeral ready/failed workspaces", () => {
    expect(describeCleanUpDisabledHint("atlas", true)).toBeNull();
    expect(describeCleanUpDisabledHint("atlas", false)).toBe(
      "atlas is offline. Cleaning up needs it online.",
    );

    const workspaces = [
      buildIdle(10, 5),
      buildIdle(11, 5, { status: "failed" }),
      buildIdle(12, 5, { runnerId: uuid(2) }),
      buildIdle(13, 5, { kind: "primary" }),
      buildIdle(14, 5, { status: "disposing" }),
      buildIdle(15, 5, { status: "deleted" }),
      buildIdle(16, 5, { sessionIds: [uuid(900)] }),
      buildIdle(17, 5, {}, 6),
      buildIdle(18, 5, {}, 7),
    ];
    expect(listCleanupCandidates(workspaces, RUNNER, NOW).map((workspace) => workspace.id)).toEqual(
      [uuid(10), uuid(11), uuid(18)],
    );
  });
});

describe("describeCleanupDialog", () => {
  const big = buildIdle(10, 30);
  const small = buildIdle(11, 11);
  const stale = buildIdle(12, 20);
  const archivedOnly = buildIdle(13, 5);
  const unused = buildIdle(14, 50);
  const threads = [
    buildThread(101, big),
    buildThread(102, big, { isArchived: true }),
    buildThread(103, small),
    buildThread(104, stale),
    buildThread(105, stale, { isDone: false }),
    buildThread(106, archivedOnly, { isArchived: true }),
  ];
  const snapshot = buildCleanupSnapshot(
    "atlas",
    [big, small, stale, archivedOnly, unused],
    threads,
    NOW,
  );

  it("groups workspaces by Done state, formats rows, computes initial/custom/empty ticks and cleanup plan", () => {
    const dialog = describeCleanupDialog(snapshot, snapshot.initialTicked);
    expect(dialog.head).toBe("Clean up atlas");
    expect(
      dialog.groups.map((group) => ({
        title: group.title,
        hint: group.hint,
        rows: group.rows.map((row) => row.workspaceId),
      })),
    ).toEqual([
      {
        title: "Threads Done",
        hint: "Not used for a week or more, and every thread in them is Done.",
        rows: [uuid(10), uuid(11), uuid(13)],
      },
      {
        title: "Threads not Done",
        hint: "Some threads here are not Done. Removing marks them Done and archives them.",
        rows: [uuid(12)],
      },
    ]);
    expect(dialog.foot).toBe(
      "Everything in these workspaces is deleted, files you never committed included.",
    );
    expect(dialog.empty).toBeNull();
    expect(dialog.groups.map((group) => group.checked)).toEqual(["all", "none"]);
    expect(dialog.button).toEqual({
      label: "Archive and remove 3, frees 46 GB",
      disabled: false,
      hint: null,
    });
    expect(dialog.plan?.threadIds).toEqual([uuid(101), uuid(103)]);
    expect(
      dialog.plan?.rows.map((row) => [row.workspaceId, row.expectedLastUsedAt, row.freesBytes]),
    ).toEqual([
      [uuid(10), daysAgo(10), 30 * GB],
      [uuid(11), daysAgo(10), 11 * GB],
      [uuid(13), daysAgo(10), 5 * GB],
    ]);

    const unticked = describeCleanupDialog(snapshot, new Set());
    expect(unticked.groups[0]!.rows[0]!).toMatchObject({
      name: "Thread 101",
      freesText: "30 GB",
      lastUsedText: "1 week ago",
      expectedLastUsedAt: daysAgo(10),
    });
    expect(unticked.button).toEqual({ label: "Archive and remove", disabled: true, hint: null });
    expect(unticked.plan).toBeNull();

    const custom = describeCleanupDialog(snapshot, new Set([uuid(12), uuid(10)]));
    expect(custom.button.label).toBe("Archive and remove 2, frees 50 GB");
    expect(custom.groups.map((group) => group.checked)).toEqual(["some", "all"]);
    expect(custom.groups[1]!.summary).toBe("1 · frees 20 GB");
  });

  it("enforces 500 unarchived thread cap, 200-row cap, unmeasured sorting, empty state, and null lastUsedAt", () => {
    const heavy = buildIdle(20, 9);
    const light = buildIdle(21, 8);
    const crowd = Array.from({ length: 501 }, (_, index) => buildThread(1000 + index, heavy));
    const crowdSnapshot = buildCleanupSnapshot(
      "atlas",
      [heavy, light],
      [...crowd, buildThread(2000, light)],
      NOW,
    );
    const tooMany = describeCleanupDialog(crowdSnapshot, new Set([heavy.id]));
    expect(tooMany.button).toEqual({
      label: "Archive and remove 1, frees 9 GB",
      disabled: true,
      hint: "Tick fewer: one cleanup archives at most 500 threads.",
    });
    expect(tooMany.plan).toBeNull();
    expect(describeCleanupDialog(crowdSnapshot, new Set([light.id])).button.disabled).toBe(false);

    const mixedArchived = Array.from({ length: 500 }, (_, index) =>
      buildThread(1000 + index, heavy, { isArchived: index < 400 }),
    );
    expect(
      describeCleanupDialog(
        buildCleanupSnapshot("atlas", [heavy], mixedArchived, NOW),
        new Set([heavy.id]),
      ).button.disabled,
    ).toBe(false);

    const manyWorkspaces = Array.from({ length: 205 }, (_, index) =>
      buildIdle(3000 + index, index + 1),
    );
    const crowded = buildCleanupSnapshot(
      "atlas",
      manyWorkspaces,
      manyWorkspaces.map((workspace, index) => buildThread(5000 + index, workspace)),
      NOW,
    );
    expect(crowded.rows).toHaveLength(200);
    expect(crowded.rows[0]!.freesBytes).toBe(205 * GB);
    expect(crowded.rows.at(-1)!.freesBytes).toBe(6 * GB);

    const unmeasured = buildIdle(30, null);
    const measured = buildIdle(31, 4);
    const mixed = buildCleanupSnapshot(
      "atlas",
      [unmeasured, measured],
      [buildThread(301, unmeasured), buildThread(302, measured)],
      NOW,
    );
    const mixedDialog = describeCleanupDialog(mixed, mixed.initialTicked);
    expect(mixedDialog.groups[0]!.rows.map((row) => row.workspaceId)).toEqual([
      measured.id,
      unmeasured.id,
    ]);
    expect(mixedDialog.button.label).toBe("Archive and remove 2, frees 4 GB");
    expect(mixedDialog.plan!.rows[1]!.freesBytes).toBeNull();

    const empty = buildCleanupSnapshot("atlas", [unused], [], NOW);
    const emptyDialog = describeCleanupDialog(empty, empty.initialTicked);
    expect(emptyDialog.empty).toBe(
      "Nothing to clean up. Every workspace here was used in the last 7 days.",
    );
    expect(emptyDialog.groups).toEqual([]);
    expect(emptyDialog.foot).toBeNull();
    expect(emptyDialog.button.disabled).toBe(true);

    const none = buildIdle(40, 3, { lastUsedAt: null });
    const once = buildCleanupSnapshot("atlas", [none], [buildThread(401, none)], NOW);
    expect(
      describeCleanupDialog(once, once.initialTicked).plan!.rows[0]!.expectedLastUsedAt,
    ).toBeNull();
  });
});

describe("archiveAndRemoveWorkspaces and requestRemovals", () => {
  const archivedOnWire = (id: string, kind: Session["kind"] = "thread"): Session => ({
    ...buildSession({ id, kind, archived: { at: daysAgo(0), by: "user" } }),
    permissionProfileId: uuid(7001),
    providerAccountId: uuid(7002),
    runnerId: uuid(7003),
    projectId: null,
  });

  const plan: CleanupPlan = {
    threadIds: [uuid(101), uuid(103)],
    rows: buildCleanupSnapshot(
      "atlas",
      [buildIdle(10, 30), buildIdle(11, 11, { lastUsedAt: null })],
      [buildThread(101, buildIdle(10, 30)), buildThread(103, buildIdle(11, 11))],
      NOW,
    ).rows,
  };

  const buildController = (archive: Handler, dispose: Handler) => {
    const api = createApiStub({
      "POST /api/v1/sessions/archive": archive,
      "POST /api/v1/workspaces/dispose": dispose,
    });
    return { api, client: createClient({ baseUrl: "http://127.0.0.1:4937", fetch: api.fetch }) };
  };

  const archiveAll: Handler = (call) => ({
    body: (call.body as { sessionIds: string[] }).sessionIds.map((id) => archivedOnWire(id)),
  });

  it("archives threads then disposes workspaces, handles refused/unknown removals, skips empty archive, and counts only threads", async () => {
    const { api, client } = buildController(archiveAll, (call) => ({
      body: {
        results: (call.body as { items: { workspaceId: string }[] }).items.map((item) => ({
          workspaceId: item.workspaceId,
          outcome: "requested",
        })),
      },
    }));
    expect(await archiveAndRemoveWorkspaces(client, plan)).toEqual({
      status: "archived",
      archivedCount: 2,
      removal: {
        status: "started",
        results: [
          { workspaceId: uuid(10), outcome: "requested" },
          { workspaceId: uuid(11), outcome: "requested" },
        ],
      },
    });
    expect(api.calls.map((call) => [call.path, call.body])).toEqual([
      ["/api/v1/sessions/archive", { sessionIds: [uuid(101), uuid(103)] }],
      [
        "/api/v1/workspaces/dispose",
        {
          items: [
            { workspaceId: uuid(10), expectedLastUsedAt: daysAgo(10) },
            { workspaceId: uuid(11) },
          ],
        },
      ],
    ]);

    const refusedResults = [
      { workspaceId: uuid(10), outcome: "refused", message: "Stop sessions 01a0 first." },
      { workspaceId: uuid(11), outcome: "refused", message: "A process had a file open." },
    ];
    expect(
      await archiveAndRemoveWorkspaces(
        buildController(archiveAll, { body: { results: refusedResults } }).client,
        plan,
      ),
    ).toEqual({
      status: "archived",
      archivedCount: 2,
      removal: { status: "started", results: refusedResults },
    });

    const withAgent = buildController(
      { body: [archivedOnWire(uuid(101)), archivedOnWire(uuid(500), "agent")] },
      { body: { results: [{ workspaceId: uuid(10), outcome: "requested" }] } },
    );
    expect(
      await archiveAndRemoveWorkspaces(withAgent.client, { ...plan, rows: [plan.rows[0]!] }),
    ).toMatchObject({ archivedCount: 1 });

    const skipArchive = buildController(archiveAll, {
      body: { results: [{ workspaceId: uuid(10), outcome: "requested" }] },
    });
    expect(
      await archiveAndRemoveWorkspaces(skipArchive.client, {
        threadIds: [],
        rows: [plan.rows[0]!],
      }),
    ).toMatchObject({ status: "archived", archivedCount: 0 });
    expect(skipArchive.api.calls.map((call) => call.path)).toEqual(["/api/v1/workspaces/dispose"]);

    const disposeFails = buildController(archiveAll, {
      status: 500,
      body: buildErrorBody("internal", "The controller is restarting."),
    });
    expect(await archiveAndRemoveWorkspaces(disposeFails.client, plan)).toEqual({
      status: "archived",
      archivedCount: 2,
      removal: { status: "removalUnknown", message: "The controller is restarting." },
    });
  });

  it("stops before disposal on archive refusal, unreadable body, 500, or network error", async () => {
    const refused = buildController(
      {
        status: 409,
        body: buildErrorBody("invalid_state", "Thread 103 is working. Stop it first."),
      },
      { body: { results: [] } },
    );
    expect(await archiveAndRemoveWorkspaces(refused.client, plan)).toEqual({
      status: "archiveFailed",
      message: "Thread 103 is working. Stop it first.",
    });
    expect(refused.api.calls.map((call) => call.path)).toEqual(["/api/v1/sessions/archive"]);

    const unreadable = buildController({ body: { archived: "yes" } }, { body: { results: [] } });
    expect((await archiveAndRemoveWorkspaces(unreadable.client, plan)).status).toBe(
      "archiveFailed",
    );
    expect(unreadable.api.calls.map((call) => call.path)).toEqual(["/api/v1/sessions/archive"]);

    const internal = buildController(
      { status: 500, body: buildErrorBody("internal", "The controller failed.") },
      { body: { results: [] } },
    );
    expect((await archiveAndRemoveWorkspaces(internal.client, plan)).status).toBe("archiveFailed");

    const network = buildController(
      () => {
        throw new Error("network down");
      },
      { body: { results: [] } },
    );
    const netResult = await archiveAndRemoveWorkspaces(network.client, plan);
    if (netResult.status !== "archiveFailed")
      throw new Error(`Unexpected status ${netResult.status}`);
    expect(netResult.message).toMatch(
      /^Could not confirm that the threads were archived: .+[^.]\. Check them before you try again\.$/,
    );
  });

  it("sends disposal requests directly via requestRemovals and returns removalUnknown on error", async () => {
    const api = createApiStub({
      "POST /api/v1/workspaces/dispose": { body: { results: [] } },
    });
    const client = createClient({ baseUrl: "http://127.0.0.1:4937", fetch: api.fetch });
    await requestRemovals(client, plan.rows);
    expect(api.calls.map((call) => [call.path, call.body])).toEqual([
      [
        "/api/v1/workspaces/dispose",
        {
          items: [
            { workspaceId: uuid(10), expectedLastUsedAt: daysAgo(10) },
            { workspaceId: uuid(11) },
          ],
        },
      ],
    ]);

    const failingApi = createApiStub({
      "POST /api/v1/workspaces/dispose": {
        status: 500,
        body: buildErrorBody("internal", "The controller is restarting."),
      },
    });
    const failingClient = createClient({
      baseUrl: "http://127.0.0.1:4937",
      fetch: failingApi.fetch,
    });
    expect(await requestRemovals(failingClient, plan.rows)).toEqual({
      status: "removalUnknown",
      message: "The controller is restarting.",
    });
  });
});
