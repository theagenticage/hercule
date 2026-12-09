import { describe, expect, it } from "vitest";
import type { Profile } from "@hercule/contract";
import { completeSetup, post, send, withServer } from "./testing";

/** Tests permission profiles over a real socket. */
const listProfiles = async (base: string, token: string, query = ""): Promise<Profile[]> => {
  const response = await send("GET", base, `/api/v1/profiles${query}`, { token });
  expect(response.status).toBe(200);
  return ((await response.json()) as { items: Profile[] }).items;
};

describe("permission profiles over HTTP", () => {
  it("lists shipped profiles, CRUDs custom profiles with audit, edits shipped without deleting, and rejects conflicts/unknown grants/missing/unauth", async () => {
    await withServer(async ({ base, audit }) => {
      const token = await completeSetup(base);

      // Auth & 404
      expect((await send("GET", base, "/api/v1/profiles")).status, "unauthenticated").toBe(401);
      const missing = "0199e0e7-9999-7000-8000-000000000000";
      expect((await send("GET", base, `/api/v1/profiles/${missing}`, { token })).status).toBe(404);

      // Built-in profiles
      const builtIn = await listProfiles(base, token);
      expect(builtIn.map((profile) => profile.name)).toEqual([
        "assistant",
        "unrestricted",
        "worker",
      ]);
      expect(builtIn.every((profile) => profile.shipped)).toBe(true);

      // Conflict & unknown grant refusals
      const dup = await post(base, "/api/v1/profiles", { name: "worker", grants: [] }, token);
      expect(dup.status, "duplicate name").toBe(409);
      expect(await dup.json()).toMatchObject({ error: { code: "conflict" } });

      const badGrant = await post(
        base,
        "/api/v1/profiles",
        { name: "broken", grants: ["task.explode"] },
        token,
      );
      expect(badGrant.status, "unknown grant").toBe(400);
      expect(await badGrant.json()).toMatchObject({ error: { code: "validation" } });
      expect((await listProfiles(base, token)).map((one) => one.name)).not.toContain("broken");

      // Custom profile CRUD + audit
      const created = await post(
        base,
        "/api/v1/profiles",
        { name: "reviewer", grants: ["task.read", "run.read"] },
        token,
      );
      expect(created.status).toBe(200);
      const profile = (await created.json()) as Profile;
      expect(profile).toMatchObject({ name: "reviewer", shipped: false });

      const read = await send("GET", base, `/api/v1/profiles/${profile.id}`, { token });
      expect(await read.json()).toEqual(profile);

      const updated = await send("PATCH", base, `/api/v1/profiles/${profile.id}`, {
        body: { name: "auditor" },
        token,
      });
      expect(updated.status).toBe(200);
      expect(await updated.json()).toMatchObject({
        name: "auditor",
        grants: ["task.read", "run.read"],
      });

      const deleted = await send("DELETE", base, `/api/v1/profiles/${profile.id}`, { token });
      expect(deleted.status).toBe(200);
      expect(await deleted.json()).toEqual({});
      expect((await listProfiles(base, token)).map((one) => one.name)).not.toContain("auditor");

      expect((await audit("profile.created")).map((entry) => entry.actor)).toEqual(["user"]);
      expect(await audit("profile.updated")).toHaveLength(1);
      expect((await audit("profile.deleted"))[0]?.payload).toMatchObject({ name: "auditor" });

      // Editing built-in allowed, deleting refused
      const worker = builtIn.find((one) => one.name === "worker")!;
      const editedWorker = await send("PATCH", base, `/api/v1/profiles/${worker.id}`, {
        body: { grants: ["task.read"] },
        token,
      });
      expect(editedWorker.status).toBe(200);
      expect(await editedWorker.json()).toMatchObject({ grants: ["task.read"], shipped: true });

      const deletedWorker = await send("DELETE", base, `/api/v1/profiles/${worker.id}`, { token });
      expect(deletedWorker.status).toBe(409);
      expect(await deletedWorker.json()).toMatchObject({ error: { code: "invalid_state" } });
      expect((await listProfiles(base, token)).map((one) => one.name)).toContain("worker");
    });
  });
});
