/**
 * Tests for the runner operations over a real HTTP server: the fields a list
 * and a single runner return, what an update, a join, a lifecycle change and
 * a join token do over HTTP, and what an anonymous caller gets.
 *
 * Runners that do not join in a test are created with the harness's
 * `insertRunner`, which uses the real repository.
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import type { RunnerFacts, SessionStart, SessionStop as SessionStopFrame } from "@hercule/protocol";
import type { Runner, RunnerDetail, Session } from "@hercule/contract";
import { uuidFromString, withTransaction } from "../db";
import { hashToken } from "../credentials";
import type { ServerHarness } from "../http/testing";
import { SETUP_TOKEN, completeSetup, del, get, post, send, withServer } from "../http/testing";
import { buildHarnessDefinition, buildPluginWithProviderPerHarness } from "../plugins/testing";
import {
  listFrames,
  waitForFrames,
  reportEvent,
  waitUntil,
  WAIT_DEADLINE_MS,
  withFleet as sharedWithFleet,
  type Arranged,
} from "../sessions/testing";

interface RunnerPage {
  readonly items: ReadonlyArray<Runner>;
  readonly nextCursor?: string;
}

/** A valid id that matches no runner. */
const UNKNOWN_ID = "0199e0e7-9999-7000-8000-000000000000";

const listRunners = async (base: string, token: string, query = ""): Promise<RunnerPage> => {
  const response = await get(base, `/api/v1/runners${query}`, token);
  expect(response.status).toBe(200);
  return (await response.json()) as RunnerPage;
};

const readRunner = async (base: string, token: string, id: string): Promise<RunnerDetail> => {
  const response = await get(base, `/api/v1/runners/${id}`, token);
  expect(response.status).toBe(200);
  return (await response.json()) as RunnerDetail;
};

const patchRunner = (base: string, token: string, id: string, body: unknown): Promise<Response> =>
  send("PATCH", base, `/api/v1/runners/${id}`, { body, token });

/** Sends a lifecycle change, the way the runner page's buttons do. */
const moveRunner = (
  base: string,
  token: string,
  id: string,
  verb: string,
  body: unknown = {},
): Promise<Response> => send("POST", base, `/api/v1/runners/${id}/${verb}`, { body, token });

const listRunnerNames = (page: RunnerPage): ReadonlyArray<string> =>
  page.items.map((runner) => runner.name).sort();

/** The response a runner gets when it joins. */
interface JoinAnswer {
  readonly runnerId: string;
  readonly credential: string;
  readonly controllerIdentityId: string;
  readonly controllerPublicKey: string;
  readonly name: string;
}

/** Reads every row of a table, whatever its columns are. */
const readAllRows = (
  sql: ServerHarness["sql"],
  table: string,
): Promise<ReadonlyArray<Record<string, unknown>>> =>
  Effect.runPromise(
    Effect.orDie(sql.unsafe<Record<string, unknown>>(`SELECT rowid, * FROM ${table}`)),
  );

/**
 * Reads the join token rows as the database stores them.
 *
 * The table is found through the schema rather than named here, so the test
 * checks what the database really stores, not what this file guessed the table
 * is called.
 */
const readJoinTokenRows = async (
  sql: ServerHarness["sql"],
): Promise<{ readonly table: string; readonly rows: ReadonlyArray<Record<string, unknown>> }> => {
  const tables = await Effect.runPromise(
    Effect.orDie(
      sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%join%token%'`,
    ),
  );
  expect(
    tables.map((one) => one.name),
    "exactly one table holds the join tokens",
  ).toHaveLength(1);
  const table = tables[0]!.name;
  return { table, rows: await readAllRows(sql, table) };
};

/**
 * Moves the token's timestamps two hours back, because a test cannot wait an
 * hour. Both timestamps move together, so the row describes a token created
 * two hours ago that expired one hour ago. A token that expired before it was
 * created would fail the table's CHECK constraint.
 */
const expireJoinToken = async (sql: ServerHarness["sql"], id: string): Promise<void> => {
  const TWO_HOURS = 2 * 60 * 60 * 1000;
  const shiftTwoHoursBack = (at: string): string =>
    new Date(Date.parse(at) - TWO_HOURS).toISOString();
  const key = uuidFromString(id);
  const [row] = await Effect.runPromise(
    Effect.orDie(
      sql<{ readonly created_at: string; readonly expires_at: string }>`
        SELECT created_at, expires_at FROM runner_join_tokens WHERE id = ${key}`,
    ),
  );
  expect(row, `no join token row has the id ${id}`).toBeDefined();
  await Effect.runPromise(
    Effect.orDie(
      withTransaction(
        sql,
        sql`
          UPDATE runner_join_tokens
          SET created_at = ${shiftTwoHoursBack(row!.created_at)}, expires_at = ${shiftTwoHoursBack(row!.expires_at)}
          WHERE id = ${key}`,
      ),
    ),
  );
};

