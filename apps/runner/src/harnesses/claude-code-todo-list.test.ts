import { describe, expect, it } from "vitest";
import { MAX_FACT_LENGTH, MAX_MESSAGE_LENGTH, MAX_TODO_STEPS } from "@hercule/protocol";
import {
  applyTodoResult,
  buildTodoList,
  hasPendingTodoCall,
  recordTodoCall,
  type TodoList,
} from "./claude-code-todo-list";

let nextToolUseId = 0;

/** The `tool_result` of a call that succeeded. */
const ok = { isError: false, content: "ok" };

/** Records a call and applies its result in one go, like a call that answers at once. */
const run = (
  list: TodoList,
  name: string,
  input: unknown,
  result: unknown,
  options: { failed?: boolean; errorContent?: unknown; turnId?: string } = {},
): ReturnType<typeof applyTodoResult> => {
  const toolUseId = `tool-${nextToolUseId++}`;
  recordTodoCall(list, toolUseId, name, input, options.turnId ?? "turn-1");
  return applyTodoResult(
    list,
    toolUseId,
    {
      isError: options.failed ?? false,
      content: "errorContent" in options ? options.errorContent : "ok",
    },
    result,
  );
};

const todo = (content: string, status: "pending" | "in_progress" | "completed" = "pending") => ({
  content,
  status,
  activeForm: `${content}...`,
});

const step = (text: string, status: "pending" | "in_progress" | "completed" = "pending") => ({
  text,
  status,
});

const todoWrite = (list: TodoList, todos: ReadonlyArray<ReturnType<typeof todo>>) =>
  run(list, "TodoWrite", { todos }, { oldTodos: [], newTodos: todos });

const taskList = (
  list: TodoList,
  tasks: ReadonlyArray<{ id: string; subject: string; status: string }>,
) => run(list, "TaskList", {}, { tasks: tasks.map((task) => ({ ...task, blockedBy: [] })) });

const taskCreate = (list: TodoList, id: string, subject: string) =>
  run(list, "TaskCreate", { subject, description: "details" }, { task: { id, subject } });

const taskUpdate = (list: TodoList, input: Record<string, unknown>, result?: unknown) =>
  run(
    list,
    "TaskUpdate",
    input,
    result ?? { success: true, taskId: input.taskId, updatedFields: Object.keys(input) },
  );

describe("TodoWrite", () => {
  it("replaces, repeats, clears, resolves result-over-input precedence, and truncates long step text", () => {
    const list = buildTodoList(false);

    expect(todoWrite(list, [todo("a"), todo("b")]), "initial list").toEqual({
      kind: "changed",
      turnId: "turn-1",
      steps: [step("a"), step("b")],
    });
    expect(todoWrite(list, [todo("a", "in_progress"), todo("b")]), "progress update").toMatchObject(
      {
        kind: "changed",
        steps: [step("a", "in_progress"), step("b")],
      },
    );
    expect(
      todoWrite(list, [todo("a", "completed"), todo("b", "in_progress")]),
      "second update",
    ).toMatchObject({
      kind: "changed",
      steps: [step("a", "completed"), step("b", "in_progress")],
    });

    // Returns an identical list again, because what a client shows is the caller's to compare.
    expect(
      todoWrite(list, [todo("a", "completed"), todo("b", "in_progress")]),
      "identical repeat",
    ).toEqual({
      kind: "changed",
      turnId: "turn-1",
      steps: [step("a", "completed"), step("b", "in_progress")],
    });

    // Clears the list with an empty one.
    expect(todoWrite(list, []), "empty clears").toEqual({
      kind: "changed",
      turnId: "turn-1",
      steps: [],
    });

    // Prefers the list in the result over the one in the input.
    expect(
      run(
        list,
        "TodoWrite",
        { todos: [todo("from input")] },
        { oldTodos: [], newTodos: [todo("from result")] },
      ),
      "prefers result over input",
    ).toMatchObject({ kind: "changed", steps: [step("from result")] });

    // Falls back to the input when the result is unusable.
    expect(
      run(list, "TodoWrite", { todos: [todo("from input")] }, "not an object"),
      "falls back to input",
    ).toMatchObject({ kind: "changed", steps: [step("from input")] });

    // Cuts step text to the length a step holds.
    const truncated = todoWrite(list, [todo("x".repeat(MAX_FACT_LENGTH + 50))]);
    expect(truncated, "truncated outcome").toMatchObject({ kind: "changed" });
    const text = truncated.kind === "changed" ? truncated.steps[0]?.text : undefined;
    expect(text).toHaveLength(MAX_FACT_LENGTH);
    expect(text?.endsWith("…")).toBe(true);
  });

  it("fails on missing lists, invalid steps, or oversized lists, and recovers on the next valid write", () => {
    const list = buildTodoList(false);

    expect(
      run(list, "TodoWrite", { todos: "nope" }, undefined),
      "neither result nor input holds a list",
    ).toMatchObject({
      kind: "failed",
      name: "TodoWrite",
      input: { todos: "nope" },
    });
    expect(todoWrite(list, [todo("")]).kind, "empty text").toBe("failed");
    expect(
      run(list, "TodoWrite", { todos: [{ content: "a", status: "stuck" }] }, null).kind,
      "unknown status",
    ).toBe("failed");

    todoWrite(list, [todo("a")]);
    const tooMany = Array.from({ length: MAX_TODO_STEPS + 1 }, (_, index) => todo(`step ${index}`));
    expect(todoWrite(list, tooMany), "oversized list").toMatchObject({
      kind: "failed",
      reason: `the list has ${MAX_TODO_STEPS + 1} steps, more than the ${MAX_TODO_STEPS} a row can show`,
    });
    // Back under the bound, the list is returned again.
    expect(todoWrite(list, [todo("a")]), "recovers after oversized").toMatchObject({
      kind: "changed",
      steps: [step("a")],
    });
  });
});

