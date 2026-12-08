/**
 * Tests the rules of the fake controller (`buildMcpControllerHandlers`): they
 * must be the real controller's, or a test that passes on the fake proves
 * nothing about the app. Each case names the refusal the controller gives.
 */
import { describe, expect, it } from "vitest";
import { readAuthorizationState } from "@hercule/contract";
import type { McpServer } from "@hercule/contract";
import type { Answer } from "../api-stub";
import {
  buildMcpControllerHandlers,
  buildMcpWorld,
  buildServer,
  SENTRY_WORK,
  type McpWorld,
} from "./testing";

const CREATED_ID = "s-created";
const URL_ID = "s-url";
const OTHER_ID = "s-other";
const TOKEN_URL = "https://docs.acme.example/mcp";
const REDIRECT = "http://127.0.0.1:4937/callback";

const buildUrlServer = (id: string, url: string, overrides: Partial<McpServer> = {}): McpServer =>
  buildServer(id, "docs", "unused", {
    source: { kind: "url", url, signIn: "none", signInOffered: "oauth" },
    ...overrides,
  });

const open = (servers: readonly McpServer[]) => {
  const world = buildMcpWorld({ servers, projects: [] });
  const handlers = buildMcpControllerHandlers(world, { createdIds: [CREATED_ID] });
  const send = async (route: string, body?: unknown): Promise<Answer> => {
    const handler = handlers[route]!;
    const call = { method: "", path: "", search: "", body, authorization: null };
    return typeof handler === "function" ? await handler(call) : handler;
  };
  return { world, send };
};

/** Returns the error envelope of a refused answer: its status, code and details. */
const readRefusal = (answer: Answer) => {
  const { error } = answer.body as {
    error: {
      code: string;
      message: string;
      details?: { reason?: string; issues?: { path: string[] }[] };
    };
  };
  return {
    status: answer.status,
    code: error.code,
    reason: error.details?.reason,
    paths: error.details?.issues?.map((issue) => issue.path.join(".")),
    message: error.message,
  };
};

const SERVERS = "/api/v1/mcp-servers";

describe("mcpServer.create", () => {
  it("validates URL normalization, duplicates, path case, invalid URLs, tokens, and plugin connections", async () => {
    const dup = open([buildUrlServer(URL_ID, TOKEN_URL)]);
    const dupAnswer = await dup.send(`POST ${SERVERS}`, {
      source: { kind: "url", url: "HTTPS://Docs.Acme.Example.:443/mcp/" },
    });
    expect(readRefusal(dupAnswer)).toMatchObject({
      status: 409,
      code: "conflict",
      reason: "mcp-server-exists",
    });
    expect(
      (dupAnswer.body as { error: { details: { mcpServerId: string } } }).error.details,
    ).toEqual({ reason: "mcp-server-exists", mcpServerId: URL_ID });

    const caseAnswer = await dup.send(`POST ${SERVERS}`, {
      source: { kind: "url", url: "https://docs.acme.example/MCP", name: "other" },
    });
    expect(caseAnswer.status).toBeUndefined();
    expect(dup.world.servers.map((server) => server.id)).toEqual([URL_ID, CREATED_ID]);

    const badUrls: Array<[string, string]> = [
      ["is no address", "docs.acme.example"],
      ["is not http", "ftp://docs.acme.example/mcp"],
      ["holds a password", "https://me:secret@docs.acme.example/mcp"],
      ["holds a fragment", "https://docs.acme.example/mcp#top"],
    ];
    for (const [label, url] of badUrls) {
      const { send } = open([]);
      expect(
        readRefusal(await send(`POST ${SERVERS}`, { source: { kind: "url", url } })),
        label,
      ).toMatchObject({
        status: 400,
        code: "validation",
        paths: ["source.url"],
      });
    }

    const created = await open([]).send(`POST ${SERVERS}`, {
      source: { kind: "url", url: "HTTPS://MCP.Notion.com:443/mcp" },
    });
    expect(created.body).toMatchObject({
      id: CREATED_ID,
      name: "notion",
      source: { kind: "url", url: "https://mcp.notion.com/mcp", signIn: "none" },
    });

    const tokenWorld = open([]);
    const createWithToken = (token: string) =>
      tokenWorld.send(`POST ${SERVERS}`, { source: { kind: "url", url: TOKEN_URL, token } });
    expect(readRefusal(await createWithToken("short"))).toMatchObject({
      status: 400,
      paths: ["source.token"],
    });
    expect(readRefusal(await createWithToken("two words here"))).toMatchObject({ status: 400 });
    expect((await createWithToken("good-token-1")).body).toMatchObject({
      source: { signIn: "token" },
    });
    expect(tokenWorld.world.tokens).toEqual([{ id: CREATED_ID, token: "good-token-1" }]);

    const pluginWorld = open([SENTRY_WORK]);
    expect(
      readRefusal(
        await pluginWorld.send(`POST ${SERVERS}`, {
          source: { kind: "plugin", contributionId: "sentry/sentry", connectionId: "c-work" },
        }),
      ),
    ).toMatchObject({ status: 409, reason: "mcp-server-exists" });
    expect(
      readRefusal(
        await pluginWorld.send(`POST ${SERVERS}`, {
          source: { kind: "plugin", contributionId: "sentry/sentry", connectionId: "c-linear" },
        }),
      ),
    ).toMatchObject({ status: 400, paths: ["source.connectionId"] });
    expect(
      readRefusal(
        await pluginWorld.send(`POST ${SERVERS}`, {
          source: { kind: "plugin", contributionId: "sentry/sentry", connectionId: "c-gone" },
        }),
      ),
    ).toMatchObject({ status: 400, paths: ["source.connectionId"] });
  });
});

