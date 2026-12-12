/**
 * Tests the decisions behind archiving rows: when a row cannot be archived,
 * which rows "Archive all" takes from the Done shelf and which it leaves,
 * the words of the confirmation, and `archiveRows`, which completes the
 * rows' Threads, packs whole rows under the limit of one call, archives
 * them and words the toast, against a stub controller.
 */
import { MAX_SESSION_WORKSPACE_IDS, type Session } from "@hercule/contract";
import { describe, expect, it } from "vitest";
import { buildProviderAccount, ANTHROPIC_IDENTITY } from "../providers.testing";
import { buildErrorBody, createApiStub, type Handler } from "../api-stub";
import { createClient } from "../client";
import {
  archiveRows,
  buildArchiveTitle,
  findArchiveAllBlockReason,
  findArchiveBlockReason,
  planArchiveAll,
  type ArchivePlan,
} from "./archive";
import type { GroupRow } from "./group-row";
import { prepareSessionPresentation } from "./session-presentation";
import { MOSS, WEBSHOP, WEBSHOP_PROJECT, buildSession } from "./workspaces.testing";

/** Returns a timestamp `minute` minutes after 09:00. */
const at = (minute: number): string =>
  new Date(Date.parse("2026-09-10T09:00:00.000Z") + minute * 60_000).toISOString();

/** Returns a Thread in no workspace, so a row of its own, marked Done at minute `doneMinute`. */
const doneThread = (id: string, doneMinute: number, over: Partial<Session> = {}): Session =>
  buildSession({
    id,
    projectId: WEBSHOP_PROJECT.id,
    title: `Thread ${id}`,
    createdAt: at(0),
    done: { at: at(doneMinute), by: "user" },
    ...over,
  });

/** Returns the rows of `sessions`, in the order the sidebar's presentation holds them. */
const describeRows = (sessions: readonly Session[]): readonly GroupRow[] =>
  prepareSessionPresentation({
    listedSessions: sessions,
    openSession: null,
    projects: [WEBSHOP_PROJECT],
    workspaces: [],
    resources: [WEBSHOP],
    runners: [MOSS],
    accounts: [buildProviderAccount(ANTHROPIC_IDENTITY)],
  }).groupRows;

/** Returns the one row `sessions` form. */
const describeRow = (sessions: readonly Session[]): GroupRow => describeRows(sessions)[0]!;

