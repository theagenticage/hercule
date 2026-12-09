/**
 * Tests paging and sorting over a real socket.
 *
 * A service-level test cannot check these, because each one is about what
 * survives the trip through a URL query:
 *
 * - `sort` arrives at all;
 * - an unknown sort field is rejected rather than ignored;
 * - a cursor from somewhere else is a `validation` error, not a page with a
 *   meaningless boundary.
 */
import { MAX_PAGE_LIMIT, MAX_SESSION_RUN_IDS, MAX_SESSION_WORKSPACE_IDS } from "@hercule/contract";
import { describe, expect, it } from "vitest";
import { completeSetup, post, send, withServer } from "./testing";

/** Returns the listing's names, in the order the server returned them. */
const listApiKeyNames = async (
  base: string,
  token: string,
  query: string,
): Promise<Array<string>> => {
  const response = await send("GET", base, `/api/v1/api-keys${query}`, { token });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { items: ReadonlyArray<{ name: string }> };
  return body.items.map((item) => item.name);
};

/** Returns a listing's next cursor, or `undefined` on the last page. */
const readNextCursor = async (base: string, token: string, path: string): Promise<string> => {
  const response = await send("GET", base, path, { token });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { nextCursor?: string };
  if (body.nextCursor === undefined) throw new Error(`${path} handed back no cursor`);
  return body.nextCursor;
};

/** Returns the error envelope's code, whatever the status was. */
const readErrorCode = async (response: Response): Promise<string> =>
  ((await response.json()) as { error?: { code?: string } }).error?.code ?? "no envelope";

/** Mints three API keys in order, so a listing has something to sort. */
const mintThreeKeys = async (base: string, token: string): Promise<void> => {
  for (const name of ["a", "b", "c"]) {
    const minted = await post(base, "/api/v1/api-keys", { name }, token);
    expect(minted.status).toBe(200);
  }
};

describe("paging, sorting, cursors, and query bounds over the wire", () => {
  const dashes = Buffer.from(JSON.stringify(["x", "-".repeat(36)]), "utf8").toString("base64url");

  it("sorts api-keys and secrets, rejects bad sort/cursor/cross-listing/sort-mismatch cursors, and bounds username and repeated id queries", async () => {
    await withServer(async ({ base, audit }) => {
      const token = await completeSetup(base);
      await mintThreeKeys(base, token);

      // Sort on api-keys
      expect(await listApiKeyNames(base, token, "")).toEqual(["c", "b", "a"]);
      expect(await listApiKeyNames(base, token, "?sort=createdAt:asc")).toEqual(["a", "b", "c"]);
      expect(await listApiKeyNames(base, token, "?sort=createdAt:desc")).toEqual(["c", "b", "a"]);
      expect(await listApiKeyNames(base, token, "?sort=createdAt")).toEqual(["a", "b", "c"]);

      for (const badSort of ["?sort=bogus:asc", "?sort=createdAt:sideways"]) {
        const resp = await send("GET", base, `/api/v1/api-keys${badSort}`, { token });
        expect(resp.status, badSort).toBe(400);
        expect(await readErrorCode(resp), badSort).toBe("validation");
      }

      // Sort on secrets
      for (const name of ["alpha", "beta"]) {
        const stored = await send("PUT", base, `/api/v1/secrets/plugin/p1/${name}`, {
          body: { value: "v" },
          token,
        });
        expect(stored.status).toBe(200);
      }
      const listSecretNames = async (query: string): Promise<Array<string>> => {
        const response = await send("GET", base, `/api/v1/secrets?ownerKind=plugin${query}`, {
          token,
        });
        expect(response.status).toBe(200);
        const body = (await response.json()) as { items: ReadonlyArray<{ name: string }> };
        return body.items.map((item) => item.name);
      };
      expect(await listSecretNames("")).toEqual(["alpha", "beta"]);
      expect(await listSecretNames("&sort=name:desc")).toEqual(["beta", "alpha"]);

      // Malformed cursor
      for (const path of ["/api/v1/api-keys", "/api/v1/secrets", "/api/v1/profiles"]) {
        const response = await send("GET", base, `${path}?cursor=${dashes}`, { token });
        expect(response.status, path).toBe(400);
        expect(await readErrorCode(response), path).toBe("validation");
      }

      // Cross-listing cursor
      const fromSecrets = await readNextCursor(base, token, "/api/v1/secrets?limit=1");
      const fromProfiles = await readNextCursor(base, token, "/api/v1/profiles?limit=1");
      for (const cursor of [fromSecrets, fromProfiles]) {
        const response = await send("GET", base, `/api/v1/api-keys?cursor=${cursor}`, { token });
        expect(response.status).toBe(400);
        expect(await readErrorCode(response)).toBe("validation");
      }

      // Wrong-sort cursor rejected, original sort still works
      const descending = await readNextCursor(base, token, "/api/v1/api-keys?limit=1");
      const replayed = await send(
        "GET",
        base,
        `/api/v1/api-keys?limit=1&sort=createdAt:asc&cursor=${descending}`,
        { token },
      );
      expect(replayed.status).toBe(400);
      expect(await readErrorCode(replayed)).toBe("validation");
      expect(await listApiKeyNames(base, token, `?limit=1&cursor=${descending}`)).toEqual(["b"]);

      // Huge username rejected before auth/audit
      const huge = await post(base, "/api/v1/auth/login", {
        username: "x".repeat(20_000),
        password: "correct horse battery staple",
      });
      expect(huge.status).toBe(400);
      expect(await readErrorCode(huge)).toBe("validation");
      expect(await audit("auth.login.failed")).toHaveLength(0);

      // Repeated id query caps
      for (const { key, most } of [
        { key: "workspaceId", most: MAX_SESSION_WORKSPACE_IDS },
        { key: "runId", most: MAX_SESSION_RUN_IDS },
      ]) {
        const idsQuery = (count: number): string =>
          Array.from({ length: count }, () => `${key}=${Bun.randomUUIDv7()}`).join("&");
        const full = await send(
          "GET",
          base,
          `/api/v1/sessions?${idsQuery(most)}&kind=thread&limit=${String(MAX_PAGE_LIMIT)}`,
          { token },
        );
        expect(full.status, `${key} at cap: ${await full.clone().text()}`).toBe(200);
        expect(((await full.json()) as { items: ReadonlyArray<unknown> }).items).toEqual([]);

        const tooMany = await send("GET", base, `/api/v1/sessions?${idsQuery(most + 1)}`, {
          token,
        });
        expect(tooMany.status, `${key} over cap`).toBe(400);
        expect(await readErrorCode(tooMany), `${key} over cap code`).toBe("validation");
      }
    });
  });
});
