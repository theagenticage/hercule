/**
 * Puts a gateway tool's own name in the Thread (spec 21 section 3.4).
 *
 * The gateway offers a tool whose name has odd characters, or is too long,
 * under a changed name: `search.pages` becomes `search_pages_52ac82`. A harness
 * only knows that name, so its adapter writes it into the item. The controller
 * is the one place that holds the server's stored tools, so it maps the name
 * back before the event is stored, and every client then shows `search.pages`.
 * An approval of the call is mapped the same way, so its card names the same
 * tool as the item.
 */
import {
  MAX_FACT_LENGTH,
  MCP_GATEWAY_ANTIGRAVITY_PREFIX,
  MCP_GATEWAY_HARNESS_PREFIX,
  MCP_GATEWAY_TOOL_SEPARATOR,
  splitGatewayToolName,
  type HarnessEvent,
} from "@hercule/protocol";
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

/** What the harnesses put in front of a gateway tool's name: Claude Code, Codex and pi, then Antigravity. */
const GATEWAY_TOOL_PREFIXES = [MCP_GATEWAY_HARNESS_PREFIX, MCP_GATEWAY_ANTIGRAVITY_PREFIX];

/**
 * Builds `restoreGatewayToolName`: the event, with the changed name of a gateway
 * tool replaced by the tool's own name.
 */
export const makeGatewayToolNaming = Effect.gen(function* () {
  const sessions = yield* sessionRepository;
  const servers = yield* mcpServerRepository;

  /**
   * Returns the original name of the tool `name` of the server `server` in the
   * session's list, or `undefined` when no such server or tool exists now.
   */
  const readOriginalToolName = (
    sessionId: string,
    server: string,
    name: string,
  ): Effect.Effect<string | undefined, SqlError> =>
    Effect.gen(function* () {
      const ids = yield* sessions.readMcpServerIds(sessionId);
      const names = yield* servers.readNames(ids);
      const id = ids.find((one) => names.get(one) === server);
      if (id === undefined) return undefined;
      const stored = yield* servers.readById(id);
      if (Option.isNone(stored)) return undefined;
      return findOriginalToolName(
        server,
        stored.value.tools.map((tool) => tool.name),
        `${server}${MCP_GATEWAY_TOOL_SEPARATOR}${name}`,
      );
    });

  return {
    /**
     * Returns `event` with the original name of the gateway tool it reports,
     * when it reports one under a changed name and the server of that name in
     * the session's list still stores that tool. Returns any other event, and
     * a tool the server no longer lists, as it is: the name the harness used
     * is still the truth about what ran.
     *
     * An item names the tool in its `detail`. A tool approval names it as the
     * harness showed it, `mcp__tools__notion__search_pages_52ac82`, and only
     * the tool part changes: `mcp__tools__notion__search.pages`. What
     * "allow always" keeps is the harness's own rule, held by the runner, so
     * the name shown is free to differ from it.
     *
     * Only a name with the changed ending costs a read, so a call of an
     * ordinary tool reads nothing.
     *
     * An MCP server that Anthropic's API calls for Claude Code (`mcp_tool_use`)
     * writes the same detail shape. It is mapped only if a server of that name
     * is in the session's list and stores a tool whose changed name matches,
     * which a real server's own tool name does not do in practice. The same
     * holds for an Antigravity name that a server of the repository's own
     * joins to look like a gateway tool's, and for the title Antigravity's
     * card falls back to (spec 21 section 3.4).
     */
    restoreGatewayToolName: (event: HarnessEvent): Effect.Effect<HarnessEvent, SqlError> =>
      Effect.gen(function* () {
        if (event._tag === "request.opened") {
          const { request } = event;
          if (request.kind !== "tool_approval") return event;
          const { toolName } = request.detail;
          const prefix = GATEWAY_TOOL_PREFIXES.find((one) => toolName.startsWith(one));
          if (prefix === undefined) return event;
          const asked = splitGatewayToolName(toolName.slice(prefix.length));
          if (asked === undefined || !isChangedToolName(asked.tool)) return event;
          const original = yield* readOriginalToolName(event.sessionId, asked.server, asked.tool);
          if (original === undefined) return event;
          const shown = cutText(
            `${prefix}${asked.server}${MCP_GATEWAY_TOOL_SEPARATOR}${original}`,
            MAX_FACT_LENGTH,
          );
          return {
            ...event,
            request: { ...request, detail: { ...request.detail, toolName: shown } },
          };
        }
        if (
          event._tag !== "item.started" &&
          event._tag !== "item.updated" &&
          event._tag !== "item.completed"
        ) {
          return event;
        }
        const detail: unknown = event.detail;
        if (!isMcpToolDetail(detail) || !isChangedToolName(detail.name)) return event;
        const original = yield* readOriginalToolName(event.sessionId, detail.server, detail.name);
        if (original === undefined) return event;
        return { ...event, detail: { ...detail, name: cutText(original, MAX_FACT_LENGTH) } };
      }),
  };
});
