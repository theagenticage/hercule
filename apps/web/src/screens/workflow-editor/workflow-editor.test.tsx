/**
 * Tests the workflow editor on its own: the text pane with its completion and
 * diagnostics, and the graph pane beside it.
 *
 * The tests use the editor as a user does: they focus the text, move the
 * cursor, ask for completions, pick one and type. The graph tests read only
 * the text in the graph region. The tests rely on these CodeMirror and
 * user-event details, because the editor shows its state only through them:
 * - CodeMirror shows each completion as an option, with its label in a
 *   `.cm-completionLabel` element. The option's accessible name also
 *   contains the detail.
 * - CodeMirror underlines a diagnostic with `.cm-lintRange-<severity>`
 *   elements, split at each line break and each highlighted token. A
 *   zero-width diagnostic gets a `.cm-lintPoint-<severity>` element instead.
 * - CodeMirror puts each line of the text in a `.cm-line` element.
 * - CodeMirror reads the key codes of Escape and Tab to decide whether Tab
 *   moves focus out of the editor, but user-event sends no key code. The
 *   keyboard tests add the key codes a browser sends.
 *
 * As in the workflow screen, the parent owns the source and the controller's
 * validation result. The diagnostics tests pass each new source and each
 * result in, as the screen does. When the controller validates, and which
 * result the screen passes on, is the screen's job, and the screen's tests
 * check it.
 */
import { createRef, useState, type ComponentProps, type Ref } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { findUniqueOffset } from "@hercule/client-core/workflow-source/testing";
import type { Issue } from "@hercule/contract";
import { WorkflowEditor, type WorkflowEditorHandle } from ".";

type EditorProps = ComponentProps<typeof WorkflowEditor>;
type Validation = EditorProps["validation"];
type ReportIssues = EditorProps["onIssuesChange"];
type ReportValidationState = EditorProps["onValidationStateChange"];

const REVIEWER_ID = "0199e0e7-1111-7000-8000-0000000000ab";
const FIXER_ID = "0199e0e7-1111-7000-8000-0000000000ac";

/** The actions, agents and event kinds from the controller, as the screen passes them in. */
const CATALOG: EditorProps["catalog"] = {
  actions: [
    { id: "task.create", displayName: "Create a task", description: "Creates a task." },
    { id: "task.update", displayName: "Update a task", description: "Changes a task." },
    { id: "task.query", displayName: "Find tasks", description: "Lists the tasks that match." },
    {
      id: "notes/note.append",
      displayName: "Append a note",
      description: "Appends one line of text to the notes of the run.",
    },
  ],
  agents: [
    { id: REVIEWER_ID, name: "Reviewer" },
    { id: FIXER_ID, name: "Fixer" },
  ],
  eventKinds: [
    { kind: "task.created", description: "A task was created.", connectionRequired: false },
    {
      kind: "github.pr.labeled",
      description: "A label was added to a pull request.",
      connectionRequired: true,
    },
  ],
};

/**
 * Builds a valid workflow whose step `review` uses the given action, which
 * lets a test show the source while the author types that action. Line N is
 * array item N - 1.
 */
const buildReviewWorkflowSource = (action: string): string =>
  [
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
    "  - id: review",
    "    kind: action",
    `    action: ${action}`,
    "edges:",
    "  - from: open_task",
    "    to: review",
    "",
  ].join("\n");

/** A loop that starts at `implement`, with one edge back into it that has a traversal limit. */
const LOOP_SOURCE = [
  "name: Implement a task",
  "triggers:",
  "  - id: assigned",
  "    kind: start",
  "    on:",
  "      kind: task.updated",
  "  - id: checks_failed",
  "    kind: signal",
  "    on:",
  "      kind: github.checks.failed",
  "      connectionId: any",
  "    correlation:",
  "      event: event.payload.prNumber",
  "      run: steps.open_pr.output.prNumber",
  "  - id: pr_merged",
  "    kind: signal",
  "    on:",
  "      kind: github.pr.merged",
  "      connectionId: any",
  "    correlation:",
  "      event: event.payload.prNumber",
  "      run: steps.open_pr.output.prNumber",
  "steps:",
  "  - id: implement",
  "    kind: agent",
  `    agent: ${FIXER_ID}`,
  "    prompt: Implement the task.",
  "    entry: true",
  "  - id: open_pr",
  "    kind: action",
  "    action: task.update",
  "  - id: review",
  "    kind: agent",
  `    agent: ${REVIEWER_ID}`,
  "    prompt: Review the pull request.",
  "  - id: task_done",
  "    kind: action",
  "    action: task.update",
  "    terminal: true",
  "edges:",
  "  - from: implement",
  "    to: open_pr",
  "  - from: open_pr",
  "    to: review",
  "  - from: review",
  "    to: implement",
  "    condition: steps.review.output.approved == false",
  "    maxTraversals: 3",
  "  - from: checks_failed",
  "    to: implement",
  "  - from: pr_merged",
  "    to: task_done",
  "",
].join("\n");

