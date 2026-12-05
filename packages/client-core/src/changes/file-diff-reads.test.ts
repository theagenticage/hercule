/**
 * Tests how File Diffs are read many to a request, `createFileDiffBatcher`,
 * and the check that a held File Diff may be older than the list,
 * `isFileDiffBehind`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient, type FetchLike } from "../client";
import { ApiError } from "../errors";
import {
  createFileDiffBatcher,
  getFileDiffBatcher,
  isFileDiffBehind,
  type FileDiffClient,
  type FileDiffTarget,
  type ReadFileDiff,
} from "./file-diff-reads";

const TARGET: FileDiffTarget = { workspaceId: "ws1", checkoutId: "co1", scope: undefined };

/** One `workspace.readFileDiffs` request the fake controller received, waiting for the test's answer. */
interface Request {
  readonly paths: readonly string[];
  readonly signal: AbortSignal;
  /** Answers with a result per path in `read`, in order; a path of `failed` fails, and any path after the last is left out. */
  readonly answer: (read: readonly string[], failed?: readonly string[]) => void;
  readonly reject: (error: unknown) => void;
}

/** Builds a client whose batch read records its requests, and whose single read answers at once. */
const buildClient = () => {
  const requests: Request[] = [];
  const singles: { path: string; signal: AbortSignal; resolve: () => void }[] = [];
  const workspace = {
    readFileDiffs: vi.fn(
      (
        request: { payload: { paths: readonly string[] } },
        options: { signal: AbortSignal },
      ): Promise<unknown> =>
        new Promise((resolve, reject) => {
          options.signal.addEventListener("abort", () => {
            reject(options.signal.reason as Error);
          });
          requests.push({
            paths: request.payload.paths,
            signal: options.signal,
            reject,
            answer: (read, failed = []) => {
              resolve({
                results: [...read, ...failed].map((path) =>
                  failed.includes(path)
                    ? { _tag: "failed", path, message: `${path} did not change.` }
                    : { _tag: "read", file: { path, revision: `r-${path}` } },
                ),
              });
            },
          });
        }),
    ),
    readFileDiff: vi.fn(
      (request: { query: { path: string } }, options: { signal: AbortSignal }): Promise<unknown> =>
        new Promise((resolve) => {
          singles.push({
            path: request.query.path,
            signal: options.signal,
            resolve: () => {
              resolve({ path: request.query.path, revision: `single-${request.query.path}` });
            },
          });
        }),
    ),
  };
  return { client: { workspace } as unknown as FileDiffClient, workspace, requests, singles };
};

/** Lets the batcher's `setTimeout(0)` gather the calls made so far, and the answers it holds run. */
const gather = () => vi.advanceTimersByTimeAsync(0);

/** Makes `count` paths named `f1`, `f2` and so on, from `from`. */
const buildPaths = (count: number, from = 1) =>
  Array.from({ length: count }, (_, index) => `f${from + index}`);

