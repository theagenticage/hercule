import { Effect, Schema } from "effect";
import {
  HOST_API,
  registerHarness,
  type Plugin,
  type HarnessDefinition,
} from "@hercule/plugin-host";

/**
 * What the Agent SDK behind Claude Code can do, at the version Hercule pins.
 * Every value is a fact, so the controller and the UI decide what to offer from
 * these values rather than from the harness's name.
 */
const definition: HarnessDefinition = {
  id: "claude-code",
  displayName: "Claude Code",
  binaryName: "claude",
  releaseSource: { kind: "npm", package: "@anthropic-ai/claude-code" },
  declared: {
    steering: "native",
    fork: "native",
    modelSwitch: "in-session",
    accessModes: {
      "approval-required": "native",
      "auto-accept-edits": "native",
      auto: "native",
      "full-access": "native",
    },
    mcpPassthrough: "native",
    disallowedTools: "native",
    structuredOutput: "supported",
    textGeneration: "supported",
    autoCompactTokenLimit: "native",
  },
  // The login of a per-machine Claude subscription lives in the Harness Home,
  // so that kind has no credential variable. A subscription token and an API
  // key are each handed over in a variable of their own. Claude Code accepts
  // every model the account lists under its own id.
  runs: [
    {
      providerId: "anthropic/anthropic",
      kinds: [
        { kind: "subscription-per-machine", modelArgument: "{model}" },
        {
          kind: "subscription-token",
          modelArgument: "{model}",
          credentialVariable: "CLAUDE_CODE_OAUTH_TOKEN",
        },
        { kind: "api-key", modelArgument: "{model}", credentialVariable: "ANTHROPIC_API_KEY" },
      ],
      models: "all",
    },
  ],
};

export const claudeCode: Plugin = {
  manifest: {
    id: "claude-code",
    displayName: "Claude Code",
    hostApi: HOST_API,
    capabilities: ["harnesses"],
    configSchema: Schema.Struct({}),
  },
  register: (host) => registerHarness(host, definition),
  // Nothing runs on the controller for a harness: the runner runs sessions,
  // based on the definition above.
  activate: () => Effect.succeed(Effect.void),
};
