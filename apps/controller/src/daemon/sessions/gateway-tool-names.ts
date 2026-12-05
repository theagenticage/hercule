/**
 * Puts a gateway tool's own name in the Thread (spec 21 section 3.4).
 *
 * The gateway offers a tool whose name has odd characters, or is too long,
 * under a changed name: `search.pages` becomes `search_pages_52ac82`. A harness
 * only knows that name, so its adapter writes it into the item. The controller
 * is the one place that holds the server's stored tools, so it maps the name
 * back before the event is stored, and every client then shows `search.pages`.
 */
import { MAX_FACT_LENGTH, MCP_GATEWAY_TOOL_SEPARATOR, type HarnessEvent } from "@hercule/protocol";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { SqlError } from "effect/sql/SqlError";
import { findOriginalToolName, isChangedToolName } from "../../mcp-gateway";
import { mcpServerRepository } from "../../mcp-servers";
import { sessionRepository } from "../../sessions";
import { cutText } from "../../text";

/**
 * The part of an MCP tool item's `detail` this reads. Adapters split the
 * gateway's `<server>__<tool>` name: `name` is the tool part, as the harness
 * shows it.
 */
interface McpToolDetail {
  readonly kind: "mcp";
  readonly server: string;
  readonly name: string;
}

const isMcpToolDetail = (detail: unknown): detail is McpToolDetail =>
  typeof detail === "object" &&
  detail !== null &&
  "kind" in detail &&
  detail.kind === "mcp" &&
  "server" in detail &&
  typeof detail.server === "string" &&
  "name" in detail &&
  typeof detail.name === "string";

/**
 * Builds `restoreGatewayToolName`: the event, with the changed name of a gateway
 * tool replaced by the tool's own name.
 */
export const makeGatewayToolNaming = Effect.gen(function* () {
  const sessions = yield* sessionRepository;
  const servers = yield* mcpServerRepository;

  return {
    /**
     * Returns `event` with the original name of the gateway tool it reports,
     * when it reports one under a changed name and the server of that name in
     * the session's list still stores that tool. Returns any other event, and
     * a tool the server no longer lists, as it is: the name the harness used
     * is still the truth about what ran.
     *
     * Only a name with the changed ending costs a read, so a call of an
     * ordinary tool reads nothing.
     *
     * An MCP server that Anthropic's API calls for Claude Code (`mcp_tool_use`)
     * writes the same detail shape. It is mapped only if a server of that name
     * is in the session's list and stores a tool whose changed name matches,
     * which a real server's own tool name does not do in practice.
     */
    restoreGatewayToolName: (event: HarnessEvent): Effect.Effect<HarnessEvent, SqlError> =>
      Effect.gen(function* () {
        if (
          event._tag !== "item.started" &&
          event._tag !== "item.updated" &&
          event._tag !== "item.completed"
        ) {
          return event;
        }
        const detail: unknown = event.detail;
        if (!isMcpToolDetail(detail) || !isChangedToolName(detail.name)) return event;
        const ids = yield* sessions.readMcpServerIds(event.sessionId);
        const names = yield* servers.readNames(ids);
        const id = ids.find((one) => names.get(one) === detail.server);
        if (id === undefined) return event;
        const stored = yield* servers.readById(id);
        if (Option.isNone(stored)) return event;
        const original = findOriginalToolName(
          detail.server,
          stored.value.tools.map((tool) => tool.name),
          `${detail.server}${MCP_GATEWAY_TOOL_SEPARATOR}${detail.name}`,
        );
        if (original === undefined) return event;
        return { ...event, detail: { ...detail, name: cutText(original, MAX_FACT_LENGTH) } };
      }),
  };
});
