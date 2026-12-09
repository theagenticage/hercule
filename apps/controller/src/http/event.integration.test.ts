/**
 * Tests the event log over HTTP: `GET /events`, `GET /events/{id}` and
 * `GET /events/counts`.
 *
 * Every row these tests read was written by a request in the same test, such
 * as a task created through `POST /tasks` or a failed login through
 * `POST /auth/login`, because the log is only useful if it holds what the API
 * actually did.
 */
import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { EventCountsByConnection, ListedEvent, type Task } from "@hercule/contract";
import { ingestEvent } from "../daemon/testing";
import { uuidFromString, withTransaction } from "../db";
import { createIntakeFixture, INTAKE_FIXTURE } from "../plugins/testing";
import { createConnection } from "../workflows/testing";
import { completeSetup, get, post, send, USERNAME, withServer } from "./testing";

/** One page of the log, as the API returns it. */
interface EventPage {
  readonly items: ReadonlyArray<Record<string, unknown>>;
  readonly nextCursor?: string;
}

const listEvents = async (base: string, token: string, query = ""): Promise<EventPage> => {
  const response = await get(base, `/api/v1/events${query}`, token);
  expect(response.status).toBe(200);
  return (await response.json()) as EventPage;
};

const createTask = async (base: string, token: string, title: string): Promise<Task> => {
  const response = await post(base, "/api/v1/tasks", { title, description: "" }, token);
  expect(response.status).toBe(200);
  return (await response.json()) as Task;
};

/** Sends a login that cannot succeed, which writes an `auth.login.failed` row. */
const failLogin = async (base: string): Promise<void> => {
  const response = await send("POST", base, "/api/v1/auth/login", {
    body: { username: USERNAME, password: "not the password" },
  });
  expect(response.status).toBe(401);
};

/** Returns a timestamp strictly between two batches of writes, for `since` and `until`. */
const captureInstantBetween = async (): Promise<string> => {
  await new Promise((resolve) => setTimeout(resolve, 10));
  const now = new Date().toISOString();
  await new Promise((resolve) => setTimeout(resolve, 10));
  return now;
};

const listKinds = (page: EventPage): ReadonlyArray<unknown> => page.items.map((item) => item.kind);

/** Returns the task titles from a page of `task.created` rows. */
const listTitles = (page: EventPage): ReadonlyArray<string | undefined> =>
  page.items.map((item) => (item.payload as { task?: { title?: string } }).task?.title);

const listIds = (page: EventPage): ReadonlyArray<number> =>
  page.items.map((item) => item.id as number);

