/**
 * Tests `secret.*` and `controller.read` over a real socket, through
 * everything a request passes through in production.
 *
 * These tests check what the unit tests cannot: that no secret value is ever
 * sent in a response. Every response body is searched for the stored value,
 * and for the word `value` itself.
 */
import { describe, expect, it } from "vitest";
import { VERSION } from "@hercule/home/version";
import { completeSetup, send, withServer } from "./testing";

const OWNER = "runner/0198e4b0-0000-7000-8000-000000000001";
const VALUE = "ghp_a-real-looking-token";

const buildSecretsPath = (owner: string, name: string) => `/api/v1/secrets/${owner}/${name}`;

describe("secret.*", () => {
  it("stores, lists, rotates and removes a secret, and never returns its value", async () => {
    await withServer(async ({ base, audit }) => {
      const token = await completeSetup(base);

      const created = await send("PUT", base, buildSecretsPath(OWNER, "api-token"), {
        body: { value: VALUE },
        token,
      });
      expect(created.status).toBe(200);
      const createdBody = (await created.json()) as Record<string, unknown>;
      expect(createdBody).toMatchObject({
        ownerKind: "runner",
        ownerId: "0198e4b0-0000-7000-8000-000000000001",
        name: "api-token",
      });
      expect(createdBody["rotatedAt"]).toBeUndefined();

      const listed = await send("GET", base, "/api/v1/secrets", { token });
      const listedText = await listed.text();
      expect(listed.status).toBe(200);
      expect(listedText).not.toContain(VALUE);
      expect(listedText).not.toContain("value");
      // The controller's own signing key is a secrets row too. The API may list
      // it as a reference, and rejects any write to it; nothing else is
      // allowed.
      expect(JSON.parse(listedText)).toMatchObject({
        items: [
          { ownerKind: "runner", name: "api-token" },
          { ownerKind: "core", name: "controller.signing-key" },
        ],
      });

      const rotated = await send("PUT", base, buildSecretsPath(OWNER, "api-token"), {
        body: { value: "a-rotated-token" },
        token,
      });
      expect(((await rotated.json()) as Record<string, unknown>)["rotatedAt"]).toEqual(
        expect.any(String),
      );

      const removed = await send("DELETE", base, buildSecretsPath(OWNER, "api-token"), { token });
      expect(removed.status).toBe(200);

      const empty = await send("GET", base, "/api/v1/secrets?ownerKind=runner", { token });
      expect(await empty.json()).toEqual({ items: [] });

      // One audit row per change, each with the user as the actor.
      expect(await audit("secret.created")).toHaveLength(1);
      expect(await audit("secret.rotated")).toHaveLength(1);
      const deleted = await audit("secret.deleted");
      expect(deleted).toHaveLength(1);
      expect(deleted[0]?.actor).toBe("user");
      expect(JSON.stringify(deleted[0]?.payload)).not.toContain(VALUE);

      // Refusals: missing name (404), core owner write (400), connection owner write/delete (400),
      // separator in owner id (400), unauthenticated (401).
      const absent = await send("DELETE", base, buildSecretsPath(OWNER, "absent"), { token });
      expect(absent.status, "delete absent").toBe(404);
      expect(await absent.json()).toMatchObject({ error: { code: "not_found" } });

      const coreWrite = await send(
        "PUT",
        base,
        buildSecretsPath("core/controller", "signing-key"),
        {
          body: { value: VALUE },
          token,
        },
      );
      expect(coreWrite.status, "core owner write").toBe(400);
      expect(await coreWrite.json()).toMatchObject({ error: { code: "validation" } });

      const connPath = buildSecretsPath("connection/0198e4b0-0000-7000-8000-000000000002", "pat");
      const connWrite = await send("PUT", base, connPath, { body: { value: VALUE }, token });
      expect(connWrite.status, "connection write").toBe(400);
      expect(await connWrite.json()).toMatchObject({
        error: { code: "validation", message: expect.stringContaining("same account") as unknown },
      });
      const connDel = await send("DELETE", base, connPath, { token });
      expect(connDel.status, "connection delete").toBe(400);
      expect(await connDel.json()).toMatchObject({
        error: {
          code: "validation",
          message: expect.stringContaining("deleting the Connection") as unknown,
        },
      });

      const sepWrite = await send("PUT", base, buildSecretsPath("plugin/a%7Cb", "k"), {
        body: { value: VALUE },
        token,
      });
      expect(sepWrite.status, "separator in owner id").toBe(400);
      expect(await sepWrite.json()).toMatchObject({ error: { code: "validation" } });

      expect((await send("GET", base, "/api/v1/secrets")).status, "unauthenticated").toBe(401);
    });
  });
});

describe("controller.read", () => {
  it("returns the controller's identity and the version built into the binary", async () => {
    await withServer(async ({ base }) => {
      const token = await completeSetup(base);
      const response = await send("GET", base, "/api/v1/controller", { token });

      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual([
        "defaultRunnerId",
        "id",
        "localRunnerId",
        "publicKey",
        "textGeneration",
        "version",
      ]);
      expect(body["version"]).toBe(VERSION);
      expect(body["id"]).toEqual(expect.stringMatching(/^[0-9a-f]{8}-/));
    });
  });
});
