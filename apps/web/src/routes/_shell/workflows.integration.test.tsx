/**
 * Tests for the Workflows screens: the list, the editor page, the problems
 * panel below the editor, and the view control.
 *
 * The stub controller keeps the workflows that a test gives it, and updates
 * them on each write like the real controller. So a screen that refetches its
 * list after a write sees the result.
 *
 * The editor renders only the lines near the cursor, so the DOM does not
 * always hold the full text. Tests therefore read the text the way a user
 * copies it (select all, copy), and write it the way a user pastes it (select
 * all, paste). A paste adds no indentation, so the text that the page sends
 * must match the pasted text byte for byte.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { QueryClient } from "@tanstack/react-query";
import { formatAge } from "@hercule/client-core";
import type {
  DeclaredEventKind,
  ListedEvent,
  Issue,
  Trigger,
  Workflow,
  WorkflowAction,
  WorkflowIssues,
  WorkflowSummary,
} from "@hercule/contract";
import {
  buildErrorBody,
  expectInDocumentOrder,
  readPageText,
  renderApp,
  stubApi,
  type Answer,
  type Call,
  type Handler,
} from "../../app/testing";

type User = ReturnType<typeof userEvent.setup>;
type AppRouter = Awaited<ReturnType<typeof renderApp>>["router"];

const MINUTE_MS = 60_000;
const HOUR_MINUTES = 60;
const DAY_MINUTES = 24 * HOUR_MINUTES;
const WEEK_MINUTES = 7 * DAY_MINUTES;

/** Returns the ISO timestamp of `minutes` minutes ago. */
const buildTimestampMinutesAgo = (minutes: number): string =>
  new Date(Date.now() - minutes * MINUTE_MS).toISOString();

/** Returns the 1-based number of the line in `source` that equals `line`. Throws when none does. */
const findLineNumber = (source: string, line: string): number => {
  const index = source.split("\n").indexOf(line);
  if (index === -1) throw new Error(`no line of the source is ${JSON.stringify(line)}`);
  return index + 1;
};

/* ------------------------------------------------------------------------ */
/* The workflows the stub controller holds.                                  */
/* ------------------------------------------------------------------------ */

const TRIAGE_NAME = "Triage labelled PRs";
const TRIAGE_DESCRIPTION = "Files a task when a pull request is labelled.";

/**
 * A source that reformatting would change: comments, blank lines, trailing
 * spaces, a `|` block, and keys in a different order than the definition's.
 */
const TRIAGE_SOURCE = [
  "# Files a task for each pull request labelled needs-triage.",
  `name: ${TRIAGE_NAME}`,
  `description: ${TRIAGE_DESCRIPTION}`,
  "",
  "steps:   # one step for now",
  "  - kind: action",
  "    id: file_task",
  "    action: task.create",
  "    params:",
  "      title: Triage the pull request   ",
  "      description: |",
  "        Filed by a workflow.",
  "        Read the diff first.",
  "triggers:",
  "  - id: labeled",
  "    kind: start",
  "    on:",
  "      kind: github.pr.labeled",
  "      connectionId: any",
  "",
].join("\n");

/** The same workflow with an edit that the user has not saved yet. */
const EDITED_TRIAGE_SOURCE = TRIAGE_SOURCE.replace(
  "Read the diff first.",
  "Read the diff and the tests first.",
);

const NIGHTLY_NAME = "Nightly sweep";

/** A workflow with no description. */
const NIGHTLY_SOURCE = `name: ${NIGHTLY_NAME}
triggers:
  - id: nightly
    kind: start
    on:
      schedule: "0 2 * * *"
steps:
  - id: sweep
    kind: action
    action: task.create
    params:
      title: Sweep the stale tasks
      description: Filed every night.
`;

const WEEKLY_NAME = "Weekly digest";
const WEEKLY_DESCRIPTION = "Sums up the tasks of the week.";

const WEEKLY_SOURCE = `# Runs on Mondays.
name: ${WEEKLY_NAME}
description: ${WEEKLY_DESCRIPTION}
steps:
  - id: digest
    kind: action
    action: task.query
`;

/** The source that a user writes on the page for a new workflow. */
const CREATED_SOURCE = `# Files a task each morning.
name: Morning task
steps:
  - id: morning
    kind: action
    action: task.create
    params:
      title: Plan the day
      description: Filed every morning.
`;

/**
 * A source that parses, but has two problems that only the controller can
 * find: an event kind and an action that do not exist.
 */
const PROBLEM_SOURCE = `name: ${TRIAGE_NAME}
triggers:
  - id: labeled
    kind: start
    on:
      kind: github.pr.labelled
      connectionId: any
steps:
  - id: file_task
    kind: action
    action: task.create
    params:
      title: Triage the pull request
      description: Filed by a workflow.
  - id: comment
    kind: action
    action: task.creat
edges:
  - from: file_task
    to: comment
`;

const UNKNOWN_KIND_LINE_TEXT = "      kind: github.pr.labelled";
const UNKNOWN_ACTION_LINE_TEXT = "    action: task.creat";
const UNKNOWN_KIND_LINE = findLineNumber(PROBLEM_SOURCE, UNKNOWN_KIND_LINE_TEXT);
const UNKNOWN_ACTION_LINE = findLineNumber(PROBLEM_SOURCE, UNKNOWN_ACTION_LINE_TEXT);
const SECOND_STEP_LINE = findLineNumber(PROBLEM_SOURCE, "  - id: comment");

const UNKNOWN_KIND: Issue = {
  path: ["triggers", "0", "on", "kind"],
  message:
    '"github.pr.labelled" is not a known event kind. ' +
    "A trigger can listen for a platform event kind or an event kind of an active plugin. " +
    "The known event kinds are: task.created, github.pr.labeled.",
};

const UNKNOWN_ACTION: Issue = {
  path: ["steps", "1", "action"],
  message:
    '"task.creat" is not a known action. ' +
    "A step can use a built-in action or an action of an active plugin. " +
    "The known actions are: task.create, task.update, task.query.",
};

const NO_TERMINAL_STEP: Issue = {
  path: ["steps", "1"],
  message: "No step is terminal, so a run can end only by cancellation.",
};

const TRIAGE: Workflow = {
  id: "0199c0ff-1111-7000-8000-000000000001",
  enabled: false,
  source: TRIAGE_SOURCE,
  createdAt: buildTimestampMinutesAgo(6 * WEEK_MINUTES),
  updatedAt: buildTimestampMinutesAgo(2 * DAY_MINUTES + 30),
};

const NIGHTLY: Workflow = {
  id: "0199c0ff-1111-7000-8000-000000000002",
  enabled: true,
  source: NIGHTLY_SOURCE,
  createdAt: buildTimestampMinutesAgo(4 * WEEK_MINUTES),
  updatedAt: buildTimestampMinutesAgo(3 * HOUR_MINUTES + 5),
};

const WEEKLY: Workflow = {
  id: "0199c0ff-1111-7000-8000-000000000003",
  enabled: false,
  source: WEEKLY_SOURCE,
  createdAt: buildTimestampMinutesAgo(8 * WEEK_MINUTES),
  updatedAt: buildTimestampMinutesAgo(5 * WEEK_MINUTES + 1),
};

/**
 * The order in which the stub controller lists the workflows. It matches
 * neither name order nor age order, so a screen that sorted the list itself
 * would show a different order.
 */
const LISTED_WORKFLOWS: readonly Workflow[] = [TRIAGE, NIGHTLY, WEEKLY];

