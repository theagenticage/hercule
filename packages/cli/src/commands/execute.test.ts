import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@hercule/client-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UsageError } from "../exit";
import { buildErrorEnvelope, buildId, stubFetch, type Handler } from "../testing";
import { parseArguments } from "./args";
import { execute } from "./execute";
import { findCommandByWords } from "./tree";

const lookUpCommand = (...words: ReadonlyArray<string>) => findCommandByWords(words)!;
const refuseStdinRead = () => Promise.reject(new Error("stdin was read"));

const stubClient = (handler: Handler) => {
  const fetch = stubFetch(handler);
  const client = createClient({ baseUrl: "http://controller.test", token: "t", fetch });
  return { fetch, client };
};

/** The mark of an archived Wiki Page. */
const WIKI_ARCHIVED = { at: "2026-10-20T09:00:00.000Z", by: "user", reason: "Out of date" };

/**
 * Returns a Wiki Page summary with the id `id`, as `wikiPage.query` lists it:
 * an archived page with `isArchived`.
 */
const buildWikiPage = (id: string, isArchived = false) => ({
  id,
  resourceId: buildId("0000be11"),
  repository: "github.com/acme/web",
  slug: "release-process",
  title: "Release process",
  summary: "How a release is cut",
  revision: 3,
  updatedAt: "2026-10-14T10:05:00.000Z",
  updatedBy: "user",
  createdAt: "2026-10-14T10:00:00.000Z",
  ...(isArchived ? { archived: WIKI_ARCHIVED } : {}),
});

/** Returns a join token, as `runner join-token list` returns it. */
const joinToken = (tail: string) => ({
  id: buildId(tail),
  createdAt: "2026-09-15T10:00:00.000Z",
  expiresAt: "2026-09-15T11:00:00.000Z",
});

/** Returns a session, as `session list` returns it. */
const buildSession = (tail: string) => ({
  id: buildId(tail),
  kind: "thread",
  role: null,
  title: "a thread",
  status: "idle",
  resumable: false,
  resumeHeld: false,
  toolCalls: 0,
  subagentCounts: { total: 0, running: 0 },
  permissionProfileId: buildId("dddddddd"),
  agentId: null,
  conversationId: null,
  runId: null,
  stepId: null,
  providerAccountId: buildId("eeeeeeee"),
  harnessId: "claude-code/claude-code",
  runnerId: buildId("ffffffff"),
  workspaceId: null,
  projectId: null,
  requestedAccessMode: "approval-required",
  accessMode: "approval-required",
  nativeSessionId: null,
  modelSelection: { model: "claude-opus-4", options: {} },
  parentSessionId: null,
  openRequests: [],
  openPermissionRequests: [],
  createdAt: "2026-09-15T10:00:00.000Z",
  startedAt: null,
  exitedAt: null,
  lastActivityAt: "2026-09-15T10:00:00.000Z",
  unenforced: [],
  mcpServers: [],
});

const buildInput = (inputId: string, sessionId: string) => ({
  id: inputId,
  sessionId,
  source: "user",
  actor: "user",
  text: "Actually, start with the test that fails least often.",
  attachments: [],
  status: "queued",
  delivery: null,
  createdAt: "2026-09-15T10:00:00.000Z",
  deliveredAt: null,
  sentAt: null,
  reason: null,
  paused: false,
});

/** Returns an open signal, as `signal list` returns it. */
const buildSignal = (tail: string) => ({
  id: buildId(tail),
  kind: "fyi",
  origin: { type: "api", actor: "user", eventIds: [7], reason: "Tagged" },
  title: "Release 4.2 shipped",
  priority: "normal",
  blocks: [],
  actions: [],
  match: {},
  status: "open",
  createdAt: "2026-10-10T09:00:00.000Z",
});