/** Creates a join token the way the fleet page's "Add machine" dialog does. */
const mintJoinToken = async (
  base: string,
  token: string,
): Promise<{ readonly id: string; readonly token: string; readonly expiresAt: string }> => {
  const response = await post(base, "/api/v1/runners/join-tokens", {}, token);
  expect(response.status, await response.clone().text()).toBe(201);
  return (await response.json()) as { id: string; token: string; expiresAt: string };
};

interface ListedJoinToken {
  readonly id: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

/**
 * Lists the join tokens that can still be spent, as the "Add machine" dialog
 * reads them. The list is not paged: a token lasts an hour and runners join
 * one at a time, so the list is always short.
 */
const listJoinTokens = async (
  base: string,
  token: string,
): Promise<ReadonlyArray<ListedJoinToken>> => {
  const response = await get(base, "/api/v1/runners/join-tokens", token);
  expect(response.status, await response.clone().text()).toBe(200);
  const body = await response.json();
  expect(Array.isArray(body), JSON.stringify(body)).toBe(true);
  return body as ReadonlyArray<ListedJoinToken>;
};

/** Revokes a join token, the way the Revoke button next to it does. */
const revokeJoinToken = (base: string, token: string, id: string): Promise<Response> =>
  del(base, `/api/v1/runners/join-tokens/${id}`, token);

/** Sends a join request, as a runner holding a join token does. */
const joinWith = (base: string, bearer: string, body: unknown): Promise<Response> =>
  send("POST", base, "/api/v1/runners/join", { body, token: bearer });

const join = (base: string, bearer: string): Promise<Response> => joinWith(base, bearer, {});

const enlist = async (base: string, bearer: string, body: unknown = {}): Promise<JoinAnswer> => {
  const response = await joinWith(base, bearer, body);
  expect(response.status, await response.clone().text()).toBe(201);
  return (await response.json()) as JoinAnswer;
};

const patchController = (base: string, token: string, body: unknown): Promise<Response> =>
  send("PATCH", base, "/api/v1/controller", { body, token });

const countRunners = async (base: string, token: string): Promise<number> =>
  (await listRunners(base, token)).items.length;

const insertThreeRunners = async (harness: ServerHarness) => ({
  online: await harness.insertRunner({ name: "iris", connectivity: "online", labels: ["gpu"] }),
  offline: await harness.insertRunner({ name: "atlas", connectivity: "offline" }),
  retired: await harness.insertRunner({
    name: "vega",
    connectivity: "offline",
    lifecycle: "retired",
  }),
});

describe("GET /runners and GET /runners/{id}", () => {
  it("lists, filters, sorts, paginates, validates query params, and reads runner detail with capabilities and protocolVersion", async () => {
    await withServer(async (harness) => {
      const token = await completeSetup(harness.base);
      const { online, offline } = await insertThreeRunners(harness);

      const page = await listRunners(harness.base, token);
      expect(listRunnerNames(page)).toEqual(["atlas", "iris", "vega"]);

      const listedRow = page.items.find((runner) => runner.id === online.id);
      expect(listedRow).toBeDefined();
      for (const field of [
        "id",
        "name",
        "connectivity",
        "lifecycle",
        "reserved",
        "version",
        "labels",
        "facts",
        "metrics",
        "maxConcurrentSessions",
        "lastSeenAt",
      ]) {
        expect(Object.keys(listedRow ?? {}), `a listed runner carries ${field}`).toContain(field);
      }
      expect(Object.keys(listedRow ?? {}), "the five-valued state is gone").not.toContain("state");
      expect(listedRow).toMatchObject({
        id: online.id,
        name: "iris",
        connectivity: "online",
        lifecycle: "active",
        reserved: false,
        labels: ["gpu"],
        maxConcurrentSessions: 1,
      });

      expect(
        listRunnerNames(await listRunners(harness.base, token, "?connectivity=online")),
      ).toEqual(["iris"]);
      expect(listRunnerNames(await listRunners(harness.base, token, "?lifecycle=retired"))).toEqual(
        ["vega"],
      );
      expect(listRunnerNames(await listRunners(harness.base, token, "?lifecycle=active"))).toEqual([
        "atlas",
        "iris",
      ]);
      expect(listRunnerNames(await listRunners(harness.base, token, "?label=gpu"))).toEqual([
        "iris",
      ]);
      expect(
        listRunnerNames(await listRunners(harness.base, token, "?connectivity=online&label=gpu")),
      ).toEqual(["iris"]);
      expect(
        listRunnerNames(await listRunners(harness.base, token, "?connectivity=offline&label=gpu")),
      ).toEqual([]);

      expect((await listRunners(harness.base, token, "?sort=name:desc")).items[0]?.name).toBe(
        "vega",
      );
      const first = await listRunners(harness.base, token, "?limit=2");
      expect(first.items.map((runner) => runner.name)).toEqual(["atlas", "iris"]);
      expect(first.nextCursor).toBeDefined();
      const rest = await listRunners(
        harness.base,
        token,
        `?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`,
      );
      expect(rest.items.map((runner) => runner.name)).toEqual(["vega"]);
      expect(rest.nextCursor).toBeUndefined();

      const crossed = await get(
        harness.base,
        `/api/v1/runners?sort=name:desc&cursor=${encodeURIComponent(first.nextCursor!)}`,
        token,
      );
      expect(crossed.status).toBe(400);
      expect(await crossed.json()).toMatchObject({ error: { code: "validation" } });

      for (const query of ["?connectivity=asleep", "?connectivity=draining", "?lifecycle=online"]) {
        const response = await get(harness.base, `/api/v1/runners${query}`, token);
        expect(response.status, query).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: "validation" } });
      }

      const detail = await readRunner(harness.base, token, online.id);
      for (const field of ["negotiatedCapabilities", "protocolVersion"]) {
        expect(Object.keys(detail), `a read runner carries ${field}`).toContain(field);
      }
      expect(Object.keys(detail)).not.toContain("state");

      const unknown = await get(harness.base, `/api/v1/runners/${UNKNOWN_ID}`, token);
      expect(unknown.status).toBe(404);
      expect(await unknown.json()).toMatchObject({ error: { code: "not_found" } });

      const malformed = await get(harness.base, "/api/v1/runners/not-a-runner-id", token);
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toMatchObject({ error: { code: "validation" } });

      // Undecodable reported JSON columns read as null and do not break list.
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            harness.sql,
            harness.sql`UPDATE runners
                        SET facts = '{"os":42}',
                            metrics = 'not json at all',
                            negotiated_capabilities = '{"not":"a list"}'
                        WHERE id = ${uuidFromString(online.id)}`,
          ),
        ),
      );
      const degraded = await readRunner(harness.base, token, online.id);
      expect(degraded.facts).toBeNull();
      expect(degraded.metrics).toBeNull();
      expect(degraded.negotiatedCapabilities).toBeNull();
      expect((await listRunners(harness.base, token)).items.map((one) => one.id)).toContain(
        offline.id,
      );
    });
  });
});