/** The id that the stub controller gives to the workflow that a test creates. */
const CREATED_ID = "0199c0ff-1111-7000-8000-0000000000aa";

/** The actions that a step can use, as `workflowAction.query` returns them. */
const WORKFLOW_ACTIONS: readonly WorkflowAction[] = [
  {
    id: "task.create",
    displayName: "Create a task",
    description: "Files a task.",
    runsIn: "controller",
    inputSchema: {
      type: "object",
      properties: { title: { type: "string" }, description: { type: "string" } },
      required: ["title", "description"],
    },
  },
  {
    id: "task.update",
    displayName: "Update a task",
    description: "Changes a task.",
    runsIn: "controller",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    id: "task.query",
    displayName: "Find tasks",
    description: "Lists tasks.",
    runsIn: "controller",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
];

/** The event kinds that a trigger can use, as `eventKind.query` returns them. */
const EVENT_KINDS: readonly DeclaredEventKind[] = [
  { kind: "task.created", description: "A task was created.", connectionRequired: false },
  {
    kind: "github.pr.labeled",
    description: "The labels on a pull request changed.",
    connectionRequired: true,
  },
];

/* ------------------------------------------------------------------------ */
/* The stub controller.                                                      */
/* ------------------------------------------------------------------------ */

const NO_PROBLEMS: WorkflowIssues = { errors: [], warnings: [] };

/** Returns a validate function that finds `issues` in `source`, and nothing in any other source. */
const buildValidation =
  (source: string, issues: WorkflowIssues) =>
  (validated: string): WorkflowIssues =>
    validated === source ? issues : NO_PROBLEMS;

/** Returns the response to a save rejected with `issues`, in the API's error envelope. */
const buildRefusal = (issues: readonly Issue[]) => ({
  status: 400,
  body: {
    error: { code: "validation", message: "The workflow is not valid.", details: { issues } },
  },
});

const WORKFLOW_NOT_FOUND = {
  status: 404,
  body: buildErrorBody("not_found", "No workflow has that id."),
};

/** Returns the value of the top-level `key` in `source`, or `undefined` when the source does not set it. */
const readTopLevelValue = (source: string, key: string): string | undefined =>
  new RegExp(`^${key}: (.+)$`, "m").exec(source)?.[1];

/**
 * Converts a stored workflow to a `workflow.query` item. The real controller
 * reads the name and the description from the parsed definition. Every
 * source in this file writes both unindented at the start of a line, so the
 * stub can read them from the text.
 */
const buildSummary = (workflow: Workflow): WorkflowSummary => {
  const description = readTopLevelValue(workflow.source, "description");
  return {
    id: workflow.id,
    name: readTopLevelValue(workflow.source, "name") ?? "",
    ...(description === undefined ? {} : { description }),
    enabled: workflow.enabled,
    ...(workflow.invalidSince === undefined ? {} : { invalidSince: workflow.invalidSince }),
    updatedAt: workflow.updatedAt,
  };
};

/**
 * Builds a stub controller that has finished setup and holds `workflows`,
 * listed in the given order. Each write updates the workflows it holds.
 * - `validate` handles `workflow.validate`.
 * - `overrides` replaces the handler of a route, or adds a route.
 *
 * Returns the routes, and `changeElsewhere` and `deleteElsewhere`, which
 * change the stored workflows the way another client would.
 */
const buildController = ({
  workflows,
  validate,
  overrides,
}: {
  readonly workflows: readonly Workflow[];
  readonly validate: (source: string) => WorkflowIssues;
  readonly overrides: Readonly<Record<string, Handler>>;
}) => {
  const heldWorkflows = [...workflows];
  const findHeldWorkflow = (id: string): Workflow | undefined =>
    heldWorkflows.find((workflow) => workflow.id === id);
  const replaceHeldWorkflow = (changed: Workflow): void => {
    const workflow = findHeldWorkflow(changed.id);
    if (workflow === undefined) throw new Error(`the controller holds no workflow ${changed.id}`);
    heldWorkflows.splice(heldWorkflows.indexOf(workflow), 1, changed);
  };

  const buildWorkflowRoutes = (id: string): Record<string, Handler> => ({
    [`GET /api/v1/workflows/${id}`]: () => {
      const workflow = findHeldWorkflow(id);
      return workflow === undefined ? WORKFLOW_NOT_FOUND : { body: workflow };
    },
    [`PATCH /api/v1/workflows/${id}`]: (call) => {
      const workflow = findHeldWorkflow(id);
      if (workflow === undefined) return WORKFLOW_NOT_FOUND;
      const change = call.body as { readonly source?: string; readonly enabled?: boolean };
      const changed: Workflow = {
        ...workflow,
        source: change.source ?? workflow.source,
        enabled: change.enabled ?? workflow.enabled,
        // `updatedAt` tracks changes to the source only, so turning a
        // workflow on or off does not change it.
        updatedAt:
          change.source === undefined || change.source === workflow.source
            ? workflow.updatedAt
            : new Date().toISOString(),
      };
      replaceHeldWorkflow(changed);
      return { body: { workflow: changed, warnings: [] } };
    },
    [`DELETE /api/v1/workflows/${id}`]: () => {
      const workflow = findHeldWorkflow(id);
      if (workflow === undefined) return WORKFLOW_NOT_FOUND;
      heldWorkflows.splice(heldWorkflows.indexOf(workflow), 1);
      return { body: {} };
    },
  });

  const ids = [...workflows.map((workflow) => workflow.id), CREATED_ID];
  const routes: Readonly<Record<string, Handler>> = {
    "GET /api/v1/setup": { body: { complete: true } },
    "GET /api/v1/settings": {
      body: {
        controller: {},
        user: {
          "onboarding.completedSteps": ["timezone", "assistant"],
          timezone: "Europe/Amsterdam",
        },
      },
    },
    "GET /api/v1/workflows": () => ({ body: { items: heldWorkflows.map(buildSummary) } }),
    "POST /api/v1/workflows": (call) => {
      const { source } = call.body as { readonly source: string };
      const now = new Date().toISOString();
      const created: Workflow = {
        id: CREATED_ID,
        enabled: false,
        source,
        createdAt: now,
        updatedAt: now,
      };
      heldWorkflows.push(created);
      return { body: { workflow: created, warnings: [] } };
    },
    "POST /api/v1/workflows/validate": (call) => ({
      body: validate((call.body as { readonly source: string }).source),
    }),
    "GET /api/v1/workflow-actions": { body: WORKFLOW_ACTIONS },
    "GET /api/v1/event-kinds": { body: EVENT_KINDS },
    "GET /api/v1/agents": { body: { items: [] } },
    "GET /api/v1/triggers": { body: { items: [] } },
    ...Object.fromEntries(ids.flatMap((id) => Object.entries(buildWorkflowRoutes(id)))),
    ...overrides,
  };
  return {
    routes,
    changeElsewhere: (id: string, source: string): void => {
      const workflow = findHeldWorkflow(id);
      if (workflow === undefined) throw new Error(`the controller holds no workflow ${id}`);
      replaceHeldWorkflow({ ...workflow, source, updatedAt: new Date().toISOString() });
    },
    deleteElsewhere: (id: string): void => {
      const workflow = findHeldWorkflow(id);
      if (workflow === undefined) throw new Error(`the controller holds no workflow ${id}`);
      heldWorkflows.splice(heldWorkflows.indexOf(workflow), 1);
    },
  };
};

/** Renders the app at `path` against a stub controller that holds `workflows`. */
const openApp = async ({
  path,
  workflows = LISTED_WORKFLOWS,
  validate = () => NO_PROBLEMS,
  overrides = {},
}: {
  readonly path: string;
  readonly workflows?: readonly Workflow[];
  readonly validate?: (source: string) => WorkflowIssues;
  readonly overrides?: Readonly<Record<string, Handler>>;
}) => {
  const { routes, changeElsewhere, deleteElsewhere } = buildController({
    workflows,
    validate,
    overrides,
  });
  const api = stubApi(routes);
  const app = await renderApp({ path, api: api.fetch, token: "held" });
  return { ...app, api, changeElsewhere, deleteElsewhere };
};

/**
 * Returns the writes that the screen made, in order. The live connection
 * requests a ticket on every screen, and a validation stores nothing, so
 * neither counts as a write.
 */
const listWrites = (api: { readonly calls: readonly Call[] }): readonly Call[] =>
  api.calls.filter(
    (call) =>
      call.method !== "GET" &&
      !call.path.endsWith("/auth/ws-ticket") &&
      call.path !== "/api/v1/workflows/validate",
  );

/** Returns a write as its route and its body. */
const describeWrite = (call: Call): readonly [string, unknown] => [
  `${call.method} ${call.path}`,
  call.body,
];

/**
 * Waits until the app has no read or write in flight. A save is a React Query
 * mutation, so once no mutation is running, the page has the save's result.
 */
const waitForIdleRequests = (queryClient: QueryClient): Promise<void> =>
  waitFor(() => {
    expect(queryClient.isMutating()).toBe(0);
    expect(queryClient.isFetching()).toBe(0);
  });

/** Waits for the editor to appear and returns it. */
const findEditor = (): Promise<HTMLElement> =>
  screen.findByRole("textbox", { name: "Workflow source" });

/** Replaces all of the editor's text with `source`, by selecting all and pasting. */
const replaceEditorSource = async (user: User, source: string): Promise<void> => {
  await user.click(await findEditor());
  await user.keyboard("{Control>}a{/Control}");
  await user.paste(source);
};

/** Returns all of the editor's text, by selecting all and copying. */
const readEditorSource = async (user: User): Promise<string | undefined> => {
  await user.click(await findEditor());
  await user.keyboard("{Control>}a{/Control}");
  const copied = await user.copy();
  return copied?.getData("text/plain");
};

/**
 * Returns the text of the line that holds the cursor. The editor renders each
 * line as one child element of the text box, so the line with the cursor is
 * the child that contains the selection's anchor.
 */
const readCaretLine = (editor: HTMLElement): string | undefined => {
  const selection = document.getSelection();
  let node: Node | null = selection?.anchorNode ?? null;
  if (node === editor) node = editor.childNodes.item(selection?.anchorOffset ?? 0);
  while (node !== null && node.parentNode !== editor) node = node.parentNode;
  return node?.textContent ?? undefined;
};

const findProblemsPanel = (): Promise<HTMLElement> =>
  screen.findByRole("region", { name: "Problems" });

/** Waits for the problems panel entry at `line` with `message`, and returns it. */
const findProblem = (panel: HTMLElement, line: number, message: string): Promise<HTMLElement> =>
  within(panel).findByRole("button", {
    name: (name) => new RegExp(`\\bLine ${String(line)}\\b`).test(name) && name.includes(message),
  });

/** Returns a sidebar link, which is how a user moves to another screen. */
const getNavLink = (name: string): HTMLElement =>
  within(screen.getByRole("navigation", { name: "Hercule" })).getByRole("link", { name });

/**
 * Returns one option of the view control. The view control is a segmented
 * control, and its options have the radio role.
 */
const getViewOption = (name: "YAML" | "Graph" | "Split"): HTMLElement =>
  screen.getByRole("radio", { name });

/** Returns the `view` search param of the current URL, or `null` when there is none. */
const readViewParam = (router: AppRouter): string | null =>
  new URLSearchParams(router.state.location.searchStr).get("view");

/** Returns the workflow list, which is the only list on the screen. */
const getWorkflowList = (): HTMLElement => within(screen.getByRole("main")).getByRole("list");

/** Returns the list item whose link is named `name`. */
const getWorkflowRow = (name: string): HTMLElement => {
  const row = within(getWorkflowList())
    .getAllByRole("listitem")
    .find((item) => within(item).queryByRole("link", { name }) !== null);
  if (row === undefined) throw new Error(`no row of the list links to ${name}`);
  return row;
};

const getEnabledSwitch = (name: string): HTMLElement =>
  within(getWorkflowRow(name)).getByRole("switch", { name: "Enabled" });

/** Returns the header of a workflow's page, which holds its title. */
const getPageHeader = (): HTMLElement => {
  const header = screen.getByRole("heading", { level: 1 }).closest("header");
  if (header === null) throw new Error("the page's title is not in a header");
  return header;
};

/** Returns the status text beside Save in the page header, or `undefined` when there is none. */
const readHeaderStatus = (): string | undefined => {
  const header = getPageHeader();
  const statusLine = within(header).queryByRole("alert") ?? within(header).queryByRole("status");
  return statusLine?.textContent ?? undefined;
};

/**
 * Returns a handler that responds only after the test calls `release`, so the
 * test can inspect the page while the request is in flight.
 */
const holdAnswer = (answer: (call: Call) => Answer) => {
  let release = (): void => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const handler: Handler = async (call) => {
    await released;
    return answer(call);
  };
  return { handler, release };
};

/** Sends a live push saying that the workflow with `id` was updated or deleted elsewhere. */
const pushWorkflowChange = (
  live: Awaited<ReturnType<typeof openApp>>["live"],
  id: string,
  kind: "updated" | "deleted",
): void => {
  act(() => {
    live.push("workflow", { _tag: "invalidate", ids: [id], kind });
  });
};

/** Waits until the page subscribes to live changes of workflows. */
const waitForWorkflowSubscription = (live: Awaited<ReturnType<typeof openApp>>["live"]) =>
  waitFor(() => {
    expect(live.topics()).toContain("workflow");
  });

/** Returns the sources that the page sent for validation, in order. */
const listValidatedSources = (api: { readonly calls: readonly Call[] }): readonly string[] =>
  api.calls
    .filter((call) => call.path === "/api/v1/workflows/validate")
    .map((call) => (call.body as { readonly source: string }).source);

/**
 * Pastes `text` at the editor's cursor with a plain DOM event. user-event
 * waits on a timer after each action, and a fake clock never fires that
 * timer, so tests that use a fake clock paste without user-event.
 */
const pasteUnderFakeClock = (editor: HTMLElement, text: string): void => {
  fireEvent.paste(editor, { clipboardData: { getData: () => text } });
};

/** Advances the fake clock, and lets React and the promises it resolves catch up. */
const advanceClock = (milliseconds: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });

