import { ConnectionError } from "@hercule/client-core";
import { api } from "@hercule/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createControllerClient, fetchWithTimeout } from "./controller-client";

const SETUP_URL = "http://127.0.0.1:4937/api/v1/setup";

/**
 * Returns a body that sends its first byte and then nothing more. Like the
 * body of a fetch in Chromium, it fails with "Failed to fetch" when `signal`
 * aborts, not with the signal's reason.
 */
const buildStalledBody = (signal: AbortSignal): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("{"));
      signal.addEventListener(
        "abort",
        () => {
          controller.error(new TypeError("Failed to fetch"));
        },
        { once: true },
      );
    },
  });

/** Stubs the global `fetch` with `answer`, which receives the request's signal. */
const stubFetch = (answer: (signal: AbortSignal) => Promise<Response>): void => {
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => answer(init.signal as AbortSignal));
};

/**
 * Returns a body that sends a byte every `interval` ms, `count` times, then
 * ends. Like the body of a fetch in Chromium, it fails with "Failed to fetch"
 * when `signal` aborts.
 */
const buildTrickleBody = (
  signal: AbortSignal,
  interval: number,
  count: number,
): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      let sent = 0;
      const timer = setInterval(() => {
        controller.enqueue(new TextEncoder().encode(" "));
        sent += 1;
        if (sent === count) {
          clearInterval(timer);
          controller.close();
        }
      }, interval);
      signal.addEventListener(
        "abort",
        () => {
          clearInterval(timer);
          controller.error(new TypeError("Failed to fetch"));
        },
        { once: true },
      );
    },
  });

/** Returns a promise that rejects with the signal's reason when `signal` aborts, and never resolves. */
const waitForAbort = (signal: AbortSignal): Promise<Response> =>
  new Promise((_resolve, reject) => {
    signal.addEventListener(
      "abort",
      () => {
        reject(signal.reason as Error);
      },
      { once: true },
    );
  });

/**
 * Starts reading `response`'s body, and returns a function that reports the
 * read's failure so far: undefined while it has not failed, else the
 * `DOMException`'s name and message.
 */
const readBodyFailure = (response: Response): (() => string | undefined) => {
  let failure: string | undefined;
  response.text().catch((error: unknown) => {
    failure = `${(error as DOMException).name}: ${(error as DOMException).message}`;
  });
  return () => failure;
};

/**
 * Sends a request with `method` to `path` to a controller that never answers,
 * and returns a function that reports its failure so far, as `readBodyFailure`
 * does.
 */
const sendUnanswered = (path: string, method = "GET"): (() => string | undefined) => {
  stubFetch(waitForAbort);
  let failure: string | undefined;
  fetchWithTimeout(`http://127.0.0.1:4937${path}`, { method }).catch((error: unknown) => {
    failure = `${(error as DOMException).name}: ${(error as DOMException).message}`;
  });
  return () => failure;
};

