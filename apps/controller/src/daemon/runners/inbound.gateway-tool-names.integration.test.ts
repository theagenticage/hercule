/**
 * Tests what the controller stores when a runner reports a call of a gateway
 * tool, over the runner socket against a real controller (spec 21 section
 * 3.4): a tool the gateway offers under a changed name is stored under its own
 * name, and everything else is stored as the runner sent it.
 *
 * The runner only knows the name the harness used, so the controller maps it
 * back from the tools the server stores. The same holds for the tool an
 * approval asks about.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { TranscriptRow } from "@hercule/contract";
import {
  MCP_GATEWAY_ANTIGRAVITY_PREFIX,
  MCP_GATEWAY_HARNESS_PREFIX,
  type HarnessEvent,
} from "@hercule/protocol";
import { buildToolName } from "../../mcp-gateway/tool-names";
import { send } from "../../http/testing";
import { buildDeskMcpServer, buildMcpServerPlugin } from "../../plugins/testing";
import {
  createServers,
  eventually,
  readServer,
  startFakeUpstream,
  type FakeUpstream,
} from "../../mcp-servers/testing";
import {
  WAIT_DEADLINE_MS,
  at,
  createProfile,
  reportEvent,
  spawnThreadUnder,
  waitUntil,
  type Arranged,
} from "../../sessions/testing";
import { withFleet } from "../../workspaces/testing";

vi.setConfig({ testTimeout: WAIT_DEADLINE_MS * 3 + 10_000 });

const SERVER = "notion";
const DOTTED = "search.pages";
const PLAIN = "whoami";
const ELSEWHERE = "elsewhere";

let upstream: FakeUpstream;

beforeAll(async () => {
  upstream = await startFakeUpstream({
    tools: [
      { name: DOTTED, description: "Searches pages" },
      { name: PLAIN, description: "Returns the user" },
    ],
  });
});

afterAll(async () => {
  await upstream.stop();
});

/** The detail an adapter writes for a call of a gateway tool, from the name the harness used. */
const mcpDetail = (name: string, server: string = SERVER) => ({ name, server, kind: "mcp" });

const readRows = async (
  arranged: Arranged,
  sessionId: string,
): Promise<ReadonlyArray<TranscriptRow>> => {
  const response = await send(
    "GET",
    arranged.harness.base,
    `/api/v1/sessions/${sessionId}/transcript`,
    { token: arranged.token },
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { readonly items: ReadonlyArray<TranscriptRow> }).items;
};

/** An event as a test writes it: the fields every event has are added when it is reported. */
type ReportedEvent = DistributiveOmit<HarnessEvent, "eventId" | "sessionId" | "at">;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Reports `events`, then a marker event, and returns every stored event once the marker is stored. */
const reportThroughRunner = async (
  arranged: Arranged,
  sessionId: string,
  events: ReadonlyArray<ReportedEvent>,
): Promise<ReadonlyArray<TranscriptRow["event"]>> => {
  // The fake runner has already reported `session.started` as number 1.
  let seq = 2;
  for (const event of events) {
    reportEvent(arranged.wire, seq++, { ...event, eventId: crypto.randomUUID(), sessionId, at });
  }
  const marker = `done-${String(seq)}`;
  reportEvent(arranged.wire, seq, {
    eventId: crypto.randomUUID(),
    sessionId,
    at,
    _tag: "turn.started",
    turnId: marker,
  });
  const rows = await waitUntil("stored the reported events", async () => {
    const stored = await readRows(arranged, sessionId);
    return stored.some((row) => row.event._tag === "turn.started" && row.event.turnId === marker)
      ? stored
      : undefined;
  });
  return rows.map((row) => row.event);
};

/** Returns the stored detail of every item event. */
const readItemDetails = (events: ReadonlyArray<TranscriptRow["event"]>): ReadonlyArray<unknown> =>
  events.flatMap((event) =>
    event._tag === "item.started" ||
    event._tag === "item.updated" ||
    event._tag === "item.completed"
      ? [event.detail]
      : [],
  );

/** Returns the request of every stored `request.opened`. */
const readOpenedRequests = (
  events: ReadonlyArray<TranscriptRow["event"]>,
): ReadonlyArray<unknown> =>
  events.flatMap((event) => (event._tag === "request.opened" ? [event.request] : []));

/**
 * Starts a thread whose session lists the server `notion`, which lists
 * `search.pages` and `whoami`. The server `elsewhere` lists the same tools but
 * is not in the session's list.
 */
