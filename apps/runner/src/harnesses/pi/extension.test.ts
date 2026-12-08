/**
 * Tests the extension source that pi actually runs. The extension contains the
 * source of `requiresApproval` instead of calling into the runner, because
 * nothing in the runner exists inside pi. If that source were pasted in wrong,
 * the hook would throw on every tool call, or hold nothing. So these tests
 * take the source back out of the extension, evaluate it, and check that it
 * gives the same results as the original function, without running pi.
 *
 * One thing is not checked here: whether pi's loader resolves the imports at
 * the top of the source. This repository has neither typebox nor pi's own
 * package, so the test drops the imports and passes stand-ins in. Only the
 * live test proves that a real pi loads the file.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MCP_GATEWAY_ENTRY_NAME, type AccessMode } from "@hercule/protocol";
import { SESSION_TOKEN_VARIABLE } from "../../credentials/helper";
import { SESSION_MARKS_DIR_VARIABLE, takeStartMarks } from "../../edit-marks";
import {
  ACCESS_MODE_VARIABLE,
  AGENT_FILE_VARIABLE,
  EXTENSION_SOURCE,
  MCP_GATEWAY_URL_VARIABLE,
  NO_AUTO_COMPACTION_VARIABLE,
  OUTPUT_SCHEMA_VARIABLE,
  SUBAGENT_DIALOG,
  SUBAGENT_TOOL,
  SUBAGENTS_VARIABLE,
  SUBMIT_RESULT_TOOL,
  type SubagentReply,
} from "./extension";
import { requiresApproval } from "./policy";

/** Every mode a session can reach a runner with, plus one no build knows. */
const MODES: ReadonlyArray<string> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
  "a mode from a newer controller",
];

/**
 * pi 0.85.1's built-in tools, `submit_result`, `subagent`, and one tool that
 * is not built in.
 */
const TOOLS: ReadonlyArray<string> = [
  "read",
  "grep",
  "find",
  "ls",
  "bash",
  "powershell",
  "write",
  "edit",
  SUBMIT_RESULT_TOOL,
  SUBAGENT_TOOL,
  "mcp__jira__create",
];

/**
 * Evaluates the `requiresApproval` source found in the extension, and returns
 * the resulting function. It uses `new Function` instead of an import, because
 * pi loads the extension as text, and it is the text that must work.
 */
const buildRequiresApprovalFromSource = (): ((mode: string, toolName: string) => boolean) => {
  const source = EXTENSION_SOURCE.split("const requiresApproval = ")[1]?.split(
    ";\n\nconst MODE",
  )[0];
  expect(source).toBeDefined();
  // Evaluating source is the point of this test - pi evaluates the same text -
  // and the text comes from this build's own constant, not from anywhere else.
  // oxlint-disable-next-line typescript/no-implied-eval, typescript/no-unsafe-call
  return new Function(`return (${source!});`)() as (mode: string, toolName: string) => boolean;
};

describe("the requiresApproval copy inside the extension", () => {
  it("gives the same result as the adapter for every mode and tool", () => {
    const fromSource = buildRequiresApprovalFromSource();

    for (const mode of MODES) {
      for (const tool of TOOLS) {
        expect(fromSource(mode, tool), `${mode} / ${tool}`).toBe(
          requiresApproval(mode as AccessMode, tool),
        );
      }
    }
  });
});

describe("where the extension reads the access mode from", () => {
  it("reads the environment variable the adapter sets", () => {
    expect(EXTENSION_SOURCE).toContain(`process.env.${ACCESS_MODE_VARIABLE}`);
  });
});

