/** Tests that the palette's read of every page stops when it is no longer wanted. */
import { describe, expect, it } from "vitest";
import { buildErrorBody, createApiStub } from "../api-stub";
import { createClient, type FetchLike } from "../client";
import { readPaletteCorpus } from "./corpus";

describe("readPaletteCorpus", () => {
  it("aborts the page of threads in flight once the projects fail, so it leads to no further page", async () => {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const api = createApiStub({
      // The first page names a second one, which is the last.
      "GET /api/v1/sessions": async (call) => {
        await held;
        return {
          body: { items: [], ...(call.search.includes("cursor=") ? {} : { nextCursor: "1" }) },
        };
      },
      "GET /api/v1/projects": {
        status: 500,
        body: buildErrorBody("internal", "The database is locked."),
      },
    });
    // The signal of every request for a page of threads, in the order they were sent.
    const threadPages: Array<AbortSignal | null | undefined> = [];
    const fetch: FetchLike = (url, init) => {
      if (new URL(url).pathname === "/api/v1/sessions") threadPages.push(init?.signal);
      return api.fetch(url, init);
    };
    const client = createClient({ baseUrl: "http://127.0.0.1:4937", fetch, token: "t" });

    await expect(readPaletteCorpus(client, new AbortController().signal)).rejects.toThrow(
      "The database is locked.",
    );

    expect(threadPages).toHaveLength(1);
    // Aborted, the request drops the answer the held page gives below, next cursor and all.
    expect(threadPages[0]?.aborted).toBe(true);
    release();
  });
});