/** The id of every step and trigger in `LOOP_SOURCE`. */
const LOOP_NODE_IDS = [
  "assigned",
  "checks_failed",
  "pr_merged",
  "implement",
  "open_pr",
  "review",
  "task_done",
];

/** `LOOP_SOURCE` with invalid YAML on line 28: a mapping inside a compact mapping. */
const BROKEN_LOOP_SOURCE = LOOP_SOURCE.replace("    entry: true\n", "    entry: true: yes\n");

/** A workflow with two steps in a row, and a trigger that starts it. */
const LINEAR_SOURCE = [
  "name: Review labelled pull requests",
  "triggers:",
  "  - id: labelled",
  "    kind: start",
  "    on:",
  "      kind: github.pr.labeled",
  "      connectionId: any",
  "steps:",
  "  - id: open_task",
  "    kind: action",
  "    action: task.create",
  "  - id: review",
  "    kind: agent",
  `    agent: ${REVIEWER_ID}`,
  "    prompt: Review the pull request.",
  "edges:",
  "  - from: open_task",
  "    to: review",
  "",
].join("\n");

/** Builds a controller validation result for `source` with the given issues. */
const buildValidation = (
  source: string,
  issues: { readonly errors?: ReadonlyArray<Issue>; readonly warnings?: ReadonlyArray<Issue> },
): Validation => ({
  source,
  issues: { errors: issues.errors ?? [], warnings: issues.warnings ?? [] },
});

/**
 * Mounts the editor with a source and validation result that the test
 * controls. `update` passes in a new source, a new result, or both, as the
 * parent does after a keystroke or when a result arrives.
 */
const renderEditor = (options: {
  readonly source: string;
  readonly validation?: Validation;
  readonly onIssuesChange: ReportIssues;
  readonly onValidationStateChange?: ReportValidationState;
  readonly view: EditorProps["view"];
}) => {
  const shown = { source: options.source, validation: options.validation };
  const buildEditorElement = () => (
    <WorkflowEditor
      source={shown.source}
      onSourceChange={() => {}}
      view={options.view}
      catalog={CATALOG}
      validation={shown.validation}
      onIssuesChange={options.onIssuesChange}
      onValidationStateChange={options.onValidationStateChange ?? (() => {})}
      onNameChange={() => {}}
    />
  );
  const { rerender } = render(buildEditorElement());
  return {
    update: (change: { readonly source?: string; readonly validation?: Validation }) => {
      if (change.source !== undefined) shown.source = change.source;
      if ("validation" in change) shown.validation = change.validation;
      rerender(buildEditorElement());
    },
  };
};

/**
 * Returns the underlined text of one severity, in document order. CodeMirror
 * splits an underline into pieces, so the pieces are joined.
 */
const readUnderlinedText = (severity: "error" | "warning"): string =>
  Array.from(
    document.querySelectorAll(`.cm-lintRange-${severity}`),
    (piece) => piece.textContent,
  ).join("");

/** Returns true when a 1-based line has an error underline or a zero-width error marker. */
const hasErrorOnLine = (line: number): boolean => {
  const lineElement = document.querySelectorAll(".cm-line")[line - 1];
  return (lineElement?.querySelector(".cm-lintRange-error, .cm-lintPoint-error") ?? null) !== null;
};

/**
 * The editor inside a parent that holds the source in state, as the workflow
 * screen does. A button after the editor gives focus somewhere to go. There
 * is no validation result.
 */
function EditorHost(props: {
  readonly initialSource: string;
  readonly onSourceChange: (source: string) => void;
}) {
  const [source, setSource] = useState(props.initialSource);
  return (
    <>
      <WorkflowEditor
        source={source}
        onSourceChange={(next) => {
          setSource(next);
          props.onSourceChange(next);
        }}
        view="yaml"
        catalog={CATALOG}
        validation={undefined}
        onIssuesChange={() => {}}
        onValidationStateChange={() => {}}
        onNameChange={() => {}}
      />
      <button type="button">Save</button>
    </>
  );
}

