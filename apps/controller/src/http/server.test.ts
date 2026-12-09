/**
 * Tests the controller's listener end to end over a real socket: the order the
 * checks run in, the envelope on every failure, and which operations a request
 * reaches.
 *
 * The test server, temporary home and request helpers come from
 * `./testing.ts`, like every other transport test.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import {
  completeSetup,
  del,
  get,
  PASSWORD,
  post,
  SETUP_TOKEN,
  USERNAME,
  withServer,
} from "./testing";
import { buildSkillArchive, MAX_SKILL_BYTES, RUNNER_ATTACHMENTS_PATH } from "@hercule/protocol";
import { MAX_REQUEST_BODY_BYTES, MAX_UPLOAD_BODY_BYTES } from "./server";

describe("before setup completes", () => {
  it("serves setup.read, gates all other operations (including case-insensitive and doubled-slash paths), rejects bad setup tokens, and returns 404 for unknown paths", async () => {
    await withServer(async ({ base, audit }) => {
      const setupRead = await fetch(`${base}/api/v1/setup`);
      expect(setupRead.status, "setup.read status").toBe(200);
      expect(await setupRead.json()).toEqual({ complete: false });

      const anonymous = await fetch(`${base}/api/v1/settings`);
      const withBearer = await fetch(`${base}/api/v1/settings`, {
        headers: { authorization: "Bearer looks-like-a-token" },
      });
      expect(anonymous.status, "anonymous settings").toBe(401);
      expect(withBearer.status, "bearer settings").toBe(401);
      expect(await anonymous.json()).toMatchObject({ error: { code: "unauthenticated" } });

      const login = await post(base, "/api/v1/auth/login", {
        username: USERNAME,
        password: PASSWORD,
      });
      expect(login.status, "login before setup").toBe(401);

      const upperLogin = await post(base, "/API/v1/AUTH/LOGIN", {
        username: USERNAME,
        password: PASSWORD,
      });
      expect(upperLogin.status, "case-insensitive login").toBe(401);
      expect(await upperLogin.json()).toMatchObject({
        error: {
          code: "unauthenticated",
          message: expect.stringContaining("not set up") as string,
        },
      });
      expect(await audit("auth.login.failed")).toEqual([]);

      const doubled = await get(base, "//api/v1/secrets", "looks-like-a-token");
      expect(doubled.status, "doubled slash").toBe(401);
      expect(await doubled.json()).toMatchObject({
        error: { message: expect.stringContaining("not set up") as string },
      });

      const input = { username: USERNAME, password: PASSWORD, timezone: "Europe/Amsterdam" };
      expect((await post(base, "/api/v1/setup/complete", input)).status).toBe(401);
      expect((await post(base, "/api/v1/setup/complete", input, "wrong")).status).toBe(401);

      const unknownBefore = await get(base, "/api/v1/nothing-here");
      expect(unknownBefore.status, "unknown before setup").toBe(404);
      expect(await unknownBefore.json()).toMatchObject({ error: { code: "not_found" } });

      const rootBefore = await fetch(`${base}/`);
      expect(rootBefore.status, "root envelope").toBe(404);
      expect(await rootBefore.json()).toMatchObject({ error: { code: "not_found" } });
    });
  });
});

describe("setup, login, logout, and request check ordering", () => {
  it("completes setup once, logs in/out, rejects wrong password without leaking username, and checks credentials and content-type before body decode", async () => {
    await withServer(async ({ base }) => {
      const token = await completeSetup(base);
      expect(token).not.toBe("");
      expect(await (await fetch(`${base}/api/v1/setup`)).json()).toEqual({ complete: true });
      expect((await get(base, "/api/v1/nothing-here")).status).toBe(404);

      const again = await post(
        base,
        "/api/v1/setup/complete",
        { username: "someone", password: PASSWORD, timezone: "UTC" },
        SETUP_TOKEN,
      );
      expect(again.status, "second setup.complete").toBe(401);

      // Wrong password
      const wrongPass = await post(base, "/api/v1/auth/login", {
        username: USERNAME,
        password: "guess",
      });
      expect(wrongPass.status, "wrong password").toBe(401);
      expect(JSON.stringify(await wrongPass.json())).not.toContain("rogier");

      // Login and logout
      const login = await post(base, "/api/v1/auth/login", {
        username: USERNAME,
        password: PASSWORD,
      });
      expect(login.status).toBe(200);
      const { token: loginToken } = (await login.json()) as { token: string };
      expect((await post(base, "/api/v1/auth/logout", {}, loginToken)).status).toBe(200);
      expect((await post(base, "/api/v1/auth/logout", {}, loginToken)).status).toBe(401);

      // Credential before body decode
      const anonymous = await post(base, "/api/v1/user/password", { nonsense: true });
      expect(anonymous.status).toBe(401);
      const authenticated = await post(base, "/api/v1/user/password", { nonsense: true }, token);
      expect(authenticated.status).toBe(400);
      const body = (await authenticated.json()) as {
        error: { code: string; details: { issues: ReadonlyArray<unknown> } };
      };
      expect(body.error.code).toBe("validation");
      expect(body.error.details.issues.length).toBeGreaterThan(0);

      // Wrong content-type gets validation envelope (not bare 415)
      const upload = await fetch(`${base}/api/v1/attachments?name=a.png`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: "{}",
      });
      const textLogin = await fetch(`${base}/api/v1/auth/login`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "not json",
      });
      expect(upload.status).toBe(400);
      expect(await upload.json()).toMatchObject({
        error: {
          code: "validation",
          details: { issues: [{ message: "the request body must be application/octet-stream" }] },
        },
      });
      expect(textLogin.status).toBe(400);
      expect(await textLogin.json()).toMatchObject({
        error: {
          code: "validation",
          details: { issues: [{ message: "the request body must be application/json" }] },
        },
      });
    });
  });
});

describe("API keys over the wire", () => {
  it("mints, lists without token, authenticates, revokes, and rejects non-UUID ids", async () => {
    await withServer(async ({ base, audit }) => {
      const bearer = await completeSetup(base);

      const minted = await post(base, "/api/v1/api-keys", { name: "laptop" }, bearer);
      expect(minted.status).toBe(200);
      const key = (await minted.json()) as { id: string; name: string; token: string };
      expect(key.name).toBe("laptop");

      const listed = await get(base, "/api/v1/api-keys", bearer);
      expect(listed.status).toBe(200);
      const page = (await listed.json()) as { items: ReadonlyArray<Record<string, unknown>> };
      expect(page.items).toHaveLength(1);
      expect(page.items[0]).toMatchObject({ id: key.id, name: "laptop" });
      expect(JSON.stringify(page)).not.toContain(key.token);

      expect((await get(base, "/api/v1/api-keys", key.token)).status).toBe(200);

      const badId = await del(base, "/api/v1/api-keys/not-an-id", bearer);
      expect(badId.status).toBe(400);
      expect(await badId.json()).toMatchObject({ error: { code: "validation" } });

      const revoked = await del(base, `/api/v1/api-keys/${key.id}`, bearer);
      expect(revoked.status).toBe(200);
      expect((await get(base, "/api/v1/api-keys", key.token)).status).toBe(401);

      const again = await del(base, `/api/v1/api-keys/${key.id}`, bearer);
      expect(again.status).toBe(404);

      expect(await audit("auth.apiKey.minted")).toMatchObject([
        { actor: "user", payload: { id: key.id, name: "laptop" } },
      ]);
      expect(await audit("auth.apiKey.revoked")).toMatchObject([
        { actor: "user", payload: { id: key.id } },
      ]);
    });
  });
});

describe("changing the password over the wire", () => {
  it("accepts the new password afterwards and rejects the old one", async () => {
    await withServer(async ({ base, audit }) => {
      const bearer = await completeSetup(base);
      const next = "an entirely different passphrase";

      const wrong = await post(base, "/api/v1/user/password", { current: "guess", next }, bearer);
      expect(wrong.status).toBe(400);
      expect(await wrong.json()).toMatchObject({
        error: { code: "validation", details: { issues: [{ path: ["current"] }] } },
      });

      const changed = await post(
        base,
        "/api/v1/user/password",
        { current: PASSWORD, next },
        bearer,
      );
      expect(changed.status).toBe(200);

      const old = await post(base, "/api/v1/auth/login", {
        username: USERNAME,
        password: PASSWORD,
      });
      expect(old.status).toBe(401);
      const fresh = await post(base, "/api/v1/auth/login", { username: USERNAME, password: next });
      expect(fresh.status).toBe(200);

      // The credentials issued under the old password still work: changing a
      // password does not mean it was compromised, so nothing is revoked.
      expect((await get(base, "/api/v1/api-keys", bearer)).status).toBe(200);

      expect(await audit("user.passwordChanged")).toMatchObject([{ actor: "user", payload: {} }]);
      expect(await audit("setup.completed")).toMatchObject([{ actor: "user" }]);
      expect(await audit("auth.login.succeeded")).toHaveLength(1);
      expect(await audit("auth.login.failed")).toMatchObject([
        { actor: null, payload: { username: USERNAME } },
      ]);
    });
  });
});

describe("stopping", () => {
  it("stops accepting once the scope closes, so the port is free again", async () => {
    let base = "";
    await withServer(async ({ base: address }) => {
      base = address;
      expect((await fetch(`${base}/api/v1/setup`)).status).toBe(200);
    });

    await expect(fetch(`${base}/api/v1/setup`)).rejects.toThrow();
  });
});

describe("body size limits", () => {
  it("enforces general, attachment upload, runner attachment, and look-alike path limits", async () => {
    await withServer(async ({ base, audit }) => {
      // General limit before setup: 413 without auditing
      const overGeneral = await post(base, "/api/v1/auth/login", {
        username: "x".repeat(MAX_REQUEST_BODY_BYTES + 1),
        password: PASSWORD,
      });
      expect(overGeneral.status, "over general limit").toBe(413);
      expect(await audit("auth.login.failed")).toEqual([]);

      // Runner attachment limit (runs before auth check -> 401 when within limit, 413 on look-alike)
      const runnerChunked = await fetch(`${base}${RUNNER_ATTACHMENTS_PATH}?sessionId=x`, {
        method: "POST",
        headers: { authorization: "Bearer a-made-up-credential" },
        body: streamBody(PNG_SIGNATURE),
      });
      expect(runnerChunked.status, "runner chunked").toBe(401);
      const overGeneralBytes = new Uint8Array(MAX_REQUEST_BODY_BYTES + 1);
      overGeneralBytes.set(PNG_SIGNATURE);
      expect(
        (
          await uploadBytes(
            base,
            "a-made-up-credential",
            `${RUNNER_ATTACHMENTS_PATH.toUpperCase()}?sessionId=x`,
            overGeneralBytes,
          )
        ).status,
        "runner look-alike",
      ).toBe(413);

      const token = await completeSetup(base);

      // Missing Content-Length: 411 on normal routes, allowed on image uploads
      const chunkedLogin = await fetch(`${base}/api/v1/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: streamBody(new TextEncoder().encode("{}")),
      });
      expect(chunkedLogin.status, "chunked login").toBe(411);

      const chunkedUpload = await fetch(`${base}/api/v1/attachments?name=a.png`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream", authorization: `Bearer ${token}` },
        body: streamBody(PNG_SIGNATURE),
      });
      expect(chunkedUpload.status, await chunkedUpload.clone().text()).toBe(201);

      // Exact upload limit succeeds; over limit fails with 413; look-alike fails with 413
      const exactBytes = new Uint8Array(MAX_UPLOAD_BODY_BYTES);
      exactBytes.set(PNG_SIGNATURE);
      const exactUpload = await uploadBytes(
        base,
        token,
        "/api/v1/attachments?name=big.png",
        exactBytes,
      );
      expect(exactUpload.status, await exactUpload.clone().text()).toBe(201);
      expect(await exactUpload.json()).toMatchObject({ sizeBytes: MAX_UPLOAD_BODY_BYTES });

      const overUpload = new Uint8Array(MAX_UPLOAD_BODY_BYTES + 1);
      overUpload.set(PNG_SIGNATURE);
      const chunkedOver = await fetch(`${base}/api/v1/attachments?name=big.png`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream", authorization: `Bearer ${token}` },
        body: streamBody(overUpload),
      });
      expect(chunkedOver.status, "chunked over upload limit").toBe(413);

      const lookAlike = await uploadBytes(
        base,
        token,
        "/api/v1/Attachments?name=a.png",
        overGeneralBytes,
      );
      expect(lookAlike.status, "attachment look-alike").toBe(413);
    });
  });

  it("enforces skill import body size limit, chunked upload, and exact-path matching", async () => {
    const archive = await Effect.runPromise(
      buildSkillArchive([
        {
          path: "SKILL.md",
          mode: "644",
          content: new TextEncoder().encode("---\nname: teach\ndescription: Teaches.\n---\nBody\n"),
        },
      ]),
    );
    await withServer(async ({ base }) => {
      const token = await completeSetup(base);
      const ok = await fetch(`${base}/api/v1/skills/import?name=teach`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream", authorization: `Bearer ${token}` },
        body: streamBody(archive),
      });
      expect(ok.status, await ok.clone().text()).toBe(200);
      expect(await ok.json()).toMatchObject({ result: "created", skill: { name: "teach" } });

      const overSkill = new Uint8Array(MAX_SKILL_BYTES + 1);
      expect(
        (await uploadBytes(base, token, "/api/v1/skills/import?name=teach", overSkill)).status,
        "sized over skill limit",
      ).toBe(413);
      expect(
        (
          await fetch(`${base}/api/v1/skills/import?name=teach`, {
            method: "POST",
            headers: {
              "content-type": "application/octet-stream",
              authorization: `Bearer ${token}`,
            },
            body: streamBody(overSkill),
          })
        ).status,
        "chunked over skill limit",
      ).toBe(413);

      const overGeneral = new Uint8Array(MAX_REQUEST_BODY_BYTES + 1);
      expect(
        (await uploadBytes(base, token, "/api/v1/skills/Import?name=teach", overGeneral)).status,
        "skill look-alike",
      ).toBe(413);
    });
  });
});

describe("recording a credential's use", () => {
  it("writes once for a burst of requests, not once per request", async () => {
    await withServer(async ({ base }) => {
      const bearer = await completeSetup(base);
      const minted = await post(base, "/api/v1/api-keys", { name: "laptop" }, bearer);
      const key = (await minted.json()) as { id: string; token: string };

      const readLastUsedAt = async (): Promise<string | null> => {
        const page = (await (await get(base, "/api/v1/api-keys", bearer)).json()) as {
          items: ReadonlyArray<{ id: string; lastUsedAt: string | null }>;
        };
        return page.items.find((item) => item.id === key.id)?.lastUsedAt ?? null;
      };

      expect((await get(base, "/api/v1/api-keys", key.token)).status).toBe(200);
      const first = await readLastUsedAt();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect((await get(base, "/api/v1/api-keys", key.token)).status).toBe(200);

      expect(await readLastUsedAt()).toBe(first);
    });
  });
});

/** The eight bytes every PNG file starts with, which is all the controller checks. */
const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Returns `bytes` as a stream, in chunks of 1 MiB. A stream body makes fetch
 * send it with `Transfer-Encoding: chunked` and no `content-length`.
 */
const streamBody = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < bytes.byteLength; offset += 1024 * 1024)
        controller.enqueue(bytes.subarray(offset, offset + 1024 * 1024));
      controller.close();
    },
  });

/** Sends `bytes` as the raw body of a POST to `path`, as an image upload does. */
const uploadBytes = (
  base: string,
  token: string,
  path: string,
  bytes: Uint8Array,
): Promise<Response> =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", authorization: `Bearer ${token}` },
    body: bytes,
  });