const startThread = async (arranged: Arranged): Promise<string> => {
  const controller = {
    harness: arranged.harness,
    base: arranged.harness.base,
    token: arranged.token,
  };
  const [server, elsewhere] = await createServers(controller, [SERVER, ELSEWHERE]);
  for (const one of [server!, elsewhere!]) {
    await eventually(
      () => readServer(controller, one.id),
      (record) => record.status === "ready",
    );
  }
  const profile = await createProfile(arranged, "gateway-names", ["mcp.use"]);
  const thread = await spawnThreadUnder(arranged, profile, { mcpServerIds: [server!.id] });
  return thread.session.id;
};

// An adapter writes the tool part of the gateway's name: the part after `notion__`.
const toolPart = (tool: string) =>
  buildToolName({ serverName: SERVER, tool }).slice(`${SERVER}__`.length);
// The example of spec 21 section 3.4.
const CHANGED = "search_pages_52ac82";

const withServerPlugin = (run: (arranged: Arranged) => Promise<void>) =>
  withFleet(run, {
    plugins: [buildMcpServerPlugin("acme", { server: buildDeskMcpServer("acme", upstream) })],
  });

describe("a runner's report of a gateway tool call", () => {
  it("is stored under the tool's own name when the gateway offered a changed name, and as reported otherwise", async () => {
    await withServerPlugin(async (arranged) => {
      const sessionId = await startThread(arranged);
      const unlisted = toolPart("gone.tool");
      const base = { turnId: "t1", kind: "tool_call" } as const;
      const events = await reportThroughRunner(arranged, sessionId, [
        { _tag: "item.started", ...base, itemId: "a", detail: mcpDetail(CHANGED) },
        {
          _tag: "item.completed",
          ...base,
          itemId: "a",
          status: "completed",
          detail: mcpDetail(CHANGED),
        },
        { _tag: "item.updated", ...base, itemId: "a", detail: mcpDetail(CHANGED) },
        { _tag: "item.started", ...base, itemId: "b", detail: mcpDetail(PLAIN) },
        { _tag: "item.started", ...base, itemId: "c", detail: mcpDetail(unlisted) },
        { _tag: "item.started", ...base, itemId: "d", detail: mcpDetail(CHANGED, ELSEWHERE) },
      ]);

      expect(toolPart(DOTTED)).toBe(CHANGED);
      expect(readItemDetails(events)).toEqual([
        mcpDetail(DOTTED),
        mcpDetail(DOTTED),
        mcpDetail(DOTTED),
        mcpDetail(PLAIN),
        // The server does not list the tool, and so the name the harness used stands.
        mcpDetail(unlisted),
        // A server that is not in the session's list is not read.
        mcpDetail(CHANGED, ELSEWHERE),
      ]);
    });
  });

  it("is asked about under the tool's own name, in the form the harness showed it", async () => {
    await withServerPlugin(async (arranged) => {
      const sessionId = await startThread(arranged);
      const claude = `${MCP_GATEWAY_HARNESS_PREFIX}${SERVER}__`;
      const antigravity = `${MCP_GATEWAY_ANTIGRAVITY_PREFIX}${SERVER}__`;
      const asked = [
        // Claude Code, Codex and pi.
        `${claude}${CHANGED}`,
        // Antigravity.
        `${antigravity}${CHANGED}`,
        `${claude}${PLAIN}`,
        // The server does not list the tool, and so the name the harness used stands.
        `${claude}${toolPart("gone.tool")}`,
        // A server that is not in the session's list is not read.
        `${MCP_GATEWAY_HARNESS_PREFIX}${ELSEWHERE}__${CHANGED}`,
        // Not a gateway tool: a tool of a server the harness set up itself, and a built-in tool.
        `mcp__notion__${CHANGED}`,
        "WebFetch",
      ];
      const buildRequest = (toolName: string, index: number) =>
        ({
          requestId: `r${String(index)}`,
          itemId: `i${String(index)}`,
          kind: "tool_approval",
          detail: { toolName },
          decisions: ["allow", "allow_always", "deny", "cancel"],
        }) as const;
      const events = await reportThroughRunner(
        arranged,
        sessionId,
        asked.map((toolName, index) => ({
          _tag: "request.opened",
          request: buildRequest(toolName, index),
        })),
      );

      // Only the name changes: the ids and the decisions are kept.
      expect(readOpenedRequests(events)).toEqual(
        [
          `${claude}${DOTTED}`,
          `${antigravity}${DOTTED}`,
          `${claude}${PLAIN}`,
          `${claude}${toolPart("gone.tool")}`,
          `${MCP_GATEWAY_HARNESS_PREFIX}${ELSEWHERE}__${CHANGED}`,
          `mcp__notion__${CHANGED}`,
          "WebFetch",
        ].map(buildRequest),
      );
    });
  });
});