describe("createFileDiffBatcher", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends the calls of one task as one request, in the order they were made", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const calls = ["b", "a", "c"].map((path) => read(TARGET, path, new AbortController().signal));
    expect(requests).toHaveLength(0);

    await gather();
    expect(requests.map((request) => request.paths)).toEqual([["b", "a", "c"]]);
    requests[0]!.answer(["b", "a", "c"]);
    expect((await Promise.all(calls)).map((diff) => diff.path)).toEqual(["b", "a", "c"]);
  });

  it("keeps one request out per target, and sends what queued meanwhile as the next, at most 16 paths", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const first = buildPaths(20).map((path) => read(TARGET, path, new AbortController().signal));
    await gather();
    expect(requests.map((request) => request.paths.length)).toEqual([16]);

    // Arrives while the first request is out: waits for it.
    const late = read(TARGET, "late", new AbortController().signal);
    await gather();
    expect(requests).toHaveLength(1);

    requests[0]!.answer(buildPaths(16));
    await gather();
    expect(requests[1]!.paths).toEqual([...buildPaths(4, 17), "late"]);
    requests[1]!.answer(requests[1]!.paths.slice());
    await Promise.all([...first, late]);
  });

  it("reads different targets at once, but never more than 4 requests across all of them", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const calls = ["c1", "c2", "c3", "c4", "c5"].map((checkoutId) =>
      read({ ...TARGET, checkoutId }, "a", new AbortController().signal),
    );
    await gather();
    expect(requests.map((request) => request.paths)).toHaveLength(4);

    requests[1]!.answer(["a"]);
    await gather();
    expect(requests).toHaveLength(5);
    for (const request of requests.filter((one) => !one.signal.aborted)) {
      if (request !== requests[1]) request.answer(["a"]);
    }
    await Promise.all(calls);
  });

  it("sends a path twice when it is asked for twice, never joining a read made after a Refresh to an older one", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const older = read(TARGET, "a", new AbortController().signal);
    const newer = read(TARGET, "a", new AbortController().signal);
    await gather();
    expect(requests.map((request) => request.paths)).toEqual([["a"]]);
    requests[0]!.answer(["a"]);
    await older;
    await gather();
    expect(requests.map((request) => request.paths)).toEqual([["a"], ["a"]]);
    requests[1]!.answer(["a"]);
    await newer;
  });

  it("leaves a path whose call aborted before sending out of the request, and sends none when none is left", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const gone = new AbortController();
    const leaving = read(TARGET, "a", gone.signal);
    const staying = read(TARGET, "b", new AbortController().signal);
    gone.abort(new Error("The file left the screen."));
    await expect(leaving).rejects.toThrow("The file left the screen.");
    await gather();
    expect(requests.map((request) => request.paths)).toEqual([["b"]]);
    requests[0]!.answer(["b"]);
    await staying;

    const alone = new AbortController();
    const dropped = read(TARGET, "c", alone.signal);
    alone.abort(new Error("Closed."));
    await expect(dropped).rejects.toThrow("Closed.");
    await gather();
    expect(requests).toHaveLength(1);
  });

  it("refuses a call whose signal has already aborted, without sending anything", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const aborted = new AbortController();
    aborted.abort(new Error("Gone."));
    await expect(read(TARGET, "a", aborted.signal)).rejects.toThrow("Gone.");
    await gather();
    expect(requests).toHaveLength(0);
  });

  it("rejects a call that aborts after sending at once, and aborts the request only when every call has", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const first = new AbortController();
    const second = new AbortController();
    const firstCall = read(TARGET, "a", first.signal);
    const secondCall = read(TARGET, "b", second.signal);
    const thirdCall = read(TARGET, "c", new AbortController().signal);
    await gather();

    first.abort(new Error("First left."));
    await expect(firstCall).rejects.toThrow("First left.");
    expect(requests[0]!.signal.aborted).toBe(false);

    second.abort(new Error("Second left."));
    await expect(secondCall).rejects.toThrow("Second left.");
    expect(requests[0]!.signal.aborted).toBe(false);

    requests[0]!.answer(["a", "b", "c"]);
    expect((await thirdCall).path).toBe("c");
  });

  it("aborts the request when its only call aborts, and sends the next call after it ends", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const only = new AbortController();
    const call = read(TARGET, "a", only.signal);
    await gather();
    const next = read(TARGET, "b", new AbortController().signal);

    only.abort(new Error("Left."));
    await expect(call).rejects.toThrow("Left.");
    expect(requests[0]!.signal.aborted).toBe(true);
    await gather();
    expect(requests.map((request) => request.paths)).toEqual([["a"], ["b"]]);
    requests[1]!.answer(["b"]);
    await next;
  });

  it("sends the paths the runner left unanswered first in the next request", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const calls = ["a", "b", "c"].map((path) => read(TARGET, path, new AbortController().signal));
    const gone = new AbortController();
    const abandoned = read(TARGET, "d", gone.signal);
    await gather();
    const later = read(TARGET, "e", new AbortController().signal);

    gone.abort(new Error("Left."));
    await expect(abandoned).rejects.toThrow("Left.");
    requests[0]!.answer(["a"]);
    await calls[0];
    await gather();
    // `b` and `c` were not answered; `d` aborted meanwhile, so it is not sent again.
    expect(requests[1]!.paths).toEqual(["b", "c", "e"]);
    requests[1]!.answer(["b", "c", "e"]);
    await Promise.all([calls[1], calls[2], later]);
  });

  it("rejects only the call of a path that failed, with the runner's message", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const ok = read(TARGET, "a", new AbortController().signal);
    const bad = read(TARGET, "b", new AbortController().signal);
    await gather();
    requests[0]!.answer(["a"], ["b"]);
    expect((await ok).path).toBe("a");
    await expect(bad).rejects.toThrow("b did not change.");
  });

  it("rejects every call of a request that failed as a whole", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const calls = ["a", "b"].map((path) => read(TARGET, path, new AbortController().signal));
    await gather();
    requests[0]!.reject(new ApiError("invalid_state", "The runner is away."));
    for (const call of calls) await expect(call).rejects.toThrow("The runner is away.");
  });

  it("stamps requestedAt with the time its request was sent", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    vi.setSystemTime(1_000);
    const call = read(TARGET, "a", new AbortController().signal);
    await gather();
    vi.setSystemTime(5_000);
    requests[0]!.answer(["a"]);
    expect((await call).requestedAt).toBe(1_000);

    // Waits for the first request to end, and is stamped when it is sent.
    vi.setSystemTime(6_000);
    const second = read(TARGET, "b", new AbortController().signal);
    const third = read(TARGET, "c", new AbortController().signal);
    await gather();
    requests[1]!.answer(["b"]);
    expect((await second).requestedAt).toBe(6_000);
    vi.setSystemTime(7_000);
    await gather();
    requests[2]!.answer(["c"]);
    expect((await third).requestedAt).toBe(7_000);
  });

  describe("against a controller without workspace.readFileDiffs", () => {
    const noSuchRoute = () => new ApiError("not_found", "no such route");

    it("reads the same paths one by one, at most 4 at a time, and keeps doing so", async () => {
      const { client, requests, singles } = buildClient();
      const read = createFileDiffBatcher(client);
      const calls = buildPaths(6).map((path) => read(TARGET, path, new AbortController().signal));
      await gather();
      requests[0]!.reject(noSuchRoute());
      await gather();
      expect(singles.map((single) => single.path)).toEqual(buildPaths(4));

      singles.forEach((single) => {
        single.resolve();
      });
      await gather();
      expect(singles.map((single) => single.path)).toEqual(buildPaths(6));
      singles.slice(4).forEach((single) => {
        single.resolve();
      });
      const diffs = await Promise.all(calls);
      expect(diffs.map((diff) => diff.revision)).toEqual(buildPaths(6).map((p) => `single-${p}`));

      const later = read(TARGET, "x", new AbortController().signal);
      await gather();
      expect(requests).toHaveLength(1);
      singles.at(-1)!.resolve();
      expect((await later).revision).toBe("single-x");
    });

    it("counts single reads against the limit of 4 requests across all targets", async () => {
      const { client, requests, singles } = buildClient();
      const read = createFileDiffBatcher(client);
      const first = { ...TARGET, checkoutId: "c1" };
      const second = { ...TARGET, checkoutId: "c2" };
      void [1, 2, 3].map((n) => read(first, `f${n}`, new AbortController().signal));
      void [4, 5, 6].map((n) => read(second, `f${n}`, new AbortController().signal));
      await gather();
      requests.forEach((request) => {
        request.reject(noSuchRoute());
      });
      await gather();
      expect(singles).toHaveLength(4);
    });

    it("does not take a not_found about the workspace for a missing route", async () => {
      const { client, requests, singles } = buildClient();
      const read = createFileDiffBatcher(client);
      const call = read(TARGET, "a", new AbortController().signal);
      await gather();
      requests[0]!.reject(new ApiError("not_found", "Workspace ws1 not found."));
      await expect(call).rejects.toThrow("Workspace ws1 not found.");
      expect(singles).toHaveLength(0);
    });
  });
});

