/**
 * Tests how File Diffs are read many to a request, `getFileDiffBatcher`,
 * the check that a held File Diff may be older than the list,
 * `isFileDiffBehind`, and the rule that reads a drawn file's diff again once per
 * list, `shouldReadFileDiffAgain`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient, type FetchLike } from "../client";
import { ApiError } from "../errors";
import {
  getFileDiffBatcher,
  isFileDiffBehind,
  shouldReadFileDiffAgain,
  type FileDiffClient,
  type FileDiffReadKind,
  type FileDiffTarget,
  type ReadFileDiff,
} from "./file-diff-reads";

/** A signal that never aborts. */
const never = new AbortController().signal;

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
          options.signal.addEventListener("abort", () => {
            reject(options.signal.reason as Error);
          });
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

/** Returns the batcher of `client`, with the kind of a read `drawn` unless a test says otherwise. */
const buildReader =
  (client: FileDiffClient) =>
  (
    target: FileDiffTarget,
    path: string,
    signal: AbortSignal,
    kind: FileDiffReadKind = "drawn",
  ): Promise<ReadFileDiff> =>
    getFileDiffBatcher(client).read(target, path, signal, kind);

/** Makes `count` paths named `f1`, `f2` and so on, from `from`. */
const buildPaths = (count: number, from = 1) =>
  Array.from({ length: count }, (_, index) => `f${from + index}`);