describe("the MCP Gateway registration", () => {
  const GATEWAY_URL = "http://127.0.0.1:7421/mcp";

  it("registers the gateway with deferred tools and token ref when set, and nothing when unset", () => {
    const { mcpServers } = loadExtension({ [MCP_GATEWAY_URL_VARIABLE]: GATEWAY_URL });

    // The header holds the text `${HERCULE_TOKEN}`, not the token: pi reads
    // the variable when it connects, so the token is in no file or argument.
    expect(mcpServers).toEqual([
      {
        name: MCP_GATEWAY_ENTRY_NAME,
        config: {
          url: GATEWAY_URL,
          headers: { Authorization: `Bearer \${${SESSION_TOKEN_VARIABLE}}` },
          exposure: "deferred",
        },
      },
    ]);
    expect(loadExtension({}).mcpServers).toEqual([]);
  });

  it("keeps the approval hook and warns on session_start when pi refuses the registration", async () => {
    const env = { [MCP_GATEWAY_URL_VARIABLE]: GATEWAY_URL };
    const refusal = new Error('MCP server name "tools" is already registered');
    const { handlers } = loadExtension(env, refusal);

    expect(handlers.has("tool_call")).toBe(true);

    const notices: Array<{ message: string; level: unknown }> = [];
    const start = handlers.get("session_start");
    expect(start, "the extension registered no session_start handler").toBeDefined();
    await start!(
      { type: "session_start", reason: "startup" },
      { ui: { notify: (message: string, level: unknown) => notices.push({ message, level }) } },
    );

    expect(notices).toHaveLength(1);
    expect(notices[0]!.level).toBe("warning");
    expect(notices[0]!.message).toContain("this thread has no MCP tools");
    expect(notices[0]!.message).toContain(refusal.message);
  });
});

/** An output schema like the one an Agent gives a session (spec 06 section 7). */
const OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "confidence"],
  properties: {
    verdict: { type: "string", enum: ["accept", "dismiss"] },
    confidence: { type: "number" },
  },
};

/** The fields of a registered tool that pi reads. */
interface RegisteredTool {
  readonly name: string;
  readonly parameters: unknown;
  /**
   * pi calls it with the call id, the arguments, the abort signal, the update
   * callback and the context. `submit_result` reads none of them.
   */
  readonly execute: (...args: ReadonlyArray<unknown>) => unknown;
}

/**
 * A stand-in for typebox's `Type`, with the builders the extension uses.
 * `Type.Unsafe` returns a JSON Schema unchanged, which is why the extension
 * uses it for the output schema. `Type.Object` and `Type.String` build the
 * JSON Schema typebox builds for them. typebox is pi's dependency, not the
 * runner's, so this test drops the extension's import and passes this object
 * in its place.
 */
const TYPE = {
  Unsafe: (schema: unknown) => schema,
  Object: (properties: Record<string, unknown>) => ({
    type: "object",
    properties,
    required: Object.keys(properties),
  }),
  String: (options: Record<string, unknown>) => ({ type: "string", ...options }),
};

/**
 * A stand-in for pi's `createBashToolDefinition`, which builds pi's own bash
 * tool. It returns the options the extension passed, so a test can check them.
 */
const createBashToolDefinition = (cwd: string, options: Record<string, unknown>) => ({
  name: "bash",
  cwd,
  ...options,
});

/** A `pi.on` handler the extension registered: pi calls it with the event and the context. */
type EventHandler = (event: unknown, ctx: unknown) => Promise<unknown>;

/** An MCP server the extension registered with pi, as pi's `registerMcpServer` receives it. */
interface RegisteredMcpServer {
  readonly name: string;
  readonly config: unknown;
}

/**
 * Loads the extension the way pi loads it, and returns every tool it
 * registered, every MCP server and every event handler, by event name. It
 * evaluates the source and runs the default export against a fake pi that
 * records registrations. The environment is the only input, because the
 * adapter tells the extension about the session through the environment.
 * `mcpRegistrationError` makes pi's `registerMcpServer` throw it, as pi does
 * for an invalid name or config.
 */