describe("fetchWithTimeout", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("applies per-endpoint header timeouts (5s default, 15s runner reads, 120s uploads, 135s inputs, 365s install)", async () => {
    const cases: ReadonlyArray<readonly [string, string, number]> = [
      ["/api/v1/setup", "GET", 5],
      [
        api.groups.input.endpoints.steer.path.replace(":id", "s-1").replace(":inputId", "i-1"),
        "GET",
        5,
      ],
      [api.groups.attachment.endpoints.readContent.path.replace(":id", "a-1"), "GET", 5],
      ["/api/v1/resources/r-1/branches?runnerId=n-1", "GET", 15],
      ["/api/v1/runners/n-1/refresh-facts", "POST", 15],
      [api.groups.workspace.endpoints.readChanges.path.replace(":id", "w-1"), "GET", 15],
      [api.groups.workspace.endpoints.readFileDiff.path.replace(":id", "w-1"), "GET", 15],
      [api.groups.workspace.endpoints.readFileDiffs.path.replace(":id", "w-1"), "POST", 15],
      ["/api/v1/attachments", "POST", 120],
      ["/api/v1/skills/import", "POST", 120],
      ["/api/v1/sessions/s-1/inputs/i-1/steer", "POST", 135],
      ["/api/v1/sessions/s-1/input", "POST", 135],
      ["/api/v1/runners/n-1/install-harness", "POST", 365],
    ];
    for (const [path, method, seconds] of cases) {
      const failure = sendUnanswered(path, method);
      await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
      expect(failure(), `${method} ${path} before limit`).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(failure(), `${method} ${path} at limit`).toBe(
        `TimeoutError: the controller did not answer within ${seconds} s`,
      );
    }
  });

  it("streams trickling bodies past 5s, times out stalled slow-op bodies at 5s, and cleans up on caller abort", async () => {
    stubFetch((signal) => Promise.resolve(new Response(buildTrickleBody(signal, 4000, 5))));
    const trickle = await fetchWithTimeout(SETUP_URL);
    const trickleText = trickle.text();
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(trickleText).resolves.toBe("     ");

    stubFetch((signal) => Promise.resolve(new Response(buildStalledBody(signal))));
    const stalledFailure = readBodyFailure(
      await fetchWithTimeout("http://127.0.0.1:4937/api/v1/attachments", { method: "POST" }),
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(stalledFailure()).toBe(
      "TimeoutError: the controller stopped sending its answer for 5 s",
    );

    stubFetch((signal) => Promise.resolve(new Response(buildStalledBody(signal))));
    const caller = new AbortController();
    const aborted = await fetchWithTimeout(SETUP_URL, { signal: caller.signal });
    await vi.advanceTimersByTimeAsync(0);
    const reason = new Error("a newer search replaced this one");
    caller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    await expect(aborted.text()).rejects.toBe(reason);
  });

  it("starts no timer for chunks written after caller abort and leaves no timer when requests finish", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
        controller.enqueue(new TextEncoder().encode("}"));
      },
    });
    stubFetch(() => Promise.resolve(new Response(body)));
    const caller = new AbortController();
    const response = await fetchWithTimeout(SETUP_URL, { signal: caller.signal });
    await vi.advanceTimersByTimeAsync(0);
    caller.abort(new Error("a newer search replaced this one"));
    await response.body!.getReader().read();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);

    const finishers: Array<() => Promise<void>> = [
      async () => {
        stubFetch(() => Promise.resolve(new Response('{"complete":true}')));
        const r = await fetchWithTimeout(SETUP_URL);
        expect(vi.getTimerCount()).toBeGreaterThan(0);
        await r.text();
      },
      async () => {
        stubFetch(() => Promise.resolve(new Response(null, { status: 204 })));
        await fetchWithTimeout(SETUP_URL);
      },
      async () => {
        stubFetch(() => Promise.reject(new TypeError("Failed to fetch")));
        await expect(fetchWithTimeout(SETUP_URL)).rejects.toThrow("Failed to fetch");
      },
      async () => {
        stubFetch((signal) => Promise.resolve(new Response(buildStalledBody(signal))));
        const r = await fetchWithTimeout(SETUP_URL);
        await r.body?.cancel();
      },
      async () => {
        const reset = new AbortController();
        stubFetch(() => Promise.resolve(new Response(buildStalledBody(reset.signal))));
        const r = await fetchWithTimeout(SETUP_URL);
        const read = r.text();
        reset.abort();
        await expect(read).rejects.toThrow("Failed to fetch");
      },
    ];
    for (const finish of finishers) {
      await finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});

describe("createControllerClient", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("reports a login whose body stalls with the operation and the limit that ran out", async () => {
    stubFetch((signal) =>
      Promise.resolve(
        new Response(buildStalledBody(signal), {
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const client = createControllerClient("http://127.0.0.1:4937", {
      read: () => null,
      write: () => {},
    });
    let failure: unknown;
    client.auth.login({ payload: { username: "rogier", password: "secret" } }).catch((error) => {
      failure = error;
    });

    await vi.advanceTimersByTimeAsync(4999);
    expect(failure).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(failure).toBeInstanceOf(ConnectionError);
    expect((failure as ConnectionError).message).toBe(
      "auth.login: the controller stopped sending its answer for 5 s",
    );
  });

  it("returns a steer the controller answers after 8 seconds, past the usual limit", async () => {
    const inputId = "01a06d02-7700-7000-8000-000000000001";
    // Answers after 8 seconds, unless the request's signal aborts first.
    stubFetch(
      (signal) =>
        new Promise((resolve, reject) => {
          const answer = setTimeout(() => {
            resolve(
              new Response(JSON.stringify({ inputId, result: "steered" }), {
                headers: { "content-type": "application/json" },
              }),
            );
          }, 8000);
          signal.addEventListener("abort", () => {
            clearTimeout(answer);
            reject(signal.reason as Error);
          });
        }),
    );
    const client = createControllerClient("http://127.0.0.1:4937", {
      read: () => "bearer",
      write: () => {},
    });
    const steer = client.input.steer({
      params: { id: "01a06d02-7400-7000-8000-000000000001", inputId },
    });

    await vi.advanceTimersByTimeAsync(8000);
    await expect(steer).resolves.toEqual({ inputId, result: "steered" });
  });
});
