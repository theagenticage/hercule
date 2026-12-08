import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { completeSetup, send, withServer } from "./testing";

/** Tests `settings.read` and `settings.update` over a real socket. */
const readSettings = (base: string, token: string) =>
  send("GET", base, "/api/v1/settings", { token });

const patchSettings = (base: string, body: unknown, token: string) =>
  send("PATCH", base, "/api/v1/settings", { body, token });

describe("settings over HTTP", () => {
  it("reads seeded settings, writes both scopes keyed by user, audits keys only, and rejects invalid patches", async () => {
    await withServer(async ({ base, sql, audit }) => {
      const token = await completeSetup(base);

      // Auth required
      expect((await send("GET", base, "/api/v1/settings")).status, "unauthenticated").toBe(401);

      const seeded = (await (await readSettings(base, token)).json()) as {
        controller: Record<string, unknown>;
        user: Record<string, unknown>;
      };
      expect(seeded.controller["retention.events"]).toBe(90);
      expect(seeded.user).toEqual({ timezone: "Europe/Amsterdam" });

      // Invalid patches rejected atomically with no audit entry
      const emptyPatch = await patchSettings(base, {}, token);
      expect(emptyPatch.status, "empty patch").toBe(400);
      expect(await emptyPatch.json()).toMatchObject({ error: { code: "validation" } });
      expect(await audit("settings.updated")).toEqual([]);

      const unknownKey = await patchSettings(base, { user: { timezone: "UTC", nope: 1 } }, token);
      expect(unknownKey.status, "unknown key").toBe(400);
      const unknownBody = (await unknownKey.json()) as {
        error: {
          code: string;
          details: { issues: ReadonlyArray<{ path: ReadonlyArray<string> }> };
        };
      };
      expect(unknownBody.error.code).toBe("validation");
      expect(unknownBody.error.details.issues.some((issue) => issue.path.includes("nope"))).toBe(
        true,
      );
      const afterReject = (await (await readSettings(base, token)).json()) as {
        user: Record<string, unknown>;
      };
      expect(afterReject.user["timezone"]).toBe("Europe/Amsterdam");

      const badValue = await patchSettings(base, { controller: { "backup.time": "25:00" } }, token);
      expect(badValue.status, "invalid value").toBe(400);
      expect(await badValue.json()).toMatchObject({ error: { code: "validation" } });

      // Valid write in both scopes
      const response = await patchSettings(
        base,
        {
          controller: { "backup.time": "04:15" },
          user: { "onboarding.completedSteps": ["timezone"] },
        },
        token,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        controller: { "backup.time": "04:15", "retention.events": 90 },
        user: { timezone: "Europe/Amsterdam", "onboarding.completedSteps": ["timezone"] },
      });

      expect(await (await readSettings(base, token)).json()).toMatchObject({
        controller: { "backup.time": "04:15" },
      });

      // User scope keyed by user_id, not scope='user'
      expect((await patchSettings(base, { user: { timezone: "UTC" } }, token)).status).toBe(200);
      const rows = await Effect.runPromise(
        Effect.orDie(
          Effect.all({
            user: sql<{
              readonly key: string;
            }>`SELECT s.key FROM user_settings s JOIN users u ON u.id = s.user_id WHERE u.username = 'rogier' ORDER BY s.key`,
            scoped: sql<{
              readonly n: number;
            }>`SELECT count(*) AS n FROM settings WHERE scope = 'user'`,
          }),
        ),
      );
      expect(rows.user).toEqual([{ key: "onboarding.completedSteps" }, { key: "timezone" }]);
      expect(rows.scoped[0]?.n).toBe(0);

      // Audit records keys only, not values
      await patchSettings(base, { user: { "thread.model": "claude-opus-5" } }, token);
      const entries = await audit("settings.updated");
      const last = entries[entries.length - 1];
      expect(last?.actor).toBe("user");
      expect(last?.payload).toEqual({ keys: [{ scope: "user", key: "thread.model" }] });
    });
  });
});