describe("PATCH /runners/{id}", () => {
  it("updates individual fields, toggles reserved, defaults session cap to 1, skips no-op audits, and records user actor", async () => {
    await withServer(async (harness) => {
      const token = await completeSetup(harness.base);
      const runner = await harness.insertRunner({
        name: "iris",
        connectivity: "online",
        labels: ["gpu"],
      });
      expect((await readRunner(harness.base, token, runner.id)).maxConcurrentSessions).toBe(1);

      // No-op patch writes no audit entry.
      const noop = await patchRunner(harness.base, token, runner.id, {
        name: "iris",
        labels: ["gpu"],
      });
      expect(noop.status).toBe(200);
      expect(await harness.audit("runner.updated")).toHaveLength(0);

      const renamed = await patchRunner(harness.base, token, runner.id, { name: "iris-2" });
      expect(renamed.status).toBe(200);
      expect(await renamed.json()).toMatchObject({
        id: runner.id,
        name: "iris-2",
        connectivity: "online",
        lifecycle: "active",
        labels: ["gpu"],
        maxConcurrentSessions: 1,
      });

      const relabelled = await patchRunner(harness.base, token, runner.id, {
        labels: ["cpu", "arm"],
      });
      expect(relabelled.status).toBe(200);
      expect(await relabelled.json()).toMatchObject({
        name: "iris-2",
        labels: ["cpu", "arm"],
      });

      const capped = await patchRunner(harness.base, token, runner.id, {
        maxConcurrentSessions: 8,
      });
      expect(capped.status).toBe(200);
      expect(await capped.json()).toMatchObject({ maxConcurrentSessions: 8 });

      const flipped = await patchRunner(harness.base, token, runner.id, { reserved: true });
      expect(flipped.status, await flipped.clone().text()).toBe(200);
      expect(await flipped.json()).toMatchObject({ id: runner.id, reserved: true });

      expect(await readRunner(harness.base, token, runner.id)).toMatchObject({
        name: "iris-2",
        labels: ["cpu", "arm"],
        maxConcurrentSessions: 8,
        reserved: true,
        connectivity: "online",
      });

      const entries = await harness.audit("runner.updated");
      expect(entries).toHaveLength(4);
      for (const entry of entries) expect(entry.actor).toBe("user");
      expect(JSON.stringify(entries[3]?.payload)).toContain("reserved");
    });
  });

  it("rejects empty patches, invalid field values, and read-only fields without modifying the runner", async () => {
    await withServer(async (harness) => {
      const token = await completeSetup(harness.base);
      const runner = await harness.insertRunner({
        name: "iris",
        connectivity: "online",
        labels: ["gpu"],
      });

      for (const body of [
        {},
        { name: "" },
        { maxConcurrentSessions: 0 },
        { diskWatermarkBytes: 0 },
        { labels: [7] },
        { name: "iris-2", facts: { os: "linux" } },
        { name: "iris-2", connectivity: "unreachable" },
        { name: "iris-2", lifecycle: "retired" },
        { name: "iris-2", metrics: { diskFreeBytes: 1 } },
      ]) {
        const response = await patchRunner(harness.base, token, runner.id, body);
        expect(response.status, JSON.stringify(body)).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: "validation" } });
      }

      expect(await harness.audit("runner.updated")).toHaveLength(0);
      expect(await readRunner(harness.base, token, runner.id)).toMatchObject({
        name: "iris",
        connectivity: "online",
        lifecycle: "active",
        labels: ["gpu"],
      });
    });
  });
});

