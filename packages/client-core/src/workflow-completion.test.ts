import { describe, expect, it } from "vitest";
import {
  listWorkflowCompletions,
  parseWorkflowSourceWithRanges,
  type CompletionList,
  type WorkflowCatalog,
} from "@hercule/client-core";

const AGENT_ID = "0199e0e7-1111-7000-8000-0000000000ab";

const CATALOG: WorkflowCatalog = {
  actions: [{ id: "task.create", displayName: "Create a task", description: "Creates a task." }],
  agents: [{ id: AGENT_ID, name: "Reviewer" }],
  eventKinds: [
    { kind: "task.created", description: "A task was created.", connectionRequired: false },
  ],
};

const completeAtEnd = (lines: ReadonlyArray<string>): CompletionList | undefined => {
  const source = lines.join("\n");
  return listWorkflowCompletions(parseWorkflowSourceWithRanges(source), source.length, CATALOG);
};

const CURSOR = "‸";

const completeAtMark = (
  lines: ReadonlyArray<string>,
  lineBreak = "\n",
): CompletionList | undefined => {
  const marked = lines.join(lineBreak);
  const source = marked.replace(CURSOR, "");
  return listWorkflowCompletions(
    parseWorkflowSourceWithRanges(source),
    marked.indexOf(CURSOR),
    CATALOG,
  );
};

const listLabels = (completions: CompletionList | undefined): ReadonlyArray<string> =>
  (completions?.options ?? []).map((option) => option.label);

const AGENT_STEP_KEYS_AFTER_AGENT = [
  "name",
  "prompt",
  "model",
  "options",
  "accessMode",
  "freshSession",
  "outputSchema",
  "condition",
  "join",
  "entry",
  "terminal",
];