afterEach(() => {
  vi.restoreAllMocks();
});

/* ------------------------------------------------------------------------ */
/* The tests.                                                                */
/* ------------------------------------------------------------------------ */

describe("Workflows > the list", () => {
  it("lists each workflow in the controller's order, with its name, description, switch and age", async () => {
    await openApp({ path: "/workflows" });

    await screen.findByRole("link", { name: TRIAGE_NAME });
    const rows = within(getWorkflowList()).getAllByRole("listitem");
    expect(rows.map((row) => readPageText(within(row).getByRole("link")))).toEqual([
      TRIAGE_NAME,
      NIGHTLY_NAME,
      WEEKLY_NAME,
    ]);

    const expected = [
      { workflow: TRIAGE, name: TRIAGE_NAME, description: TRIAGE_DESCRIPTION },
      { workflow: NIGHTLY, name: NIGHTLY_NAME, description: undefined },
      { workflow: WEEKLY, name: WEEKLY_NAME, description: WEEKLY_DESCRIPTION },
    ];
    for (const { workflow, name, description } of expected) {
      const row = getWorkflowRow(name);
      expect(within(row).getByRole("link", { name }).getAttribute("href")).toBe(
        `/workflows/${workflow.id}`,
      );
      if (description !== undefined) expect(readPageText(row)).toContain(description);
      expect(getEnabledSwitch(name).getAttribute("aria-checked")).toBe(String(workflow.enabled));
      // The expected age uses the same function as the app. Its smallest unit
      // is a minute, so the two agree unless a minute boundary falls between
      // them.
      expect(readPageText(row)).toContain(formatAge(workflow.updatedAt, new Date()));
    }
  });

  it("marks a workflow that stopped validating as invalid, and says why in a tooltip", async () => {
    await openApp({
      path: "/workflows",
      workflows: LISTED_WORKFLOWS.map((workflow) =>
        workflow.id === NIGHTLY.id
          ? { ...workflow, invalidSince: "2026-10-01T08:00:00.000Z" }
          : workflow,
      ),
    });
    await screen.findByRole("link", { name: NIGHTLY_NAME });

    const mark = within(getWorkflowRow(NIGHTLY_NAME)).getByText("invalid");
    expect(mark.className).toContain("text-fail");
    expect(mark.getAttribute("title")).toBe(
      "A plugin, agent or Connection it uses changed, or this controller checks it more strictly. Its triggers start no runs until you fix and save it.",
    );
    expect(within(getWorkflowRow(TRIAGE_NAME)).queryByText("invalid")).toBeNull();
  });

  it("turns a workflow on and off with its switch, sending only `enabled`", async () => {
    const user = userEvent.setup();
    const { api } = await openApp({ path: "/workflows" });
    await screen.findByRole("link", { name: TRIAGE_NAME });

    await user.click(getEnabledSwitch(TRIAGE_NAME));
    await waitFor(() => {
      expect(getEnabledSwitch(TRIAGE_NAME).getAttribute("aria-checked")).toBe("true");
    });

    await user.click(getEnabledSwitch(NIGHTLY_NAME));
    await waitFor(() => {
      expect(getEnabledSwitch(NIGHTLY_NAME).getAttribute("aria-checked")).toBe("false");
    });

    expect(listWrites(api).map(describeWrite)).toEqual([
      [`PATCH /api/v1/workflows/${TRIAGE.id}`, { enabled: true }],
      [`PATCH /api/v1/workflows/${NIGHTLY.id}`, { enabled: false }],
    ]);
  });

  it("shows an empty state with New workflow when there are no workflows", async () => {
    await openApp({ path: "/workflows", workflows: [] });

    expect(await screen.findByRole("heading", { name: "No workflows yet." })).toBeDefined();
    const offers = await screen.findAllByRole("link", { name: "New workflow" });
    for (const offer of offers) expect(offer.getAttribute("href")).toBe("/workflows/new");
    expect(within(screen.getByRole("main")).queryAllByRole("listitem")).toEqual([]);
  });
});