describe("the infra routes with no credential", () => {
  it("all return 401", async () => {
    await withServer(async (harness) => {
      const token = await completeSetup(harness.base);
      const runner = await harness.insertRunner({ name: "iris" });

      const responses = [
        await send("GET", harness.base, "/api/v1/runners"),
        await send("GET", harness.base, `/api/v1/runners/${runner.id}`),
        await send("PATCH", harness.base, `/api/v1/runners/${runner.id}`, {
          body: { name: "iris-2" },
        }),
        await send("PATCH", harness.base, "/api/v1/controller", { body: {} }),
        await send("POST", harness.base, "/api/v1/runners/join-tokens", { body: {} }),
      ];

      for (const response of responses) {
        expect(response.status).toBe(401);
        expect(await response.json()).toMatchObject({ error: { code: "unauthenticated" } });
      }

      // No anonymous request changed anything.
      expect(await readRunner(harness.base, token, runner.id)).toMatchObject({ name: "iris" });
    });
  });
});

describe("POST/GET/DELETE /runners/join-tokens and POST /runners/join", () => {
  it("mints single-use tokens without storing plaintext, prunes expired tokens, lists open tokens without secrets, and revokes tokens with audit", async () => {
    await withServer(async (harness) => {
      const token = await completeSetup(harness.base);
      const before = Date.now();

      const spent = await mintJoinToken(harness.base, token);
      const stale = await mintJoinToken(harness.base, token);
      const revoked = await mintJoinToken(harness.base, token);
      const live = await mintJoinToken(harness.base, token);

      expect(spent.token).not.toBe(stale.token);
      for (const minted of [spent, stale, revoked, live]) {
        expect(typeof minted.token).toBe("string");
        expect(minted.token.length).toBeGreaterThan(0);
        const ahead = Date.parse(minted.expiresAt) - before;
        expect(ahead).toBeGreaterThan(59 * 60 * 1000);
        expect(ahead).toBeLessThanOrEqual(61 * 60 * 1000);
      }

      // DB secret-absence check.
      const { rows } = await readJoinTokenRows(harness.sql);
      expect(rows).toHaveLength(4);
      for (const row of rows) {
        for (const [column, value] of Object.entries(row)) {
          for (const minted of [spent, stale, revoked, live]) {
            expect(String(value), `${column} holds the token itself`).not.toContain(minted.token);
          }
        }
      }

      expect((await join(harness.base, spent.token)).status).toBe(201);
      await expireJoinToken(harness.sql, stale.id);

      // List returns only open tokens and never leaks token or hash.
      const items = await listJoinTokens(harness.base, token);
      expect(items.map((item) => item.id).sort()).toEqual([revoked.id, live.id].sort());
      for (const item of items) {
        expect(Object.keys(item).sort()).toEqual(["createdAt", "expiresAt", "id"]);
        expect(Number.isNaN(Date.parse(item.createdAt)), item.createdAt).toBe(false);
      }
      const listBody = JSON.stringify(items);
      for (const minted of [spent, stale, revoked, live]) {
        expect(listBody).not.toContain(minted.token);
        expect(listBody).not.toContain(hashToken(minted.token));
      }

      // Revoking unknown, spent, or expired returns 404 and writes no audit.
      for (const id of [UNKNOWN_ID, spent.id, stale.id]) {
        const refused = await revokeJoinToken(harness.base, token, id);
        expect(refused.status, id).toBe(404);
        expect(await refused.json()).toMatchObject({ error: { code: "not_found" } });
      }
      expect(await harness.audit("runner.joinToken.revoked")).toHaveLength(0);

      // Revoking an open token blocks join, leaves other open tokens usable, and writes audit without plaintext.
      const revokeRes = await revokeJoinToken(harness.base, token, revoked.id);
      expect(revokeRes.status, await revokeRes.clone().text()).toBe(200);
      expect((await join(harness.base, revoked.token)).status).toBe(401);
      const revokeEntries = await harness.audit("runner.joinToken.revoked");
      expect(revokeEntries).toHaveLength(1);
      expect(revokeEntries[0]?.actor).toBe("user");
      expect(JSON.stringify(revokeEntries[0]?.payload)).toContain(revoked.id);
      expect(JSON.stringify(revokeEntries[0]?.payload)).not.toContain(revoked.token);

      // Minting a new token prunes expired rows.
      const fresh = await mintJoinToken(harness.base, token);
      expect((await join(harness.base, stale.token)).status).toBe(401);
      expect((await join(harness.base, live.token)).status).toBe(201);
      expect((await join(harness.base, fresh.token)).status).toBe(201);
    });
  });

  it("joins runners with hashed credentials, distinct names, system actor audit, default runner rules, and reserved flag", async () => {
    await withServer(async (harness) => {
      const token = await completeSetup(harness.base);
      const readDefaultRunnerId = async (): Promise<string | null> =>
        (
          (await (await get(harness.base, "/api/v1/controller", token)).json()) as {
            defaultRunnerId: string | null;
          }
        ).defaultRunnerId;

      // A reserved runner is never made the fleet default, even when it is the first runner to join.
      const firstReserved = await enlist(
        harness.base,
        (await mintJoinToken(harness.base, token)).token,
        { reserved: true },
      );
      expect(await readDefaultRunnerId()).toBeNull();
      expect((await readRunner(harness.base, token, firstReserved.runnerId)).reserved).toBe(true);
    });

    await withServer(async (harness) => {
      const token = await completeSetup(harness.base);
      const readDefaultRunnerId = async (): Promise<string | null> =>
        (
          (await (await get(harness.base, "/api/v1/controller", token)).json()) as {
            defaultRunnerId: string | null;
          }
        ).defaultRunnerId;

      expect(await readDefaultRunnerId()).toBeNull();

      // First non-reserved runner becomes default; verify full answer shape, controller identity, and DB credential-hash check.
      const minted = await mintJoinToken(harness.base, token);
      const response = await send("POST", harness.base, "/api/v1/runners/join", {
        body: {},
        token: minted.token,
      });
      const body = await response.text();
      expect([200, 201], body).toContain(response.status);
      const first = JSON.parse(body) as JoinAnswer;

      for (const field of [
        "runnerId",
        "credential",
        "controllerIdentityId",
        "controllerPublicKey",
        "name",
      ]) {
        expect(Object.keys(first), `the join answer carries ${field}`).toContain(field);
      }
      expect(first.credential.length).toBeGreaterThan(0);
      expect(first.name.length).toBeGreaterThan(0);

      const controller = (await (await get(harness.base, "/api/v1/controller", token)).json()) as {
        id: string;
        publicKey: string;
      };
      expect(first.controllerIdentityId).toBe(controller.id);
      expect(first.controllerPublicKey).toBe(controller.publicKey);
      expect(await readDefaultRunnerId()).toBe(first.runnerId);

      const row = await readRunner(harness.base, token, first.runnerId);
      expect(row).toMatchObject({
        id: first.runnerId,
        name: first.name,
        connectivity: "offline",
        lifecycle: "active",
        reserved: false,
      });
      expect(Object.keys(row)).not.toContain("state");

      const runnerRows = await readAllRows(harness.sql, "runners");
      for (const runnerRow of runnerRows) {
        for (const [column, value] of Object.entries(runnerRow)) {
          expect(String(value), `${column} holds the credential itself`).not.toContain(
            first.credential,
          );
        }
      }

      // Second non-reserved runner gets a distinct name/credential and does not change the default.
      const second = await enlist(harness.base, (await mintJoinToken(harness.base, token)).token, {
        reserved: false,
      });
      expect(second.runnerId).not.toBe(first.runnerId);
      expect(second.name).not.toBe(first.name);
      expect(second.credential).not.toBe(first.credential);
      expect((await readRunner(harness.base, token, second.runnerId)).reserved).toBe(false);
      expect(await readDefaultRunnerId()).toBe(first.runnerId);

      // Deliberately clearing the default is preserved across later joins.
      await send("PATCH", harness.base, "/api/v1/controller", {
        body: { defaultRunnerId: null },
        token,
      });
      await enlist(harness.base, (await mintJoinToken(harness.base, token)).token, {});
      expect(await readDefaultRunnerId()).toBeNull();

      // Audit entries use system actor, link joinTokenId, record becameDefaultRunner, and never leak token.
      const log = (await (await get(harness.base, "/api/v1/events", token)).json()) as {
        items: ReadonlyArray<{
          kind: string;
          actor: string | null;
          payload: Record<string, unknown>;
        }>;
      };
      const joined = log.items.filter((entry) => entry.kind === "runner.joined").reverse();
      expect(joined.map((entry) => entry.payload["becameDefaultRunner"])).toEqual([
        true,
        false,
        false,
      ]);
      const firstJoined = joined[0]!;
      expect(firstJoined.actor).toBe("system");
      expect(firstJoined.payload).toMatchObject({ runnerId: first.runnerId, name: first.name });
      const mintedRow = log.items.find(
        (entry) =>
          entry.kind === "runner.joinToken.minted" &&
          entry.payload["joinTokenId"] === firstJoined.payload["joinTokenId"],
      );
      expect(mintedRow?.actor).toBe("user");
      for (const entry of log.items) {
        expect(JSON.stringify(entry.payload)).not.toContain(minted.token);
      }
    });
  });

  it("rejects reused, expired, unknown, user-credential, and malformed join requests without joining", async () => {
    await withServer(async (harness) => {
      const token = await completeSetup(harness.base);

      for (const bearer of ["a-token-nobody-minted", token, SETUP_TOKEN]) {
        const response = await join(harness.base, bearer);
        expect(response.status, bearer).toBe(401);
      }

      const expired = await mintJoinToken(harness.base, token);
      await expireJoinToken(harness.sql, expired.id);
      expect((await join(harness.base, expired.token)).status).toBe(401);

      for (const body of ["", "not json", { reserved: "yes" }, { reservd: true }]) {
        const minted = await mintJoinToken(harness.base, token);
        const response = await send("POST", harness.base, "/api/v1/runners/join", {
          body,
          token: minted.token,
        });
        expect(response.status, JSON.stringify(body)).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: "validation" } });
      }
      expect(await countRunners(harness.base, token)).toBe(0);

      const singleUse = await mintJoinToken(harness.base, token);
      expect((await join(harness.base, singleUse.token)).status).toBeLessThan(300);
      expect((await join(harness.base, singleUse.token)).status).toBe(401);
      expect(await countRunners(harness.base, token)).toBe(1);
    });
  });

  it("is reachable before Hercule has been set up, because the local runner joins then", async () => {
    await withServer(async (harness) => {
      const response = await join(harness.base, await harness.joinToken());
      expect(response.status, await response.clone().text()).toBe(201);

      // Every operation is still closed: setup has not happened.
      expect((await get(harness.base, "/api/v1/runners")).status).toBe(401);
    });
  });
});

