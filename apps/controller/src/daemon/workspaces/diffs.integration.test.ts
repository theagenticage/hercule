/**
 * Tests `workspace.readChanges`, `workspace.readFileDiff` and
 * `workspace.readFileDiffs` end to end over HTTP and a scripted runner socket:
 * the frame the controller sends, how the runner's answer is passed on, every
 * refusal before a frame is sent, and the Change Totals a workspace report
 * stores.
 */
import { describe, expect, it, vi } from "vitest";
import type {
  ChangeTotals,
  FileDiff,
  FileDiffResult,
  Grant,
  Workspace,
  WorkspaceChanges,
} from "@hercule/contract";
import {
  FILE_DIFFS_CAPABILITY,
  type WorkspaceChangesRequest,
  type WorkspaceFileDiffRequest,
  type WorkspaceFileDiffsRequest,
} from "@hercule/protocol";
import { get, post } from "../../http/testing";
import {
  CURRENT_CAPABILITIES,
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
 * Spawns a Thread on a profile that holds only `grants`, in a new workspace
 * with a checkout of two repos. Returns the ready workspace and the session
 * token the runner received.
 */
const spawnInTwoRepos = async (
  arranged: Arranged,
  grants: ReadonlyArray<Grant> = ["workspace.read"],
): Promise<{ readonly workspace: Workspace; readonly token: string }> => {
  const profile = await createProfile(arranged, `holds ${grants.join(" ")}`, grants);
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

const readFileDiffs = (
  arranged: Arranged,
  workspaceId: string,
  body: unknown,
  token = arranged.token,
) => post(arranged.harness.base, `/api/v1/workspaces/${workspaceId}/file-diffs`, body, token);

/** Waits for the `count`-th frame tagged `tag`, and returns it. */
const waitForRequest = async <
  T extends WorkspaceChangesRequest | WorkspaceFileDiffRequest | WorkspaceFileDiffsRequest,
>(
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
      const { workspace: twoRepos } = await spawnInTwoRepos(arranged);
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
      const { workspace, token } = await spawnInTwoRepos(arranged);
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

/** The File Diff of a file `name` that was changed, for an answer that must tell files apart. */
const fileNamed = (name: string): FileDiff => ({ ...FILE, path: `src/${name}.ts` });

const WITHOUT_FILE_DIFFS = CURRENT_CAPABILITIES.filter(
  (capability) => capability !== FILE_DIFFS_CAPABILITY,
);

describe("workspace.readFileDiffs", () => {
  it("sends a runner that reads batches one frame for all paths and passes on its answer", async () => {
    await withFleet(async (arranged) => {
      const workspace = await makeReadyPrimary(arranged);
      const checkoutId = workspace.checkouts[0]!.checkoutId;
      const paths = ["src/a.ts", "src/b.ts", "src/c.ts"];

      const response = readFileDiffs(arranged, workspace.id, { scope: "uncommitted", paths });
      const request = await waitForRequest<WorkspaceFileDiffsRequest>(
        arranged,
        "workspaceFileDiffsRequest",
        1,
      );
      expect(request).toMatchObject({
        workspaceId: workspace.id,
        checkoutId,
        scope: { kind: "uncommitted" },
        paths,
      });
      // The runner stopped before the third file, and the second one did not change.
      const results: ReadonlyArray<FileDiffResult> = [
        { _tag: "read", file: fileNamed("a") },
        { _tag: "failed", path: "src/b.ts", message: "src/b.ts did not change in this scope." },
      ];
      arranged.wire.send({
        _tag: "workspaceFileDiffsReport",
        requestId: request.requestId,
        result: { _tag: "read", results },
      });

      const answered = await response;
      expect(answered.status, await answered.clone().text()).toBe(200);
      expect(await answered.json()).toEqual({ results });
      expect(countFrames(arranged, "workspaceFileDiffRequest")).toBe(0);
    });
  });

  it("asks a runner without batches for the first path only and answers it as a prefix of one", async () => {
    await withFleet(
      async (arranged) => {
        const workspace = await makeReadyPrimary(arranged);

        const response = readFileDiffs(arranged, workspace.id, {
          paths: ["a", "b", "c"].map((name) => `src/${name}.ts`),
        });
        const request = await waitForRequest<WorkspaceFileDiffRequest>(
          arranged,
          "workspaceFileDiffRequest",
          1,
        );
        expect(request.path).toBe("src/a.ts");
        arranged.wire.send({
          _tag: "workspaceFileDiffReport",
          requestId: request.requestId,
          result: { _tag: "read", file: fileNamed("a") },
        });

        const answered = await response;
        expect(answered.status, await answered.clone().text()).toBe(200);
        expect(await answered.json()).toEqual({
          results: [{ _tag: "read", file: fileNamed("a") }],
        });
        expect(countFrames(arranged, "workspaceFileDiffRequest")).toBe(1);
        expect(countFrames(arranged, "workspaceFileDiffsRequest")).toBe(0);
      },
      { capabilities: WITHOUT_FILE_DIFFS },
    );
  });

  it("passes the runner's whole-read failure on as invalid_state with its message and the diff-read-failed reason", async () => {
    await withFleet(async (arranged) => {
      const workspace = await makeReadyPrimary(arranged);

      const response = readFileDiffs(arranged, workspace.id, { paths: ["src/a.ts"] });
      const request = await waitForRequest<WorkspaceFileDiffsRequest>(
        arranged,
        "workspaceFileDiffsRequest",
        1,
      );
      arranged.wire.send({
        _tag: "workspaceFileDiffsReport",
        requestId: request.requestId,
        result: { _tag: "failed", message: "The branch scope has no base on this checkout." },
      });

      const body = (await (await response).json()) as { error: { code: string; message: string } };
      expect(body.error).toEqual({
        code: "invalid_state",
        message: "The branch scope has no base on this checkout.",
        details: { reason: "diff-read-failed" },
      });
    });
  });

  it("does not pass on an answer that names other paths than the ones asked for, or more of them", async () => {
    await withFleet(async (arranged) => {
      const workspace = await makeReadyPrimary(arranged);
      const answers: ReadonlyArray<ReadonlyArray<FileDiffResult>> = [
        [{ _tag: "read", file: fileNamed("other") }],
        [
          { _tag: "read", file: fileNamed("b") },
          { _tag: "read", file: fileNamed("a") },
        ],
        [
          { _tag: "read", file: fileNamed("a") },
          { _tag: "failed", path: "src/b.ts", message: "did not change" },
        ],
      ];
      for (const [index, results] of answers.entries()) {
        const response = readFileDiffs(arranged, workspace.id, { paths: ["src/a.ts"] });
        const request = await waitForRequest<WorkspaceFileDiffsRequest>(
          arranged,
          "workspaceFileDiffsRequest",
          index + 1,
        );
        arranged.wire.send({
          _tag: "workspaceFileDiffsReport",
          requestId: request.requestId,
          result: { _tag: "read", results },
        });

        const body = (await (await response).json()) as {
          error: { code: string; message: string };
        };
        expect(body.error.code, `answer ${String(index)}`).toBe("invalid_state");
        expect(body.error.message).toMatch(/^The workspace's runner answered about another/);
      }
    });
  });

  it("refuses, sending no frame, an empty, a too long and a repeating list of paths", async () => {
    await withFleet(async (arranged) => {
      const workspace = await makeReadyPrimary(arranged);
      const seventeen = Array.from({ length: 17 }, (_, index) => `src/${String(index)}.ts`);

      for (const paths of [[], seventeen, ["src/a.ts", "src/a.ts"], ["../secret"]]) {
        expect(
          await readErrorCode(await readFileDiffs(arranged, workspace.id, { paths })),
          JSON.stringify(paths),
        ).toBe("validation");
      }
      expect(countFrames(arranged, "workspaceFileDiffsRequest")).toBe(0);
      expect(countFrames(arranged, "workspaceFileDiffRequest")).toBe(0);
    });
  });

  it("is open to a session with workspace.read and closed to one without", async () => {
    await withFleet(async (arranged) => {
      const { workspace, token } = await spawnInTwoRepos(arranged);
      const checkoutId = workspace.checkouts[0]!.checkoutId;
      const writer = await spawnInTwoRepos(arranged, ["workspace.write"]);

      const denied = await readFileDiffs(
        arranged,
        writer.workspace.id,
        { checkoutId: writer.workspace.checkouts[0]!.checkoutId, paths: ["src/a.ts"] },
        writer.token,
      );
      expect(await readErrorCode(denied)).toBe("forbidden");
      expect(countFrames(arranged, "workspaceFileDiffsRequest")).toBe(0);

      const response = readFileDiffs(
        arranged,
        workspace.id,
        { checkoutId, paths: ["src/a.ts"] },
        token,
      );
      const request = await waitForRequest<WorkspaceFileDiffsRequest>(
        arranged,
        "workspaceFileDiffsRequest",
        1,
      );
      arranged.wire.send({
        _tag: "workspaceFileDiffsReport",
        requestId: request.requestId,
        result: { _tag: "read", results: [{ _tag: "read", file: fileNamed("a") }] },
      });
      expect((await response).status).toBe(200);
    });
  });
});

/** The diff read frames the runner has been sent so far, of every kind, in order. */
const listDiffRequests = (
  arranged: Arranged,
): ReadonlyArray<WorkspaceChangesRequest | WorkspaceFileDiffRequest | WorkspaceFileDiffsRequest> =>
  arranged.wire.frames.filter(
    (frame) =>
      frame._tag === "workspaceChangesRequest" ||
      frame._tag === "workspaceFileDiffRequest" ||
      frame._tag === "workspaceFileDiffsRequest",
  );

/** Answers a diff read frame of any kind as read. */
const answerRead = (
  arranged: Arranged,
  checkoutId: string,
  request: WorkspaceChangesRequest | WorkspaceFileDiffRequest | WorkspaceFileDiffsRequest,
): void => {
  const { requestId } = request;
  switch (request._tag) {
    case "workspaceChangesRequest":
      return arranged.wire.send({
        _tag: "workspaceChangesReport",
        requestId,
        result: { _tag: "read", changes: { checkoutId, ...CHANGES } },
      });
    case "workspaceFileDiffRequest":
      return arranged.wire.send({
        _tag: "workspaceFileDiffReport",
        requestId,
        result: { _tag: "read", file: { ...FILE, path: request.path } },
      });
    case "workspaceFileDiffsRequest":
      return arranged.wire.send({
        _tag: "workspaceFileDiffsReport",
        requestId,
        result: {
          _tag: "read",
          results: request.paths.map((path) => ({ _tag: "read", file: { ...FILE, path } })),
        },
      });
  }
};

/** Resolves with the first `count` of `responses` to settle, in the order they settled. */
const takeFirstSettled = (
  responses: ReadonlyArray<Promise<Response>>,
  count: number,
): Promise<ReadonlyArray<Response>> =>
  new Promise((resolve, reject) => {
    const settled: Array<Response> = [];
    for (const response of responses)
      response.then((answered) => {
        settled.push(answered);
        if (settled.length === count) resolve(settled);
      }, reject);
  });

describe("the turns of a runner's diff reads", () => {
  it("refuses at once, without a frame, the reads of every kind past 4 answering and 16 waiting, and sends a waiting one as each answer comes", async () => {
    await withFleet(async (arranged) => {
      const workspace = await makeReadyPrimary(arranged);
      const checkoutId = workspace.checkouts[0]!.checkoutId;

      const responses = [
        ...Array.from({ length: 5 }, () => readChanges(arranged, workspace.id)),
        ...Array.from({ length: 10 }, (_, index) =>
          readFileDiff(arranged, workspace.id, `?path=src/f${String(index)}.ts`),
        ),
        ...Array.from({ length: 10 }, (_, index) =>
          readFileDiffs(arranged, workspace.id, { paths: [`src/b${String(index)}.ts`] }),
        ),
      ];
      // Nothing is answered yet, so whichever 20 reads come first are admitted
      // and the other 5 are refused, before any answer.
      const refused = await takeFirstSettled(responses, 5);
      for (const response of refused) {
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({
          error: {
            code: "invalid_state",
            message:
              "The workspace's runner is busy reading other changes. Read the changes again in a moment.",
          },
        });
      }
      await waitUntil("sent 4 diff reads", () =>
        listDiffRequests(arranged).length === 4 ? true : undefined,
      );

      // Each answer ends a turn, and the next waiting read is sent.
      for (let answered = 0; answered < 20; answered++) {
        const request = await waitUntil(
          `sent diff read ${String(answered + 1)}`,
          () => listDiffRequests(arranged)[answered],
        );
        expect(listDiffRequests(arranged).length - answered).toBeLessThanOrEqual(4);
        answerRead(arranged, checkoutId, request);
      }

      const statuses = await Promise.all(
        responses.map(async (response) => (await response).status),
      );
      expect(statuses.filter((status) => status === 200)).toHaveLength(20);
      expect(statuses.filter((status) => status === 409)).toHaveLength(5);
      expect(listDiffRequests(arranged)).toHaveLength(20);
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
