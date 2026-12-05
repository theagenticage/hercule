import { MCP_GATEWAY_HARNESS_PREFIX, splitGatewayToolName } from "@hercule/protocol";

/**
 * Splits the name of a gateway tool, as a harness that prefixes MCP tool names
 * shows it, into the MCP Server it belongs to and the tool's own name:
 * `mcp__tools__sentry__search_issues` gives the server `sentry` and the tool
 * `search_issues`. Claude Code and pi both build that name from the gateway's
 * entry name and the gateway's own tool name. Returns `undefined` for any
 * other tool, and for a name with no server part, which the gateway never
 * builds.
 */
export const splitPrefixedGatewayToolName = (
  name: string,
): { readonly server: string; readonly tool: string } | undefined =>
  name.startsWith(MCP_GATEWAY_HARNESS_PREFIX)
    ? splitGatewayToolName(name.slice(MCP_GATEWAY_HARNESS_PREFIX.length))
    : undefined;