describe("Workflows > a new workflow", () => {
  it("creates the workflow from the text as typed, then opens it", async () => {
    const user = userEvent.setup();
    const { api, router } = await openApp({ path: "/workflows/new" });

    await replaceEditorSource(user, CREATED_SOURCE);
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/workflows/${CREATED_ID}`);
    });
    expect(listWrites(api).map(describeWrite)).toEqual([
      ["POST /api/v1/workflows", { source: CREATED_SOURCE }],
    ]);
    // The new workflow's page replaces the draft's page only once the
    // navigation finishes.
    await waitFor(() => {
      expect(router.state.status).toBe("idle");
    });
    expect(await readEditorSource(user)).toBe(CREATED_SOURCE);
  });

  // The validation finds only a warning, but the save is still rejected. This
  // happens when something changes on the controller between the validation
  // and the save, for example when an Agent is deleted. The test waits for
  // the warning before it saves, so the validation result cannot arrive after
  // the rejection and replace its errors.
  it("keeps the text and lists the errors when the create is rejected", async () => {
    const user = userEvent.setup();
    const { router } = await openApp({
      path: "/workflows/new",
      validate: buildValidation(PROBLEM_SOURCE, { errors: [], warnings: [NO_TERMINAL_STEP] }),
      overrides: { "POST /api/v1/workflows": buildRefusal([UNKNOWN_ACTION]) },
    });

    await replaceEditorSource(user, PROBLEM_SOURCE);
    const panel = await findProblemsPanel();
    await findProblem(panel, SECOND_STEP_LINE, NO_TERMINAL_STEP.message);
    await user.click(screen.getByRole("button", { name: "Save" }));

    await findProblem(await findProblemsPanel(), UNKNOWN_ACTION_LINE, UNKNOWN_ACTION.message);
    expect(router.state.location.pathname).toBe("/workflows/new");
    expect(await readEditorSource(user)).toBe(PROBLEM_SOURCE);
  });
});

describe("Workflows > a stored workflow", () => {
  it("saves the text as typed with workflow.update, and sends only the source", async () => {
    const user = userEvent.setup();
    const { api, router } = await openApp({ path: `/workflows/${TRIAGE.id}` });

    await replaceEditorSource(user, EDITED_TRIAGE_SOURCE);
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(listWrites(api).map(describeWrite)).toEqual([
        [`PATCH /api/v1/workflows/${TRIAGE.id}`, { source: EDITED_TRIAGE_SOURCE }],
      ]);
    });
    expect(router.state.location.pathname).toBe(`/workflows/${TRIAGE.id}`);
  });

  // As in the create test, the validation finds only a warning and the test
  // waits for it, so only the rejection can add the error. A rejection
  // returns errors only, so the warning from the validation stays.
  it("keeps the text and lists the errors when the update is rejected, next to the validation's warnings", async () => {
    const user = userEvent.setup();
    const { api, router } = await openApp({
      path: `/workflows/${TRIAGE.id}`,
      validate: buildValidation(PROBLEM_SOURCE, { errors: [], warnings: [NO_TERMINAL_STEP] }),
      overrides: { [`PATCH /api/v1/workflows/${TRIAGE.id}`]: buildRefusal([UNKNOWN_ACTION]) },
    });

    await replaceEditorSource(user, PROBLEM_SOURCE);
    const panel = await findProblemsPanel();
    await findProblem(panel, SECOND_STEP_LINE, NO_TERMINAL_STEP.message);
    await user.click(screen.getByRole("button", { name: "Save" }));

    const refused = await findProblem(
      await findProblemsPanel(),
      UNKNOWN_ACTION_LINE,
      UNKNOWN_ACTION.message,
    );
    const warned = await findProblem(
      await findProblemsPanel(),
      SECOND_STEP_LINE,
      NO_TERMINAL_STEP.message,
    );
    expectInDocumentOrder([refused, warned]);
    expect(readPageText(await findProblemsPanel())).toContain("2 problems");
    expect(listWrites(api).map(describeWrite)).toEqual([
      [`PATCH /api/v1/workflows/${TRIAGE.id}`, { source: PROBLEM_SOURCE }],
    ]);
    expect(router.state.location.pathname).toBe(`/workflows/${TRIAGE.id}`);
    expect(await readEditorSource(user)).toBe(PROBLEM_SOURCE);
  });

  it("asks for confirmation on the page, not in a browser dialog, then deletes and returns to the list", async () => {
    const user = userEvent.setup();
    const browserDialog = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { api, router } = await openApp({ path: `/workflows/${TRIAGE.id}` });
    await findEditor();

    await user.click(screen.getByRole("button", { name: "Delete" }));

    expect(await screen.findByText(/Delete this workflow\?/)).toBeDefined();
    expect(listWrites(api)).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Confirm" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/workflows");
    });
    expect(listWrites(api).map((call) => `${call.method} ${call.path}`)).toEqual([
      `DELETE /api/v1/workflows/${TRIAGE.id}`,
    ]);
    // The list is refetched and no longer has the deleted workflow.
    expect(await screen.findByRole("link", { name: NIGHTLY_NAME })).toBeDefined();
    expect(screen.queryByRole("link", { name: TRIAGE_NAME })).toBeNull();
    expect(browserDialog).not.toHaveBeenCalled();
  });

  it("deletes nothing when the question is cancelled", async () => {
    const user = userEvent.setup();
    const { api, router } = await openApp({ path: `/workflows/${TRIAGE.id}` });
    await findEditor();

    await user.click(screen.getByRole("button", { name: "Delete" }));
    await screen.findByText(/Delete this workflow\?/);
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => {
      expect(screen.queryByText(/Delete this workflow\?/)).toBeNull();
    });
    expect(listWrites(api)).toEqual([]);
    expect(router.state.location.pathname).toBe(`/workflows/${TRIAGE.id}`);
  });
});

describe("Workflows > leaving with unsaved changes", () => {
  it("asks for confirmation on the page before leaving, and Stay keeps the page and the text", async () => {
    const user = userEvent.setup();
    const browserDialog = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { router } = await openApp({ path: `/workflows/${TRIAGE.id}` });

    await replaceEditorSource(user, EDITED_TRIAGE_SOURCE);
    await user.click(getNavLink("Runs"));

    expect(await screen.findByText(/Leave without saving\?/)).toBeDefined();
    expect(router.state.location.pathname).toBe(`/workflows/${TRIAGE.id}`);

    await user.click(screen.getByRole("button", { name: "Stay" }));

    await waitFor(() => {
      expect(screen.queryByText(/Leave without saving\?/)).toBeNull();
    });
    expect(router.state.location.pathname).toBe(`/workflows/${TRIAGE.id}`);
    expect(await readEditorSource(user)).toBe(EDITED_TRIAGE_SOURCE);
    expect(browserDialog).not.toHaveBeenCalled();
  });

  it("leaves when Leave is chosen", async () => {
    const user = userEvent.setup();
    const { router } = await openApp({ path: `/workflows/${TRIAGE.id}` });

    await replaceEditorSource(user, EDITED_TRIAGE_SOURCE);
    await user.click(getNavLink("Runs"));
    await screen.findByText(/Leave without saving\?/);
    await user.click(screen.getByRole("button", { name: "Leave" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/runs");
    });
  });
});

describe("Workflows > the problems panel", () => {
  /** Two errors and one warning. The warning is on a line above one of the errors. */
  const PROBLEM_SOURCE_ISSUES: WorkflowIssues = {
    errors: [UNKNOWN_KIND, UNKNOWN_ACTION],
    warnings: [NO_TERMINAL_STEP],
  };

  it("lists the errors, then the warnings, each with its line and message, under a count", async () => {
    const user = userEvent.setup();
    await openApp({
      path: `/workflows/${TRIAGE.id}`,
      validate: buildValidation(PROBLEM_SOURCE, PROBLEM_SOURCE_ISSUES),
    });

    await replaceEditorSource(user, PROBLEM_SOURCE);
    const panel = await findProblemsPanel();
    const unknownKind = await findProblem(panel, UNKNOWN_KIND_LINE, UNKNOWN_KIND.message);
    const unknownAction = await findProblem(panel, UNKNOWN_ACTION_LINE, UNKNOWN_ACTION.message);
    const noTerminalStep = await findProblem(panel, SECOND_STEP_LINE, NO_TERMINAL_STEP.message);

    // The warning's line is above the second error's line, so sorting by line
    // would put the warning between the two errors.
    expect(SECOND_STEP_LINE).toBeLessThan(UNKNOWN_ACTION_LINE);
    expectInDocumentOrder([unknownKind, unknownAction, noTerminalStep]);
    expect(readPageText(panel)).toContain("3 problems");
  });

  it("moves the cursor to the line of a clicked problem", async () => {
    const user = userEvent.setup();
    await openApp({
      path: `/workflows/${TRIAGE.id}`,
      validate: buildValidation(PROBLEM_SOURCE, PROBLEM_SOURCE_ISSUES),
    });

    await replaceEditorSource(user, PROBLEM_SOURCE);
    const panel = await findProblemsPanel();

    await user.click(await findProblem(panel, UNKNOWN_ACTION_LINE, UNKNOWN_ACTION.message));
    const editor = await findEditor();
    await waitFor(() => {
      expect(document.activeElement).toBe(editor);
    });
    expect(readCaretLine(editor)).toBe(UNKNOWN_ACTION_LINE_TEXT);

    await user.click(
      await findProblem(await findProblemsPanel(), UNKNOWN_KIND_LINE, UNKNOWN_KIND.message),
    );
    await waitFor(() => {
      expect(readCaretLine(editor)).toBe(UNKNOWN_KIND_LINE_TEXT);
    });
    expect(document.activeElement).toBe(editor);
  });
});

describe("Workflows > the view control", () => {
  it.each([
    { view: "yaml", option: "YAML", showsText: true, showsGraph: false },
    { view: "graph", option: "Graph", showsText: false, showsGraph: true },
    { view: "split", option: "Split", showsText: true, showsGraph: true },
  ] as const)(
    "opens view=$view with the matching panes and the problems panel",
    async ({ view, option, showsText, showsGraph }) => {
      await openApp({ path: `/workflows/${TRIAGE.id}?view=${view}` });

      // Wait for what the view shows first, so the page is fully rendered
      // before the test checks what the view hides.
      if (showsText) await findEditor();
      if (showsGraph) {
        await screen.findByRole("region", { name: "Workflow graph" });
      }
      if (!showsText) {
        expect(screen.queryByRole("textbox", { name: "Workflow source" })).toBeNull();
      }
      if (!showsGraph) {
        expect(screen.queryByRole("region", { name: "Workflow graph" })).toBeNull();
      }
      expect(screen.getByRole("region", { name: "Problems" })).toBeDefined();
      expect(getViewOption(option).getAttribute("aria-checked")).toBe("true");
    },
  );

  it("writes the chosen view to the URL, and a reload keeps it", async () => {
    const user = userEvent.setup();
    const { router, unmount } = await openApp({ path: `/workflows/${TRIAGE.id}` });
    await findEditor();

    await user.click(getViewOption("YAML"));
    await waitFor(() => {
      expect(readViewParam(router)).toBe("yaml");
    });
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "Workflow graph" })).toBeNull();
    });
    expect(screen.getByRole("textbox", { name: "Workflow source" })).toBeDefined();

    await user.click(getViewOption("Split"));
    await waitFor(() => {
      expect(readViewParam(router)).toBe("split");
    });
    expect(await screen.findByRole("region", { name: "Workflow graph" })).toBeDefined();
    expect(screen.getByRole("textbox", { name: "Workflow source" })).toBeDefined();

    await user.click(getViewOption("Graph"));
    await waitFor(() => {
      expect(readViewParam(router)).toBe("graph");
    });
    await waitFor(() => {
      expect(screen.queryByRole("textbox", { name: "Workflow source" })).toBeNull();
    });
    expect(screen.getByRole("region", { name: "Workflow graph" })).toBeDefined();

    // Simulates a reload by rendering the same URL again.
    const address = router.state.location.href;
    unmount();
    await openApp({ path: address });

    expect(await screen.findByRole("region", { name: "Workflow graph" })).toBeDefined();
    expect(screen.queryByRole("textbox", { name: "Workflow source" })).toBeNull();
    expect(getViewOption("Graph").getAttribute("aria-checked")).toBe("true");
  });
});

describe("Workflows > the switch in the list", () => {
  it("shows under the row why the update failed, and keeps the stored state", async () => {
    const user = userEvent.setup();
    const { queryClient } = await openApp({
      path: "/workflows",
      overrides: {
        [`PATCH /api/v1/workflows/${TRIAGE.id}`]: {
          status: 500,
          body: buildErrorBody("internal", "The controller could not store the change."),
        },
      },
    });
    await screen.findByRole("link", { name: TRIAGE_NAME });

    await user.click(getEnabledSwitch(TRIAGE_NAME));
    await waitForIdleRequests(queryClient);

    expect(within(getWorkflowRow(TRIAGE_NAME)).getByRole("alert").textContent).toBe(
      "The controller could not store the change.",
    );
    expect(getEnabledSwitch(TRIAGE_NAME).getAttribute("aria-checked")).toBe("false");
  });
});

describe("Workflows > the page header", () => {
  it("says that a stored workflow is invalid, why, and what fixes it", async () => {
    await openApp({
      path: `/workflows/${TRIAGE.id}`,
      workflows: [{ ...TRIAGE, invalidSince: "2026-10-01T08:00:00.000Z" }],
    });
    await findEditor();

    const status = within(getPageHeader()).getByRole("alert");
    expect(status.textContent).toBe(
      "Invalid. A plugin, agent or Connection it uses changed, or this controller checks it more strictly. Its triggers start no runs until you fix and save it.",
    );
    expect(status.className).toContain("text-fail");
  });

  it("shows why a save failed, and keeps the text", async () => {
    const user = userEvent.setup();
    await openApp({
      path: `/workflows/${TRIAGE.id}`,
      overrides: {
        [`PATCH /api/v1/workflows/${TRIAGE.id}`]: {
          status: 500,
          body: buildErrorBody("internal", "The disk is full."),
        },
      },
    });

    await replaceEditorSource(user, EDITED_TRIAGE_SOURCE);
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(readHeaderStatus()).toBe("Not saved: The disk is full.");
    });
    expect(await readEditorSource(user)).toBe(EDITED_TRIAGE_SOURCE);
  });

  it("shows why a delete failed, and stays on the page", async () => {
    const user = userEvent.setup();
    const { router } = await openApp({
      path: `/workflows/${TRIAGE.id}`,
      overrides: {
        [`DELETE /api/v1/workflows/${TRIAGE.id}`]: {
          status: 500,
          body: buildErrorBody("internal", "The database is locked."),
        },
      },
    });
    await findEditor();

    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Confirm" }));

    await waitFor(() => {
      expect(readHeaderStatus()).toBe("Not deleted: The database is locked.");
    });
    expect(router.state.location.pathname).toBe(`/workflows/${TRIAGE.id}`);
  });
});

describe("Workflows > the validation of the source", () => {
  it("validates the source about 400 ms after it stops changing", async () => {
    const { api } = await openApp({ path: `/workflows/${TRIAGE.id}` });
    const editor = await findEditor();
    // The stored source is validated as the page opens.
    await waitFor(() => {
      expect(listValidatedSources(api)).toEqual([TRIAGE_SOURCE]);
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // The cursor is at the start of the text.
      pasteUnderFakeClock(editor, "# A\n");
      await advanceClock(200);
      pasteUnderFakeClock(editor, "# B\n");
      await advanceClock(200);

      // The last change was 200 ms ago, so the user may still be typing.
      expect(listValidatedSources(api)).toEqual([TRIAGE_SOURCE]);

      await advanceClock(800);

      // The source in between, unchanged for only 200 ms, is never validated.
      expect(listValidatedSources(api)).toEqual([TRIAGE_SOURCE, `# A\n# B\n${TRIAGE_SOURCE}`]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a validation result for a source that the page no longer shows", async () => {
    const user = userEvent.setup();
    const held = holdAnswer(() => ({ body: { errors: [UNKNOWN_ACTION], warnings: [] } }));
    const { api, queryClient } = await openApp({
      path: `/workflows/${TRIAGE.id}`,
      overrides: {
        "POST /api/v1/workflows/validate": (call) =>
          (call.body as { readonly source: string }).source === PROBLEM_SOURCE
            ? held.handler(call)
            : { body: NO_PROBLEMS },
      },
    });

    await replaceEditorSource(user, PROBLEM_SOURCE);
    await waitFor(() => {
      expect(listValidatedSources(api)).toContain(PROBLEM_SOURCE);
    });
    await replaceEditorSource(user, EDITED_TRIAGE_SOURCE);
    const panel = await findProblemsPanel();
    await waitFor(() => {
      expect(readPageText(panel)).toContain("No problems.");
    });
    held.release();
    await waitForIdleRequests(queryClient);

    expect(readPageText(panel)).toContain("No problems.");
    expect(within(panel).queryAllByRole("button", { name: /\bLine \d+/ })).toEqual([]);
  });
});