describe("archive planning and titles", () => {
  it("blocks archiving rows with working or waiting sessions, and allows idle or exited ones", () => {
    expect(findArchiveBlockReason(describeRow([doneThread("t-1", 5)]))).toBeNull();
    expect(
      findArchiveBlockReason(describeRow([doneThread("t-1", 5, { status: "exited" })])),
    ).toBeNull();

    for (const status of ["queued", "starting", "busy"] as const) {
      const row = describeRow([doneThread("t-1", 5, { title: "Ship v2.4", status })]);
      expect(findArchiveBlockReason(row), status).toBe("Ship v2.4 is working. Stop it first.");
    }

    const waiting = doneThread("t-1", 5, {
      status: "busy",
      openRequests: [
        {
          requestId: "r-1",
          itemId: "tool-1",
          decisions: ["allow", "deny"],
          kind: "command_approval",
          detail: { command: "git push" },
        },
      ],
    });
    expect(findArchiveBlockReason(describeRow([waiting]))).not.toBeNull();
  });

  it("plans Done rows oldest first, skipping non-Done and working rows and keeping multi-thread rows together", () => {
    const ordered = planArchiveAll(
      describeRows([doneThread("t-new", 30), doneThread("t-old", 10), doneThread("t-mid", 20)]),
    );
    expect(ordered.rows.map((row) => row.leadId)).toEqual(["t-old", "t-mid", "t-new"]);
    expect(ordered).toMatchObject({ skippedWorking: 0, leftOver: 0 });

    const open = buildSession({ id: "t-open", projectId: WEBSHOP_PROJECT.id, createdAt: at(0) });
    const filtered = planArchiveAll(describeRows([open, doneThread("t-1", 5)]));
    expect(filtered.rows.map((row) => row.leadId)).toEqual(["t-1"]);
    expect(filtered.skippedWorking).toBe(0);

    const skipped = planArchiveAll(
      describeRows([
        doneThread("t-1", 5),
        doneThread("t-busy", 6, { status: "busy" }),
        doneThread("t-queued", 7, { status: "queued" }),
      ]),
    );
    expect(skipped.rows.map((row) => row.leadId)).toEqual(["t-1"]);
    expect(skipped.skippedWorking).toBe(2);

    const grouped = planArchiveAll(
      describeRows([
        doneThread("t-1", 5, { workspaceId: "w-1" }),
        doneThread("t-2", 6, { workspaceId: "w-1", createdAt: at(1) }),
      ]),
    );
    expect(grouped.rows).toHaveLength(1);
    expect(grouped.rows[0]!.threadIds).toEqual(["t-1", "t-2"]);

    const allWorking = planArchiveAll(describeRows([doneThread("t-1", 5, { status: "busy" })]));
    expect(allWorking).toMatchObject({ rows: [], skippedWorking: 1, leftOver: 0 });
  });

  it("caps planArchiveAll at 500 threads across whole rows and formats archive confirmation titles", () => {
    const older = Array.from({ length: 498 }, (_, index) =>
      doneThread(`t-${String(index)}`, 1 + index / 1000),
    );
    const big = [
      doneThread("big-1", 50, { workspaceId: "w-big" }),
      doneThread("big-2", 50, { workspaceId: "w-big", createdAt: at(1) }),
      doneThread("big-3", 50, { workspaceId: "w-big", createdAt: at(2) }),
    ];
    const newest = doneThread("t-newest", 60);
    // 498 Threads fit; the 3 of the big row would make 501, and the newest row waits behind it.
    const wholeRowCap = planArchiveAll(describeRows([...older, ...big, newest]));
    expect(wholeRowCap.rows).toHaveLength(498);
    expect(wholeRowCap.leftOver).toBe(2);

    const exactCap = planArchiveAll(
      describeRows(
        Array.from({ length: 501 }, (_, index) => doneThread(`t-${String(index)}`, index)),
      ),
    );
    expect(exactCap.rows).toHaveLength(500);
    expect(exactCap.leftOver).toBe(1);
    expect(exactCap.rows.at(-1)?.leadId).toBe("t-499");

    expect(buildArchiveTitle([describeRow([doneThread("t-1", 5, { title: "Ship v2.4" })])])).toBe(
      "Archive Ship v2.4?",
    );
    expect(buildArchiveTitle(describeRows([doneThread("t-1", 5), doneThread("t-2", 6)]))).toBe(
      "Archive 2 rows?",
    );
  });
});

describe("findArchiveAllBlockReason", () => {
  /** Returns the 501 Threads of one workspace, marked Done at minute `doneMinute`: one row that no call can take. */
  const oversizedRow = (doneMinute: number): readonly Session[] =>
    Array.from({ length: 501 }, (_, index) =>
      doneThread(`big-${String(index)}`, doneMinute, {
        workspaceId: "w-big",
        createdAt: at(index),
      }),
    );

  it("has no reason while Archive all takes a row", () => {
    expect(
      findArchiveAllBlockReason(planArchiveAll(describeRows([doneThread("t-1", 5)]))),
    ).toBeNull();
  });

  it("says each row works when every row on the shelf works", () => {
    const plan = planArchiveAll(describeRows([doneThread("t-1", 5, { status: "busy" })]));
    expect(findArchiveAllBlockReason(plan)).toBe(
      "No row can be archived now: each one is working.",
    );
  });

  it("says the oldest row is too large when it holds more than 500 Threads, not that rows work", () => {
    const plan = planArchiveAll(describeRows([...oversizedRow(5), doneThread("t-newer", 9)]));
    expect(findArchiveAllBlockReason(plan)).toBe(
      "No row can be archived here: the oldest one holds more than 500 threads.",
    );
  });

  it("names the oldest row not working when an older row works", () => {
    const plan = planArchiveAll(
      describeRows([doneThread("t-busy", 1, { status: "busy" }), ...oversizedRow(5)]),
    );
    expect(findArchiveAllBlockReason(plan)).toBe(
      "No row can be archived here: the oldest one not working holds more than 500 threads.",
    );
  });
});