describe("POST /runners/{id}/drain, /undrain, and /retire", () => {
  it("drains, undrains, and retires accounted runners while preserving rows and clearing the default when retired", async () => {
    await withServer(async (harness) => {
      const token = await completeSetup(harness.base);
      const chosen = await harness.insertRunner({ name: "iris", connectivity: "online" });
      const other = await harness.insertRunner({
        name: "atlas",
        connectivity: "offline",
        lifecycle: "draining",
      });
      expect(
        (await patchController(harness.base, token, { defaultRunnerId: chosen.id })).status,
      ).toBe(200);
      const readDefaultRunnerId = async (): Promise<string | null> =>
        (
          (await (await get(harness.base, "/api/v1/controller", token)).json()) as {
            defaultRunnerId: string | null;
          }
        ).defaultRunnerId;

      const drained = await moveRunner(harness.base, token, chosen.id, "drain");
      expect(drained.status, await drained.clone().text()).toBe(200);
      expect(await drained.json()).toMatchObject({
        id: chosen.id,
        lifecycle: "draining",
        connectivity: "online",
      });
      expect(await harness.audit("runner.drained")).toMatchObject([
        { actor: "user", payload: { runnerId: chosen.id } },
      ]);

      const undrained = await moveRunner(harness.base, token, chosen.id, "undrain");
      expect(undrained.status, await undrained.clone().text()).toBe(200);
      expect(await undrained.json()).toMatchObject({ id: chosen.id, lifecycle: "active" });
      expect(await harness.audit("runner.undrained")).toMatchObject([
        { actor: "user", payload: { runnerId: chosen.id } },
      ]);

      // Retiring a non-default offline draining runner leaves default intact.
      expect((await moveRunner(harness.base, token, other.id, "retire")).status).toBe(200);
      expect(await readDefaultRunnerId()).toBe(chosen.id);

      // Retiring the default online active runner clears default and keeps the row.
      expect((await moveRunner(harness.base, token, chosen.id, "retire")).status).toBe(200);
      expect(await readDefaultRunnerId()).toBeNull();
      expect(await readRunner(harness.base, token, chosen.id)).toMatchObject({
        id: chosen.id,
        name: "iris",
        lifecycle: "retired",
      });
      expect(listRunnerNames(await listRunners(harness.base, token))).toEqual(["atlas", "iris"]);
      const entries = await harness.audit("runner.retired");
      expect(entries.map((entry) => entry.payload["lostDefaultRunner"])).toEqual([false, true]);
    });
  });

  it("does not retire an unreachable runner unless forced", async () => {
    await withServer(async (harness) => {
      const token = await completeSetup(harness.base);
      const active = await harness.insertRunner({ name: "iris", connectivity: "unreachable" });
      const draining = await harness.insertRunner({
        name: "atlas",
        connectivity: "unreachable",
        lifecycle: "draining",
      });

      for (const runner of [active, draining]) {
        const refused = await moveRunner(harness.base, token, runner.id, "retire");
        expect(refused.status, runner.name).toBe(409);
        const body = (await refused.json()) as { error: { code: string; message: string } };
        expect(body.error.code).toBe("invalid_state");
        expect(body.error.message).toContain("unreachable");
      }

      expect(await readRunner(harness.base, token, active.id)).toMatchObject({
        lifecycle: "active",
        connectivity: "unreachable",
      });
      expect((await readRunner(harness.base, token, draining.id)).lifecycle).toBe("draining");
      expect(await harness.audit("runner.retired")).toHaveLength(0);

      for (const runner of [active, draining]) {
        const forced = await moveRunner(harness.base, token, runner.id, "retire", { force: true });
        expect(forced.status, await forced.clone().text()).toBe(200);
        expect(await forced.json()).toMatchObject({ id: runner.id, lifecycle: "retired" });
      }
      expect(await harness.audit("runner.retired")).toHaveLength(2);
    });
  });
});

