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
  const singles: {
    path: string;
    signal: AbortSignal;
    resolve: () => void;
    reject: (error: unknown) => void;
  }[] = [];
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
                    ? { _tag: "failed", path, message: "It did not change in this scope." }
                    : { _tag: "read", file: { path, revision: `r-${path}` } },
                ),
              });
            },
          });
        }),
    ),
    readFileDiff: vi.fn(
      (request: { query: { path: string } }, options: { signal: AbortSignal }): Promise<unknown> =>
        new Promise((resolve, reject) => {
          singles.push({
            path: request.query.path,
            signal: options.signal,
            reject,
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

  it("splits the calls of one task into requests of at most 16 paths", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const calls = buildPaths(20).map((path) => read(TARGET, path, new AbortController().signal));
    await gather();
    expect(requests.map((request) => request.paths)).toEqual([buildPaths(16), buildPaths(4, 17)]);
    for (const request of requests) request.answer(request.paths.slice());
    await Promise.all(calls);
  });

  it("sends the calls of a later task at once in a request of their own, while one is out for the target", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const first = read(TARGET, "a", new AbortController().signal);
    await gather();
    expect(requests).toHaveLength(1);

    const second = read(TARGET, "b", new AbortController().signal);
    const third = read(TARGET, "c", new AbortController().signal);
    await gather();
    expect(requests.map((request) => request.paths)).toEqual([["a"], ["b", "c"]]);

    requests[1]!.answer(["b", "c"]);
    await Promise.all([second, third]);
    requests[0]!.answer(["a"]);
    await first;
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
    expect(requests.map((request) => request.paths)).toEqual([["a"], ["a"]]);
    requests[0]!.answer(["a"]);
    requests[1]!.answer(["a"]);
    await Promise.all([older, newer]);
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

  it("aborts the request when its only call aborts, and not another request of the target", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const only = new AbortController();
    const call = read(TARGET, "a", only.signal);
    await gather();
    const other = read(TARGET, "b", new AbortController().signal);
    await gather();

    only.abort(new Error("Left."));
    await expect(call).rejects.toThrow("Left.");
    expect(requests.map((request) => request.signal.aborted)).toEqual([true, false]);
    requests[1]!.answer(["b"]);
    await other;
  });

  it("sends the paths the runner left unanswered first in the next request", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const calls = ["a", "b", "c"].map((path) => read(TARGET, path, new AbortController().signal));
    const gone = new AbortController();
    const abandoned = read(TARGET, "d", gone.signal);
    await gather();

    gone.abort(new Error("Left."));
    await expect(abandoned).rejects.toThrow("Left.");
    requests[0]!.answer(["a"]);
    await calls[0];
    await gather();
    // `b` and `c` were not answered; `d` aborted meanwhile, so it is not sent again.
    expect(requests[1]!.paths).toEqual(["b", "c"]);
    requests[1]!.answer(["b", "c"]);
    await Promise.all([calls[1], calls[2]]);
  });

  it("rejects only the call of a path that failed, with the runner's message", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const ok = read(TARGET, "a", new AbortController().signal);
    const bad = read(TARGET, "b", new AbortController().signal);
    await gather();
    requests[0]!.answer(["a"], ["b"]);
    expect((await ok).path).toBe("a");
    await expect(bad).rejects.toThrow("It did not change in this scope.");
  });

  it("rejects every call of a request that failed as a whole", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const calls = ["a", "b"].map((path) => read(TARGET, path, new AbortController().signal));
    await gather();
    requests[0]!.reject(new ApiError("forbidden", "You may not read this."));
    for (const call of calls) await expect(call).rejects.toThrow("You may not read this.");
  });

  it("stamps requestedAt with the time its request was sent", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    vi.setSystemTime(1_000);
    const first = read(TARGET, "a", new AbortController().signal);
    await gather();
    vi.setSystemTime(6_000);
    const second = read(TARGET, "b", new AbortController().signal);
    await gather();
    vi.setSystemTime(9_000);
    requests[0]!.answer(["a"]);
    requests[1]!.answer(["b"]);
    expect((await first).requestedAt).toBe(1_000);
    expect((await second).requestedAt).toBe(6_000);
  });

  it("reads drawn calls in requests apart from read-ahead calls, even when made in one task", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const never = new AbortController().signal;
    const calls = [
      read(TARGET, "ahead1", never, "readAhead"),
      read(TARGET, "a", never),
      read(TARGET, "ahead2", never, "readAhead"),
      read(TARGET, "b", never),
    ];
    await gather();
    expect(requests.map((request) => request.paths)).toEqual([
      ["a", "b"],
      ["ahead1", "ahead2"],
    ]);
    for (const request of requests) request.answer(request.paths.slice());
    await Promise.all(calls);
  });

  it("sends a drawn request before the read-ahead requests waiting for a free place", async () => {
    const { client, requests } = buildClient();
    const read = createFileDiffBatcher(client);
    const never = new AbortController().signal;
    const busy = ["c1", "c2", "c3", "c4"].map((checkoutId) =>
      read({ ...TARGET, checkoutId }, "a", never),
    );
    await gather();
    expect(requests).toHaveLength(4);

    const ahead = read(TARGET, "ahead", never, "readAhead");
    const drawn = read(TARGET, "drawn", never);
    await gather();
    expect(requests).toHaveLength(4);

    requests[0]!.answer(["a"]);
    await gather();
    expect(requests.slice(4).map((request) => request.paths)).toEqual([["drawn"]]);

    requests[1]!.answer(["a"]);
    await gather();
    expect(requests.slice(5).map((request) => request.paths)).toEqual([["ahead"]]);
    for (const request of requests.slice(2)) request.answer(request.paths.slice());
    await Promise.all([...busy.slice(0, 2), ahead, drawn]);
  });

  it("reads a file the user asked for at once and alone, as a single read, before the files drawn around it", async () => {
    const { client, requests, singles } = buildClient();
    const read = createFileDiffBatcher(client);
    const never = new AbortController().signal;
    const drawn = [read(TARGET, "a", never), read(TARGET, "b", never)];
    // Asked for in the same task, after the drawn calls: no wait for the task's other calls.
    const asked = read(TARGET, "target", never, "asked");
    expect(singles.map((single) => single.path)).toEqual(["target"]);
    expect(requests).toHaveLength(0);

    await gather();
    expect(requests.map((request) => request.paths)).toEqual([["a", "b"]]);
    singles[0]!.resolve();
    requests[0]!.answer(["a", "b"]);
    expect((await asked).path).toBe("target");
    await Promise.all(drawn);
  });

  describe("when a request of several paths fails as a whole with invalid_state", () => {
    const changedWhileRead = () => new ApiError("invalid_state", "a.ts changed while it was read.");

    it("sends each path again alone, and rejects only the path that fails alone", async () => {
      const { client, requests } = buildClient();
      const read = createFileDiffBatcher(client);
      const calls = ["a", "b", "c"].map((path) => read(TARGET, path, new AbortController().signal));
      const settled = Promise.allSettled(calls);
      await gather();
      requests[0]!.reject(changedWhileRead());
      await gather();
      expect(requests.slice(1).map((request) => request.paths)).toEqual([["a"], ["b"], ["c"]]);

      requests[1]!.answer(["a"]);
      requests[2]!.reject(changedWhileRead());
      requests[3]!.answer(["c"]);
      const outcomes = await settled;
      expect(outcomes.map((outcome) => outcome.status)).toEqual([
        "fulfilled",
        "rejected",
        "fulfilled",
      ]);
      expect(requests).toHaveLength(4);
    });

    it("does not send a path again that was asked for alone", async () => {
      const { client, requests } = buildClient();
      const read = createFileDiffBatcher(client);
      const call = read(TARGET, "a", new AbortController().signal);
      await gather();
      requests[0]!.reject(changedWhileRead());
      await expect(call).rejects.toThrow("a.ts changed while it was read.");
      expect(requests).toHaveLength(1);
    });

    it.each([
      ["the runner is offline or the controller is unreachable", new ApiError("forbidden", "No.")],
      ["a workspace is not found", new ApiError("not_found", "Workspace ws1 not found.")],
    ])("fails the calls at once for another error: %s", async (_case, error) => {
      const { client, requests, singles } = buildClient();
      const read = createFileDiffBatcher(client);
      const calls = ["a", "b"].map((path) => read(TARGET, path, new AbortController().signal));
      const settled = Promise.allSettled(calls);
      await gather();
      requests[0]!.reject(error);
      await gather();
      singles.forEach((single) => {
        single.reject(error);
      });
      const outcomes = await settled;
      expect(outcomes.map((outcome) => outcome.status)).toEqual(["rejected", "rejected"]);
      expect(requests).toHaveLength(1);
    });
  });

  describe("against a controller without workspace.readFileDiffs", () => {
    const noSuchRoute = () => new ApiError("not_found", "no such route");

    it("reads one path alone to find out, then the same paths one by one, at most 4 at a time, and keeps doing so", async () => {
      const { client, requests, singles } = buildClient();
      const read = createFileDiffBatcher(client);
      const calls = buildPaths(6).map((path) => read(TARGET, path, new AbortController().signal));
      await gather();
      requests[0]!.reject(noSuchRoute());
      await gather();
      expect(singles.map((single) => single.path)).toEqual(["f1"]);

      singles[0]!.resolve();
      await gather();
      expect(singles.map((single) => single.path)).toEqual(buildPaths(5));

      singles.slice(1).forEach((single) => {
        single.resolve();
      });
      await gather();
      expect(singles.map((single) => single.path)).toEqual(buildPaths(6));
      singles[5]!.resolve();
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
      // Each target's request reads its first path alone to find out; the 4 places then go to singles.
      expect(singles.map((single) => single.path)).toEqual(["f1", "f4"]);
      singles.forEach((single) => {
        single.resolve();
      });
      await gather();
      expect(singles).toHaveLength(2 + 4);
    });

    it("fails the calls with the failure of the path read alone, when that is not about the route, and stays with batches", async () => {
      const { client, requests, singles } = buildClient();
      const read = createFileDiffBatcher(client);
      const calls = ["a", "b"].map((path) => read(TARGET, path, new AbortController().signal));
      const settled = Promise.allSettled(calls);
      await gather();
      requests[0]!.reject(new ApiError("not_found", "no such route"));
      await gather();
      expect(singles.map((single) => single.path)).toEqual(["a"]);
      singles[0]!.reject(new ApiError("not_found", "Workspace ws1 not found."));
      const outcomes = await settled;
      expect(outcomes.map((outcome) => outcome.status)).toEqual(["rejected", "rejected"]);
      expect(
        outcomes.map((outcome) => ((outcome as PromiseRejectedResult).reason as Error).message),
      ).toEqual(["Workspace ws1 not found.", "Workspace ws1 not found."]);

      const later = read(TARGET, "c", new AbortController().signal);
      await gather();
      expect(requests.map((request) => request.paths)).toEqual([["a", "b"], ["c"]]);
      requests[1]!.answer(["c"]);
      await later;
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