const loadExtension = (
  env: Readonly<Record<string, string | undefined>>,
  mcpRegistrationError?: Error,
): {
  readonly tools: ReadonlyArray<RegisteredTool>;
  readonly mcpServers: ReadonlyArray<RegisteredMcpServer>;
  readonly handlers: ReadonlyMap<string, EventHandler>;
} => {
  const body = EXTENSION_SOURCE.split("\n")
    .filter((line) => !line.startsWith("import "))
    .join("\n")
    .replace("export default ", "return ");
  // Evaluating source is the point of this test - pi evaluates the same text.
  // The file functions are the real ones, so the mark files the extension
  // writes are real files the runner's own reader can read.
  // oxlint-disable-next-line typescript/no-implied-eval, typescript/no-unsafe-call
  const load = new Function(
    "process",
    "Type",
    "createBashToolDefinition",
    "writeFileSync",
    "join",
    body,
  )(
    { env, cwd: () => "/workspace", hrtime: process.hrtime },
    TYPE,
    createBashToolDefinition,
    writeFileSync,
    join,
  ) as (pi: unknown) => void;
  const tools: Array<RegisteredTool> = [];
  const mcpServers: Array<RegisteredMcpServer> = [];
  const handlers = new Map<string, EventHandler>();
  load({
    on: (event: string, handler: EventHandler) => {
      handlers.set(event, handler);
    },
    registerTool: (tool: RegisteredTool) => {
      tools.push(tool);
    },
    registerMcpServer: (name: string, config: unknown) => {
      if (mcpRegistrationError !== undefined) throw mcpRegistrationError;
      mcpServers.push({ name, config });
    },
  });
  return { tools, mcpServers, handlers };
};

/** Loads the extension, and returns every tool it registered. */
const loadRegisteredTools = (
  env: Readonly<Record<string, string | undefined>>,
): ReadonlyArray<RegisteredTool> => loadExtension(env).tools;

/**
 * Returns the tools the extension adds to pi's own. It leaves out the
 * extension's bash, which every agent gets in place of pi's built-in bash.
 */
const listRegisteredTools = (
  env: Readonly<Record<string, string | undefined>>,
): ReadonlyArray<RegisteredTool> => loadRegisteredTools(env).filter((tool) => tool.name !== "bash");

describe("the bash tool", () => {
  it("replaces pi's own, and opens the agent's file before every command, so whatever the command starts holds it", () => {
    const bash = loadRegisteredTools({}).filter((tool) => tool.name === "bash");

    // The runner finds what an agent's bash calls left running by the
    // processes that hold the file open.
    expect(bash).toEqual([
      {
        name: "bash",
        cwd: "/workspace",
        commandPrefix: `exec 9<"$${AGENT_FILE_VARIABLE}"`,
      },
    ]);
  });
});

describe("the approval hook's dialog", () => {
  /**
   * Runs the `tool_call` handler on one call, under approval-required, with a
   * context whose dialog allows. Returns the message of the dialog it opened.
   */
  const readDialogMessage = async (
    toolName: string,
    input: Readonly<Record<string, unknown>>,
  ): Promise<unknown> => {
    const handler = loadExtension({}).handlers.get("tool_call")!;
    const messages: Array<string> = [];
    const ctx = {
      signal: new AbortController().signal,
      ui: {
        confirm: (_title: string, message: string) => {
          messages.push(message);
          return Promise.resolve(true);
        },
      },
    };
    await handler({ type: "tool_call", toolCallId: "call_1", toolName, input }, ctx);
    expect(messages).toHaveLength(1);
    return JSON.parse(messages[0]!);
  };

  it("carries validated command or path, omits write content, and drops non-string command/path", async () => {
    expect(await readDialogMessage("bash", { command: "rm -rf build", timeout: 5 })).toEqual({
      toolCallId: "call_1",
      toolName: "bash",
      command: "rm -rf build",
    });
    // A write's content can be megabytes, and the message is one RPC frame.
    expect(await readDialogMessage("write", { path: "42", content: "x".repeat(1000) })).toEqual({
      toolCallId: "call_1",
      toolName: "write",
      path: "42",
    });
    expect(await readDialogMessage("mcp__jira__create", { path: 42, command: ["ls"] })).toEqual({
      toolCallId: "call_1",
      toolName: "mcp__jira__create",
    });
  });
});