describe("the event log over HTTP", () => {
  it("lists pipeline and audit events, filters by kind/since/until/connectionId/intake/text/source, reads by id, and records null actor on failed login", async () => {
    await withServer(async ({ base, sql, audit }) => {
      const token = await completeSetup(base);
      await createTask(base, token, "before the boundary");
      const boundary = await captureInstantBetween();
      await createTask(base, token, "after the boundary");
      await failLogin(base);

      // Unfiltered listing returns both pipeline and audit entries, all decoding as ListedEvent
      const all = await listEvents(base, token, "?limit=500");
      const created = all.items.find((item) => item.kind === "task.created");
      const failed = all.items.find((item) => item.kind === "auth.login.failed");
      expect(created).toMatchObject({ source: "platform", connectionId: null });
      expect(failed).toMatchObject({ source: "platform", connectionId: null, actor: null });
      for (const item of all.items) {
        expect(Schema.decodeUnknownExit(ListedEvent)(item)._tag, JSON.stringify(item)).toBe(
          "Success",
        );
      }
      const writtenFails = await audit("auth.login.failed");
      expect(writtenFails).toHaveLength(1);
      expect(writtenFails[0]?.actor).toBeNull();

      // Kind filter & default id desc / asc / unknown sort
      const createdPage = await listEvents(base, token, "?kind=task.created");
      expect(createdPage.items).toHaveLength(2);
      expect(new Set(listKinds(createdPage))).toEqual(new Set(["task.created"]));
      expect(createdPage.items[0]).toMatchObject({ signals: [], knownBy: [] });
      const descIds = listIds(createdPage);
      expect(descIds).toEqual([...descIds].sort((a, b) => b - a));
      expect(listIds(await listEvents(base, token, "?kind=task.created&sort=id:desc"))).toEqual(
        descIds,
      );
      expect(listIds(await listEvents(base, token, "?kind=task.created&sort=id:asc"))).toEqual(
        [...descIds].reverse(),
      );
      const badSort = await get(base, "/api/v1/events?sort=receivedAt", token);
      expect(badSort.status).toBe(400);
      expect(await badSort.json()).toMatchObject({ error: { code: "validation" } });

      expect((await listEvents(base, token, "?kind=auth.login.failed")).items).toHaveLength(1);
      expect((await listEvents(base, token, "?kind=task.exploded")).items).toEqual([]);

      // since & until filters
      expect(
        listTitles(await listEvents(base, token, `?kind=task.created&since=${boundary}`)),
      ).toEqual(["after the boundary"]);
      expect(
        listTitles(await listEvents(base, token, `?kind=task.created&until=${boundary}`)),
      ).toEqual(["before the boundary"]);
      expect(
        (
          await listEvents(
            base,
            token,
            "?kind=task.created&since=1970-01-01T00:00:00.000Z&until=2999-01-01T00:00:00.000Z",
          )
        ).items,
      ).toHaveLength(2);
      expect(
        (
          await listEvents(
            base,
            token,
            "?since=2999-01-01T00:00:00.000Z&until=2999-01-02T00:00:00.000Z",
          )
        ).items,
      ).toEqual([]);

      // Intake / source / text / connectionId filters on platform rows
      expect((await listEvents(base, token, "?source=platform")).items.length).toBeGreaterThan(0);
      expect((await listEvents(base, token, "?intake=true")).items).toEqual([]);
      expect((await listEvents(base, token, "?text=nothing-matches-this")).items).toEqual([]);
      expect(
        (
          await listEvents(
            base,
            token,
            "?kind=task.created&connectionId=0199e0e7-1111-7000-8000-000000000000",
          )
        ).items,
      ).toEqual([]);

      // Read single event by id (includes raw) and 404 for unknown id
      const id = descIds[0]!;
      expect(Number.isInteger(id)).toBe(true);
      const read = await get(base, `/api/v1/events/${String(id)}`, token);
      expect(read.status).toBe(200);
      const readEvent = (await read.json()) as Record<string, unknown>;
      expect(readEvent).toHaveProperty("raw");
      delete readEvent.raw;
      expect(createdPage.items[0]).toMatchObject(readEvent);
      const missing = await get(base, "/api/v1/events/999999", token);
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ error: { code: "not_found" } });

      // Connection event: connectionId filter, no raw in list, raw on read, and /events/counts
      const connectionId = "0199e0e7-1111-7000-8000-0000000000ab";
      const receivedAt = new Date(Date.now() - 60_000).toISOString();
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            sql,
            sql`INSERT INTO events
                (source, connection_id, system, kind, occurred_at, received_at,
                 dedup_key, refs, url, payload, raw, actor)
              VALUES
                ('github', ${uuidFromString(connectionId)}, 'github', 'github.issue.opened',
                 ${receivedAt}, ${receivedAt},
                 'issue-42', '["github:issue:owner/repo#42"]',
                 'https://github.com/owner/repo/issues/42', '{"number":42}', '{"raw":true}', NULL)`,
          ),
        ),
      );
      const connPage = await listEvents(base, token, `?connectionId=${connectionId}`);
      expect(connPage.items).toHaveLength(1);
      expect(connPage.items[0]).toMatchObject({
        source: "github",
        connectionId,
        kind: "github.issue.opened",
        refs: ["github:issue:owner/repo#42"],
        url: "https://github.com/owner/repo/issues/42",
        payload: { number: 42 },
        actor: null,
      });
      expect(connPage.items[0]).not.toHaveProperty("raw");
      const connRead = await get(base, `/api/v1/events/${String(connPage.items[0]!.id)}`, token);
      expect(await connRead.json()).toMatchObject({ raw: { raw: true } });

      const countsResp = await get(base, "/api/v1/events/counts", token);
      expect(countsResp.status).toBe(200);
      const counts = Schema.decodeUnknownSync(EventCountsByConnection)(await countsResp.json());
      expect(counts.connections).toEqual([
        { connectionId, hourly: [...Array.from({ length: 23 }, () => 0), 1] },
      ]);
    });
  });

  it("pages through seven rows at limit 2, returning each exactly once", async () => {
    await withServer(async ({ base }) => {
      const token = await completeSetup(base);
      for (let index = 0; index < 7; index++) {
        await createTask(base, token, `task ${String(index)}`);
      }

      const seen: Array<number> = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const query = `?kind=task.created&limit=2${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
        const result = await listEvents(base, token, query);
        expect(result.items.length).toBeLessThanOrEqual(2);
        seen.push(...listIds(result));
        cursor = result.nextCursor;
        if (cursor === undefined) break;
      }

      expect(cursor).toBeUndefined();
      expect(seen).toHaveLength(7);
      expect(new Set(seen).size).toBe(7);
      expect(seen).toEqual([...seen].sort((a, b) => b - a));
    });
  });
});

describe("the events Intake shows, for a real plugin", () => {
  it("returns an event of a kind available to triage and leaves out one of a kind that is off", async () => {
    const fixture = createIntakeFixture();
    await withServer(
      async (harness) => {
        const { base } = harness;
        const token = await completeSetup(base);
        const connectionId = await createConnection(base, token, INTAKE_FIXTURE.connectionType, {
          token: "an-intaked-token",
        });
        const event = (kind: string) => ({
          pluginId: INTAKE_FIXTURE.pluginId,
          connectionId,
          kind,
          title: kind,
          payload: { title: kind },
        });
        const opened = await ingestEvent(harness, event(INTAKE_FIXTURE.opened));
        const labeled = await ingestEvent(harness, event(INTAKE_FIXTURE.labeled));

        const intake = await listEvents(base, token, "?intake=true");
        expect(listIds(intake)).toEqual([opened]);
        const all = await listEvents(base, token, "?source=intaked");
        expect(listIds(all)).toEqual([labeled, opened]);
      },
      { plugins: [fixture.plugin] },
    );
  });
});