describe("Workflows > a workflow that changes elsewhere", () => {
  const CHANGED_ELSEWHERE_SOURCE = TRIAGE_SOURCE.replace(
    "Filed by a workflow.",
    "Filed by a workflow that another client changed.",
  );

  it("shows the new stored text when the page has no changes", async () => {
    const user = userEvent.setup();
    const { live, changeElsewhere } = await openApp({ path: `/workflows/${TRIAGE.id}` });
    const editor = await findEditor();
    await waitForWorkflowSubscription(live);

    changeElsewhere(TRIAGE.id, CHANGED_ELSEWHERE_SOURCE);
    pushWorkflowChange(live, TRIAGE.id, "updated");

    await waitFor(() => {
      expect(readPageText(editor)).toContain("another client changed");
    });
    expect(await readEditorSource(user)).toBe(CHANGED_ELSEWHERE_SOURCE);
    expect(screen.getByRole("button", { name: "Save" }).getAttribute("aria-disabled")).toBe("true");
    expect(readHeaderStatus()).toBeUndefined();
  });

  it("keeps the user's changes, warns beside Save that saving replaces the other change, and saves them", async () => {
    const user = userEvent.setup();
    const { api, live, changeElsewhere } = await openApp({ path: `/workflows/${TRIAGE.id}` });
    await replaceEditorSource(user, EDITED_TRIAGE_SOURCE);
    await waitForWorkflowSubscription(live);

    changeElsewhere(TRIAGE.id, CHANGED_ELSEWHERE_SOURCE);
    pushWorkflowChange(live, TRIAGE.id, "updated");

    await waitFor(() => {
      expect(readHeaderStatus()).toBe("Changed elsewhere. Saving replaces that change.");
    });
    expect(await readEditorSource(user)).toBe(EDITED_TRIAGE_SOURCE);

    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(readHeaderStatus()).toBe("Saved.");
    });
    expect(listWrites(api).map(describeWrite)).toEqual([
      [`PATCH /api/v1/workflows/${TRIAGE.id}`, { source: EDITED_TRIAGE_SOURCE }],
    ]);
  });

  it("shows that the workflow was deleted elsewhere, keeps the text, and creates a new workflow on Save", async () => {
    const user = userEvent.setup();
    const { api, live, router, deleteElsewhere } = await openApp({
      path: `/workflows/${TRIAGE.id}`,
    });
    await replaceEditorSource(user, EDITED_TRIAGE_SOURCE);
    await waitForWorkflowSubscription(live);

    deleteElsewhere(TRIAGE.id);
    pushWorkflowChange(live, TRIAGE.id, "deleted");

    await waitFor(() => {
      expect(readHeaderStatus()).toBe(
        "Deleted elsewhere. Saving creates a new workflow, turned off.",
      );
    });
    // There is nothing left to delete.
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    expect(await readEditorSource(user)).toBe(EDITED_TRIAGE_SOURCE);

    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/workflows/${CREATED_ID}`);
    });
    expect(listWrites(api).map(describeWrite)).toEqual([
      ["POST /api/v1/workflows", { source: EDITED_TRIAGE_SOURCE }],
    ]);
  });
});

describe("Workflows > a link to a workflow that was deleted", () => {
  it("shows that the workflow was deleted, with a link to the list", async () => {
    await openApp({ path: `/workflows/${TRIAGE.id}`, workflows: [] });

    expect(
      await screen.findByRole("heading", { name: "This workflow was deleted." }),
    ).toBeDefined();
    const back = screen.getByRole("link", { name: "Go to Workflows" });
    expect(back.getAttribute("href")).toBe("/workflows");
    // The page's own header is not rendered, so the shell's top bar shows the title.
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Workflow");
    expect(screen.queryByText("This screen did not load")).toBeNull();
  });
});

describe("Workflows > the triggers panel", () => {
  const CONNECTION_ID = "0199c0ff-2222-7000-8000-00000000c0de";

  const ON_LABEL: Trigger = {
    workflowId: TRIAGE.id,
    workflowName: TRIAGE_NAME,
    triggerId: "on_label",
    kind: "start",
    on: { kind: "github.pull_request.labeled", connectionId: CONNECTION_ID },
    status: "active",
    health: { state: "ok" },
    createdAt: TRIAGE.createdAt,
    updatedAt: TRIAGE.updatedAt,
  };

  /** A cron trigger. Its times read in the user's timezone, Europe/Amsterdam. */
  const WEEKDAYS: Trigger = {
    ...ON_LABEL,
    triggerId: "weekdays",
    on: { schedule: "0 9 * * 1-5" },
    nextFireAt: "2026-10-05T07:00:00.000Z",
  };

  const ON_REVIEW: Trigger = {
    workflowId: TRIAGE.id,
    workflowName: TRIAGE_NAME,
    triggerId: "on_review",
    kind: "signal",
    on: { kind: "github.pull_request.reviewed", connectionId: "any" },
    createdAt: TRIAGE.createdAt,
    updatedAt: TRIAGE.updatedAt,
  };

  /** Returns an event a trigger holds, received `minute` minutes after 15:00 UTC on 4 Oct. */
  const buildHeldEvent = (
    id: number,
    title: string | null,
    minute: number,
    author: string | null = null,
  ): ListedEvent => ({
    id,
    source: "github",
    connectionId: CONNECTION_ID,
    system: "github",
    kind: "github.pull_request.labeled",
    occurredAt: `2026-10-04T15:${String(minute).padStart(2, "0")}:00.000Z`,
    receivedAt: `2026-10-04T15:${String(minute).padStart(2, "0")}:00.000Z`,
    dedupKey: `delivery-${String(id)}`,
    refs: [],
    url: null,
    payload: {},
    actor: null,
    title,
    author,
    signals: [],
    knownBy: [],
  });

  /** The events `on_label` holds, oldest first: more than its row lists. */
  const HELD_EVENTS: readonly ListedEvent[] = [
    buildHeldEvent(101, "Fix the login redirect", 1, "marta"),
    buildHeldEvent(102, null, 2),
    buildHeldEvent(103, "Retry flaky uploads", 3),
    buildHeldEvent(104, "Drop the legacy flag", 4),
  ];

  /** `on_label` after its breaker tripped: paused, holding `HELD_EVENTS`. */
  const TRIPPED: Trigger = {
    ...ON_LABEL,
    status: "paused",
    pausedBy: "breaker",
    spawnBound: { maxRuns: 30, windowSeconds: 3600, isDefault: true },
    runsInWindow: 30,
    heldCount: HELD_EVENTS.length,
  };

  /**
   * Returns the routes of a stub controller that holds `triggers` for the
   * triage workflow, and pauses and resumes them like the real one:
   * - A pause leaves the trigger paused manually, with its held events.
   * - A resume makes it active. Its held events stay, to start runs in turn,
   *   unless the resume discards them. Its `pausedBy` stays too, because an
   *   active trigger's row does not read it.
   * - `event.query` for a trigger returns the oldest of `heldEvents` it
   *   holds, up to the limit asked for.
   */
  const buildTriggerRoutes = (
    triggers: readonly Trigger[],
    heldEvents: readonly ListedEvent[] = HELD_EVENTS,
  ): Readonly<Record<string, Handler>> => {
    const held = [...triggers];
    const replaceTrigger = (triggerId: string, change: (trigger: Trigger) => Trigger): Answer => {
      const index = held.findIndex((trigger) => trigger.triggerId === triggerId);
      const trigger = held[index];
      if (trigger === undefined) throw new Error(`the controller holds no trigger ${triggerId}`);
      held[index] = change(trigger);
      return { body: held[index] };
    };
    return {
      "GET /api/v1/triggers": () => ({ body: { items: held } }),
      "GET /api/v1/events": (call) => {
        const search = new URLSearchParams(call.search);
        const trigger = held.find(
          (candidate) =>
            candidate.workflowId === search.get("workflowId") &&
            candidate.triggerId === search.get("triggerId"),
        );
        const count = trigger?.heldCount ?? 0;
        const limit = Number(search.get("limit") ?? count);
        return { body: { items: heldEvents.slice(0, Math.min(count, limit)) } };
      },
      ...Object.fromEntries(
        triggers.flatMap((trigger) => {
          const path = `/api/v1/workflows/${TRIAGE.id}/triggers/${trigger.triggerId}`;
          return [
            [
              `POST ${path}/pause`,
              () =>
                replaceTrigger(trigger.triggerId, (current) => ({
                  ...current,
                  status: "paused",
                  pausedBy: "manual",
                })),
            ],
            [
              `POST ${path}/resume`,
              (call: Call) =>
                replaceTrigger(trigger.triggerId, (current) => ({
                  ...current,
                  status: "active",
                  ...((call.body as { readonly discardHeld?: boolean }).discardHeld === true
                    ? { heldCount: 0 }
                    : {}),
                })),
            ],
          ];
        }),
      ),
    };
  };

  /**
   * Opens the triage workflow holding `triggers`. `overrides` replaces the
   * answers to the requests it names. The workflow is enabled unless
   * `enabled` is false, because a disabled workflow's triggers show no next
   * fire time.
   */
  const openTriggers = async (
    triggers: readonly Trigger[],
    {
      overrides = {},
      enabled = true,
    }: { readonly overrides?: Readonly<Record<string, Handler>>; readonly enabled?: boolean } = {},
  ) =>
    openApp({
      path: `/workflows/${TRIAGE.id}`,
      workflows: LISTED_WORKFLOWS.map((workflow) =>
        workflow.id === TRIAGE.id ? { ...workflow, enabled } : workflow,
      ),
      overrides: { ...buildTriggerRoutes(triggers), ...overrides },
    });

  const findTriggersPanel = () => screen.findByRole("region", { name: "Triggers" });

  /** Returns the row of the trigger whose id is `triggerId`. */
  const getTriggerRow = (panel: HTMLElement, triggerId: string): HTMLElement => {
    const row = within(panel)
      .getAllByRole("listitem")
      .find((item) => readPageText(item).startsWith(triggerId));
    if (row === undefined) throw new Error(`no row of the panel is for ${triggerId}`);
    return row;
  };

  it("lists each trigger in the controller's order, with what it fires on and its status", async () => {
    await openTriggers([ON_LABEL, WEEKDAYS, ON_REVIEW]);
    const panel = await findTriggersPanel();

    expectInDocumentOrder([
      getTriggerRow(panel, "on_label"),
      getTriggerRow(panel, "weekdays"),
      getTriggerRow(panel, "on_review"),
    ]);
    const row = getTriggerRow(panel, "on_label");
    expect(readPageText(row)).toBe(
      "on_label github.pull_request.labeled · connection 0000c0de active Pause",
    );
    // An active trigger whose filter works has no mark: only a state that
    // needs attention does.
    expect(row.querySelector("[data-mark]")).toBeNull();
  });

  it("shows a cron trigger's schedule and when it fires next, in the user's timezone", async () => {
    await openTriggers([WEEKDAYS]);
    const panel = await findTriggersPanel();

    expect(readPageText(getTriggerRow(panel, "weekdays"))).toBe(
      "weekdays 0 9 * * 1-5 next 5 Oct 09:00 active Pause",
    );
  });

  it("marks a trigger whose filter fails, and says why and when", async () => {
    await openTriggers([
      {
        ...ON_LABEL,
        health: {
          state: "error",
          message: "The filter reads event.payload.label, which the event does not have.",
          at: "2026-09-27T15:21:00.000Z",
        },
      },
    ]);
    const row = getTriggerRow(await findTriggersPanel(), "on_label");

    expect(row.querySelector('[data-mark="failed"]')).not.toBeNull();
    expect(readPageText(row)).toContain(
      "The filter reads event.payload.label, which the event does not have. · 27 Sep 17:21",
    );
  });

  it("pauses and resumes a start trigger, and shows its new status", async () => {
    const user = userEvent.setup();
    const { api, queryClient, live } = await openTriggers([ON_LABEL], {
      overrides: { "GET /api/v1/notifications/count": { body: { count: 0 } } },
    });
    const panel = await findTriggersPanel();
    // The first push on each new subscription reads its queries again, so
    // the count starts once the sidebar's notifications were read that way.
    await waitFor(() => {
      expect(live.topics()).toEqual(expect.arrayContaining(["workflow", "notification"]));
    });
    await waitForIdleRequests(queryClient);
    const notificationReads = () =>
      api.calls.filter((call) => call.path === "/api/v1/notifications/count").length;
    const readsBefore = notificationReads();

    await user.click(
      within(getTriggerRow(panel, "on_label")).getByRole("button", { name: "Pause" }),
    );
    await waitForIdleRequests(queryClient);
    expect(readPageText(getTriggerRow(panel, "on_label"))).toContain("paused manually Resume");
    // Only a resume answers a decision, so a pause leaves the notifications alone.
    expect(notificationReads()).toBe(readsBefore);

    await user.click(
      within(getTriggerRow(panel, "on_label")).getByRole("button", { name: "Resume" }),
    );
    await waitForIdleRequests(queryClient);
    expect(readPageText(getTriggerRow(panel, "on_label"))).toContain("active Pause");

    expect(listWrites(api).map(describeWrite)).toEqual([
      [`POST /api/v1/workflows/${TRIAGE.id}/triggers/on_label/pause`, undefined],
      [`POST /api/v1/workflows/${TRIAGE.id}/triggers/on_label/resume`, {}],
    ]);
  });

  it("resumes a tripped trigger with its held events, and reads the notifications again", async () => {
    const user = userEvent.setup();
    const { api, queryClient, live } = await openTriggers([TRIPPED], {
      overrides: { "GET /api/v1/notifications/count": { body: { count: 0 } } },
    });
    const panel = await findTriggersPanel();
    // The first push on each new subscription reads its queries again, so
    // the count starts once the sidebar's notifications were read that way.
    await waitFor(() => {
      expect(live.topics()).toEqual(expect.arrayContaining(["workflow", "notification"]));
    });
    await waitForIdleRequests(queryClient);
    const notificationReads = () =>
      api.calls.filter((call) => call.path === "/api/v1/notifications/count").length;
    const readsBefore = notificationReads();

    await user.click(
      within(getTriggerRow(panel, "on_label")).getByRole("button", { name: "Resume" }),
    );
    await waitForIdleRequests(queryClient);

    expect(listWrites(api).map(describeWrite)).toEqual([
      [`POST /api/v1/workflows/${TRIAGE.id}/triggers/on_label/resume`, {}],
    ]);
    // The resume answers the breaker's decision, so the count in the sidebar is read again.
    expect(notificationReads()).toBeGreaterThan(readsBefore);
    const row = getTriggerRow(panel, "on_label");
    expect(readPageText(row)).toContain("active Pause");
    expect(readPageText(row)).toContain(
      "4 held · They start runs in order, as fast as the bound allows.",
    );
  });

  it("asks before resuming with the held events discarded, and sends discardHeld", async () => {
    const user = userEvent.setup();
    const { api, queryClient } = await openTriggers([TRIPPED]);
    const panel = await findTriggersPanel();
    const discard = await within(getTriggerRow(panel, "on_label")).findByRole("button", {
      name: "Resume and discard held events",
    });

    await user.click(discard);
    const question = within(getTriggerRow(panel, "on_label")).getByRole("group", {
      name: "Discard the 4 held events and resume? They stay in the event log, but start no runs.",
    });
    expect(discard.hidden).toBe(true);
    await user.click(within(question).getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(discard);
    expect(listWrites(api)).toEqual([]);

    await user.click(discard);
    await user.click(
      within(getTriggerRow(panel, "on_label")).getByRole("button", {
        name: "Resume and discard held events",
      }),
    );
    await waitForIdleRequests(queryClient);

    expect(listWrites(api).map(describeWrite)).toEqual([
      [`POST /api/v1/workflows/${TRIAGE.id}/triggers/on_label/resume`, { discardHeld: true }],
    ]);
    const row = getTriggerRow(panel, "on_label");
    expect(readPageText(row)).toContain("active Pause");
    expect(readPageText(row)).not.toContain("held");
  });

  it("shows under the row why a pause failed, and keeps the status", async () => {
    const user = userEvent.setup();
    const { queryClient } = await openTriggers([ON_LABEL], {
      overrides: {
        [`POST /api/v1/workflows/${TRIAGE.id}/triggers/on_label/pause`]: {
          status: 500,
          body: buildErrorBody("internal", "The controller could not store the change."),
        },
      },
    });
    const panel = await findTriggersPanel();

    await user.click(
      within(getTriggerRow(panel, "on_label")).getByRole("button", { name: "Pause" }),
    );
    await waitForIdleRequests(queryClient);

    const row = getTriggerRow(panel, "on_label");
    expect(within(row).getByRole("alert").textContent).toBe(
      "The controller could not store the change.",
    );
    expect(readPageText(row)).toContain("active Pause");
  });
});
