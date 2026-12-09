import { describe, expect, it } from "vitest";
import { Result } from "effect";
import { parseWorkflowSource, type Issue } from "@hercule/contract";
import {
  decideIssueState,
  formatProblemCount,
  parseWorkflowSourceWithRanges,
} from "@hercule/client-core";
import { locateIssues } from "./workflow-source";
import { findUniqueOffset } from "./workflow-source.testing";

const SOURCE = [
  "# Review labelled pull requests.",
  "name: Review",
  "triggers:",
  "  - id: labelled",
  "    kind: start",
  "    on:",
  "      kind: github.pr.labeled",
  "      connectionId: any",
  "      filter: event.payload.number > 3",
  "steps:",
  "  - id: open_task",
  "    kind: action",
  "    action: task.create",
  "    params:",
  "      title: Review the pull request",
  "  - id: review",
  "    kind: action",
  "    action: task.creat",
  "edges:",
  "  - from: open_task",
  "    to: review",
  "",
].join("\n");

const SHAPE_ERROR_SOURCE = [
  "name: Review",
  "steps:",
  "  - id: open_task",
  "    kind: acton",
  "    action: task.create",
  "",
].join("\n");

const SYNTAX_ERROR_SOURCE = [
  "name: Review",
  "steps:",
  "  - id: open_task",
  "    kind: action: agent",
  "",
].join("\n");

const findUniqueEnd = (source: string, fragment: string): number =>
  findUniqueOffset(source, fragment) + fragment.length;

const listParseIssues = (source: string): ReadonlyArray<Issue> => {
  const parsed = parseWorkflowSource(source);
  if (Result.isSuccess(parsed)) throw new Error("The source parsed, but the test needs errors.");
  return parsed.failure;
};