describe("mcpServer.update and mcpServer.setToken", () => {
  const SENTRY_ADDRESS = "https://mcp.sentry.example/mcp";
  const onWork = {
    source: { kind: "plugin", contributionId: "sentry/sentry", connectionId: "c-work" },
  };

  it("handles empty payload, enable/disable transitions, URL-to-plugin migration, and update refusals", async () => {
    expect(
      readRefusal(await open([SENTRY_WORK]).send(`PATCH ${SERVERS}/${SENTRY_WORK.id}`, {})),
    ).toMatchObject({ status: 400, code: "validation" });

    const toggleWorld = open([{ ...SENTRY_WORK, enabled: false }]);
    expect(
      (await toggleWorld.send(`PATCH ${SERVERS}/${SENTRY_WORK.id}`, { enabled: true })).body,
    ).toMatchObject({ enabled: true, status: "checking", statusDetail: null });
    expect(
      (await toggleWorld.send(`PATCH ${SERVERS}/${SENTRY_WORK.id}`, { enabled: false })).body,
    ).toMatchObject({ enabled: false, status: "checking" });

    const tools = [{ name: "search", description: "Searches." }];
    const migrateWorld = open([buildUrlServer(URL_ID, SENTRY_ADDRESS, { status: "ready", tools })]);
    migrateWorld.world.signIns.set(URL_ID, {
      state: "s",
      redirectUri: REDIRECT,
      authorizationUrl: "x",
      expiresAtMillis: Infinity,
    });
    expect((await migrateWorld.send(`PATCH ${SERVERS}/${URL_ID}`, onWork)).body).toMatchObject({
      id: URL_ID,
      name: "docs",
      tools,
      status: "checking",
      statusDetail: null,
      source: { kind: "plugin", contributionId: "sentry/sentry", connectionId: "c-work" },
    });
    expect(migrateWorld.world.signIns.size).toBe(0);

    const refusalWorld = open([
      SENTRY_WORK,
      buildUrlServer(URL_ID, SENTRY_ADDRESS),
      buildUrlServer(OTHER_ID, TOKEN_URL),
    ]);
    expect(
      readRefusal(await refusalWorld.send(`PATCH ${SERVERS}/${SENTRY_WORK.id}`, onWork)),
    ).toMatchObject({ status: 409, code: "invalid_state" });
    expect(
      readRefusal(
        await refusalWorld.send(`PATCH ${SERVERS}/${OTHER_ID}`, {
          source: { kind: "plugin", contributionId: "sentry/sentry", connectionId: "c-hobby" },
        }),
      ),
    ).toMatchObject({ status: 400, paths: ["source.contributionId"] });
    expect(
      readRefusal(await refusalWorld.send(`PATCH ${SERVERS}/${URL_ID}`, onWork)),
    ).toMatchObject({ status: 409, reason: "mcp-server-exists" });
    expect(
      readRefusal(
        await refusalWorld.send(`PATCH ${SERVERS}/${URL_ID}`, {
          source: { kind: "plugin", contributionId: "nobody/nobody", connectionId: "c-work" },
        }),
      ),
    ).toMatchObject({ status: 400, paths: ["source.contributionId"] });
  });

  it("validates and records tokens, cancelling any in-flight browser sign-in", async () => {
    const refusalWorld = open([SENTRY_WORK, buildUrlServer(URL_ID, TOKEN_URL)]);
    expect(
      readRefusal(await refusalWorld.send(`POST ${SERVERS}/${URL_ID}/token`, { token: "short" })),
    ).toMatchObject({ status: 400, paths: ["token"] });
    expect(
      readRefusal(
        await refusalWorld.send(`POST ${SERVERS}/${SENTRY_WORK.id}/token`, {
          token: "long-enough-1",
        }),
      ),
    ).toMatchObject({ status: 409, code: "invalid_state" });

    const { send, world } = open([buildUrlServer(URL_ID, TOKEN_URL, { status: "needs-sign-in" })]);
    await send(`POST ${SERVERS}/${URL_ID}/sign-in`, { redirectUri: REDIRECT });
    const answer = await send(`POST ${SERVERS}/${URL_ID}/token`, { token: "long-enough-1" });
    expect(answer.body).toMatchObject({
      status: "checking",
      statusDetail: null,
      source: { signIn: "token" },
    });
    expect(world.tokens).toEqual([{ id: URL_ID, token: "long-enough-1" }]);
    expect(world.signIns.size).toBe(0);
  });
});