describe("the mark files of tools that can write files", () => {
  const dirs: Array<string> = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** Runs the `tool_call` handler on one call of each tool, under full access, and returns the handler's answers. */
  const callTools = async (
    env: Readonly<Record<string, string | undefined>>,
    toolNames: ReadonlyArray<string>,
  ): Promise<ReadonlyArray<unknown>> => {
    const handler = loadExtension({ ...env, [ACCESS_MODE_VARIABLE]: "full-access" }).handlers.get(
      "tool_call",
    );
    expect(handler, "the extension registered no tool_call handler").toBeDefined();
    const answers: Array<unknown> = [];
    for (const toolName of toolNames) {
      answers.push(
        await handler!(
          {
            type: "tool_call",
            toolCallId: `call_${toolName}`,
            toolName,
            input: { command: `run ${toolName}` },
          },
          {},
        ),
      );
    }
    return answers;
  };

  const makeDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "hercule-pi-marks-"));
    dirs.push(dir);
    return dir;
  };

  it("are written before each shell and file change, in full access too, and name the call and a shell's command", async () => {
    const dir = makeDir();
    const answers = await callTools({ [SESSION_MARKS_DIR_VARIABLE]: dir }, [
      "bash",
      "write",
      "read",
      "grep",
    ]);

    expect(answers).toEqual([undefined, undefined, undefined, undefined]);
    const marks = takeStartMarks(dir);
    expect(Object.fromEntries(marks.map((mark) => [mark.toolUseId, mark.shellCommand]))).toEqual({
      call_bash: "run bash",
      call_write: undefined,
    });
  });

  it("let the call run when the mark cannot be written", async () => {
    const dir = makeDir();
    chmodSync(dir, 0o500);
    const answers = await callTools({ [SESSION_MARKS_DIR_VARIABLE]: dir }, ["bash", "write"]);

    expect(answers).toEqual([undefined, undefined]);
    expect(takeStartMarks(dir)).toEqual([]);
  });

  it("leave full access with no handler when the session has no marks directory", () => {
    const { handlers } = loadExtension({ [ACCESS_MODE_VARIABLE]: "full-access" });

    expect(handlers.has("tool_call")).toBe(false);
  });
});

describe("the compaction hook of a session with automatic compaction off", () => {
  const NO_COMPACTION_ENV = { [NO_AUTO_COMPACTION_VARIABLE]: "1" };

  it("cancels automatic compactions, allows manual /compact, registers under full-access, and omits when unset", async () => {
    const hook = loadExtension(NO_COMPACTION_ENV).handlers.get("session_before_compact");
    expect(hook).toBeDefined();

    for (const reason of ["threshold", "overflow"]) {
      expect(await hook!({ type: "session_before_compact", reason }, {}), reason).toEqual({
        cancel: true,
      });
    }
    expect(await hook!({ type: "session_before_compact", reason: "manual" }, {})).toBeUndefined();

    expect(
      loadExtension({
        ...NO_COMPACTION_ENV,
        [ACCESS_MODE_VARIABLE]: "full-access",
      }).handlers.has("session_before_compact"),
    ).toBe(true);
    expect(loadExtension({}).handlers.has("session_before_compact")).toBe(false);
  });
});

describe("the submit_result tool of a session with an output schema", () => {
  const SCHEMA_ENV = { [OUTPUT_SCHEMA_VARIABLE]: JSON.stringify(OUTPUT_SCHEMA) };

  it("registers with the schema and terminates on execute, and is omitted without a schema", async () => {
    const tools = listRegisteredTools(SCHEMA_ENV);
    expect(tools.map((tool) => tool.name)).toEqual([SUBMIT_RESULT_TOOL]);
    expect(tools[0]!.parameters).toMatchObject(OUTPUT_SCHEMA);
    expect(await tools[0]!.execute({ verdict: "accept", confidence: 0.9 }, {})).toMatchObject({
      terminate: true,
    });
    expect(listRegisteredTools({})).toEqual([]);
  });
});