const GIB = 1024 * 1024 * 1024;

describe("the disk watermark placement checks a runner against", () => {
  it("is ten gibibytes until the owner sets one, and the API returns the value in effect", async () => {
    await withServer(async (harness) => {
      const token = await completeSetup(harness.base);
      const runner = await harness.insertRunner({ name: "iris", connectivity: "online" });

      // Nobody has set one, so the runner returns the default rather than
      // nothing.
      expect((await readRunner(harness.base, token, runner.id)).diskWatermarkBytes).toBe(10 * GIB);

      const set = await patchRunner(harness.base, token, runner.id, {
        diskWatermarkBytes: 2 * GIB,
      });
      expect(set.status, await set.clone().text()).toBe(200);
      expect(await set.json()).toMatchObject({ diskWatermarkBytes: 2 * GIB });
      expect((await readRunner(harness.base, token, runner.id)).diskWatermarkBytes).toBe(2 * GIB);

      // A runner that has reported its disk: 4 GiB free, which is above the
      // 2 GiB watermark just set, so it is accepting placements.
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            harness.sql,
            harness.sql`UPDATE runners SET metrics = ${JSON.stringify({
              diskFreeBytes: 4 * GIB,
              availableMemoryBytes: 16 * GIB,
            })} WHERE id = ${uuidFromString(runner.id)}`,
          ),
        ),
      );
      const before = await harness.audit("runner.placementsChanged");

      // Raising the watermark above the free disk it already reported is the
      // same change a report would cause, and it is recorded the same way.
      const raised = await patchRunner(harness.base, token, runner.id, {
        diskWatermarkBytes: 8 * GIB,
      });
      expect(raised.status, await raised.clone().text()).toBe(200);

      const after = await harness.audit("runner.placementsChanged");
      expect(after).toHaveLength(before.length + 1);
      const flip = after[after.length - 1];
      expect(flip?.actor).toBe("system");
      expect(flip?.payload).toMatchObject({ runnerId: runner.id, acceptingPlacements: false });
    });
  });
});