describe("a failed call", () => {
  it("preserves the list, extracts or falls back on reason text, and truncates long reasons", () => {
    const list = buildTodoList(false);
    taskCreate(list, "1", "a");
    const input = { subject: "b" };

    expect(
      run(list, "TaskCreate", input, { task: { id: "2", subject: "b" } }, { failed: true }),
      "failed TaskCreate returns name and input",
    ).toMatchObject({ kind: "failed", turnId: "turn-1", name: "TaskCreate", input });
    expect(taskCreate(list, "3", "c"), "list untouched after failure").toMatchObject({
      steps: [step("a"), step("c")],
    });

    expect(
      run(list, "TodoWrite", {}, null, { failed: true, errorContent: "bad input" }),
      "string error content",
    ).toMatchObject({ reason: "bad input" });
    expect(
      run(list, "TodoWrite", {}, null, {
        failed: true,
        errorContent: [
          { type: "text", text: "first" },
          { type: "image", source: {} },
          { type: "text", text: "second" },
        ],
      }),
      "text blocks error content",
    ).toMatchObject({ reason: "first\nsecond" });

    for (const errorContent of ["", [], undefined, { type: "text", text: "not a list" }]) {
      expect(
        run(list, "TaskList", {}, null, { failed: true, errorContent }),
        `empty error fallback (${JSON.stringify(errorContent)})`,
      ).toMatchObject({
        reason: "TaskList failed",
      });
    }

    const long = "x".repeat(MAX_MESSAGE_LENGTH + 100);
    const fromError = run(list, "TodoWrite", {}, null, { failed: true, errorContent: long });
    const fromUpdate = run(list, "TaskUpdate", { taskId: "1" }, { success: false, error: long });
    for (const [label, outcome] of [
      ["errorContent", fromError],
      ["TaskUpdate error", fromUpdate],
    ] as const) {
      const reason = outcome.kind === "failed" ? outcome.reason : "";
      expect(reason, label).toHaveLength(MAX_MESSAGE_LENGTH);
      expect(reason.endsWith("…"), label).toBe(true);
    }
  });
});

describe("TaskCreate and TaskList", () => {
  it("appends steps, falls back to input subject, replaces in given order, and fails on unreadable payloads", () => {
    const list = buildTodoList(false);
    taskCreate(list, "1", "first");
    expect(taskCreate(list, "2", "second"), "appends second task").toEqual({
      kind: "changed",
      turnId: "turn-1",
      steps: [step("first"), step("second")],
    });

    expect(
      run(buildTodoList(false), "TaskCreate", { subject: "from input" }, { task: { id: "1" } }),
      "subject from input",
    ).toMatchObject({ kind: "changed", steps: [step("from input")] });

    expect(
      run(list, "TaskCreate", { subject: "a" }, { task: {} }),
      "fails without task id",
    ).toMatchObject({ kind: "failed", name: "TaskCreate" });

    expect(
      taskList(list, [
        { id: "b", subject: "second id first", status: "in_progress" },
        { id: "a", subject: "first id second", status: "pending" },
      ]),
      "TaskList replaces in given order",
    ).toMatchObject({
      kind: "changed",
      steps: [step("second id first", "in_progress"), step("first id second")],
    });

    expect(
      run(list, "TaskList", {}, { tasks: [{ id: "1" }] }).kind,
      "TaskList fails on unreadable task",
    ).toBe("failed");
  });
});

