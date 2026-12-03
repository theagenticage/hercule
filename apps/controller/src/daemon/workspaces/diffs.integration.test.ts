/**
 * Tests `workspace.readChanges` and `workspace.readFileDiff` end to end over
 * HTTP and a scripted runner socket: the frame the controller sends, how the
 * runner's answer is passed on, every refusal before a frame is sent, and the
 * Change Totals a workspace report stores.
 */
import { describe, expect, it, vi } from "vitest";
import type { ChangeTotals, FileDiff, Workspace, WorkspaceChanges } from "@hercule/contract";
import type { WorkspaceChangesRequest, WorkspaceFileDiffRequest } from "@hercule/protocol";
import { get } from "../../http/testing";
import {
  createProfile,
  readSessionToken,
  spawnSessionOrFail,
  waitForFrames,
  waitForRunnerGone,
  waitForStartFrames,
  waitUntil,
  WAIT_DEADLINE_MS,
  type Arranged,
} from "../../sessions/testing";
import {
  createRepo,
  provisionWorkspaceOrFail,
  readErrorCode,
  readWorkspace,
  reportWorkspaceReady,
  withFleet,
} from "../../workspaces/testing";

vi.setConfig({ testTimeout: WAIT_DEADLINE_MS * 2 + 10_000 });

const SHA = "4a2878026ad8bffbd127b61136665ef3bd97d669";

const CHANGES = {
  scope: { kind: "branch" },
  base: SHA,
  head: "f".repeat(40),
  files: [
    {
      path: "src/app.ts",
      previousPath: null,
      change: "modified",
      additions: 2,
      deletions: 1,
      binary: false,
    },
  ],
  additions: 2,
  deletions: 1,
  truncated: false,
  commits: [{ sha: SHA, subject: "Start", authoredAt: "2026-12-03T10:00:00.000Z" }],
} as const;

const FILE: FileDiff = {
  path: "src/app.ts",
  previousPath: null,
  change: "modified",
  additions: 2,
  deletions: 1,
  binary: false,
  patch: "@@ -1 +1,2 @@\n-a\n+b\n+c\n",
};

/** Provisions a main workspace of a new repo and reports it ready, with its one checkout. */
const makeReadyPrimary = async (arranged: Arranged): Promise<Workspace> => {
  const resourceId = await createRepo(arranged, `https://github.com/acme/${crypto.randomUUID()}`);
  const opened = await provisionWorkspaceOrFail(arranged, {
    resourceId,
    runnerId: arranged.runnerId,
  });
  return reportWorkspaceReady(arranged, opened.id);
};

/**
 * Spawns a Thread on a profile that holds only `workspace.read`, in a new
 * workspace with a checkout of two repos. Returns the ready workspace and
 * the session token the runner received.
 */
const spawnReaderInTwoRepos = async (
  arranged: Arranged,
): Promise<{ readonly workspace: Workspace; readonly token: string }> => {
  const profile = await createProfile(arranged, "change reader", ["workspace.read"]);
  const resourceIds = [
    await createRepo(arranged, `https://github.com/acme/${crypto.randomUUID()}`),
    await createRepo(arranged, `https://github.com/acme/${crypto.randomUUID()}`),
  ];
  const session = await spawnSessionOrFail(arranged, {
    prompt: "hello",
    permissionProfileId: profile.id,
    workspace: { kind: "ephemeral", checkouts: resourceIds.map((resourceId) => ({ resourceId })) },
  });
  const workspace = await reportWorkspaceReady(arranged, String(session.workspaceId));
  const [start] = await waitForStartFrames(arranged, session.id, 1);
  return { workspace, token: readSessionToken(start!) };
};

const readChanges = (arranged: Arranged, workspaceId: string, query = "", token = arranged.token) =>
  get(arranged.harness.base, `/api/v1/workspaces/${workspaceId}/changes${query}`, token);

const readFileDiff = (
  arranged: Arranged,
  workspaceId: string,
  query: string,
  token = arranged.token,
) => get(arranged.harness.base, `/api/v1/workspaces/${workspaceId}/file-diff${query}`, token);

/** Waits for the `count`-th frame tagged `tag`, and returns it. */
const waitForRequest = async <T extends WorkspaceChangesRequest | WorkspaceFileDiffRequest>(
  arranged: Arranged,
  tag: T["_tag"],
  count: number,
): Promise<T> => (await waitForFrames<T>(arranged.wire, tag, count))[count - 1]!;

/** Counts the frames tagged `tag` the runner has been sent so far. */
const countFrames = (arranged: Arranged, tag: string): number =>
  arranged.wire.frames.filter((frame) => frame._tag === tag).length;

