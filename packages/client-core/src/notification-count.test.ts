/**
 * Tests `readUnseenNotificationCount` against a fake controller played at
 * `fetch`: a current controller counts, and an older one, which has no
 * `notification.count`, is read the way the sidebar read it before.
 */
import { describe, expect, it } from "vitest";
import type { Notification } from "@hercule/contract";
import { createClient } from "./client";
import { readUnseenNotificationCount } from "./notification-count";

const SINCE = "2026-12-01T09:00:00.000Z";

/** An informational notification created at `createdAt`. */
const notification = (index: number): Notification => ({
  id: `0199e0e7-0000-7000-8000-${String(index).padStart(12, "0")}`,
  kind: "triage.fyi",
  title: `Closed duplicate issue #${String(index)}`,
  producer: { type: "core" },
  subject: [],
  actions: [],
  status: "resolved",
  createdAt: SINCE,
});

/** The answer an older controller gives `/notifications/count`: it reads `count` as an id. */
const OLDER_CONTROLLER_REFUSAL = {
  error: {
    code: "validation",
    message: "the path is not valid",
    details: { issues: [{ path: ["id"], message: "Expected a canonical lowercase UUIDv7" }] },
  },
};

/** Builds a client whose fake controller answers each path with `answer`, and records the paths asked. */
const buildClient = (answer: (url: URL) => { status: number; body: unknown }) => {
  const asked: string[] = [];
  const client = createClient({
    baseUrl: "http://controller.test",
    fetch: (url) => {
      const parsed = new URL(url);
      asked.push(`${parsed.pathname}${parsed.search}`);
      const { status, body } = answer(parsed);
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
      );
    },
  });
  return { client, asked };
};

describe("readUnseenNotificationCount", () => {
  it("reads the count from the marker, and reads no notification", async () => {
    const { client, asked } = buildClient(() => ({ status: 200, body: { count: 12 } }));

    expect(await readUnseenNotificationCount(client, SINCE)).toBe(12);
    expect(await readUnseenNotificationCount(client, undefined)).toBe(12);
    expect(asked).toEqual([
      `/api/v1/notifications/count?since=${encodeURIComponent(SINCE)}`,
      "/api/v1/notifications/count",
    ]);
  });

  it("counts one bounded page on an older controller, which takes count for an id", async () => {
    const { client, asked } = buildClient((url) =>
      url.pathname.endsWith("/count")
        ? { status: 400, body: OLDER_CONTROLLER_REFUSAL }
        : { status: 200, body: { items: [notification(1), notification(2), notification(3)] } },
    );

    expect(await readUnseenNotificationCount(client, SINCE)).toBe(3);
    expect(asked).toEqual([
      `/api/v1/notifications/count?since=${encodeURIComponent(SINCE)}`,
      `/api/v1/notifications?since=${encodeURIComponent(SINCE)}&limit=100`,
    ]);
  });

  it("passes on any other refusal, so the count shows nothing rather than a guess", async () => {
    const { client, asked } = buildClient(() => ({
      status: 403,
      body: {
        error: {
          code: "forbidden",
          message: "This needs the notification.read grant.",
          details: { grant: "notification.read" },
        },
      },
    }));

    await expect(readUnseenNotificationCount(client, SINCE)).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(asked).toHaveLength(1);
  });
});