describe("the file diff batcher", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads the first drawn call of a task alone, before the task ends, and the rest as one request, in the order made", async () => {
    const { client, requests, singles } = buildClient();
    const read = buildReader(client);
    const calls = ["lead", "b", "a", "c"].map((path) => read(TARGET, path, never));
    expect(singles).toHaveLength(0);

    // The lead waits only for the calls made in the same commit to register.
    await Promise.resolve();
    expect(singles.map((single) => single.path)).toEqual(["lead"]);
    expect(requests).toHaveLength(0);

    await gather();
    expect(requests.map((request) => request.paths)).toEqual([["b", "a", "c"]]);
    singles[0]!.resolve();
    requests[0]!.answer(["b", "a", "c"]);
    expect((await Promise.all(calls)).map((diff) => diff.path)).toEqual(["lead", "b", "a", "c"]);
  });

  it("splits the rest of a task into requests of at most 16 paths", async () => {
    const { client, requests, singles } = buildClient();
    const read = buildReader(client);
    const calls = ["lead", ...buildPaths(20)].map((path) => read(TARGET, path, never));
    await gather();
    expect(requests.map((request) => request.paths)).toEqual([buildPaths(16), buildPaths(4, 17)]);
    singles[0]!.resolve();
    for (const request of requests) request.answer(request.paths.slice());
    await Promise.all(calls);
  });

  it("starts a task of its own when a call comes after another task, whatever is out for the target", async () => {
    const { client, requests, singles } = buildClient();
    const read = buildReader(client);
    const first = read(TARGET, "a", never);
    await gather();
    expect(singles.map((single) => single.path)).toEqual(["a"]);

    const later = ["b", "c", "d"].map((path) => read(TARGET, path, never));
    await Promise.resolve();
    expect(singles.map((single) => single.path)).toEqual(["a", "b"]);
    await gather();
    expect(requests.map((request) => request.paths)).toEqual([["c", "d"]]);

    for (const single of singles) single.resolve();
    requests[0]!.answer(["c", "d"]);
    await Promise.all([first, ...later]);
  });

  it("reads different targets at once, but never more than 4 requests across all of them", async () => {
    const { client, singles } = buildClient();
    const read = buildReader(client);
    const calls = ["c1", "c2", "c3", "c4", "c5"].map((checkoutId) =>
      read({ ...TARGET, checkoutId }, "a", never),
    );
    await gather();
    expect(singles).toHaveLength(4);

    singles[1]!.resolve();
    await gather();
    expect(singles).toHaveLength(5);
    for (const single of singles) single.resolve();
    await Promise.all(calls);
  });

  it("sends a path twice when it is asked for twice, never joining a read made after a Refresh to an older one", async () => {
    const { client, requests, singles } = buildClient();
    const read = buildReader(client);
    const older = read(TARGET, "a", never);
    const newer = read(TARGET, "a", never);
    await gather();
    expect(singles.map((single) => single.path)).toEqual(["a"]);
    expect(requests.map((request) => request.paths)).toEqual([["a"]]);
    singles[0]!.resolve();
    requests[0]!.answer(["a"]);
    await Promise.all([older, newer]);
  });

  it("leaves a path whose call aborted before sending out of the request, and sends none when none is left", async () => {
    const { client, requests, singles } = buildClient();
    const read = buildReader(client);
    const lead = read(TARGET, "lead", never);
    const gone = new AbortController();
    const leaving = read(TARGET, "a", gone.signal);
    const staying = read(TARGET, "b", never);
    gone.abort(new Error("The file left the screen."));
    await expect(leaving).rejects.toThrow("The file left the screen.");
    await gather();
    expect(requests.map((request) => request.paths)).toEqual([["b"]]);
    singles[0]!.resolve();
    requests[0]!.answer(["b"]);
    await Promise.all([lead, staying]);

    const alone = new AbortController();
    const dropped = read(TARGET, "c", alone.signal, "readAhead");
    alone.abort(new Error("Closed."));
    await expect(dropped).rejects.toThrow("Closed.");
    await gather();
    expect(requests).toHaveLength(1);
  });

  it("refuses a call whose signal has already aborted, without sending anything", async () => {
    const { client, requests, singles } = buildClient();
    const read = buildReader(client);
    const aborted = new AbortController();
    aborted.abort(new Error("Gone."));
    await expect(read(TARGET, "a", aborted.signal)).rejects.toThrow("Gone.");
    await gather();
    expect(requests).toHaveLength(0);
    expect(singles).toHaveLength(0);
  });

  it("rejects a call that aborts after sending at once, and aborts the request only when every call has", async () => {
    const { client, requests, singles } = buildClient();
    const read = buildReader(client);
    const first = new AbortController();
    const second = new AbortController();
    const lead = read(TARGET, "lead", never);
    const firstCall = read(TARGET, "a", first.signal);
    const secondCall = read(TARGET, "b", second.signal);
    const thirdCall = read(TARGET, "c", never);
    await gather();

    first.abort(new Error("First left."));
    await expect(firstCall).rejects.toThrow("First left.");
    expect(requests[0]!.signal.aborted).toBe(false);

    second.abort(new Error("Second left."));
    await expect(secondCall).rejects.toThrow("Second left.");
    expect(requests[0]!.signal.aborted).toBe(false);

    singles[0]!.resolve();
    requests[0]!.answer(["a", "b", "c"]);
    expect((await thirdCall).path).toBe("c");
    await lead;
  });

  it("aborts the request of a call that aborts when it is the only one in it, and not another request of the target", async () => {
    const { client, requests, singles } = buildClient();
    const read = buildReader(client);
    const only = new AbortController();
    const call = read(TARGET, "a", only.signal);
    await gather();
    const other = read(TARGET, "b", never);
    await gather();

    only.abort(new Error("Left."));
    await expect(call).rejects.toThrow("Left.");
    expect(singles.map((single) => single.signal.aborted)).toEqual([true, false]);
    singles[1]!.resolve();
    await other;

    const batched = new AbortController();
    const ahead = read(TARGET, "c", batched.signal, "readAhead");
    const otherAhead = read(TARGET, "d", never, "readAhead");
    await gather();
    batched.abort(new Error("Left too."));
    await expect(ahead).rejects.toThrow("Left too.");
    expect(requests[0]!.signal.aborted).toBe(false);
    requests[0]!.answer(["c", "d"]);
    await otherAhead;
  });

  it("sends the paths the runner left unanswered first in the next request", async () => {
    const { client, requests, singles } = buildClient();
    const read = buildReader(client);
    const calls = ["lead", "a", "b", "c"].map((path) => read(TARGET, path, never));
    const gone = new AbortController();
    const abandoned = read(TARGET, "d", gone.signal);
    await gather();
    singles[0]!.resolve();

    gone.abort(new Error("Left."));
    await expect(abandoned).rejects.toThrow("Left.");
    requests[0]!.answer(["a"]);
    await calls[1];
    await gather();
    // `b` and `c` were not answered; `d` aborted meanwhile, so it is not sent again.
    expect(requests[1]!.paths).toEqual(["b", "c"]);
    requests[1]!.answer(["b", "c"]);
    await Promise.all(calls);
  });

  it("rejects only the call of a path that failed, with the runner's message", async () => {
    const { client, requests } = buildClient();
    const read = buildReader(client);
    void read(TARGET, "lead", never);
    const ok = read(TARGET, "a", never);
    const bad = read(TARGET, "b", never);
    await gather();
    requests[0]!.answer(["a"], ["b"]);
    expect((await ok).path).toBe("a");
    await expect(bad).rejects.toThrow("It did not change in this scope.");
  });

  it("rejects every call of a request that failed as a whole", async () => {
    const { client, requests } = buildClient();
    const read = buildReader(client);
    void read(TARGET, "lead", never);
    const calls = ["a", "b"].map((path) => read(TARGET, path, never));
    await gather();
    requests[0]!.reject(new ApiError("forbidden", "You may not read this."));
    for (const call of calls) await expect(call).rejects.toThrow("You may not read this.");
  });

  it("stamps requestedAt with the time its request was sent, for a call read alone and one in a request", async () => {
    const { client, requests, singles } = buildClient();
    const read = buildReader(client);
    vi.setSystemTime(1_000);
    const alone = read(TARGET, "a", never);
    await gather();
    vi.setSystemTime(6_000);
    const lead = read(TARGET, "lead", never);
    const batched = read(TARGET, "b", never);
    await gather();
    vi.setSystemTime(9_000);
    for (const single of singles) single.resolve();
    requests[0]!.answer(["b"]);
    expect((await alone).requestedAt).toBe(1_000);
    expect((await lead).requestedAt).toBe(6_000);
    expect((await batched).requestedAt).toBe(6_000);
  });

  it("reads drawn calls in requests apart from read-ahead calls, even when made in one task", async () => {
    const { client, requests, singles } = buildClient();
    const read = buildReader(client);
    const calls = [
      read(TARGET, "ahead1", never, "readAhead"),
      read(TARGET, "a", never),
      read(TARGET, "ahead2", never, "readAhead"),
      read(TARGET, "b", never),
      read(TARGET, "c", never),
    ];
    await gather();
    expect(singles.map((single) => single.path)).toEqual(["a"]);
    expect(requests.map((request) => request.paths)).toEqual([
      ["b", "c"],
      ["ahead1", "ahead2"],
    ]);
    singles[0]!.resolve();
    for (const request of requests) request.answer(request.paths.slice());
    await Promise.all(calls);
  });

  it("sends a drawn request before the read-ahead requests waiting for a free place", async () => {
    const { client, requests, singles } = buildClient();
    const read = buildReader(client);
    const busy = ["c1", "c2", "c3", "c4"].map((checkoutId) =>
      read({ ...TARGET, checkoutId }, "a", never),
    );
    await gather();
    expect(singles).toHaveLength(4);

    const ahead = read(TARGET, "ahead", never, "readAhead");
    const drawn = read(TARGET, "drawn", never);
    await gather();
    expect(singles).toHaveLength(4);
    expect(requests).toHaveLength(0);

    singles[0]!.resolve();
    await gather();
    expect(singles.slice(4).map((single) => single.path)).toEqual(["drawn"]);
    expect(requests).toHaveLength(0);

    singles[1]!.resolve();
    await gather();
    expect(requests.map((request) => request.paths)).toEqual([["ahead"]]);
    for (const single of singles) single.resolve();
    requests[0]!.answer(["ahead"]);
    await Promise.all([...busy, ahead, drawn]);
  });

  it("reads a file the user asked for at once and alone, ahead of the files drawn in the same task", async () => {
    const { client, requests, singles } = buildClient();
    const read = buildReader(client);
    const drawn = [read(TARGET, "a", never), read(TARGET, "b", never), read(TARGET, "c", never)];
    // Asked for after the drawn calls, in the same task: no wait for the task's other calls,
    // and ahead of the lead of the task.
    const asked = read(TARGET, "target", never, "focused");
    expect(singles.map((single) => single.path)).toEqual(["target"]);
    expect(requests).toHaveLength(0);

    await gather();
    expect(singles.map((single) => single.path)).toEqual(["target", "a"]);
    expect(requests.map((request) => request.paths)).toEqual([["b", "c"]]);
    for (const single of singles) single.resolve();
    requests[0]!.answer(["b", "c"]);
    expect((await asked).path).toBe("target");
    await Promise.all(drawn);
  });

  it("sends a jump before a lead that waits for a place, and before a lead of the same task", async () => {
    const { client, singles } = buildClient();
    const read = buildReader(client);
    const busy = ["c1", "c2", "c3", "c4"].map((checkoutId) =>
      read({ ...TARGET, checkoutId }, "busy", never),
    );
    await gather();
    expect(singles).toHaveLength(4);

    // The lead is asked for before the jump, and with 4 requests out both wait.
    const lead = read(TARGET, "lead", never);
    const jump = read(TARGET, "jump", never, "focused");
    await gather();
    expect(singles).toHaveLength(4);
    singles[0]!.resolve();
    await gather();
    expect(singles.slice(4).map((single) => single.path)).toEqual(["jump"]);
    singles[1]!.resolve();
    await gather();
    expect(singles.slice(5).map((single) => single.path)).toEqual(["lead"]);
    for (const single of singles) single.resolve();
    await Promise.all([...busy, lead, jump]);
  });

  it("makes a read that waits in the read-ahead a focused one, and does not send one that is out again", async () => {
    const { client, requests, singles } = buildClient();
    const batcher = getFileDiffBatcher(client);
    const read = buildReader(client);
    const ahead = ["x", "y"].map((path) => read(TARGET, path, never, "readAhead"));

    // The jump to x comes while its read waits for the task to end: it goes now, alone.
    batcher.focus(TARGET, "x");
    expect(singles.map((single) => single.path)).toEqual(["x"]);
    await gather();
    expect(requests.map((request) => request.paths)).toEqual([["y"]]);

    // The jump to y comes when its read is out: nothing is sent.
    batcher.focus(TARGET, "y");
    await gather();
    expect(singles).toHaveLength(1);
    expect(requests).toHaveLength(1);
    singles[0]!.resolve();
    requests[0]!.answer(["y"]);
    expect((await Promise.all(ahead)).map((diff) => diff.revision)).toEqual(["single-x", "r-y"]);
  });

  it("reads a file the user jumped to as a focused one when its request in flight comes back without it", async () => {
    const { client, requests, singles } = buildClient();
    const batcher = getFileDiffBatcher(client);
    const read = buildReader(client);
    const ahead = ["a", "b"].map((path) => read(TARGET, path, never, "readAhead"));
    await gather();
    expect(requests.map((request) => request.paths)).toEqual([["a", "b"]]);

    // The jump to b comes while its request is out, and the runner answers a prefix without b.
    batcher.focus(TARGET, "b");
    expect(singles).toHaveLength(0);
    requests[0]!.answer(["a"]);
    await gather();
    expect(singles.map((single) => single.path)).toEqual(["b"]);
    expect(requests).toHaveLength(1);
    singles[0]!.resolve();
    expect((await Promise.all(ahead)).map((diff) => diff.revision)).toEqual(["r-a", "single-b"]);
  });

  it("makes a read that waits for a free place a focused one that goes before the drawn ones", async () => {
    const { client, singles } = buildClient();
    const batcher = getFileDiffBatcher(client);
    const read = buildReader(client);
    const busy = ["c1", "c2", "c3", "c4"].map((checkoutId) =>
      read({ ...TARGET, checkoutId }, "busy", never),
    );
    await gather();
    const ahead = read(TARGET, "x", never, "readAhead");
    const drawn = read(TARGET, "d", never);
    await gather();
    batcher.focus(TARGET, "x");
    singles[0]!.resolve();
    await gather();
    expect(singles.slice(4).map((single) => single.path)).toEqual(["x"]);
    for (const single of singles) single.resolve();
    await gather();
    for (const single of singles) single.resolve();
    await Promise.all([...busy, ahead, drawn]);
  });

  describe("when a request of several paths fails as a whole with invalid_state", () => {
    const changedWhileRead = () =>
      new ApiError("invalid_state", "a.ts changed while it was read.", {
        reason: "diff-read-failed",
      });

    it("sends each path again alone, and rejects only the path that fails alone", async () => {
      const { client, requests, singles } = buildClient();
      const read = buildReader(client);
      const lead = read(TARGET, "lead", never);
      const calls = ["a", "b", "c"].map((path) => read(TARGET, path, never));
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
      singles[0]!.resolve();
      await lead;
    });

    it("sends a path the user jumped to meanwhile as a focused read, not as a read of its own", async () => {
      const { client, requests, singles } = buildClient();
      const read = buildReader(client);
      void read(TARGET, "lead", never);
      const calls = ["a", "b"].map((path) => read(TARGET, path, never));
      await gather();
      getFileDiffBatcher(client).focus(TARGET, "b");
      requests[0]!.reject(changedWhileRead());
      await gather();
      expect(requests.slice(1).map((request) => request.paths)).toEqual([["a"]]);
      expect(singles.map((single) => single.path)).toEqual(["lead", "b"]);
      requests[1]!.answer(["a"]);
      singles[1]!.resolve();
      expect((await Promise.all(calls)).map((diff) => diff.revision)).toEqual(["r-a", "single-b"]);
    });

    it("does not send a path again that was read alone", async () => {
      const { client, requests, singles } = buildClient();
      const read = buildReader(client);
      const call = read(TARGET, "a", never);
      await Promise.resolve();
      singles[0]!.reject(changedWhileRead());
      await expect(call).rejects.toThrow("a.ts changed while it was read.");
      await gather();
      expect(singles).toHaveLength(1);
      expect(requests).toHaveLength(0);
    });

    it("fails the calls at once for non-retryable errors", async () => {
      const errors = [
        ["forbidden", new ApiError("forbidden", "No.")],
        ["not_found", new ApiError("not_found", "Workspace ws1 not found.")],
        [
          "runner timeout",
          new ApiError("invalid_state", "The workspace's runner did not answer within 10 seconds."),
        ],
      ] as const;
      for (const [label, error] of errors) {
        const { client, requests, singles } = buildClient();
        const read = buildReader(client);
        const lead = read(TARGET, "lead", never);
        const calls = ["a", "b"].map((path) => read(TARGET, path, never));
        const settled = Promise.allSettled(calls);
        await gather();
        singles[0]!.resolve();
        await lead;
        requests[0]!.reject(error);
        await gather();
        singles.slice(1).forEach((single) => {
          single.reject(error);
        });
        const outcomes = await settled;
        expect(
          outcomes.map((outcome) => outcome.status),
          label,
        ).toEqual(["rejected", "rejected"]);
        expect(requests, label).toHaveLength(1);
      }
    });
  });

  describe("against a controller without workspace.readFileDiffs", () => {
    const noSuchRoute = () => new ApiError("not_found", "no such route");

    it("reads one path alone to find out, then the same paths one by one, at most 4 at a time, and keeps doing so", async () => {
      const { client, requests, singles } = buildClient();
      const read = buildReader(client);
      const calls = buildPaths(6).map((path) => read(TARGET, path, never));
      await gather();
      expect(singles.map((single) => single.path)).toEqual(["f1"]);
      requests[0]!.reject(noSuchRoute());
      await gather();
      expect(singles.map((single) => single.path)).toEqual(["f1", "f2"]);

      singles[1]!.resolve();
      await gather();
      expect(singles.map((single) => single.path)).toEqual(buildPaths(5));

      singles.forEach((single) => {
        single.resolve();
      });
      await gather();
      expect(singles.map((single) => single.path)).toEqual(buildPaths(6));
      singles[5]!.resolve();
      const diffs = await Promise.all(calls);
      expect(diffs.map((diff) => diff.revision)).toEqual(buildPaths(6).map((p) => `single-${p}`));

      const later = read(TARGET, "x", never);
      await gather();
      expect(requests).toHaveLength(1);
      singles.at(-1)!.resolve();
      expect((await later).revision).toBe("single-x");
    });

    it("reads a path whose call is still waiting to find out, never one that left", async () => {
      const { client, requests, singles } = buildClient();
      const read = buildReader(client);
      const leaving = new AbortController();
      void read(TARGET, "lead", never);
      const gone = read(TARGET, "a", leaving.signal);
      const staying = read(TARGET, "b", never);
      await gather();
      leaving.abort(new Error("Left."));
      await expect(gone).rejects.toThrow("Left.");

      requests[0]!.reject(noSuchRoute());
      await gather();
      expect(singles.map((single) => single.path)).toEqual(["lead", "b"]);
      singles[1]!.resolve();
      expect((await staying).revision).toBe("single-b");
    });

    it("counts single reads against the limit of 4 requests across all targets", async () => {
      const { client, requests, singles } = buildClient();
      const read = buildReader(client);
      const first = { ...TARGET, checkoutId: "c1" };
      const second = { ...TARGET, checkoutId: "c2" };
      void [1, 2, 3].map((n) => read(first, `f${n}`, never));
      void [4, 5, 6].map((n) => read(second, `f${n}`, never));
      await gather();
      expect(singles.map((single) => single.path)).toEqual(["f1", "f4"]);
      requests.forEach((request) => {
        request.reject(noSuchRoute());
      });
      await gather();
      // Each target's request reads its first path alone to find out; that fills the 4 places.
      expect(singles.map((single) => single.path)).toEqual(["f1", "f4", "f2", "f5"]);
      singles.forEach((single) => {
        single.resolve();
      });
      await gather();
      expect(singles.slice(4).map((single) => single.path)).toEqual(["f3", "f6"]);
    });

    it("fails the calls with the failure of the path read alone, when that is not about the route, and stays with batches", async () => {
      const { client, requests, singles } = buildClient();
      const read = buildReader(client);
      void read(TARGET, "lead", never);
      const calls = ["a", "b"].map((path) => read(TARGET, path, never));
      const settled = Promise.allSettled(calls);
      await gather();
      requests[0]!.reject(new ApiError("not_found", "no such route"));
      await gather();
      expect(singles.map((single) => single.path)).toEqual(["lead", "a"]);
      singles[1]!.reject(new ApiError("not_found", "Workspace ws1 not found."));
      const outcomes = await settled;
      expect(outcomes.map((outcome) => outcome.status)).toEqual(["rejected", "rejected"]);
      expect(
        outcomes.map((outcome) => ((outcome as PromiseRejectedResult).reason as Error).message),
      ).toEqual(["Workspace ws1 not found.", "Workspace ws1 not found."]);

      void read(TARGET, "c", never);
      const later = read(TARGET, "d", never);
      await gather();
      expect(requests.map((request) => request.paths)).toEqual([["a", "b"], ["d"]]);
      requests[1]!.answer(["d"]);
      await later;
    });
  });
});