/** Mounts the editor on a source, focuses it, and puts the cursor at the end of the text. */
const openEditorAtEnd = async (initialSource: string) => {
  const typed = { current: initialSource };
  const user = userEvent.setup();
  render(
    <EditorHost
      initialSource={initialSource}
      onSourceChange={(next) => {
        typed.current = next;
      }}
    />,
  );
  const textbox = screen.getByRole("textbox", { name: "Workflow source" });
  await user.click(textbox);
  await user.keyboard("{Control>}{End}{/Control}");
  return { user, textbox, readSource: () => typed.current };
};

/** Opens the completion list with Ctrl+Space and waits for its options. */
const requestCompletions = async (user: UserEvent): Promise<ReadonlyArray<HTMLElement>> => {
  await user.keyboard("{Control>} {/Control}");
  return screen.findAllByRole("option");
};

/** Returns a completion's label, without the detail beside it. */
const readCompletionLabel = (option: HTMLElement): string =>
  option.querySelector(".cm-completionLabel")?.textContent ?? "";

/** Returns the labels of a completion list, sorted alphabetically. */
const sortCompletionLabels = (options: ReadonlyArray<HTMLElement>): ReadonlyArray<string> =>
  options.map(readCompletionLabel).sort((a, b) => a.localeCompare(b));

/** Returns the completion with a label. Throws, listing the available labels, if it is missing. */
const findCompletion = (options: ReadonlyArray<HTMLElement>, label: string): HTMLElement => {
  const found = options.find((option) => readCompletionLabel(option) === label);
  if (found === undefined) {
    throw new Error(
      `No completion is labelled ${label}. The list offers ${sortCompletionLabels(options).join(", ")}.`,
    );
  }
  return found;
};

/**
 * The key codes a browser sends for Escape and Tab. CodeMirror reads them to
 * decide whether Tab moves focus out of the editor. user-event sends 0.
 */
const BROWSER_KEY_CODES: Readonly<Record<string, number>> = { Escape: 27, Tab: 9 };

/** Sets the browser's key code on a key event, before any listener in the page reads it. */
const addBrowserKeyCode = (event: KeyboardEvent): void => {
  const keyCode = BROWSER_KEY_CODES[event.key];
  if (keyCode !== undefined) Object.defineProperty(event, "keyCode", { value: keyCode });
};

describe("completion", () => {
  it("offers the three step kinds after kind: in a step", async () => {
    const { user } = await openEditorAtEnd(
      ["name: Review", "steps:", "  - id: review", "    kind: "].join("\n"),
    );

    expect(sortCompletionLabels(await requestCompletions(user))).toEqual([
      "action",
      "agent",
      "text-generation",
    ]);
  });

  it("offers the catalog's action ids after action:", async () => {
    const { user } = await openEditorAtEnd(
      ["name: Review", "steps:", "  - id: open_task", "    kind: action", "    action: "].join(
        "\n",
      ),
    );

    expect(sortCompletionLabels(await requestCompletions(user))).toEqual([
      "notes/note.append",
      "task.create",
      "task.query",
      "task.update",
    ]);
  });

  it("offers the agents by name after agent:, and inserts the picked agent's id", async () => {
    const source = [
      "name: Review",
      "steps:",
      "  - id: review",
      "    kind: agent",
      "    agent: ",
    ].join("\n");
    const { user, readSource } = await openEditorAtEnd(source);

    const options = await requestCompletions(user);
    expect(sortCompletionLabels(options)).toEqual(["Fixer", "Reviewer"]);

    await user.click(findCompletion(options, "Reviewer"));
    expect(readSource()).toBe(`${source}${REVIEWER_ID}`);
  });

  it("offers the catalog's event kinds after kind: in a trigger's on", async () => {
    const { user } = await openEditorAtEnd(
      [
        "name: Review",
        "triggers:",
        "  - id: labelled",
        "    kind: start",
        "    on:",
        "      kind: ",
      ].join("\n"),
    );

    expect(sortCompletionLabels(await requestCompletions(user))).toEqual([
      "github.pr.labeled",
      "task.created",
    ]);
  });
});