const WORKSPACE_ID = "01a06d02-7200-7000-8000-000000000001";
const CHECKOUT_ID = "01a06d02-7300-7000-8000-000000000001";

describe("createFileDiffBatcher against the real client", () => {
  it("switches to single reads when an older controller answers 404 no such route, as the router does for an unknown path", async () => {
    const seen: string[] = [];
    const fetch: FetchLike = (url, init) => {
      const request = new Request(url, init);
      const { pathname, searchParams } = new URL(request.url);
      seen.push(`${request.method} ${pathname}`);
      const body =
        request.method === "POST"
          ? { error: { code: "not_found", message: "no such route" } }
          : {
              path: searchParams.get("path"),
              previousPath: null,
              change: "modified",
              additions: 1,
              deletions: 0,
              binary: false,
              revision: "r1",
              patch: "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n",
            };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: request.method === "POST" ? 404 : 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };
    const read = createFileDiffBatcher(createClient({ baseUrl: "http://controller.test", fetch }));
    const target = { workspaceId: WORKSPACE_ID, checkoutId: CHECKOUT_ID, scope: undefined };

    const diffs = await Promise.all(
      ["a.ts", "b.ts"].map((path) => read(target, path, new AbortController().signal)),
    );

    expect(diffs.map((diff) => diff.path)).toEqual(["a.ts", "b.ts"]);
    expect(seen).toEqual([
      `POST /api/v1/workspaces/${WORKSPACE_ID}/file-diffs`,
      `GET /api/v1/workspaces/${WORKSPACE_ID}/file-diff`,
      `GET /api/v1/workspaces/${WORKSPACE_ID}/file-diff`,
    ]);
  });
});

describe("getFileDiffBatcher", () => {
  it("returns the same batcher for a client, and another for another client", () => {
    const first = buildClient().client;
    expect(getFileDiffBatcher(first)).toBe(getFileDiffBatcher(first));
    expect(getFileDiffBatcher(buildClient().client)).not.toBe(getFileDiffBatcher(first));
  });
});

describe("isFileDiffBehind", () => {
  const diff = { revision: "r1", requestedAt: 100 } as ReadFileDiff;

  it("is behind when it was asked for before the list and the list names another revision or none", () => {
    expect(isFileDiffBehind(diff, { revision: "r2" }, 200)).toBe(true);
    expect(isFileDiffBehind(diff, { revision: null }, 200)).toBe(true);
    expect(isFileDiffBehind(diff, {}, 200)).toBe(true);
  });

  it("is current when the revisions agree, or when it was asked for after the list", () => {
    expect(isFileDiffBehind(diff, { revision: "r1" }, 200)).toBe(false);
    expect(isFileDiffBehind(diff, { revision: "r2" }, 100)).toBe(false);
    expect(isFileDiffBehind(diff, { revision: "r2" }, 50)).toBe(false);
  });
});