describe("the browser sign-in", () => {
  const start = async (send: ReturnType<typeof open>["send"], world: McpWorld, id = URL_ID) => {
    const answer = await send(`POST ${SERVERS}/${id}/sign-in`, { redirectUri: REDIRECT });
    return { answer, attempt: world.signIns.get(id)! };
  };
  const finish = (send: ReturnType<typeof open>["send"], callbackQuery: string, id = URL_ID) =>
    send(`POST ${SERVERS}/${id}/sign-in/finish`, { callbackQuery });

  it("starts sign-in with 10-minute expiry, enforces start refusals, and finishes with query or full callback URL", async () => {
    const started = open([buildUrlServer(URL_ID, TOKEN_URL)]);
    const before = Date.now();
    const { answer, attempt } = await start(started.send, started.world);
    const { authorizationUrl, expiresAt } = answer.body as {
      authorizationUrl: string;
      expiresAt: string;
    };
    expect(readAuthorizationState(authorizationUrl)).toBe(attempt.state);
    expect(new URL(authorizationUrl).host).toBe("auth.docs.acme.example");
    expect(Date.parse(expiresAt) - before).toBeGreaterThanOrEqual(10 * 60 * 1000);
    expect(Date.parse(expiresAt) - before).toBeLessThan(10 * 60 * 1000 + 5000);

    const refusalWorld = open([
      SENTRY_WORK,
      buildUrlServer(URL_ID, TOKEN_URL),
      buildUrlServer(OTHER_ID, "https://tokens.example/mcp", {
        source: {
          kind: "url",
          url: "https://tokens.example/mcp",
          signIn: "none",
          signInOffered: "token",
        },
      }),
    ]);
    const startOn = (id: string, redirectUri = REDIRECT) =>
      refusalWorld.send(`POST ${SERVERS}/${id}/sign-in`, { redirectUri });
    expect(readRefusal(await startOn(URL_ID, "http://localhost:1/callback"))).toMatchObject({
      status: 400,
      paths: ["redirectUri"],
    });
    expect(readRefusal(await startOn(SENTRY_WORK.id))).toMatchObject({
      status: 409,
      code: "invalid_state",
    });
    expect(readRefusal(await startOn(OTHER_ID))).toMatchObject({
      status: 409,
      reason: "sign-in-unsupported",
    });

    for (const build of [
      (state: string) => `code=c&state=${state}`,
      (state: string) => `${REDIRECT}?code=c&state=${state}#done`,
    ]) {
      const { send, world } = open([
        buildUrlServer(URL_ID, TOKEN_URL, { status: "needs-sign-in" }),
      ]);
      const { attempt: run } = await start(send, world);
      expect((await finish(send, build(run.state))).body).toMatchObject({
        status: "checking",
        statusDetail: null,
        source: { signIn: "oauth", signInOffered: "oauth" },
      });
      expect(world.signIns.size).toBe(0);
    }
  });

  it("handles expired/replaced/reused attempts, invalid callback queries, and authorization server errors", async () => {
    const { send, world } = open([buildUrlServer(URL_ID, TOKEN_URL)]);
    const { attempt: first } = await start(send, world);
    expect(readRefusal(await finish(send, "code=c&state=another"))).toMatchObject({
      status: 409,
      reason: "sign-in-expired",
    });

    world.signIns.set(URL_ID, { ...first, expiresAtMillis: Date.now() - 1 });
    expect(readRefusal(await finish(send, `code=c&state=${first.state}`))).toMatchObject({
      reason: "sign-in-expired",
    });

    const { attempt: second } = await start(send, world);
    const { attempt: third } = await start(send, world);
    expect(second.state).not.toBe(third.state);
    expect(readRefusal(await finish(send, `code=c&state=${second.state}`))).toMatchObject({
      reason: "sign-in-expired",
    });
    expect((await finish(send, `code=c&state=${third.state}`)).status).toBeUndefined();
    expect(readRefusal(await finish(send, `code=c&state=${third.state}`))).toMatchObject({
      reason: "sign-in-expired",
    });

    const { attempt: fourth } = await start(send, world);
    expect(readRefusal(await finish(send, "code=c"))).toMatchObject({
      status: 400,
      paths: ["callbackQuery"],
    });
    expect(
      readRefusal(
        await finish(send, `http://127.0.0.1:9999/callback?code=c&state=${fourth.state}`),
      ),
    ).toMatchObject({ status: 400, paths: ["callbackQuery"] });
    expect(world.signIns.get(URL_ID)).toBe(fourth);

    const denied = readRefusal(await finish(send, `error=access_denied&state=${fourth.state}`));
    expect(denied).toMatchObject({ status: 409, reason: "sign-in-refused" });
    expect(denied.message).toContain("(access_denied)");
    expect(world.signIns.size).toBe(0);
  });
});