describe("workflow-source parsing and issue ranges", () => {
  it("parses valid YAML, locates schema/syntax/duplicate/unknown/invalid-output errors with ranges", () => {
    const valid = parseWorkflowSourceWithRanges(SOURCE);
    expect(valid.definition).toEqual(Result.getOrThrow(parseWorkflowSource(SOURCE)));
    expect(valid.issues).toEqual([]);

    const shapeParsed = parseWorkflowSourceWithRanges(SHAPE_ERROR_SOURCE);
    const shapeFrom = findUniqueOffset(SHAPE_ERROR_SOURCE, "kind: acton");
    expect(shapeParsed.definition).toBeUndefined();
    const [refused] = listParseIssues(SHAPE_ERROR_SOURCE);
    expect(refused?.path).toEqual(["steps", "0", "kind"]);
    expect(shapeParsed.issues).toEqual([
      {
        severity: "error",
        path: ["steps", "0", "kind"],
        message: refused?.message,
        from: shapeFrom,
        to: shapeFrom + "kind: acton".length,
      },
    ]);

    const syntaxParsed = parseWorkflowSourceWithRanges(SYNTAX_ERROR_SOURCE);
    expect(syntaxParsed.definition).toBeUndefined();
    expect(syntaxParsed.issues.map(({ path, message }) => ({ path, message }))).toEqual(
      listParseIssues(SYNTAX_ERROR_SOURCE),
    );
    const [located] = syntaxParsed.issues;
    expect(located?.severity).toBe("error");
    const lineStart = findUniqueOffset(SYNTAX_ERROR_SOURCE, "    kind: action: agent");
    const lineEnd = findUniqueEnd(SYNTAX_ERROR_SOURCE, "    kind: action: agent");
    expect(located?.from).toBeGreaterThanOrEqual(lineStart);
    expect(located?.from).toBeLessThanOrEqual(lineEnd);
    expect(located?.to).toBeGreaterThanOrEqual(located?.from ?? Infinity);
    expect(located?.to).toBeLessThanOrEqual(SYNTAX_ERROR_SOURCE.length);

    for (const example of [
      {
        about: "an unknown field",
        lines: [
          "name: Review",
          "steps:",
          "  - id: open_task",
          "    kind: action",
          "    actoin: task.create",
          "    action: task.create",
          "",
        ],
        key: "actoin",
        path: ["steps", "0", "actoin"],
      },
      {
        about: "a duplicate key",
        lines: ["name: Review", "steps: []", "name: Another review", ""],
        key: "name: Another",
        path: ["name"],
      },
      {
        about: "an output name that expressions cannot reference",
        lines: [
          "name: Review",
          "triggers:",
          "  - id: merged",
          "    kind: signal",
          "    on:",
          "      kind: github.pr.merged",
          "      connectionId: any",
          "    correlation:",
          "      event: event.payload.number",
          "      run: inputs.number",
          "    outputs:",
          "      pr-url: event.payload.url",
          "steps: []",
          "",
        ],
        key: "pr-url",
        path: ["triggers", "0", "outputs", "pr-url"],
      },
    ]) {
      const source = example.lines.join("\n");
      const from = findUniqueOffset(source, example.key);
      expect(parseWorkflowSourceWithRanges(source).issues, example.about).toEqual([
        {
          severity: "error",
          path: example.path,
          message: listParseIssues(source)[0]?.message,
          from,
          to: source.indexOf("\n", from),
        },
      ]);
    }
  });

  it("locates controller issue paths across scalars, sequence items, collections, missing/empty keys, and fallbacks", () => {
    const message = "The controller's error message.";
    const parsed = parseWorkflowSourceWithRanges(SOURCE);

    const actionFrom = findUniqueOffset(SOURCE, "action: task.creat\n");
    expect(locateIssues(parsed, [{ path: ["steps", "1", "action"], message }], "error")).toEqual([
      {
        severity: "error",
        path: ["steps", "1", "action"],
        message,
        from: actionFrom,
        to: actionFrom + "action: task.creat".length,
      },
    ]);

    const stepFrom = findUniqueOffset(SOURCE, "id: review");
    expect(locateIssues(parsed, [{ path: ["steps", "1"], message }], "error")).toEqual([
      {
        severity: "error",
        path: ["steps", "1"],
        message,
        from: stepFrom,
        to: findUniqueEnd(SOURCE, "id: review"),
      },
    ]);

    const edgeFrom = findUniqueOffset(SOURCE, "from: open_task");
    expect(locateIssues(parsed, [{ path: ["edges", "0"], message }], "error")).toEqual([
      {
        severity: "error",
        path: ["edges", "0"],
        message,
        from: edgeFrom,
        to: findUniqueEnd(SOURCE, "from: open_task"),
      },
    ]);

    for (const example of [
      { about: "steps", path: ["steps"], fragment: "steps:" },
      { about: "edges", path: ["edges"], fragment: "edges:" },
      { about: "params", path: ["steps", "0", "params"], fragment: "params:" },
    ]) {
      const from = findUniqueOffset(SOURCE, example.fragment);
      expect(
        locateIssues(parsed, [{ path: example.path, message }], "error"),
        example.about,
      ).toEqual([
        {
          severity: "error",
          path: example.path,
          message,
          from,
          to: from + example.fragment.length,
        },
      ]);
    }

    const filterFrom = findUniqueOffset(SOURCE, "filter: event.payload.number > 3");
    expect(
      locateIssues(parsed, [{ path: ["triggers", "0", "on", "filter"], message }], "warning"),
    ).toEqual([
      {
        severity: "warning",
        path: ["triggers", "0", "on", "filter"],
        message,
        from: filterFrom,
        to: filterFrom + "filter: event.payload.number > 3".length,
      },
    ]);

    const titleFrom = findUniqueOffset(SOURCE, "title: Review the pull request");
    expect(
      locateIssues(parsed, [{ path: ["steps", "0", "params", "title"], message }], "error"),
    ).toEqual([
      {
        severity: "error",
        path: ["steps", "0", "params", "title"],
        message,
        from: titleFrom,
        to: titleFrom + "title: Review the pull request".length,
      },
    ]);

    expect(locateIssues(parsed, [{ path: ["steps", "1", "params"], message }], "error")).toEqual([
      {
        severity: "error",
        path: ["steps", "1", "params"],
        message,
        from: stepFrom,
        to: stepFrom + "id: review".length,
      },
    ]);

    const emptyValSource = SOURCE.replace("action: task.creat\n", "action:\n");
    const emptyFrom = findUniqueOffset(emptyValSource, "action:\nedges");
    expect(
      locateIssues(
        parseWorkflowSourceWithRanges(emptyValSource),
        [{ path: ["steps", "1", "action"], message }],
        "error",
      ),
    ).toEqual([
      {
        severity: "error",
        path: ["steps", "1", "action"],
        message,
        from: emptyFrom,
        to: emptyFrom + "action:".length,
      },
    ]);

    expect(locateIssues(parsed, [{ path: [], message }], "error")).toEqual([
      { severity: "error", path: [], message, from: 0, to: expect.any(Number) as unknown },
    ]);
    expect(locateIssues(parsed, [{ path: ["steps", "3", "action"], message }], "error")).toEqual([
      {
        severity: "error",
        path: ["steps", "3", "action"],
        message,
        from: 0,
        to: expect.any(Number) as unknown,
      },
    ]);
  });

  it("decides issue state from local vs controller validation and formats problem counts", () => {
    const error: Issue = {
      path: ["steps", "1", "action"],
      message: "task.creat is not an action.",
    };
    const warning: Issue = {
      path: ["triggers", "0", "on", "filter"],
      message: "This filter admits every event.",
    };

    const shapeParsed = parseWorkflowSourceWithRanges(SHAPE_ERROR_SOURCE);
    expect(
      decideIssueState(shapeParsed, {
        source: SHAPE_ERROR_SOURCE,
        issues: { errors: [error], warnings: [warning] },
      }),
    ).toEqual({ status: "validated", issues: shapeParsed.issues });

    const parsed = parseWorkflowSourceWithRanges(SOURCE);
    expect(
      decideIssueState(parsed, {
        source: SOURCE,
        issues: { errors: [error], warnings: [warning] },
      }),
    ).toEqual({
      status: "validated",
      issues: [
        ...locateIssues(parsed, [error], "error"),
        ...locateIssues(parsed, [warning], "warning"),
      ],
    });

    const earlierSource = SOURCE.replace("task.creat\n", "task.cre\n");
    expect(decideIssueState(parsed, undefined)).toEqual({ status: "validating" });
    expect(
      decideIssueState(parsed, {
        source: earlierSource,
        issues: { errors: [error], warnings: [] },
      }),
    ).toEqual({ status: "validating" });
    expect(decideIssueState(parsed, { source: earlierSource, reason: "Offline." })).toEqual({
      status: "validating",
    });

    expect(
      decideIssueState(parsed, {
        source: SOURCE,
        reason: "The controller cannot be reached.",
      }),
    ).toEqual({ status: "failed", reason: "The controller cannot be reached." });

    expect(formatProblemCount(1)).toBe("1 problem");
    expect(formatProblemCount(2)).toBe("2 problems");
    expect(formatProblemCount(12)).toBe("12 problems");
  });
});
