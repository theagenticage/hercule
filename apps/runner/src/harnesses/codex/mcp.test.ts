import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import type { AccessMode } from "@hercule/protocol";
import { SESSION_TOKEN_VARIABLE } from "../../credentials/helper";
import { readConfigLayers } from "./project";
import { decideMcpConfig } from "./mcp";
import type { Rpc, RpcError } from "./rpc";

const GATEWAY = { name: "tools", url: "http://127.0.0.1:7777/mcp" };
const DOCS = { name: "docs", url: "http://127.0.0.1:7777/docs" };
const CWD = "/work/repo";

/** Builds a `config/read` reply with one layer of the given source that sets these `mcp_servers`. */
const buildReplyWithLayer = (
  name: Record<string, unknown>,
  servers: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => ({
  config: {},
  origins: {},
  layers: [{ name, version: "sha256:0", config: { mcp_servers: servers }, ...extra }],
});

const PROJECT = { type: "project", dotCodexFolder: "/work/repo/.codex" };

/** What a stub Codex was asked, and what it answers to `config/read`. */
const decide = async (
  answer: { readonly reply: unknown } | { readonly failure: RpcError },
  options: {
    readonly servers?: ReadonlyArray<{ name: string; url: string }>;
    readonly accessMode?: AccessMode;
  } = {},
) => {
  const asked: Array<{ readonly method: string; readonly params: unknown }> = [];
  const rpc: Rpc = {
    request: (method, params) => {
      asked.push({ method, params });
      return "reply" in answer ? Effect.succeed(answer.reply) : Effect.fail(answer.failure);
    },
    notify: () => undefined,
    answer: () => undefined,
    pump: Effect.void,
  };
  const decision = await Effect.runPromise(
    decideMcpConfig({
      readLayers: readConfigLayers(rpc, CWD),
      servers: options.servers ?? [GATEWAY],
      accessMode: options.accessMode ?? "approval-required",
    }),
  );
  return { decision, asked };
};

/**
 * What the real Codex 0.171 replies for a fresh, empty `CODEX_HOME` and a
 * folder with no `.codex`: three layers, none of which sets an MCP server.
 */
const NONE = {
  reply: {
    config: {},
    origins: {},
    layers: [
      {
        name: { type: "sessionFlags" },
        version: "sha256:0",
        config: { check_for_update_on_startup: false },
      },
      {
        name: { type: "user", file: "/home/me/.codex/config.toml" },
        version: "sha256:1",
        config: {},
      },
      { name: { type: "system", file: "/etc/codex/config.toml" }, version: "sha256:1", config: {} },
    ],
  },
};

describe("deciding the MCP config of a Codex thread", () => {
  it("configures MCP servers with per-access-mode approval mode and skips config/read when no servers are requested", async () => {
    const { decision, asked } = await decide(NONE);

    expect(decision).toEqual({
      config: {
        "mcp_servers.tools.url": GATEWAY.url,
        "mcp_servers.tools.bearer_token_env_var": SESSION_TOKEN_VARIABLE,
        "mcp_servers.tools.default_tools_approval_mode": "prompt",
        "features.mcp_tool_list_changed": true,
      },
      hasMcpGateway: true,
      warnings: [],
    });
    expect(asked).toEqual([{ method: "config/read", params: { cwd: CWD, includeLayers: true } }]);

    for (const [accessMode, approvalMode] of [
      ["approval-required", "prompt"],
      ["auto-accept-edits", "prompt"],
      ["auto", "prompt"],
      ["full-access", "approve"],
    ] as const) {
      const result = await decide(NONE, { accessMode });
      expect(result.decision.config, accessMode).toMatchObject({
        "mcp_servers.tools.default_tools_approval_mode": approvalMode,
      });
    }

    const empty = await decide(NONE, { servers: [] });
    expect(empty.decision, "empty servers").toEqual({
      config: undefined,
      hasMcpGateway: false,
      warnings: [],
    });
    expect(empty.asked, "empty servers makes no request").toEqual([]);
  });

  it("warns and omits colliding servers across layer shapes, untrusted projects, and partial collisions", async () => {
    const collidingShapes: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["a key of its table", { tools: { url: "http://example.test/mcp" } }],
      ["a nested key", { tools: { tools: { x: { approval_mode: "approve" } } } }],
      ["the table with nothing in it", { tools: {} }],
    ];
    for (const [label, servers] of collidingShapes) {
      const { decision } = await decide({ reply: buildReplyWithLayer(PROJECT, servers) });
      expect(decision.config, label).toBeUndefined();
      // The thread's server named `tools` is then that layer's, not the gateway.
      expect(decision.hasMcpGateway, label).toBe(false);
      expect(decision.warnings, label).toHaveLength(1);
      expect(decision.warnings[0], label).toContain("/work/repo/.codex");
      expect(decision.warnings[0], label).toContain("config.toml");
      expect(decision.warnings[0], label).toContain('MCP server named "tools"');
      expect(decision.warnings[0], label).toContain("Rename or remove");
    }

    const untrusted = await decide({
      reply: buildReplyWithLayer(
        PROJECT,
        { tools: { enabled: false } },
        { disabledReason: "this project is not trusted" },
      ),
    });
    expect(untrusted.decision.config, "untrusted project").toBeUndefined();
    expect(untrusted.decision.warnings[0], "untrusted project").toContain("/work/repo/.codex");

    const file = { type: "user", file: "/home/me/.codex/config.toml" };
    const fromFile = await decide({ reply: buildReplyWithLayer(file, { tools: {} }) });
    const fromOther = await decide({
      reply: buildReplyWithLayer({ type: "sessionFlags" }, { tools: {} }),
    });
    expect(fromFile.decision.warnings[0], "file layer").toContain("/home/me/.codex/config.toml");
    expect(fromOther.decision.warnings[0], "non-file layer").toContain("sessionFlags");

    const unrelated = await decide({
      reply: buildReplyWithLayer(PROJECT, { docs: { command: "docs-server" }, tools_extra: {} }),
    });
    expect(unrelated.decision.config, "unrelated names").toMatchObject({
      "mcp_servers.tools.url": GATEWAY.url,
    });
    expect(unrelated.decision.warnings, "unrelated names").toEqual([]);

    const partial = await decide(
      { reply: buildReplyWithLayer(PROJECT, { docs: { command: "docs-server" } }) },
      { servers: [GATEWAY, DOCS] },
    );
    expect(partial.decision.config, "partial collision").toMatchObject({
      "mcp_servers.tools.url": GATEWAY.url,
    });
    expect(partial.decision.config, "partial collision").not.toHaveProperty([
      "mcp_servers.docs.url",
    ]);
    expect(partial.decision.hasMcpGateway, "partial collision").toBe(true);
    expect(partial.decision.warnings, "partial collision").toHaveLength(1);
    expect(partial.decision.warnings[0], "partial collision").toContain('"docs"');
  });

  it("warns and omits config when config/read fails or returns an unreadable reply", async () => {
    const failed = await decide({
      failure: { message: "invalid transport in `mcp_servers.tools`" },
    });
    expect(failed.decision.config, "rpc failure").toBeUndefined();
    expect(failed.decision.hasMcpGateway, "rpc failure").toBe(false);
    expect(failed.decision.warnings, "rpc failure").toHaveLength(1);
    expect(failed.decision.warnings[0], "rpc failure").toContain(
      "invalid transport in `mcp_servers.tools`",
    );

    const FILE = { type: "user", file: "/home/me/.codex/config.toml" };
    const unreadableReplies: ReadonlyArray<readonly [string, unknown]> = [
      ["no layers", { config: {} }],
      ["an empty list of layers, which a real reply never has", { config: {}, layers: [] }],
      ["layers that are null", { config: {}, layers: null }],
      ["layers that are not a list", { config: {}, layers: "nothing" }],
      ["a reply that is not an object", "nothing"],
      ["a layer with no settings", { layers: [{ name: FILE }] }],
      ["a layer whose settings are not an object", { layers: [{ name: FILE, config: "nothing" }] }],
      ["a layer whose settings are a list", { layers: [{ name: FILE, config: [] }] }],
      ["a layer with no source", { layers: [{ config: {} }] }],
      [
        "one unreadable layer among readable ones",
        { layers: [{ name: FILE, config: {} }, { name: FILE }] },
      ],
    ];
    for (const [label, reply] of unreadableReplies) {
      const { decision } = await decide({ reply });
      expect(decision.config, label).toBeUndefined();
      expect(decision.warnings, label).toHaveLength(1);
      expect(decision.warnings[0], label).toContain("not understood");
    }
  });
});
