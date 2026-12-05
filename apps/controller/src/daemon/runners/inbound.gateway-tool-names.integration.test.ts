/**
 * Tests what the controller stores when a runner reports a call of a gateway
 * tool, over the runner socket against a real controller (spec 21 section
 * 3.4): a tool the gateway offers under a changed name is stored under its own
 * name, and everything else is stored as the runner sent it.
 *
 * The runner only knows the name the harness used, so the controller maps it
 * back from the tools the server stores.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { TranscriptRow } from "@hercule/contract";
import type { HarnessEvent } from "@hercule/protocol";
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

/** An item event as a test writes it: the fields every event has are added when it is reported. */
type ItemEvent =
  | {
      readonly _tag: "item.started" | "item.updated";
      readonly turnId: string;
      readonly itemId: string;
      readonly kind: "tool_call";
      readonly detail: unknown;
    }
  | {
      readonly _tag: "item.completed";
      readonly turnId: string;
      readonly itemId: string;
      readonly kind: "tool_call";
      readonly detail: unknown;
      readonly status: "completed";
    };

/** Reports `events`, then a marker event, and returns the stored detail of every item once the marker is stored. */
const callThroughRunner = async (
  arranged: Arranged,
  sessionId: string,
  events: ReadonlyArray<ItemEvent>,
): Promise<ReadonlyArray<unknown>> => {
  // The fake runner has already reported `session.started` as number 1.
  let seq = 2;
  for (const event of events) {
    reportEvent(arranged.wire, seq++, {
      ...event,
      eventId: crypto.randomUUID(),
      sessionId,
      at,
    } as HarnessEvent);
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
  return rows.flatMap((row) =>
    row.event._tag === "item.started" ||
    row.event._tag === "item.updated" ||
    row.event._tag === "item.completed"
      ? [row.event.detail]
      : [],
  );
};

describe("a runner's report of a gateway tool call", () => {
  it("is stored under the tool's own name when the gateway offered a changed name, and as reported otherwise", async () => {
    await withFleet(
      async (arranged) => {
        const controller = {
          harness: arranged.harness,
          base: arranged.harness.base,
          token: arranged.token,
        };
        const [server] = await createServers(controller, [SERVER]);
        await eventually(
          () => readServer(controller, server!.id),
          (record) => record.status === "ready",
        );
        const profile = await createProfile(arranged, "gateway-names", ["mcp.use"]);
        const thread = await spawnThreadUnder(arranged, profile, { mcpServerIds: [server!.id] });

        // An adapter writes the tool part of the gateway's name: the part after `notion__`.
        const toolPart = (tool: string) =>
          buildToolName({ serverName: SERVER, tool }).slice(`${SERVER}__`.length);
        // The example of spec 21 section 3.4.
        const changed = "search_pages_52ac82";
        const unlisted = toolPart("gone.tool");
        const base = { turnId: "t1", kind: "tool_call" } as const;
        const details = await callThroughRunner(arranged, thread.session.id, [
          { _tag: "item.started", ...base, itemId: "a", detail: mcpDetail(changed) },
          {
            _tag: "item.completed",
            ...base,
            itemId: "a",
            status: "completed",
            detail: mcpDetail(changed),
          },
          { _tag: "item.updated", ...base, itemId: "a", detail: mcpDetail(changed) },
          { _tag: "item.started", ...base, itemId: "b", detail: mcpDetail(PLAIN) },
          { _tag: "item.started", ...base, itemId: "c", detail: mcpDetail(unlisted) },
          { _tag: "item.started", ...base, itemId: "d", detail: mcpDetail(changed, "elsewhere") },
        ]);

        expect(toolPart(DOTTED)).toBe(changed);
        expect(details).toEqual([
          mcpDetail(DOTTED),
          mcpDetail(DOTTED),
          mcpDetail(DOTTED),
          mcpDetail(PLAIN),
          // The server does not list the tool, and so the name the harness used stands.
          mcpDetail(unlisted),
          // A server that is not in the session's list is not read.
          mcpDetail(changed, "elsewhere"),
        ]);
      },
      {
        plugins: [buildMcpServerPlugin("acme", { server: buildDeskMcpServer("acme", upstream) })],
      },
    );
  });
});