describe("the subagent tool", () => {
  const SUBAGENTS_ENV = { [SUBAGENTS_VARIABLE]: "1" };

  it("registers when enabled (including full-access and alongside submit_result) and omits when disabled", () => {
    const tools = listRegisteredTools(SUBAGENTS_ENV);
    expect(tools.map((tool) => tool.name)).toEqual([SUBAGENT_TOOL]);
    expect(tools[0]!.parameters).toMatchObject({
      required: ["description", "prompt"],
      properties: { description: { type: "string" }, prompt: { type: "string" } },
    });

    expect(
      listRegisteredTools({ ...SUBAGENTS_ENV, [ACCESS_MODE_VARIABLE]: "full-access" }).map(
        (tool) => tool.name,
      ),
    ).toEqual([SUBAGENT_TOOL]);

    expect(
      listRegisteredTools({
        ...SUBAGENTS_ENV,
        [OUTPUT_SCHEMA_VARIABLE]: JSON.stringify(OUTPUT_SCHEMA),
      }).map((tool) => tool.name),
    ).toEqual([SUBMIT_RESULT_TOOL, SUBAGENT_TOOL]);

    expect(listRegisteredTools({})).toEqual([]);
    expect(listRegisteredTools({ [SUBAGENTS_VARIABLE]: "0" })).toEqual([]);
  });

  const CALL_ID = "call_subagent_1";

  /** One `ctx.ui.input` call the tool made: the dialog's title, its placeholder, and its options. */
  interface DialogCall {
    readonly title: string;
    readonly placeholder: string;
    readonly options: unknown;
  }

  /**
   * Runs the tool's execute the way pi does, with a context whose dialog
   * returns `answer`. Returns the result, or the error the tool threw, and
   * every dialog call it made.
   */
  const callSubagentTool = async (
    answer: string | undefined,
  ): Promise<{
    readonly outcome: { readonly result: unknown } | { readonly error: unknown };
    readonly dialogs: ReadonlyArray<DialogCall>;
    readonly signal: AbortSignal;
  }> => {
    const tool = listRegisteredTools(SUBAGENTS_ENV)[0]!;
    const signal = new AbortController().signal;
    const dialogs: Array<DialogCall> = [];
    const ctx = {
      ui: {
        input: (title: string, placeholder: string, options: unknown) => {
          dialogs.push({ title, placeholder, options });
          return Promise.resolve(answer);
        },
      },
    };
    const params = { description: "Count the tests", prompt: "Count the test files in src." };
    try {
      const result = await tool.execute(CALL_ID, params, signal, () => undefined, ctx);
      return { outcome: { result }, dialogs, signal };
    } catch (error) {
      return { outcome: { error }, dialogs, signal };
    }
  };

  it("sends the subagent request through the dialog with abort signal and returns the final message", async () => {
    const reply: SubagentReply = { text: "There are 12." };
    const { outcome, dialogs, signal } = await callSubagentTool(JSON.stringify(reply));

    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]!.title).toBe(SUBAGENT_DIALOG);
    expect(JSON.parse(dialogs[0]!.placeholder)).toEqual({
      toolCallId: CALL_ID,
      description: "Count the tests",
      prompt: "Count the test files in src.",
    });
    expect(dialogs[0]!.options).toEqual({ signal });
    expect(outcome).toEqual({
      result: { content: [{ type: "text", text: "There are 12." }], details: {} },
    });
  });

  it("fails the call on runner error or cancelled/empty dialog reply", async () => {
    const reply: SubagentReply = { error: "The subagent's pi process exited." };
    const errored = await callSubagentTool(JSON.stringify(reply));
    expect("error" in errored.outcome && errored.outcome.error).toBeInstanceOf(Error);
    expect("error" in errored.outcome && (errored.outcome.error as Error).message).toBe(
      "The subagent's pi process exited.",
    );

    const cancelled = await callSubagentTool(undefined);
    expect("error" in cancelled.outcome && cancelled.outcome.error).toBeInstanceOf(Error);
  });
});