/**
 * Retiring a runner that still has sessions. This needs a real runner on the
 * real socket, so these tests use the shared fleet rather than an inserted
 * row: retiring has to handle sessions, and sessions exist only where a runner
 * can receive a start frame.
 */
const FLEET_FACTS: RunnerFacts = {
  os: "darwin",
  arch: "arm64",
  totalMemoryBytes: 68719476736,
  docker: false,
  toolchains: [],
  harnesses: [{ name: "harness", present: true, path: "/usr/local/bin/harness" }],
  adapters: ["harnesses/full"],
  identityPort: 4939,
};

/**
 * The timeout for a test that sets up a fleet. It covers the fleet's shared
 * waits; a wait that outlasts the test timeout never gets to report what it
 * was waiting for.
 */
const FLEET_BUDGET_MS = WAIT_DEADLINE_MS * 3 + 10_000;

const withFleet = (body: (arranged: Arranged) => Promise<void>): Promise<void> =>
  sharedWithFleet(body, {
    plugins: [buildPluginWithProviderPerHarness("harnesses", [buildHarnessDefinition("full")])],
    facts: FLEET_FACTS,
    models: [
      {
        slug: "clever",
        name: "Clever",
        imageInput: { maxBytes: null },
        isDefault: true,
        options: [],
      },
    ],
  });

