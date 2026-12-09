/**
 * Tests the mapping from one Antigravity tool call to an item kind and detail,
 * and to the detail of its approval Request. The calls have the shapes `agy`
 * 1.5.15 sent in the recordings of `@hercule/acp`.
 */
import { readRecording } from "@hercule/acp/testing";
import { MAX_FACT_LENGTH, MAX_MESSAGE_LENGTH, MAX_PROPOSED_CHANGES } from "@hercule/protocol";
import { describe, expect, it } from "vitest";
import { buildApprovalDescription, buildToolItem, type ToolCallFields } from "./tool-items";

const HEADER = "Created At: 2026-11-25T12:36:11+01:00\nCompleted At: 2026-11-25T12:36:12+01:00\n";

const buildCommand = (rawOutput?: unknown) => ({
  toolCallId: "c1",
  name: "run_command",
  rawInput: { CommandLine: "ls", toolSummary: "List files" },
  ...(rawOutput === undefined ? {} : { rawOutput }),
});

describe("buildToolItem", () => {
  it("maps native, MCP, search, and file tools with path fallback, query truncation, and locations ignored", () => {
    const longSearch = buildToolItem({
      toolCallId: "c1",
      name: "search_web",
      rawInput: { query: "q".repeat(MAX_FACT_LENGTH * 2), domain: "example.com" },
    });
    const query = (longSearch.detail as { query: string }).query;
    expect(query).toHaveLength(MAX_FACT_LENGTH);
    expect(query.endsWith("… site:example.com")).toBe(true);

    const cases = [
      [
        { name: "write_file", rawInput: { Path: "/w/a.txt", Content: "x" } },
        "file_change",
        { path: "/w/a.txt" },
      ],
      [{ name: "read_file", rawInput: { Path: "/w/a.txt" } }, "file_read", { path: "/w/a.txt" }],
      [{ name: "search_web", rawInput: { query: "bun" } }, "web_search", { query: "bun" }],
      [
        { name: "invoke_subagent", rawInput: { Role: "Notes File Reader", Prompt: "secret" } },
        "subagent",
        { description: "Notes File Reader", subagentIds: [] },
      ],
      [
        { name: "ask_question", rawInput: {} },
        "tool_call",
        { name: "ask_question", kind: "native" },
      ],
      [{ name: "constructor", rawInput: {} }, "tool_call", { name: "constructor", kind: "native" }],
    ] as const;
    for (const [call, kind, detail] of cases) {
      expect(buildToolItem({ toolCallId: "c", ...call }), call.name).toEqual({ kind, detail });
    }

    expect(
      buildToolItem({
        toolCallId: "c",
        name: "mcp_tools_sentry__search__issues",
        kind: "other",
        rawInput: { command: "rm -rf /", Path: "/etc/passwd" },
      }),
    ).toEqual({
      kind: "tool_call",
      detail: { server: "sentry", name: "search__issues", kind: "mcp" },
    });
    expect(buildToolItem({ toolCallId: "c", name: "mcp_tools_sentry__" }).detail).toEqual({
      name: "mcp_tools_sentry__",
      kind: "native",
    });

    expect(
      buildToolItem({
        toolCallId: "c",
        name: "edit_file",
        rawInput: { Path: "/tmp/w/a.txt" },
        ...({ locations: [{ path: "/private/tmp/w/a.txt" }] } as object),
      }).detail,
    ).toEqual({ path: "/tmp/w/a.txt" });

    expect(buildToolItem({ toolCallId: "c", name: "write_file", rawInput: {} }).detail).toEqual({
      name: "write_file",
    });
    expect(
      buildToolItem({
        toolCallId: "c",
        name: "write_file",
        rawInput: { Path: "/" + "a".repeat(MAX_FACT_LENGTH) },
      }).detail,
    ).toEqual({ name: "write_file" });
  });

  it("normalizes command_execution output: strips headers/CRLF, keeps truncation notice, omits empty/error output, and caps lengths", () => {
    expect(buildToolItem(buildCommand())).toEqual({
      kind: "command_execution",
      detail: { command: "ls", description: "List files" },
    });

    const withHeader = `${HEADER}Command exited with code 2.\n\nCommand output:\na\r\nb\r\n`;
    expect(buildToolItem(buildCommand({ output: withHeader, exit_code: 2 })).detail).toEqual({
      command: "ls",
      description: "List files",
      content: "a\nb\n",
      exitCode: 2,
    });

    const repeatedHeader = `${HEADER}${HEADER}Command exited with code 0.\n\nCommand output:\nSUBMARK\r\n`;
    expect(buildToolItem(buildCommand({ output: repeatedHeader })).detail).toMatchObject({
      content: "SUBMARK\n",
    });

    const noOutput = `${HEADER}Command exited with code 0.\n\nNo output from the command.`;
    expect(buildToolItem(buildCommand({ output: noOutput, exit_code: 0 })).detail).toEqual({
      command: "ls",
      description: "List files",
      exitCode: 0,
    });

    const notice =
      "The tool's output was truncated due to being too long.\n\nHere is a preview with the middle of the output truncated:\n";
    const truncated = `${notice}${HEADER}Command exited with code 0.\n\nCommand output:\nhead\n<truncated>\ntail`;
    expect(buildToolItem(buildCommand({ output: truncated, exit_code: 0 })).detail).toMatchObject({
      content: `${notice}head\n<truncated>\ntail`,
    });

    expect(buildToolItem(buildCommand({ output: "plain text" })).detail).toEqual({
      command: "ls",
      description: "List files",
      content: "plain text",
    });

    expect(buildToolItem(buildCommand("permission check failed")).detail).toEqual({
      command: "ls",
      description: "List files",
    });

    const long = "x".repeat(MAX_MESSAGE_LENGTH + 10);
    const capped = buildToolItem({
      toolCallId: "c",
      name: "run_command",
      rawInput: { CommandLine: long },
      rawOutput: { output: long },
    }).detail as { command: string; content: string };
    expect(capped.command).toHaveLength(MAX_MESSAGE_LENGTH);
    expect(capped.content).toHaveLength(MAX_MESSAGE_LENGTH);
  });
});

