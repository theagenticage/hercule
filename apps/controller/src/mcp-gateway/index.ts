/**
 * The MCP Gateway: the controller's one MCP endpoint, which serves each
 * session the tools of the MCP Servers in its list (spec 21 section 3). Only
 * the `/mcp` route and the controller daemon import this domain.
 */
import * as Effect from "effect/Effect";
import { McpGateway } from "./service";

export { buildUnauthorizedResponse, McpGateway, McpGatewayLayer } from "./service";
export { findOriginalToolName, isChangedToolName } from "./tool-names";
export {
  MAX_LISTEN_STREAMS_PER_TOKEN,
  MAX_RUNNING_CALLS_PER_TOKEN,
  type McpCaller,
} from "./tokens";

/** Follows what each session is served and tells its open streams; runs for the life of the fiber. */
export const runMcpGatewayFollower: Effect.Effect<never, never, McpGateway> = Effect.flatMap(
  McpGateway,
  (gateway) => gateway.follow,
);