const readSession = async (arranged: Arranged, id: string): Promise<Session> => {
  const response = await get(arranged.harness.base, `/api/v1/sessions/${id}`, arranged.token);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as Session;
};

const spawnSession = async (arranged: Arranged, prompt: string): Promise<Session> => {
  const response = await post(
    arranged.harness.base,
    "/api/v1/sessions",
    { prompt },
    arranged.token,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as Session;
};

/**
 * Spawns a session and waits until the runner has reported it started and
 * answered that its prompt opened a turn, which makes the session `busy`.
 */
const spawnRunningSession = async (arranged: Arranged): Promise<Session> => {
  const session = await spawnSession(arranged, "hello");
  await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1);
  reportEvent(arranged.wire, 1, {
    eventId: crypto.randomUUID(),
    sessionId: session.id,
    at: "2026-09-07T10:00:00.000Z",
    _tag: "session.started",
  });
  return await waitUntil("started the session", async () => {
    const one = await readSession(arranged, session.id);
    return one.status === "busy" ? one : undefined;
  });
};

const setSessionCap = async (arranged: Arranged, cap: number): Promise<void> => {
  const response = await patchRunner(arranged.harness.base, arranged.token, arranged.runnerId, {
    maxConcurrentSessions: cap,
  });
  expect(response.status, await response.clone().text()).toBe(200);
};

describe("retiring a runner that still has sessions", () => {
  it(
    "is rejected while one is running, and when forced ends both running and queued sessions",
    async () => {
      await withFleet(async (arranged) => {
        await setSessionCap(arranged, 1);
        const live = await spawnRunningSession(arranged);
        const waiting = await spawnSession(arranged, "after you");
        expect(waiting.status).toBe("queued");

        const refused = await moveRunner(
          arranged.harness.base,
          arranged.token,
          arranged.runnerId,
          "retire",
        );

        expect(refused.status, await refused.clone().text()).toBe(409);
        const body = (await refused.json()) as { error: { code: string; message: string } };
        expect(body.error.code).toBe("invalid_state");
        expect(body.error.message).toContain("session");
        expect(
          (await readRunner(arranged.harness.base, arranged.token, arranged.runnerId)).lifecycle,
        ).toBe("active");

        const forced = await moveRunner(
          arranged.harness.base,
          arranged.token,
          arranged.runnerId,
          "retire",
          { force: true },
        );

        expect(forced.status, await forced.clone().text()).toBe(200);
        for (const session of [live, waiting]) {
          const ended = await waitUntil(`ended ${session.id}`, async () => {
            const one = await readSession(arranged, session.id);
            return one.status === "exited" ? one : undefined;
          });
          expect(ended.status).toBe("exited");
        }
        // The running session had a harness to stop; the queued one never did.
        await waitUntil("sent a sessionStop", () =>
          listFrames<SessionStopFrame>(arranged.wire, "sessionStop").length > 0 ? true : undefined,
        );
        expect(
          listFrames<SessionStopFrame>(arranged.wire, "sessionStop").map(
            (frame) => frame.sessionId,
          ),
        ).toEqual([live.id]);

        // One audit entry per session the retirement ended, with the reason.
        const stopped = await arranged.harness.audit("session.stopped");
        expect(stopped.map((row) => row.payload["sessionId"]).sort()).toEqual(
          [live.id, waiting.id].sort(),
        );
        for (const row of stopped) {
          expect(row.payload["runnerId"]).toBe(arranged.runnerId);
          expect(row.payload["reason"]).toBe("runner_retired");
        }
      });
    },
    FLEET_BUDGET_MS,
  );

  it(
    "retires without force when all its sessions are only queued",
    async () => {
      await withFleet(async (arranged) => {
        // Below the default watermark, so the session is placed on the runner
        // and waits there instead of starting.
        arranged.wire.send({
          _tag: "metricsReport",
          metrics: { diskFreeBytes: 4 * GIB, availableMemoryBytes: 16 * GIB },
        });
        await waitUntil("stored the low reading", async () => {
          const runner = await readRunner(arranged.harness.base, arranged.token, arranged.runnerId);
          return runner.metrics?.diskFreeBytes === 4 * GIB ? runner : undefined;
        });
        const waiting = await spawnSession(arranged, "no room");
        expect(waiting.status).toBe("queued");

        const retired = await moveRunner(
          arranged.harness.base,
          arranged.token,
          arranged.runnerId,
          "retire",
        );

        expect(retired.status, await retired.clone().text()).toBe(200);
        expect(await retired.json()).toMatchObject({ lifecycle: "retired" });
        const ended = await waitUntil("ended what was queued", async () => {
          const one = await readSession(arranged, waiting.id);
          return one.status === "exited" ? one : undefined;
        });
        expect(ended.status).toBe("exited");
      });
    },
    FLEET_BUDGET_MS,
  );
});