describe("the keyboard", () => {
  beforeEach(() => {
    window.addEventListener("keydown", addBrowserKeyCode, true);
  });

  afterEach(() => {
    window.removeEventListener("keydown", addBrowserKeyCode, true);
  });

  const TEXT = ["name: Review", "steps:", "  - id: review", "    kind: agent", ""].join("\n");

  it("indents the line with Tab, and keeps focus in the editor", async () => {
    const { user, textbox, readSource } = await openEditorAtEnd(TEXT);

    await user.keyboard("{Tab}");

    // Spaces, because YAML does not allow tabs for indentation.
    expect(readSource().startsWith(TEXT)).toBe(true);
    expect(readSource().slice(TEXT.length)).toMatch(/^ +$/);
    expect(document.activeElement).toBe(textbox);
  });

  it("moves focus out with Escape then Tab, and explains this in the editor's accessible description", async () => {
    const { user, textbox, readSource } = await openEditorAtEnd(TEXT);

    expect(
      screen.getByRole("textbox", {
        name: "Workflow source",
        description: /Esc(ape)?\W+then\W+Tab/i,
      }),
    ).toBe(textbox);

    await user.keyboard("{Escape}{Tab}");

    expect(textbox.contains(document.activeElement)).toBe(false);
    expect(readSource()).toBe(TEXT);
  });
});

/**
 * The editor inside a parent that holds the source in state and has a ref to
 * the editor's handle, as the workflow screen does.
 */
function HostWithHandle({
  parentSource,
  view,
  onSourceChange,
  validation,
  onIssuesChange,
  onNameChange,
  ref,
}: {
  /** The source the parent last set, replacing the author's text. */
  readonly parentSource: string;
  readonly view: EditorProps["view"];
  readonly onSourceChange: (source: string) => void;
  readonly validation: Validation;
  readonly onIssuesChange: ReportIssues;
  readonly onNameChange: EditorProps["onNameChange"];
  readonly ref: Ref<WorkflowEditorHandle>;
}) {
  const [source, setSource] = useState(parentSource);
  const [writtenSource, setWrittenSource] = useState(parentSource);
  if (parentSource !== writtenSource) {
    setWrittenSource(parentSource);
    setSource(parentSource);
  }
  return (
    <WorkflowEditor
      ref={ref}
      source={source}
      onSourceChange={(next) => {
        setSource(next);
        onSourceChange(next);
      }}
      view={view}
      catalog={CATALOG}
      validation={validation}
      onIssuesChange={onIssuesChange}
      onValidationStateChange={() => {}}
      onNameChange={onNameChange}
    />
  );
}

/**
 * Mounts the editor with a handle.
 * - `changeView` switches the view, as the screen's view control does.
 * - `replaceSource` replaces the author's text, as the screen does when it
 *   shows another workflow.
 *
 * The validation result never changes, as if the result for the next source
 * were still pending.
 */
const renderEditorWithHandle = (options: {
  readonly source: string;
  readonly view: EditorProps["view"];
  readonly validation?: Validation;
  readonly onIssuesChange?: ReportIssues;
  readonly onNameChange?: EditorProps["onNameChange"];
}) => {
  const handle = createRef<WorkflowEditorHandle>();
  const typed = { current: options.source };
  const shown = { view: options.view, parentSource: options.source };
  const buildHost = () => (
    <HostWithHandle
      parentSource={shown.parentSource}
      view={shown.view}
      ref={handle}
      onSourceChange={(next) => {
        typed.current = next;
      }}
      validation={options.validation}
      onIssuesChange={options.onIssuesChange ?? (() => {})}
      onNameChange={options.onNameChange ?? (() => {})}
    />
  );
  const { rerender } = render(buildHost());
  return {
    user: userEvent.setup(),
    readSource: () => typed.current,
    moveCursorToLine: (line: number) => {
      act(() => handle.current?.moveCursorToLine(line));
    },
    changeView: (view: EditorProps["view"]) => {
      shown.view = view;
      rerender(buildHost());
    },
    replaceSource: (source: string) => {
      shown.parentSource = source;
      typed.current = source;
      rerender(buildHost());
    },
  };
};