// Tests how a tail is resolved through the list operation a row's `resolves` names.
describe("a positional whose row resolves tails", () => {
  it("reads the list the row names, then calls the operation with the full id", async () => {
    const token = joinToken("aaaaaaa1");
    const { fetch, client } = stubClient((request) =>
      request.path === "/api/v1/runners/join-tokens" && request.method === "GET" ? [token] : {},
    );
    const command = lookUpCommand("runner", "join-token", "revoke");
    const args = await parseArguments(command, ["0aaaaaaa1"], refuseStdinRead);

    await execute(client, command, args);

    expect(fetch.calls[0]).toMatchObject({
      method: "GET",
      path: "/api/v1/runners/join-tokens",
    });
    expect(fetch.calls[1]).toMatchObject({
      method: "DELETE",
      path: `/api/v1/runners/join-tokens/${token.id}`,
    });
    expect(fetch.calls.length).toBe(2);
  });

  it("resolves a session tail and sends the input id exactly as written", async () => {
    const row = buildSession("bbbbbbb2");
    const inputId = "0193f3a9-2e5c-7b41-9a6d-1f3a9c2e77b0";
    const { fetch, client } = stubClient((request) =>
      request.path === "/api/v1/sessions" && request.method === "GET"
        ? { items: [row] }
        : buildInput(inputId, row.id),
    );
    const command = lookUpCommand("input", "update");
    const args = await parseArguments(command, ["0bbbbbbb2", inputId], () =>
      Promise.resolve("Actually, start with the test that fails least often.\n"),
    );

    await execute(client, command, args);

    expect(fetch.calls[0]).toMatchObject({ method: "GET", path: "/api/v1/sessions" });
    expect(fetch.calls[1]).toMatchObject({
      method: "PATCH",
      path: `/api/v1/sessions/${row.id}/inputs/${inputId}`,
      body: { text: "Actually, start with the test that fails least often." },
    });
  });

  it("resolves a signal tail through signal list, whose To do view is one page", async () => {
    const signal = buildSignal("ccccccc3");
    const { fetch, client } = stubClient(() =>
      fetch.calls.length === 1 ? { items: [signal] } : signal,
    );
    const command = lookUpCommand("signal", "read");
    const args = await parseArguments(command, ["0ccccccc3"], refuseStdinRead);

    await execute(client, command, args);

    expect(fetch.calls[0]).toMatchObject({ method: "GET", path: "/api/v1/signals" });
    expect(fetch.calls[1]).toMatchObject({ method: "GET", path: `/api/v1/signals/${signal.id}` });
  });

  it("sends the full ids of a repeated positional as one list, without reading the list", async () => {
    const first = "0199e0e7-7b21-7000-8000-000000000001";
    const second = "0199e0e7-7b21-7000-8000-000000000002";
    const { fetch, client } = stubClient(() => ({ done: [first, second], skipped: [] }));
    const command = lookUpCommand("signal", "done");
    const args = await parseArguments(command, [first, second], refuseStdinRead);

    await execute(client, command, args);

    expect(fetch.calls).toMatchObject([
      { method: "POST", path: "/api/v1/signals/mark-done", body: { signalIds: [first, second] } },
    ]);
  });

  it("resolves each tail of a repeated positional, reading the list once", async () => {
    const signals = [buildSignal("ccccccc3"), buildSignal("ddddddd4")];
    const full = "0199e0e7-7b21-7000-8000-000000000001";
    const { fetch, client } = stubClient((request) =>
      request.method === "GET" ? { items: signals } : { done: [], skipped: [] },
    );
    const command = lookUpCommand("signal", "done");
    const args = await parseArguments(command, ["0ccccccc3", full, "0ddddddd4"], refuseStdinRead);

    await execute(client, command, args);

    expect(fetch.calls).toMatchObject([
      { method: "GET", path: "/api/v1/signals" },
      {
        method: "POST",
        path: "/api/v1/signals/mark-done",
        body: { signalIds: [signals[0]!.id, full, signals[1]!.id] },
      },
    ]);
  });

  it("resolves an initiative tail in one listing of every initiative, open or closed", async () => {
    const buildInitiative = (tail: string) => ({
      id: buildId(tail),
      name: "Gift card refunds",
      intent: "",
      hue: 150,
      createdAt: "2026-10-10T09:00:00.000Z",
      updatedAt: "2026-10-10T09:00:00.000Z",
    });
    const open = buildInitiative("1111111a");
    const closed = { ...buildInitiative("2222222b"), closedAt: "2026-10-11T09:00:00.000Z" };
    for (const [verb, extra, method] of [
      ["read", [], "GET"],
      ["update", ["--name", "Renamed"], "PATCH"],
      ["close", [], "POST"],
      ["reopen", [], "POST"],
      ["delete", [], "DELETE"],
    ] as const) {
      for (const initiative of [open, closed]) {
        const { fetch, client } = stubClient((request) =>
          request.path === "/api/v1/initiatives" && request.method === "GET"
            ? { items: [open, closed] }
            : initiative,
        );
        const command = lookUpCommand("initiative", verb);
        const args = await parseArguments(
          command,
          [initiative.id.slice(-8), ...extra],
          refuseStdinRead,
        );

        await execute(client, command, args);

        // One listing, not one per state: an initiative closed or reopened
        // between two listings would be in neither.
        const listed = fetch.calls.filter((call) => call.path === "/api/v1/initiatives");
        expect(listed.map((call) => [...call.query.entries()])).toEqual([[["closed", "include"]]]);
        expect(fetch.calls.at(-1), `${verb} ${initiative.id}`).toMatchObject({ method });
        expect(fetch.calls.at(-1)!.path).toContain(initiative.id);
      }
    }
  });

  it("refuses an initiative tail that an open and a closed initiative share, and writes nothing", async () => {
    const buildInitiative = (id: string) => ({
      id,
      name: "Gift card refunds",
      intent: "",
      hue: 150,
      createdAt: "2026-10-10T09:00:00.000Z",
      updatedAt: "2026-10-10T09:00:00.000Z",
    });
    const open = buildInitiative("0199e0e7-7b21-7000-8000-0000aaaaaaa1");
    const closedTwin = {
      ...buildInitiative("0199e0e7-7b21-7000-8000-1111aaaaaaa1"),
      closedAt: "2026-10-11T09:00:00.000Z",
    };
    // What two separate listings would see when the open one is closed
    // between them: the open listing no longer holds it, and the closed
    // listing was read before it was closed. A match among those answers
    // would send the write to the twin.
    const { fetch, client } = stubClient((request) => {
      const closed = request.query.get("closed");
      return {
        items: closed === "include" ? [open, closedTwin] : closed === "true" ? [closedTwin] : [],
      };
    });
    const remove = lookUpCommand("initiative", "delete");

    await expect(
      execute(client, remove, await parseArguments(remove, ["aaaaaaa1"], refuseStdinRead)),
    ).rejects.toThrow(/aaaaaaa1 matches 2 initiative ids/);
    expect(fetch.calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("resolves a wiki page tail in one listing of every page, archived or not, in creation order", async () => {
    const current = buildWikiPage("0199e0e7-7b21-7000-8000-0000aaaaaaa1");
    const archived = buildWikiPage("0199e0e7-7b21-7000-8000-0000bbbbbbb2", true);
    for (const [verb, extra, method] of [
      ["read", [], "GET"],
      ["update", ["--expected-revision", "3"], "PATCH"],
      ["archive", ["--expected-revision", "3", "--reason", "Out of date"], "POST"],
      ["restore", [], "POST"],
    ] as const) {
      for (const page of [current, archived]) {
        const { fetch, client } = stubClient((request) =>
          request.path === "/api/v1/wiki-pages" && request.method === "GET"
            ? { items: [current, archived] }
            : verb === "read"
              ? { page: { ...page, body: "Text." }, revisions: [] }
              : { ...page, body: "Text." },
        );
        const command = lookUpCommand("wiki-page", verb);
        // Only `update` reads stdin: the page's new body is piped in.
        const args = await parseArguments(command, [page.id.slice(-8), ...extra], () =>
          Promise.resolve("New text."),
        );

        await execute(client, command, args);

        // One listing, not one per state: a page archived or restored between
        // two listings would be in neither.
        const listed = fetch.calls.filter((call) => call.path === "/api/v1/wiki-pages");
        expect(listed.map((call) => [...call.query.entries()])).toEqual([
          [
            ["archived", "include"],
            ["sort", "createdAt:asc"],
          ],
        ]);
        expect(fetch.calls.at(-1), `${verb} ${page.id}`).toMatchObject({ method });
        expect(fetch.calls.at(-1)!.path).toContain(page.id);
      }
    }
  });

  it("refuses a wiki page tail that a current and an archived page share, and writes nothing", async () => {
    const current = buildWikiPage("0199e0e7-7b21-7000-8000-0000aaaaaaa1");
    const archivedTwin = buildWikiPage("0199e0e7-7b21-7000-8000-1111aaaaaaa1", true);
    const { fetch, client } = stubClient(() => ({ items: [current, archivedTwin] }));
    const restore = lookUpCommand("wiki-page", "restore");

    await expect(
      execute(client, restore, await parseArguments(restore, ["aaaaaaa1"], refuseStdinRead)),
    ).rejects.toThrow(/aaaaaaa1 matches 2 wiki-page ids/);
    expect(fetch.calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("resolves each tail of the sessions that session done and session reopen take", async () => {
    const sessions = [buildSession("ccccccc3"), buildSession("ddddddd4")];
    for (const verb of ["done", "reopen"]) {
      const { fetch, client } = stubClient((request) =>
        request.method === "GET" ? { items: sessions } : [],
      );
      const command = lookUpCommand("session", verb);
      const args = await parseArguments(command, ["0ccccccc3", "0ddddddd4"], refuseStdinRead);

      await execute(client, command, args);

      expect(fetch.calls).toMatchObject([
        { method: "GET", path: "/api/v1/sessions" },
        {
          method: "POST",
          path: verb === "done" ? "/api/v1/sessions/mark-done" : "/api/v1/sessions/reopen",
          body: { sessionIds: [sessions[0]!.id, sessions[1]!.id] },
        },
      ]);
    }
  });

  it("fails with not_found for a tail no listed signal has, and sends nothing", async () => {
    const { fetch, client } = stubClient(() => ({ items: [buildSignal("ccccccc3")] }));
    const command = lookUpCommand("signal", "done");
    const args = await parseArguments(command, ["0ccccccc3", "0eeeeeee5"], refuseStdinRead);

    await expect(execute(client, command, args)).rejects.toThrow(/no signal whose id ends with/);
    expect(fetch.calls.map((call) => call.method)).toEqual(["GET"]);
  });
});

const AT_DISPOSE = "2026-11-03T10:00:00.000Z";

const buildWorkspace = (tail: string) => ({
  id: buildId(tail),
  runnerId: buildId("ffffffff"),
  kind: "ephemeral",
  status: "ready",
  ownership: "managed",
  retentionPolicy: "automatic",
  path: null,
  observedAt: null,
  warnings: [],
  checkouts: [],
  designatedConnectionId: null,
  message: null,
  sessionIds: [],
  keptUntil: null,
  diskUsage: null,
  diskUsageError: null,
  createdAt: AT_DISPOSE,
  provisionedAt: AT_DISPOSE,
  lastUsedAt: AT_DISPOSE,
  disposedAt: null,
});

describe("a positional that is a query parameter", () => {
  it("sends the words of entity search as query parameters", async () => {
    const { fetch, client } = stubClient(() => ({
      source: "github",
      outcome: "no-match",
      results: [],
      incomplete: false,
      linkSources: [],
    }));
    const command = lookUpCommand("entity", "search");
    const args = await parseArguments(command, ["github", "fix the flaky test"], refuseStdinRead);

    await execute(client, command, args);

    expect(fetch.calls).toHaveLength(1);
    expect(fetch.calls[0]).toMatchObject({
      method: "GET",
      path: "/api/v1/external-entities/search",
    });
    expect(fetch.calls[0]!.query.toString()).toBe("source=github&text=fix+the+flaky+test");
  });
});

describe("workspace dispose-many", () => {
  it("resolves each tail and sends one item per workspace, with no expectedLastUsedAt", async () => {
    const workspaces = [buildWorkspace("ccccccc3"), buildWorkspace("ddddddd4")];
    const { fetch, client } = stubClient((request) =>
      request.method === "GET"
        ? { items: workspaces }
        : {
            results: workspaces.map((workspace) => ({
              workspaceId: workspace.id,
              outcome: "requested",
            })),
          },
    );
    const command = lookUpCommand("workspace", "dispose-many");
    const args = await parseArguments(command, ["0ccccccc3", "0ddddddd4"], refuseStdinRead);

    await execute(client, command, args);

    expect(fetch.calls).toMatchObject([
      { method: "GET", path: "/api/v1/workspaces" },
      { method: "POST", path: "/api/v1/workspaces/dispose" },
    ]);
    expect(fetch.calls[1]!.body).toEqual({
      items: [{ workspaceId: workspaces[0]!.id }, { workspaceId: workspaces[1]!.id }],
    });
  });
});

// A Model Profile is named by a tail wherever a command takes one.
describe("a flag that names a Model Profile", () => {
  const AT = "2026-10-31T09:00:00.000Z";
  const profile = {
    id: buildId("aaaaaaa1"),
    name: "Main",
    revision: 1,
    accounts: [],
    defaultEntry: null,
    dismissedNewModels: [],
    createdAt: AT,
    updatedAt: AT,
  };
  const project = {
    id: buildId("bbbbbbb2"),
    name: "Hercule v1",
    mcpServerIds: [],
    createdAt: AT,
    updatedAt: AT,
  };

  /** Answers the list of Model Profiles with one whose id ends in `aaaaaaa1`, and any write with a valid record. */
  const stubServer = () =>
    stubClient((request) => {
      if (request.path === "/api/v1/model-profiles" && request.method === "GET") return [profile];
      return request.path.startsWith("/api/v1/projects") ? project : profile;
    });

  it("resolves the tail of --copy-from and sends the full id", async () => {
    const { fetch, client } = stubServer();
    const command = lookUpCommand("model-profile", "create");
    const args = await parseArguments(
      command,
      ["--name", "Review", "--copy-from", "0aaaaaaa1"],
      refuseStdinRead,
    );

    await execute(client, command, args);

    expect(fetch.calls[0]).toMatchObject({ method: "GET", path: "/api/v1/model-profiles" });
    expect(fetch.calls[1]).toMatchObject({
      method: "POST",
      path: "/api/v1/model-profiles",
      body: { name: "Review", copyFromId: profile.id },
    });
  });

  it("resolves the tail of --model-profile on project create", async () => {
    const { fetch, client } = stubServer();
    const command = lookUpCommand("project", "create");
    const args = await parseArguments(
      command,
      ["--name", "Hercule v1", "--model-profile", "0aaaaaaa1"],
      refuseStdinRead,
    );

    await execute(client, command, args);

    expect(fetch.calls[1]).toMatchObject({
      method: "POST",
      path: "/api/v1/projects",
      body: { name: "Hercule v1", modelProfileId: profile.id },
    });
  });

  it("still clears the profile of a project with --model-profile null, reading no list", async () => {
    const { fetch, client } = stubServer();
    const command = lookUpCommand("project", "update");
    const args = await parseArguments(
      command,
      [project.id, "--model-profile", "null"],
      refuseStdinRead,
    );

    await execute(client, command, args);

    expect(fetch.calls).toMatchObject([
      { method: "PATCH", path: `/api/v1/projects/${project.id}`, body: { modelProfileId: null } },
    ]);
  });
});

/** Returns a subagent of `sessionId`, as `session subagent list` returns it. */
const buildSubagent = (id: string, sessionId: string) => ({
  id,
  sessionId,
  status: "running",
  toolCalls: 0,
  subagentCounts: { total: 0, running: 0 },
  startedAt: "2026-09-15T10:00:00.000Z",
});

/**
 * `--subagent` is matched among the subagents of the session the command
 * names: the list is read with the command's own session id, so a tail never
 * matches another session's subagent.
 */
describe("a flag resolved within the command's own session", () => {
  const session = buildSession("eeeeeee5");
  const SUBAGENTS = [
    buildSubagent("agent-a1b2c3d4e5f6", session.id),
    buildSubagent("agent-ffff0000c3d4e5f6", session.id),
    buildSubagent("b7", session.id),
  ];

  /** Answers the session's subagent list, and the transcript with no rows. */
  const stubSubagents = () =>
    stubClient((request) =>
      request.path === `/api/v1/sessions/${session.id}/subagents`
        ? { items: SUBAGENTS }
        : { items: [] },
    );

  const readTranscript = async (subagent: string) => {
    const { fetch, client } = stubSubagents();
    const command = lookUpCommand("transcript", "read");
    const args = await parseArguments(
      command,
      [session.id, "--subagent", subagent],
      refuseStdinRead,
    );
    return { fetch, run: () => execute(client, command, args) };
  };

  it("reads the session's subagents and sends the full id of the one a tail names", async () => {
    const { fetch, run } = await readTranscript("a1b2c3d4e5f6");

    await run();

    expect(fetch.calls[0]).toMatchObject({
      method: "GET",
      path: `/api/v1/sessions/${session.id}/subagents`,
    });
    expect(fetch.calls[1]?.path).toBe(`/api/v1/sessions/${session.id}/transcript`);
    expect(fetch.calls[1]?.query.get("subagentId")).toBe("agent-a1b2c3d4e5f6");
  });

  it("accepts a full id, even one shorter than a tail", async () => {
    const { fetch, run } = await readTranscript("b7");

    await run();

    expect(fetch.calls[1]?.query.get("subagentId")).toBe("b7");
  });

  it("fails with conflict, listing the whole ids, when a tail matches two subagents", async () => {
    const { fetch, run } = await readTranscript("c3d4e5f6");

    await expect(run()).rejects.toMatchObject({
      code: "conflict",
      message: "c3d4e5f6 matches 2 subagent ids: agent-a1b2c3d4e5f6, agent-ffff0000c3d4e5f6",
    });
    expect(fetch.calls).toHaveLength(1);
  });

  /**
   * A subagent's id is the harness's own and not canonical, so the CLI cannot
   * tell a whole id from a tail, and the message reads true for both.
   */
  it("fails with not_found, for a whole id as for a tail, when no subagent of the session matches", async () => {
    for (const text of ["99999999", "agent-nope00000000"]) {
      const { fetch, run } = await readTranscript(text);

      await expect(run()).rejects.toMatchObject({
        code: "not_found",
        message: `no subagent has the id ${text} or an id ending with it`,
      });
      expect(fetch.calls).toHaveLength(1);
    }
  });

  it("fails with a usage error for short text that is no subagent's id", async () => {
    const { fetch, run } = await readTranscript("a1b2");

    await expect(run()).rejects.toThrow(UsageError);
    expect(fetch.calls).toHaveLength(1);
  });

  it("reads the subagents of the session a tail names, once the session is resolved", async () => {
    const { fetch, client } = stubClient((request) =>
      request.path === "/api/v1/sessions"
        ? { items: [session] }
        : request.path === `/api/v1/sessions/${session.id}/subagents`
          ? { items: SUBAGENTS }
          : session,
    );
    const command = lookUpCommand("session", "interrupt");
    const args = await parseArguments(
      command,
      ["0eeeeeee5", "--subagent", "a1b2c3d4e5f6"],
      refuseStdinRead,
    );

    await execute(client, command, args);

    expect(fetch.calls.map((call) => call.path)).toEqual([
      "/api/v1/sessions",
      `/api/v1/sessions/${session.id}/subagents`,
      `/api/v1/sessions/${session.id}/interrupt`,
    ]);
    expect(fetch.calls[2]?.body).toEqual({ subagentId: "agent-a1b2c3d4e5f6" });
  });
});

/**
 * A field whose schema is a struct, or a union of structs, is given as JSON on
 * the command line, the only way to write a nested value in a terminal. The
 * request gets the parsed object, not the text.
 */
describe("a flag for a structured field", () => {
  it("sends a workspace flag's JSON as an object", async () => {
    const row = buildSession("ccccccc3");
    const { fetch, client } = stubClient(() => row);
    const command = lookUpCommand("session", "spawn");
    const workspace = {
      kind: "ephemeral",
      checkouts: [{ resourceId: buildId("11111111"), baseBranch: "main" }],
    };
    const args = await parseArguments(command, ["--workspace", JSON.stringify(workspace)], () =>
      Promise.resolve("Move the shared type over.\n"),
    );

    await execute(client, command, args);

    expect(fetch.calls[0]).toMatchObject({
      method: "POST",
      path: "/api/v1/sessions",
      body: { prompt: "Move the shared type over.", workspace },
    });
  });

  it("rejects a workspace that is not JSON, naming the flag, and calls nothing", async () => {
    const { fetch } = stubClient(() => ({}));
    const command = lookUpCommand("session", "spawn");

    await expect(
      parseArguments(command, ["--workspace", "ephemeral"], () => Promise.resolve("go\n")),
    ).rejects.toThrow(/--workspace: ephemeral is not valid JSON/);
    expect(fetch.calls).toEqual([]);
  });
});

describe("a field whose row does not resolve tails", () => {
  it("rejects a tail for a Hercule id, asks for the full id, and calls nothing", async () => {
    const { fetch, client } = stubClient(() => ({}));
    // A queued input's id: a Hercule id with no list operation, so a tail
    // cannot be looked up and is rejected rather than sent.
    const command = lookUpCommand("input", "update");
    const args = await parseArguments(
      command,
      ["1f3a9c2e-0000-7000-8000-000000000001", "1f3a9c2e"],
      () => Promise.resolve("try again\n"),
    );

    await expect(execute(client, command, args)).rejects.toThrow(UsageError);
    await expect(execute(client, command, args)).rejects.toThrow(/full id/);
    expect(fetch.calls).toEqual([]);
  });

  it("sends a plugin id as written, because a plugin id is never a tail", async () => {
    const { fetch, client } = stubClient(() => ({}));
    // It looks like hex, but it is a name: plugin ids are not Hercule ids, so
    // there is no longer id this could be the end of.
    const command = lookUpCommand("plugin", "read");
    const args = await parseArguments(command, ["1f3a9c2e"], refuseStdinRead);

    await execute(client, command, args).catch(() => undefined);
    expect(fetch.calls[0]?.path).toBe("/api/v1/plugins/1f3a9c2e");
  });

  it("still accepts a plugin's real id", async () => {
    const { fetch, client } = stubClient(() => ({}));
    const command = lookUpCommand("plugin", "enable");
    const args = await parseArguments(command, ["github"], refuseStdinRead);

    await execute(client, command, args).catch(() => undefined);
    expect(fetch.calls[0]?.path).toBe("/api/v1/plugins/github/enable");
  });
});

/**
 * A session parked on a question is answered with `--answers`, a JSON object
 * from each question's header to the answer.
 */
describe("session respond-to-question", () => {
  const row = buildSession("ddddddd4");

  it("sends --answers as an answers object", async () => {
    const { fetch, client } = stubClient(() => row);
    const command = lookUpCommand("session", "respond-to-question");
    const args = await parseArguments(
      command,
      [row.id, "--request", "req-1", "--answers", '{"Storage":"localStorage"}'],
      refuseStdinRead,
    );

    await execute(client, command, args);

    expect(fetch.calls).toHaveLength(1);
    expect(fetch.calls[0]).toMatchObject({
      method: "POST",
      path: `/api/v1/sessions/${row.id}/respond-to-question`,
    });
    expect(fetch.calls[0]?.body).toEqual({
      requestId: "req-1",
      answers: { Storage: "localStorage" },
    });
  });
});

// Tests that `--image` uploads each file and sends the returned ids.
describe("an upload field", () => {
  const command = lookUpCommand("session", "input");
  const sessionId = buildId("ccccccc3");
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "hercule-cli-images-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  /** Writes a file into the test's directory and returns its path. */
  const writeImage = (name: string, content: string | Uint8Array): string => {
    const path = join(directory, name);
    writeFileSync(path, content);
    return path;
  };

  /** Answers each upload with the next id, and the input with its outcome. */
  const answerUploads = (ids: ReadonlyArray<string>): Handler => {
    let uploaded = 0;
    return (request) =>
      request.path === "/api/v1/attachments"
        ? Response.json(
            {
              id: ids[uploaded++],
              name: request.query.get("name"),
              mimeType: "image/png",
              sizeBytes: 4,
            },
            { status: 201 },
          )
        : { inputId: buildId("ddddddd4"), result: "queued" };
  };

  it("uploads each file in order, then sends the ids in the same order", async () => {
    const second = writeImage("second.png", "BBBB");
    const first = writeImage("first.png", "AAAA");
    const ids = [buildId("eeeeeee5"), buildId("fffffff6")];
    const { fetch, client } = stubClient(answerUploads(ids));
    const args = await parseArguments(
      command,
      [sessionId, "--image", second, "--image", first],
      () => Promise.resolve("Compare these."),
    );

    await execute(client, command, args);

    expect(fetch.calls.map((call) => [call.method, call.path, call.query.get("name")])).toEqual([
      ["POST", "/api/v1/attachments", "second.png"],
      ["POST", "/api/v1/attachments", "first.png"],
      ["POST", `/api/v1/sessions/${sessionId}/input`, null],
    ]);
    expect(fetch.calls[0]!.body).toBe("BBBB");
    expect(fetch.calls[2]!.body).toEqual({ text: "Compare these.", attachments: ids });
  });

  it("refuses a file it cannot read before sending anything", async () => {
    const { fetch, client } = stubClient(answerUploads([]));
    const args = await parseArguments(
      command,
      [sessionId, "--image", join(directory, "missing.png")],
      () => Promise.resolve("x"),
    );

    const failure = execute(client, command, args);
    await expect(failure).rejects.toBeInstanceOf(UsageError);
    await expect(failure).rejects.toThrow(/--image: .*missing\.png does not exist/);
    expect(fetch.calls).toEqual([]);
  });

  it("refuses more images than one input carries before sending anything", async () => {
    const path = writeImage("a.png", "AAAA");
    const { fetch, client } = stubClient(answerUploads([]));
    const args = await parseArguments(
      command,
      [sessionId, ...Array.from({ length: 11 }, () => ["--image", path]).flat()],
      () => Promise.resolve("x"),
    );

    await expect(execute(client, command, args)).rejects.toThrow(
      "--image: 11 images given, but one input carries at most 10",
    );
    expect(fetch.calls).toEqual([]);
  });

  it("refuses a file whose name is not an accepted image type before sending anything", async () => {
    const path = writeImage("notes.txt", "plain text");
    const { fetch, client } = stubClient(answerUploads([]));
    const args = await parseArguments(command, [sessionId, "--image", path], () =>
      Promise.resolve("x"),
    );

    await expect(execute(client, command, args)).rejects.toThrow(
      /--image: ".*notes\.txt" is not an image Hercule can send/,
    );
    expect(fetch.calls).toEqual([]);
  });

  it("refuses a file larger than an upload accepts before sending anything", async () => {
    const path = writeImage("huge.png", new Uint8Array(10 * 1024 * 1024 + 1));
    const { fetch, client } = stubClient(answerUploads([]));
    const args = await parseArguments(command, [sessionId, "--image", path], () =>
      Promise.resolve("x"),
    );

    await expect(execute(client, command, args)).rejects.toThrow(
      /huge\.png" is 10\.0 MB; an image can be up to 10\.0 MB\./,
    );
    expect(fetch.calls).toEqual([]);
  });

  it("names the file in the controller's refusal of an upload", async () => {
    const path = writeImage("notes.png", "plain text");
    const { client } = stubClient(() =>
      buildErrorEnvelope("validation", 400, "This file is not a PNG, JPEG, GIF or WebP image.", {
        issues: [],
      }),
    );
    const args = await parseArguments(command, [sessionId, "--image", path], () =>
      Promise.resolve("x"),
    );

    await expect(execute(client, command, args)).rejects.toThrow(
      `--image ${path}: This file is not a PNG, JPEG, GIF or WebP image.`,
    );
  });
});

describe("runner metrics", () => {
  const command = lookUpCommand("runner", "metrics");
  const SINCE = "2026-11-01T09:00:00Z";
  const runner = {
    id: buildId("aaaaaaa1"),
    name: "iris",
    connectivity: "online",
    lifecycle: "active",
    reserved: false,
    version: null,
    labels: [],
    facts: null,
    metrics: null,
    diskUsage: null,
    maxConcurrentSessions: 1,
    diskWatermarkBytes: 10_737_418_240,
    lastSeenAt: null,
  };

  it("resolves the optional runner tail and sends it, with the span and the resolution, in the query", async () => {
    const { fetch, client } = stubClient((request) =>
      request.path === "/api/v1/runners" ? { items: [runner] } : { items: [] },
    );
    const args = await parseArguments(
      command,
      ["0aaaaaaa1", "--since", SINCE, "--resolution", "five-minutes"],
      refuseStdinRead,
    );

    await execute(client, command, args);

    expect(fetch.calls.map((call) => call.path)).toEqual([
      "/api/v1/runners",
      "/api/v1/runner-metrics",
    ]);
    const query = fetch.calls[1]!.query;
    expect(Object.fromEntries(query)).toMatchObject({
      runnerId: runner.id,
      since: "2026-11-01T09:00:00.000Z",
      resolution: "fiveMinutes",
    });
  });

  it("reads no runner list when the runner is left out, and asks for hour points", async () => {
    const { fetch, client } = stubClient(() => ({ items: [] }));
    const args = await parseArguments(command, ["--since", SINCE], refuseStdinRead);

    await execute(client, command, args);

    expect(fetch.calls.map((call) => call.path)).toEqual(["/api/v1/runner-metrics"]);
    const query = fetch.calls[0]!.query;
    expect(query.get("runnerId")).toBeNull();
    expect(query.get("resolution")).toBe("hour");
  });
});

/** Returns a Connection, as `connection list` returns it. */
const buildConnection = (id: string) => ({
  id,
  type: "sentry",
  label: "Work",
  displayName: "work",
  status: "connected",
  labels: [],
  config: {},
  feedIntervals: {},
  credentials: [],
  createdAt: "2026-09-15T10:00:00.000Z",
  updatedAt: "2026-09-15T10:00:00.000Z",
});

// Tests an id tail given to a flag that fills one key of an object field.
describe("a flag that fills one key of an object", () => {
  it("resolves a Connection tail and sends the whole source object", async () => {
    const connectionId = buildId("ccccccc3");
    const { fetch, client } = stubClient((request) =>
      request.path === "/api/v1/connections" && request.method === "GET"
        ? { items: [buildConnection(connectionId)] }
        : {
            id: buildId("aaaaaaa1"),
            name: "work_sentry",
            source: { kind: "plugin", contributionId: "sentry/sentry", connectionId },
            enabled: false,
            status: "checking",
            statusDetail: null,
            tools: [],
            checkedAt: null,
            createdAt: "2026-09-15T10:00:00.000Z",
            updatedAt: "2026-09-15T10:00:00.000Z",
          },
    );
    const command = lookUpCommand("mcp-server", "create");
    const args = await parseArguments(
      command,
      ["--plugin", "sentry/sentry", "--connection", "0ccccccc3", "--name", "work_sentry"],
      refuseStdinRead,
    );

    await execute(client, command, args);

    expect(fetch.calls[0]).toMatchObject({ method: "GET", path: "/api/v1/connections" });
    expect(fetch.calls[1]).toMatchObject({
      method: "POST",
      path: "/api/v1/mcp-servers",
      body: {
        source: {
          kind: "plugin",
          contributionId: "sentry/sentry",
          connectionId,
          name: "work_sentry",
        },
      },
    });
    expect(fetch.calls.length).toBe(2);
  });

  it("moves a server onto a plugin's Connection with update, resolving both tails, and sends no source with --enabled alone", async () => {
    const connectionId = buildId("ccccccc3");
    const serverId = buildId("aaaaaaa1");
    const server = {
      id: serverId,
      name: "sentry",
      source: { kind: "plugin", contributionId: "sentry/sentry", connectionId },
      enabled: true,
      status: "checking",
      statusDetail: null,
      tools: [],
      checkedAt: null,
      createdAt: "2026-09-15T10:00:00.000Z",
      updatedAt: "2026-09-15T10:00:00.000Z",
    };
    const { fetch, client } = stubClient((request) => {
      if (request.method !== "GET") return server;
      return request.path === "/api/v1/connections"
        ? { items: [buildConnection(connectionId)] }
        : { items: [server] };
    });
    const command = lookUpCommand("mcp-server", "update");

    await execute(
      client,
      command,
      await parseArguments(
        command,
        ["aaaaaaa1", "--plugin", "sentry/sentry", "--connection", "0ccccccc3"],
        refuseStdinRead,
      ),
    );
    await execute(
      client,
      command,
      await parseArguments(command, ["aaaaaaa1", "--enabled", "false"], refuseStdinRead),
    );

    const sent = fetch.calls.filter((call) => call.method === "PATCH");
    expect(sent).toMatchObject([
      {
        path: `/api/v1/mcp-servers/${serverId}`,
        body: { source: { kind: "plugin", contributionId: "sentry/sentry", connectionId } },
      },
      { path: `/api/v1/mcp-servers/${serverId}`, body: { enabled: false } },
    ]);
    expect(sent[1]?.body).not.toHaveProperty("source");
  });

  it("fails with not_found, and sends nothing, when no Connection ends with the tail", async () => {
    const { fetch, client } = stubClient(() => ({ items: [] }));
    const command = lookUpCommand("mcp-server", "create");
    const args = await parseArguments(
      command,
      ["--plugin", "sentry/sentry", "--connection", "0ccccccc3"],
      refuseStdinRead,
    );

    await expect(execute(client, command, args)).rejects.toThrow("no connection whose id ends");
    expect(fetch.calls.map((call) => call.method)).toEqual(["GET"]);
  });
});

// Tests the forms of `mcp-server create` that need no Connection, and `set-token`, through the whole request.
describe("an MCP server added by its address", () => {
  const serverId = buildId("aaaaaaa1");
  const buildServer = () => ({
    id: serverId,
    name: "notion",
    source: {
      kind: "url",
      url: "https://mcp.notion.com/mcp",
      signIn: "token",
      signInOffered: null,
    },
    enabled: true,
    status: "checking",
    statusDetail: null,
    tools: [],
    checkedAt: null,
    createdAt: "2026-09-15T10:00:00.000Z",
    updatedAt: "2026-09-15T10:00:00.000Z",
  });

  it("is created with the token read from stdin, and looks up no Connection", async () => {
    const { fetch, client } = stubClient(buildServer);
    const command = lookUpCommand("mcp-server", "create");
    const args = await parseArguments(
      command,
      ["--url", "https://mcp.notion.com/mcp", "--token-stdin"],
      () => Promise.resolve("s3cret-t0ken\n"),
    );

    await execute(client, command, args);

    expect(fetch.calls.length).toBe(1);
    expect(fetch.calls[0]).toMatchObject({
      method: "POST",
      path: "/api/v1/mcp-servers",
      body: { source: { kind: "url", url: "https://mcp.notion.com/mcp", token: "s3cret-t0ken" } },
    });
  });

  it("is refused when the flags of both forms are given, before stdin is read and with nothing sent", async () => {
    const { fetch } = stubClient(buildServer);
    const command = lookUpCommand("mcp-server", "create");

    await expect(
      parseArguments(
        command,
        ["--url", "https://mcp.notion.com/mcp", "--plugin", "sentry/sentry", "--token-stdin"],
        refuseStdinRead,
      ),
    ).rejects.toThrow(UsageError);
    expect(fetch.calls).toEqual([]);
  });

  it("gets a token from stdin with set-token, and resolves the id tail", async () => {
    const { fetch, client } = stubClient((request) =>
      request.path === "/api/v1/mcp-servers" && request.method === "GET"
        ? { items: [buildServer()] }
        : buildServer(),
    );
    const command = lookUpCommand("mcp-server", "set-token");
    const args = await parseArguments(command, ["aaaaaaa1"], () =>
      Promise.resolve("s3cret-t0ken\n"),
    );

    await execute(client, command, args);

    expect(fetch.calls[0]).toMatchObject({ method: "GET", path: "/api/v1/mcp-servers" });
    expect(fetch.calls[1]).toMatchObject({
      method: "POST",
      path: `/api/v1/mcp-servers/${serverId}/token`,
      body: { token: "s3cret-t0ken" },
    });
  });
});