describe("listWorkflowCompletions", () => {
  it("offers fixed enum/boolean values, missing mapping keys, and catalog ids with disambiguation", () => {
    expect(
      listLabels(completeAtEnd(["name: Review", "triggers:", "  - id: nightly", "    kind: "])),
    ).toEqual(["start", "signal"]);
    expect(
      listLabels(
        completeAtEnd([
          "name: Review",
          "steps:",
          "  - id: open_task",
          "    kind: action",
          "    join: ",
        ]),
      ),
    ).toEqual(["any", "all"]);
    expect(
      listLabels(
        completeAtEnd([
          "name: Review",
          "steps:",
          "  - id: open_task",
          "    kind: action",
          "    entry: ",
        ]),
      ),
    ).toEqual(["true", "false"]);

    expect(listLabels(completeAtEnd(["name: Review", "steps: []", ""]))).toEqual([
      "description",
      "inputs",
      "triggers",
      "edges",
      "workspace",
    ]);
    expect(
      listLabels(completeAtEnd(["name: Review", "steps: []", "edges:", "  - from: a", "    "])),
    ).toEqual(["to", "condition", "maxTraversals"]);

    const partialLines = ["name: Review", "steps:", "  - id: review", "    kind: agent", "    pro"];
    const partial = completeAtEnd(partialLines);
    expect(partial?.from).toBe(partialLines.join("\n").length - "pro".length);
    expect(partial?.to).toBe(partialLines.join("\n").length);
    expect(listLabels(partial)).toContain("prompt");

    expect(
      completeAtEnd([
        "name: Review",
        "steps:",
        "  - id: open_task",
        "    kind: action",
        "    action: task",
      ])?.options,
    ).toEqual([{ label: "task.create", detail: "Create a task", text: "task.create" }]);
    expect(
      completeAtEnd(["name: Review", "steps:", "  - id: review", "    kind: agent", "    agent: "])
        ?.options,
    ).toEqual([{ label: "Reviewer", text: AGENT_ID }]);
    expect(
      listLabels(
        completeAtEnd([
          "name: Review",
          "triggers:",
          "  - id: nightly",
          "    kind: start",
          "    on:",
          "      kind: ",
        ]),
      ),
    ).toEqual(["task.created"]);

    const other = "0199e0e7-1111-7000-8000-0000000000cd";
    const agentSource = [
      "name: Review",
      "steps:",
      "  - id: review",
      "    kind: agent",
      "    agent: ",
    ].join("\n");
    expect(
      listWorkflowCompletions(parseWorkflowSourceWithRanges(agentSource), agentSource.length, {
        ...CATALOG,
        agents: [
          { id: AGENT_ID, name: "Reviewer" },
          { id: other, name: "Reviewer" },
          { id: "0199e0e7-1111-7000-8000-0000000000ef", name: "Fixer" },
        ],
      })?.options,
    ).toEqual([
      { label: "Reviewer", detail: "000000ab", text: AGENT_ID },
      { label: "Reviewer", detail: "000000cd", text: other },
      { label: "Fixer", text: "0199e0e7-1111-7000-8000-0000000000ef" },
    ]);
  });

  it("formats block/quoted key insertions and narrows union shapes for steps and triggers", () => {
    const newStepLabels = listLabels(completeAtEnd(["name: Review", "steps:", "  - "]));
    expect(newStepLabels).toEqual(
      expect.arrayContaining(["id", "kind", "action", "agent", "prompt", "instructions", "input"]),
    );
    expect(new Set(newStepLabels).size).toBe(newStepLabels.length);

    const textGenOptions =
      completeAtEnd([
        "name: Screen",
        "steps:",
        "  - id: screen",
        "    kind: text-generation",
        "    ",
      ])?.options ?? [];
    expect(textGenOptions.map((option) => option.label)).toEqual([
      "name",
      "instructions",
      "input",
      "outputSchema",
      "condition",
      "join",
      "entry",
      "terminal",
    ]);
    expect(textGenOptions.find((option) => option.label === "input")).toEqual({
      label: "input",
      text: "input: |\n      ",
    });

    const agentLines = ["name: Review", "steps:", "  - id: review", "    kind: agent", "    "];
    const agentCompletions = completeAtEnd(agentLines);
    expect(agentCompletions?.from).toBe(agentLines.join("\n").length);
    expect(agentCompletions?.to).toBe(agentLines.join("\n").length);
    expect(agentCompletions?.options.find((option) => option.label === "prompt")).toEqual({
      label: "prompt",
      text: "prompt: |\n      ",
    });
    expect(agentCompletions?.options.find((option) => option.label === "condition")).toEqual({
      label: "condition",
      text: 'condition: ""',
      cursor: 'condition: "'.length,
    });
    expect(agentCompletions?.options.find((option) => option.label === "name")).toEqual({
      label: "name",
      text: "name: ",
    });

    const listQuotedKeys = (lines: ReadonlyArray<string>) =>
      (completeAtEnd(lines)?.options ?? [])
        .filter((option) => option.text === `${option.label}: ""`)
        .map((option) => option.label);
    expect(
      listQuotedKeys([
        "name: Review",
        "steps: []",
        "triggers:",
        "  - id: nightly",
        "    kind: start",
        "    on:",
        "      ",
      ]),
    ).toEqual(["filter", "schedule"]);
    expect(
      listQuotedKeys([
        "name: Review",
        "steps: []",
        "triggers:",
        "  - id: merged",
        "    kind: signal",
        "    correlation:",
        "      ",
      ]),
    ).toEqual(["event", "run"]);

    const completeOn = (written: ReadonlyArray<string>, kind = "start") =>
      listLabels(
        completeAtEnd([
          "name: Review",
          "steps: []",
          "triggers:",
          "  - id: nightly",
          `    kind: ${kind}`,
          "    on:",
          ...written.map((line) => `      ${line}`),
          "      ",
        ]),
      );
    expect(completeOn([])).toEqual(["kind", "connectionId", "filter", "schedule", "timezone"]);
    expect(completeOn(["kind: task.created"])).toEqual(["connectionId", "filter"]);
    expect(completeOn(['schedule: "0 9 * * 1-5"'])).toEqual(["timezone"]);
    expect(completeOn(['schedul: "0 9 * * 1-5"'])).toEqual([
      "kind",
      "connectionId",
      "filter",
      "schedule",
      "timezone",
    ]);
    expect(completeOn([], "signal")).toEqual(["kind", "connectionId", "filter"]);

    const narrowedStep = listLabels(
      completeAtEnd(["name: Review", "steps:", "  - id: review", "    prompt: Review it", "    "]),
    );
    expect(narrowedStep).toContain("agent");
    expect(narrowedStep).not.toContain("action");

    const narrowedTrigger = listLabels(
      completeAtEnd([
        "name: Review",
        "steps: []",
        "triggers:",
        "  - id: merged",
        "    correlation:",
        "      event: event.payload.id",
        "    ",
      ]),
    );
    expect(narrowedTrigger).toContain("on");
    expect(narrowedTrigger).not.toContain("inputs");
  });

  it("replaces value spans across cursor positions, comments, CRLF, mid-mapping edits, and ignores multiline blocks", () => {
    for (const { label, line, lineBreak } of [
      { label: "start", line: `    action: ${CURSOR}task.create`, lineBreak: "\n" },
      { label: "inside", line: `    action: task.${CURSOR}create`, lineBreak: "\n" },
      { label: "end", line: `    action: task.create${CURSOR}`, lineBreak: "\n" },
      {
        label: "before comment",
        line: `    action: ta${CURSOR}sk.create  # first`,
        lineBreak: "\n",
      },
      { label: "CRLF", line: `    action: task.cr${CURSOR}eate`, lineBreak: "\r\n" },
    ]) {
      const marked = [
        "name: Review",
        "steps:",
        "  - id: open_task",
        "    kind: action",
        line,
        "  - id: review",
        "    kind: action",
        "    action: task.create",
      ].join(lineBreak);
      const source = marked.replace(CURSOR, "");
      const completions = listWorkflowCompletions(
        parseWorkflowSourceWithRanges(source),
        marked.indexOf(CURSOR),
        CATALOG,
      );
      expect(listLabels(completions), label).toEqual(["task.create"]);
      expect(source.slice(completions?.from, completions?.to), label).toBe("task.create");
    }

    for (const line of [`    action: ${CURSOR}`, `    action: ${CURSOR}# to do`]) {
      const completions = completeAtMark(["name: Review", "steps:", "  - id: open_task", line]);
      expect(listLabels(completions), line).toEqual(["task.create"]);
      expect(completions?.to, line).toBe(completions?.from);
    }

    for (const typed of ["", "p", "pr", "con"]) {
      const completions = completeAtMark([
        "name: Review",
        "steps:",
        "  - id: review",
        `    ${typed}${CURSOR}`,
        "    kind: agent",
        `    agent: ${AGENT_ID}`,
        "  - id: open_task",
        "    kind: action",
        "    action: task.create",
        "",
      ]);
      expect(listLabels(completions), typed).toEqual(AGENT_STEP_KEYS_AFTER_AGENT);
    }

    expect(
      listLabels(
        completeAtMark([
          "name: Review",
          "steps:",
          "  - id: review",
          `    ${CURSOR}`,
          "    kind: agent",
          "    prompt: |",
          "      Review the pull request.",
          `    agent: ${AGENT_ID}`,
          "    join: all",
          "",
        ]),
      ),
    ).toEqual(AGENT_STEP_KEYS_AFTER_AGENT.filter((key) => key !== "prompt" && key !== "join"));

    expect(listLabels(completeAtMark(["name: Review", `st${CURSOR}`, "steps: []", ""]))).toEqual([
      "description",
      "inputs",
      "triggers",
      "edges",
      "workspace",
    ]);

    const crlfLines = [
      "name: Review",
      "steps:",
      "  - id: review",
      "    kind: agent",
      `    ${CURSOR}`,
    ];
    expect(completeAtMark(crlfLines, "\r\n")?.options).toEqual(completeAtMark(crlfLines)?.options);
    expect(listLabels(completeAtMark(crlfLines, "\r\n"))).toContain("agent");

    expect(
      completeAtEnd([
        "name: Review",
        "steps:",
        "  - id: review",
        "    kind: agent",
        "    prompt: |",
        "      Rev",
      ]),
    ).toBeUndefined();
  });
});