describe("buildApprovalDescription", () => {
  it("maps approval kinds, fallbacks, recorded diffs, and proposed-change count/length truncation", () => {
    expect(buildApprovalDescription(buildCommand())).toEqual({
      kind: "command_approval",
      detail: { command: "ls" },
    });
    expect(
      buildApprovalDescription({ toolCallId: "c", name: "edit_file", rawInput: { Path: "/w/a" } }),
    ).toEqual({ kind: "file_change_approval", detail: { paths: ["/w/a"] } });
    expect(
      buildApprovalDescription({ toolCallId: "c", name: "read_file", rawInput: { Path: "/w/a" } }),
    ).toEqual({ kind: "file_read_approval", detail: { paths: ["/w/a"] } });
    expect(buildApprovalDescription({ toolCallId: "c", name: "search_web" })).toEqual({
      kind: "tool_approval",
      detail: { toolName: "search_web" },
    });
    expect(buildApprovalDescription({ toolCallId: "c", name: "write_file" }).detail).toEqual({
      paths: [],
    });
    expect(buildApprovalDescription({ toolCallId: "c", title: "Ask" }).detail).toEqual({
      toolName: "Ask",
    });

    const requests = readRecording("edit-shell").flatMap(({ direction, message }) =>
      direction === "in" && message.method === "session/request_permission"
        ? [(message.params as { toolCall: ToolCallFields }).toolCall]
        : [],
    );
    const [edit, write] = requests.filter((call) => call.name !== "run_command");
    expect(buildApprovalDescription(edit!)).toEqual({
      kind: "file_change_approval",
      detail: {
        paths: ["/tmp/agy-spike/rec/w-edit-shell/notes.txt"],
        changes: [
          { path: "/tmp/agy-spike/rec/w-edit-shell/notes.txt", oldText: "beta", newText: "BETA" },
        ],
      },
    });
    expect(buildApprovalDescription(write!).detail).toEqual({
      paths: ["/tmp/agy-spike/rec/w-edit-shell/hello.txt"],
      changes: [{ path: "/tmp/agy-spike/rec/w-edit-shell/hello.txt", newText: "hi" }],
    });

    const long = "x".repeat(MAX_MESSAGE_LENGTH + 10);
    const bounded = buildApprovalDescription({
      toolCallId: "c",
      name: "edit_file",
      rawInput: { Path: "/w/a" },
      content: [
        { type: "content", content: { type: "text", text: "ignored" } },
        { type: "diff", newText: "no path" },
        ...Array.from({ length: MAX_PROPOSED_CHANGES + 2 }, () => ({
          type: "diff",
          path: "/w/a",
          oldText: null,
          newText: long,
        })),
      ],
    }).detail as { changes: ReadonlyArray<{ newText: string }>; changesTruncated?: true };
    expect(bounded.changes).toHaveLength(MAX_PROPOSED_CHANGES);
    expect(bounded.changes[0]).toEqual({
      path: "/w/a",
      newText: `${"x".repeat(MAX_MESSAGE_LENGTH - 1)}…`,
    });
    expect(bounded.changesTruncated).toBe(true);

    expect(
      buildApprovalDescription({
        toolCallId: "c",
        name: "edit_file",
        rawInput: { Path: "/w/a" },
        content: [
          { type: "diff", path: "/w/a", oldText: "x".repeat(MAX_MESSAGE_LENGTH + 1), newText: "y" },
        ],
      }).detail,
    ).toMatchObject({ changesTruncated: true });
  });
});