const WORKSPACE_ID = "01a06d02-7200-7000-8000-000000000001";
const CHECKOUT_ID = "01a06d02-7300-7000-8000-000000000001";

describe("the file diff batcher against the real client", () => {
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
    const read = buildReader(createClient({ baseUrl: "http://controller.test", fetch }));
    const target = { workspaceId: WORKSPACE_ID, checkoutId: CHECKOUT_ID, scope: undefined };

    const diffs = await Promise.all(["a.ts", "b.ts"].map((path) => read(target, path, never)));

    expect(diffs.map((diff) => diff.path)).toEqual(["a.ts", "b.ts"]);
    expect(seen).toEqual([
      `GET /api/v1/workspaces/${WORKSPACE_ID}/file-diff`,
      `POST /api/v1/workspaces/${WORKSPACE_ID}/file-diffs`,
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

describe("shouldReadFileDiffAgain", () => {
  const diff = { revision: "r1", requestedAt: 100 } as ReadFileDiff;

  it("reads a file whose last read failed again once a newer list arrives, and not before", () => {
    expect(shouldReadFileDiffAgain(undefined, 150, { revision: "r1" }, 200)).toBe(true);
    expect(shouldReadFileDiffAgain(undefined, 150, { revision: "r1" }, 150)).toBe(false);
    expect(shouldReadFileDiffAgain(undefined, 250, { revision: "r1" }, 200)).toBe(false);
  });

  it("reads a diff older than the list again, unless a read of it already failed under that list", () => {
    expect(shouldReadFileDiffAgain(diff, undefined, { revision: "r2" }, 200)).toBe(true);
    expect(shouldReadFileDiffAgain(diff, 150, { revision: "r2" }, 200)).toBe(true);
    expect(shouldReadFileDiffAgain(diff, 250, { revision: "r2" }, 200)).toBe(false);
  });

  it("leaves a current diff and a file never read alone", () => {
    expect(shouldReadFileDiffAgain(diff, undefined, { revision: "r1" }, 200)).toBe(false);
    expect(shouldReadFileDiffAgain(undefined, undefined, { revision: "r1" }, 200)).toBe(false);
  });
});