describe("workspace.readChanges", () => {
  it("asks the runner for the only checkout's default scope and passes on its answer", async () => {
    await withFleet(async (arranged) => {
      const workspace = await makeReadyPrimary(arranged);
      const checkoutId = workspace.checkouts[0]!.checkoutId;

      const response = readChanges(arranged, workspace.id);
      const request = await waitForRequest<WorkspaceChangesRequest>(
        arranged,
        "workspaceChangesRequest",
        1,
      );
      expect(request).toMatchObject({ workspaceId: workspace.id, checkoutId, scope: null });
      arranged.wire.send({
        _tag: "workspaceChangesReport",
        requestId: request.requestId,
        result: { _tag: "read", changes: { checkoutId, ...CHANGES } },
      });

      const answered = await response;
      expect(answered.status, await answered.clone().text()).toBe(200);
      expect((await answered.json()) as WorkspaceChanges).toEqual({ checkoutId, ...CHANGES });
    });
  });

  it("passes the runner's failure on as invalid_state with its message", async () => {
    await withFleet(async (arranged) => {
      const workspace = await makeReadyPrimary(arranged);

      const response = readChanges(arranged, workspace.id, "?scope=branch");
      const request = await waitForRequest<WorkspaceChangesRequest>(
        arranged,
        "workspaceChangesRequest",
        1,
      );
      expect(request.scope).toEqual({ kind: "branch" });
      arranged.wire.send({
        _tag: "workspaceChangesReport",
        requestId: request.requestId,
        result: { _tag: "failed", message: "The branch scope has no base on this checkout." },
      });

      const answered = await response;
      const body = (await answered.json()) as { error: { code: string; message: string } };
      expect(body.error).toEqual({
        code: "invalid_state",
        message: "The branch scope has no base on this checkout.",
      });
    });
  });

  it("does not pass on an answer about another checkout than the one asked for", async () => {
    await withFleet(async (arranged) => {
      const workspace = await makeReadyPrimary(arranged);

      const response = readChanges(arranged, workspace.id);
      const request = await waitForRequest<WorkspaceChangesRequest>(
        arranged,
        "workspaceChangesRequest",
        1,
      );
      arranged.wire.send({
        _tag: "workspaceChangesReport",
        requestId: request.requestId,
        result: {
          _tag: "read",
          changes: { checkoutId: "0199e0e7-0000-7000-8000-0000000000ff", ...CHANGES },
        },
      });

      const answered = await response;
      const body = (await answered.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("invalid_state");
      expect(body.error.message).toMatch(/^The workspace's runner answered about another checkout/);
    });
  });

  it("refuses, sending no frame, every query it cannot read", async () => {
    await withFleet(async (arranged) => {
      const primary = await makeReadyPrimary(arranged);
      const { workspace: twoRepos } = await spawnReaderInTwoRepos(arranged);
      const unknownId = "0199e0e7-0000-7000-8000-0000000000ee";

      const refusals: ReadonlyArray<readonly [string, string, string]> = [
        [twoRepos.id, "", "validation"],
        [primary.id, `?commit=${SHA}`, "validation"],
        [primary.id, "?scope=uncommitted&commit=" + SHA, "validation"],
        [primary.id, "?scope=commit", "validation"],
        [primary.id, "?commit=HEAD", "validation"],
        [primary.id, `?checkoutId=${unknownId}`, "not_found"],
        [unknownId, "", "not_found"],
      ];
      for (const [workspaceId, query, code] of refusals) {
        expect(await readErrorCode(await readChanges(arranged, workspaceId, query)), query).toBe(
          code,
        );
      }
      expect(countFrames(arranged, "workspaceChangesRequest")).toBe(0);
    });
  });

  it("refuses a workspace that is not ready, without asking the runner", async () => {
    await withFleet(async (arranged) => {
      const resourceId = await createRepo(arranged, "https://github.com/acme/not-ready");
      const provisioning = await provisionWorkspaceOrFail(arranged, {
        resourceId,
        runnerId: arranged.runnerId,
      });

      const response = await readChanges(arranged, provisioning.id);
      const body = (await response.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("invalid_state");
      expect(body.error.message).toContain("provisioning");
      expect(countFrames(arranged, "workspaceChangesRequest")).toBe(0);
    });
  });

  it("refuses when the runner is offline", async () => {
    await withFleet(async (arranged) => {
      const workspace = await makeReadyPrimary(arranged);
      arranged.wire.close();
      await waitForRunnerGone(arranged);

      const response = await readChanges(arranged, workspace.id);
      const body = (await response.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("invalid_state");
      expect(body.error.message).toContain("offline");
    });
  });

  it("gives up after 10 seconds when the runner does not answer", async () => {
    await withFleet(async (arranged) => {
      const workspace = await makeReadyPrimary(arranged);
      const started = Date.now();

      const response = await readChanges(arranged, workspace.id);
      const body = (await response.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("invalid_state");
      expect(body.error.message).toContain("10 seconds");
      expect(Date.now() - started).toBeGreaterThanOrEqual(9_900);
      expect(countFrames(arranged, "workspaceChangesRequest")).toBe(1);
    });
  });
});

describe("workspace.readFileDiff", () => {
  it("lets a session with workspace.read read one file of a named checkout in one commit", async () => {
    await withFleet(async (arranged) => {
      const { workspace, token } = await spawnReaderInTwoRepos(arranged);
      const checkoutId = workspace.checkouts[1]!.checkoutId;

      const response = readFileDiff(
        arranged,
        workspace.id,
        `?checkoutId=${checkoutId}&scope=commit&commit=${SHA}&path=src%2Fapp.ts`,
        token,
      );
      const request = await waitForRequest<WorkspaceFileDiffRequest>(
        arranged,
        "workspaceFileDiffRequest",
        1,
      );
      expect(request).toMatchObject({
        workspaceId: workspace.id,
        checkoutId,
        scope: { kind: "commit", sha: SHA },
        path: "src/app.ts",
      });
      arranged.wire.send({
        _tag: "workspaceFileDiffReport",
        requestId: request.requestId,
        result: { _tag: "read", file: FILE },
      });

      const answered = await response;
      expect(answered.status, await answered.clone().text()).toBe(200);
      expect(await answered.json()).toEqual(FILE);
    });
  });

  it("refuses a path that leaves the checkout, and a missing path", async () => {
    await withFleet(async (arranged) => {
      const workspace = await makeReadyPrimary(arranged);
      for (const query of ["?path=..%2Fsecret", "?path=%2Fetc%2Fpasswd", ""]) {
        expect(await readErrorCode(await readFileDiff(arranged, workspace.id, query)), query).toBe(
          "validation",
        );
      }
      expect(countFrames(arranged, "workspaceFileDiffRequest")).toBe(0);
    });
  });
});

describe("a checkout's Change Totals", () => {
  it("are stored from a report, kept when a report leaves them out, and cleared by null", async () => {
    await withFleet(async (arranged) => {
      const workspace = await makeReadyPrimary(arranged);
      const checkoutId = workspace.checkouts[0]!.checkoutId;
      expect(workspace.checkouts[0]!.changeTotals).toBeNull();
      const totals = { files: 4, additions: 40, deletions: 2, unpushed: 1 };
      let minute = 10;

      const report = async (changeTotals?: ChangeTotals | null) => {
        minute += 1;
        const observedAt = `2026-12-03T10:${String(minute)}:00.000Z`;
        arranged.wire.send({
          _tag: "workspaceReport",
          workspaceId: workspace.id,
          status: "ready",
          observedAt,
          available: true,
          checkouts: [
            {
              checkoutId,
              branch: "main",
              branches: ["main"],
              defaultBranch: "main",
              ...(changeTotals === undefined ? {} : { changeTotals }),
            },
          ],
        });
        return await waitUntil("recorded the observation", async () => {
          const one = await readWorkspace(arranged, workspace.id);
          return one.observedAt === observedAt ? one.checkouts[0]!.changeTotals : undefined;
        });
      };

      expect(await report(totals)).toEqual(totals);
      expect(await report()).toEqual(totals);
      expect(await report({ ...totals, unpushed: null })).toEqual({ ...totals, unpushed: null });
      expect(await report(null)).toBeNull();
    });
  });

  it("are cleared by a fresh observation that finds the workspace unavailable and lists no checkout", async () => {
    await withFleet(async (arranged) => {
      const workspace = await makeReadyPrimary(arranged);
      const checkoutId = workspace.checkouts[0]!.checkoutId;
      const totals = { files: 4, additions: 40, deletions: 2, unpushed: 1 };
      const checkout = { checkoutId, branch: "main", branches: ["main"], defaultBranch: "main" };
      arranged.wire.send({
        _tag: "workspaceReport",
        workspaceId: workspace.id,
        status: "ready",
        observedAt: "2026-12-03T10:20:00.000Z",
        available: true,
        checkouts: [{ ...checkout, changeTotals: totals }],
      });
      await waitUntil("stored the totals", async () =>
        (await readWorkspace(arranged, workspace.id)).checkouts[0]!.changeTotals === null
          ? undefined
          : true,
      );

      arranged.wire.send({
        _tag: "workspaceReport",
        workspaceId: workspace.id,
        status: "failed",
        observedAt: "2026-12-03T10:21:00.000Z",
        available: false,
        checkouts: [],
        message: "The recorded workspace checkout or Git repository is unavailable.",
      });
      const after = await waitUntil("recorded the unavailable observation", async () => {
        const one = await readWorkspace(arranged, workspace.id);
        return one.observedAt === "2026-12-03T10:21:00.000Z" ? one : undefined;
      });
      expect(after.checkouts[0]!.changeTotals).toBeNull();
    });
  });
});