describe("typing", () => {
  it("keeps the last result's underlines, moving with the text, and reports them to the parent while the new result is pending", async () => {
    const source = buildReviewWorkflowSource("task.creat");
    const error: Issue = {
      path: ["steps", "1", "action"],
      message: "task.creat is not an action.",
    };
    const onIssuesChange = vi.fn<ReportIssues>();
    // The result is for the first source, and no result for a later source
    // arrives.
    const { user, readSource, moveCursorToLine } = renderEditorWithHandle({
      source,
      view: "yaml",
      validation: buildValidation(source, { errors: [error] }),
      onIssuesChange,
    });
    await waitFor(() => {
      expect(readUnderlinedText("error")).toBe("action: task.creat");
    });

    // The author adds a line above the underline, and then finishes the word.
    // An underline placed by path would jump to the new word. An underline
    // that moves with the text stays on the old text, one line lower.
    moveCursorToLine(1);
    await user.keyboard("# More.{Enter}");
    moveCursorToLine(18);
    await user.keyboard("{ArrowLeft}e");

    expect(readSource()).toBe(`# More.\n${buildReviewWorkflowSource("task.create")}`);
    expect(readUnderlinedText("error")).toBe("action: task.creat");
    const from = findUniqueOffset(readSource(), "action: task.create\nedges");
    expect(onIssuesChange.mock.lastCall?.[0]).toEqual([
      { severity: "error", ...error, from, to: from + "action: task.creat".length, line: 17 },
    ]);
  });
});

describe("diagnostics", () => {
  it("underlines each validation issue at its path, and reports the same issues to the parent, errors first", () => {
    const source = buildReviewWorkflowSource("task.creat");
    // The warning comes before the error in the source, so sorting by
    // position would put the warning first.
    const error: Issue = {
      path: ["steps", "1", "action"],
      message: "task.creat is not an action. Write one of task.create, task.update, task.query.",
    };
    const warning: Issue = {
      path: ["triggers", "0", "on", "filter"],
      message: "This filter admits every labelled pull request.",
    };
    const onIssuesChange = vi.fn<ReportIssues>();
    const { update } = renderEditor({
      source: buildReviewWorkflowSource("task.cre"),
      onIssuesChange,
      view: "yaml",
    });

    update({
      source,
      validation: buildValidation(source, { errors: [error], warnings: [warning] }),
    });

    expect(readUnderlinedText("error")).toBe("action: task.creat");
    expect(readUnderlinedText("warning")).toBe("filter: event.payload.number > 3");
    const actionFrom = findUniqueOffset(source, "action: task.creat\n");
    const filterFrom = findUniqueOffset(source, "filter: event.payload.number > 3");
    expect(onIssuesChange.mock.lastCall?.[0]).toEqual([
      {
        severity: "error",
        ...error,
        from: actionFrom,
        to: actionFrom + "action: task.creat".length,
        line: 16,
      },
      {
        severity: "warning",
        ...warning,
        from: filterFrom,
        to: filterFrom + "filter: event.payload.number > 3".length,
        line: 9,
      },
    ]);
  });

  it("underlines a YAML syntax error as soon as the source changes, without waiting for validation", () => {
    const source = buildReviewWorkflowSource("task.create");
    // Invalid YAML on line 16: a mapping inside a compact mapping.
    const broken = source.replace(
      "    action: task.create\nedges:",
      "    action: task: create\nedges:",
    );
    const onIssuesChange = vi.fn<ReportIssues>();
    // No validation result arrives, so every underline comes from the editor's own parse.
    const { update } = renderEditor({ source, onIssuesChange, view: "yaml" });

    update({ source: broken });

    expect(hasErrorOnLine(16)).toBe(true);
    expect(onIssuesChange.mock.lastCall?.[0]).toEqual([
      {
        severity: "error",
        path: [],
        message: expect.stringContaining("line 16") as unknown,
        from: expect.any(Number) as unknown,
        to: expect.any(Number) as unknown,
        line: 16,
      },
    ]);
  });

  it("underlines a schema error from its key through its value as soon as the source changes, without waiting for validation", () => {
    const source = buildReviewWorkflowSource("task.create");
    const broken = source.replace(
      "  - id: review\n    kind: action",
      "  - id: review\n    kind: acton",
    );
    const onIssuesChange = vi.fn<ReportIssues>();
    const { update } = renderEditor({ source, onIssuesChange, view: "yaml" });

    update({ source: broken });

    expect(readUnderlinedText("error")).toBe("kind: acton");
    const from = findUniqueOffset(broken, "kind: acton");
    expect(onIssuesChange.mock.lastCall?.[0]).toEqual([
      {
        severity: "error",
        path: ["steps", "1", "kind"],
        message: expect.any(String) as unknown,
        from,
        to: from + "kind: acton".length,
        line: 15,
      },
    ]);
  });

  it("reports the validation status: validating until the result for the source arrives, then validated", () => {
    const source = buildReviewWorkflowSource("task.cre");
    const onValidationStateChange = vi.fn<ReportValidationState>();
    const { update } = renderEditor({
      source,
      onIssuesChange: () => {},
      onValidationStateChange,
      view: "yaml",
    });
    expect(onValidationStateChange.mock.lastCall?.[0]).toEqual({ status: "validating" });

    update({ validation: buildValidation(source, {}) });
    expect(onValidationStateChange.mock.lastCall?.[0]).toEqual({ status: "validated" });

    // The result is for the previous source.
    update({ source: buildReviewWorkflowSource("task.creat") });
    expect(onValidationStateChange.mock.lastCall?.[0]).toEqual({ status: "validating" });

    // A source that does not parse has only parse errors, which are known at once.
    update({ source: buildReviewWorkflowSource("task: creat") });
    expect(onValidationStateChange.mock.lastCall?.[0]).toEqual({ status: "validated" });
  });

  it("reports a validation failure separately from the issues, until the source changes", () => {
    const source = buildReviewWorkflowSource("task.creat");
    const onIssuesChange = vi.fn<ReportIssues>();
    const onValidationStateChange = vi.fn<ReportValidationState>();
    const { update } = renderEditor({
      source: buildReviewWorkflowSource("task.cre"),
      onIssuesChange,
      onValidationStateChange,
      view: "yaml",
    });

    update({ source, validation: { source, reason: "The controller cannot be reached." } });

    expect(onValidationStateChange.mock.lastCall?.[0]).toEqual({
      status: "failed",
      reason: "The controller cannot be reached.",
    });
    // A failed validation request is not an error in the source, so there are no issues.
    expect(onIssuesChange.mock.lastCall?.[0]).toEqual([]);

    // The failure was for the previous source, and the result for the new
    // source is pending.
    update({ source: buildReviewWorkflowSource("task.create") });

    expect(onValidationStateChange.mock.lastCall?.[0]).toEqual({ status: "validating" });
  });
});