describe("TaskUpdate", () => {
  const listWithTwoTasks = (): TodoList => {
    const list = buildTodoList(false);
    taskCreate(list, "1", "first");
    taskCreate(list, "2", "second");
    return list;
  };

  it("updates subject/status, deletes tasks, treats no-op/metadata/unknown updates as unchanged, and forgets ids after TodoWrite", () => {
    const list = listWithTwoTasks();

    expect(
      taskUpdate(list, { taskId: "2", subject: "renamed", status: "in_progress" }),
      "rename and status change",
    ).toEqual({
      kind: "changed",
      turnId: "turn-1",
      steps: [step("first"), step("renamed", "in_progress")],
    });

    expect(
      taskUpdate(list, { taskId: "1", owner: "me", addBlocks: ["2"] }),
      "metadata-only update",
    ).toEqual({ kind: "unchanged" });

    expect(
      taskUpdate(list, { taskId: "1", subject: "first", status: "pending" }),
      "repeat current subject and status",
    ).toEqual({ kind: "unchanged" });

    expect(
      taskUpdate(list, { taskId: "9", status: "completed", subject: "ghost" }),
      "unknown task id",
    ).toEqual({ kind: "unchanged" });

    expect(taskUpdate(list, { taskId: "1", status: "deleted" }), "delete task").toMatchObject({
      kind: "changed",
      steps: [step("renamed", "in_progress")],
    });

    expect(taskCreate(list, "3", "third"), "unknown update did not invent a task").toMatchObject({
      steps: [step("renamed", "in_progress"), step("third")],
    });

    todoWrite(list, [todo("first"), todo("second")]);
    expect(
      taskUpdate(list, { taskId: "2", status: "completed" }).kind,
      "ids forgotten after TodoWrite",
    ).toBe("unchanged");
  });

  it("fails when success is false or missing", () => {
    const list = listWithTwoTasks();
    const input = { taskId: "1", status: "completed" };

    expect(
      taskUpdate(list, input, {
        success: false,
        taskId: "1",
        updatedFields: [],
        error: "no such task",
      }),
      "success: false with error",
    ).toEqual({
      kind: "failed",
      turnId: "turn-1",
      name: "TaskUpdate",
      input,
      reason: "no such task",
    });

    expect(
      taskUpdate(list, { taskId: "1", status: "completed" }, { taskId: "1" }),
      "missing success field",
    ).toMatchObject({ kind: "failed", name: "TaskUpdate" });
  });
});

describe("a resumed session", () => {
  it("publishes nothing for incremental task calls until TaskList or TodoWrite establishes the list, while still failing unusable results", () => {
    const list = buildTodoList(true);

    expect(taskCreate(list, "3", "new"), "TaskCreate before list known").toEqual({
      kind: "unchanged",
    });
    expect(
      taskUpdate(list, { taskId: "1", status: "completed" }).kind,
      "TaskUpdate before list known",
    ).toBe("unchanged");
    expect(
      taskUpdate(list, { taskId: "1" }, { success: false }).kind,
      "unusable result still fails",
    ).toBe("failed");

    expect(
      taskList(list, [
        { id: "1", subject: "first", status: "completed" },
        { id: "2", subject: "second", status: "pending" },
        { id: "3", subject: "new", status: "pending" },
      ]),
      "TaskList establishes list",
    ).toMatchObject({
      kind: "changed",
      steps: [step("first", "completed"), step("second"), step("new")],
    });
    expect(
      taskUpdate(list, { taskId: "2", status: "in_progress" }),
      "TaskUpdate works after TaskList",
    ).toMatchObject({
      kind: "changed",
      steps: [step("first", "completed"), step("second", "in_progress"), step("new")],
    });

    const fromTodoWrite = buildTodoList(true);
    expect(
      todoWrite(fromTodoWrite, [todo("a")]),
      "TodoWrite establishes list on resumed session",
    ).toMatchObject({
      kind: "changed",
      steps: [step("a")],
    });
  });
});

describe("pending calls", () => {
  it("tracks turn ids, reports pending state, and settles each id at most once (including failures)", () => {
    const list = buildTodoList(false);

    expect(applyTodoResult(list, "unknown", ok, {}), "unrecorded id").toEqual({
      kind: "not_todo",
    });

    recordTodoCall(list, "a", "TodoWrite", { todos: [todo("a")] }, "turn-a");
    recordTodoCall(list, "b", "TodoWrite", { todos: [todo("b")] }, "turn-b");
    expect(hasPendingTodoCall(list, "turn-a"), "pending before result").toBe(true);
    expect(hasPendingTodoCall(list, "turn-c"), "unrecorded turn").toBe(false);

    expect(applyTodoResult(list, "b", ok, null), "out-of-order b").toMatchObject({
      kind: "changed",
      turnId: "turn-b",
    });
    expect(applyTodoResult(list, "a", ok, null), "out-of-order a").toMatchObject({
      kind: "changed",
      turnId: "turn-a",
    });
    expect(hasPendingTodoCall(list, "turn-a"), "cleared after result").toBe(false);
    expect(applyTodoResult(list, "a", ok, null), "second result for same id").toEqual({
      kind: "not_todo",
    });

    recordTodoCall(list, "failed-id", "TodoWrite", { todos: [] }, "turn-1");
    expect(
      applyTodoResult(list, "failed-id", { isError: true, content: "" }, null).kind,
      "failed call settles",
    ).toBe("failed");
    expect(
      applyTodoResult(list, "failed-id", ok, null),
      "second result after failure is not_todo",
    ).toEqual({
      kind: "not_todo",
    });
  });
});