describe("archiveRows", () => {
  /** Returns the canonical id the client accepts for the thing numbered `number`. */
  const uuid = (number: number): string =>
    `01a06d02-7400-7000-8000-${String(number).padStart(12, "0")}`;
  const W1 = uuid(9001);
  const W2 = uuid(9002);

  /** Returns `session` with the ids the fixture spells loosely made canonical, so the client accepts it from the controller. */
  const onWire = (session: Session): Session => ({
    ...session,
    permissionProfileId: uuid(7001),
    providerAccountId: uuid(7002),
    runnerId: uuid(7003),
    projectId: null,
  });

  const buildController = (workspaceThreads: readonly Session[] = [], archive?: Handler) => {
    const api = createApiStub({
      // Like the controller, answer only with the Threads of the workspaces the query names.
      "GET /api/v1/sessions": (call) => {
        const named = new URLSearchParams(call.search).getAll("workspaceId");
        return {
          body: {
            items: workspaceThreads
              .filter((thread) => named.includes(thread.workspaceId ?? ""))
              .map(onWire),
          },
        };
      },
      "POST /api/v1/sessions/archive":
        archive ??
        ((call) => ({
          body: (call.body as { sessionIds: string[] }).sessionIds.map((id) =>
            onWire(buildSession({ id, archived: { at: at(30), by: "user" } })),
          ),
        })),
    });
    return { api, client: createClient({ baseUrl: "http://127.0.0.1:4937", fetch: api.fetch }) };
  };

  const buildArchivePlan = (
    rows: readonly GroupRow[],
    over: Partial<ArchivePlan> = {},
  ): ArchivePlan => ({
    rows,
    skippedWorking: 0,
    leftOver: 0,
    ...over,
  });

  const readArchived = (api: ReturnType<typeof buildController>["api"]) =>
    api.calls
      .filter((call) => call.path === "/api/v1/sessions/archive")
      .map((call) => (call.body as { sessionIds: string[] }).sessionIds);

  it("archives workspace-less rows without reading, completes workspace threads, and formats notices", async () => {
    const noWs = buildController();
    const res1 = await archiveRows(
      noWs.client,
      buildArchivePlan([describeRow([doneThread(uuid(11), 5)])]),
    );
    expect(readArchived(noWs.api)).toEqual([[uuid(11)]]);
    expect(noWs.api.calls.some((call) => call.method === "GET")).toBe(false);
    expect(res1.sessions.map((session) => session.id)).toEqual([uuid(11)]);
    expect(res1.notice).toBe("Archived");

    const recent = doneThread(uuid(1), 20, { workspaceId: W1 });
    const old = doneThread(uuid(2), 1, { workspaceId: W1, createdAt: at(-1) });
    const singleWs = buildController([old, recent]);
    await archiveRows(singleWs.client, buildArchivePlan([describeRow([recent])]));
    const read = singleWs.api.calls.find((call) => call.method === "GET")!;
    expect(new URLSearchParams(read.search).getAll("workspaceId")).toEqual([W1]);
    expect(new URLSearchParams(read.search).get("archived")).toBe("false");
    expect(readArchived(singleWs.api)).toEqual([[uuid(1), uuid(2)]]);

    const first = doneThread(uuid(11), 5, { workspaceId: W1 });
    const second = doneThread(uuid(12), 6, { workspaceId: W2 });
    const hidden = doneThread(uuid(13), 1, { workspaceId: W2, createdAt: at(-1) });
    const multiWs = buildController([first, second, hidden]);
    const res2 = await archiveRows(multiWs.client, buildArchivePlan(describeRows([first, second])));
    const reads = multiWs.api.calls.filter((call) => call.method === "GET");
    expect(reads).toHaveLength(1);
    expect(new URLSearchParams(reads[0]!.search).getAll("workspaceId").toSorted()).toEqual([
      W1,
      W2,
    ]);
    expect(readArchived(multiWs.api)[0]!.toSorted()).toEqual([uuid(11), uuid(12), uuid(13)]);
    expect(res2.notice).toBe("Archived 2");

    const skippedNotice = await archiveRows(
      buildController().client,
      buildArchivePlan(describeRows([doneThread(uuid(11), 5), doneThread(uuid(12), 6)]), {
        skippedWorking: 2,
        leftOver: 1,
      }),
    );
    expect(skippedNotice.notice).toBe("Archived 2. 2 working rows skipped. 1 row left.");
  });

  it("chunks workspace lookups past MAX_SESSION_WORKSPACE_IDS and trims rows that exceed 500 threads after expansion", async () => {
    const rows = describeRows(
      Array.from({ length: MAX_SESSION_WORKSPACE_IDS + 1 }, (_, index) =>
        doneThread(uuid(100 + index), index, { workspaceId: uuid(5000 + index) }),
      ),
    );
    const hidden = doneThread(uuid(9), 1, { workspaceId: uuid(5000 + MAX_SESSION_WORKSPACE_IDS) });
    const chunked = buildController([hidden]);
    const res1 = await archiveRows(chunked.client, buildArchivePlan(rows));
    const reads = chunked.api.calls
      .filter((call) => call.method === "GET")
      .map((call) => new URLSearchParams(call.search));
    expect(reads.map((read) => read.getAll("workspaceId").length)).toEqual([
      MAX_SESSION_WORKSPACE_IDS,
      1,
    ]);
    expect(readArchived(chunked.api)).toHaveLength(1);
    expect(readArchived(chunked.api)[0]).toHaveLength(MAX_SESSION_WORKSPACE_IDS + 2);
    expect(res1.notice).toBe(`Archived ${String(MAX_SESSION_WORKSPACE_IDS + 1)}`);

    const { rows: fullPlanRows } = planArchiveAll(
      describeRows([
        ...Array.from({ length: 499 }, (_, index) => doneThread(uuid(100 + index), index)),
        doneThread(uuid(20), 600, { workspaceId: W1 }),
      ]),
    );
    // The sidebar holds one Thread of the last row, so the plan fits: 500. Its workspace holds a
    // second Thread the sidebar did not list, which makes 501.
    const extraHidden = doneThread(uuid(21), 1, { workspaceId: W1, createdAt: at(-1) });
    const trimmed = buildController([extraHidden]);
    const res2 = await archiveRows(trimmed.client, buildArchivePlan(fullPlanRows));
    expect(fullPlanRows).toHaveLength(500);
    expect(readArchived(trimmed.api)[0]).toHaveLength(499);
    expect(res2.notice).toBe("Archived 499. 1 row left.");
  });

  it("fails without archiving when the first row exceeds 500 threads, and propagates controller refusals", async () => {
    const lead = doneThread(uuid(22), 5, { workspaceId: W1 });
    const hidden = Array.from({ length: 500 }, (_, index) =>
      doneThread(uuid(1000 + index), 1, { workspaceId: W1 }),
    );
    const oversize = buildController(hidden);
    await expect(
      archiveRows(oversize.client, buildArchivePlan([describeRow([lead])])),
    ).rejects.toThrow("more threads than one archive can take");
    expect(readArchived(oversize.api)).toEqual([]);

    const refused = buildController([], {
      status: 409,
      body: buildErrorBody("invalid_state", "Thread one is working."),
    });
    await expect(
      archiveRows(refused.client, buildArchivePlan([describeRow([doneThread(uuid(11), 5)])])),
    ).rejects.toThrow("Thread one is working.");
  });
});