describe("the graph", () => {
  const renderGraph = (source: string) =>
    renderEditor({ source, onIssuesChange: () => {}, view: "split" });

  it("draws a node for each step and trigger, with each edge's condition and traversal limit", async () => {
    renderGraph(LOOP_SOURCE);
    const graph = screen.getByRole("region", { name: "Workflow graph" });

    // findByText fails on two matches, so this also checks that each id shows once.
    for (const id of LOOP_NODE_IDS) {
      expect(await within(graph).findByText(id)).toBeDefined();
    }
    expect(await within(graph).findByText("steps.review.output.approved == false")).toBeDefined();
    expect(await within(graph).findByText("max 3")).toBeDefined();
  });

  it("redraws when the source changes to another valid workflow", async () => {
    const { update } = renderGraph(LOOP_SOURCE);
    const graph = screen.getByRole("region", { name: "Workflow graph" });
    await within(graph).findByText("implement");

    update({ source: LINEAR_SOURCE });

    expect(await within(graph).findByText("open_task")).toBeDefined();
    expect(within(graph).getByText("labelled")).toBeDefined();
    expect(within(graph).getByText("review")).toBeDefined();
    for (const id of [
      "assigned",
      "checks_failed",
      "pr_merged",
      "implement",
      "open_pr",
      "task_done",
    ]) {
      expect(within(graph).queryByText(id)).toBeNull();
    }
    expect(within(graph).queryByText("max 3")).toBeNull();
  });

  it("keeps the last good graph, with a note, while the source does not parse", async () => {
    // The author breaks the source by typing. A source that the parent sets
    // is a different workflow, so the previous graph does not apply to it.
    const { user, readSource, moveCursorToLine, replaceSource } = renderEditorWithHandle({
      source: LOOP_SOURCE,
      view: "split",
    });
    const graph = screen.getByRole("region", { name: "Workflow graph" });
    await within(graph).findByText("implement");

    moveCursorToLine(29);
    await user.keyboard("{ArrowLeft}: yes");
    expect(readSource()).toBe(BROKEN_LOOP_SOURCE);

    expect(await within(graph).findByText(/last version that did/i)).toBeDefined();
    for (const id of LOOP_NODE_IDS) {
      expect(within(graph).getByText(id)).toBeDefined();
    }
    expect(within(graph).getByText("max 3")).toBeDefined();

    replaceSource(LINEAR_SOURCE);

    expect(await within(graph).findByText("open_task")).toBeDefined();
    expect(within(graph).queryByText(/last version that did/i)).toBeNull();
  });
});
