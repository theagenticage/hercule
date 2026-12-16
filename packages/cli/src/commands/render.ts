/**
 * Formats command output for people.
 *
 * With `--json` the CLI prints the operation's output unchanged and does not
 * use this module. Everything here is for a person: a page becomes a table, a
 * single object becomes aligned key-value lines, and ids are shortened to the
 * tail the CLI accepts back as an argument.
 */
import {
  ApiError,
  describeInputStatus,
  describeRunOrigin,
  describeStepDuration,
  findFailedEdge,
  findStepLineKind,
  formatAge,
  formatElapsed,
  measureElapsed,
  describeResolution,
  describeTriggerOn,
  formatDescribeLine,
  formatRequestQuestion,
  countUsedTokens,
  describeTokenUsage,
  formatBlocksAsText,
  readJsonObject,
  readStringList,
  readTimestamps,
  formatMemoryUsage,
  describeOmittedPatch,
  describeSkillFileChange,
  describeSkillRevisionOrigin,
  describeSkillSource,
  describeSkillSourceInFull,
  formatBytes,
  formatSkillSize,
  listSkillApprovalEffectLines,
  listSkillApprovalWarnings,
  readSkillPatchLines,
  readErrorMessage,
  readValidationIssues,
} from "@hercule/client-core";
import {
  describeLostAccess,
  escapeMarkerLines,
  removeTerminalControls,
  truncateText,
  chooseMemoryCap,
  describeAccessModeFallback,
  formatIssue,
  isSchedule,
  toIdTail,
  type ChangedFile,
  type DiscussionCreated,
  type FileDiff,
  type WorkspaceChanges,
  type DiscussionSummary,
  type DiscussionWithPosts,
  type Harness,
  type Input,
  type MemoryDocument,
  type MemoryEntry,
  type MemoryMatch,
  type McpServer,
  type ProviderAccount,
  type Runner,
  type WikiPage,
  type WikiPageSummary,
  type WikiPageWithRevisions,
  type Notification,
  type EntityBlocks,
  type EntityChanges,
  type EntityReviewThreads,
  type ReviewThread,
  type TaskLinkedEntities,
  type NotificationAction,
  type OpenRequest,
  type OperationId,
  type MintedPromotionToken,
  type EntityLinkResult,
  type InboxGroupDetail,
  type InboxReply,
  type Post,
  type Resolution,
  type Run,
  type RunStarted,
  type Session,
  type SessionRequest,
  type SessionSkillList,
  type ResourceBranches,
  type Signal,
  type SignalAction,
  type SignalMarkDoneResult,
  type SignalRaiseResult,
  type SignalResolution,
  type TaskChangeResult,
  type Skill,
  type SkillDetail,
  type SkillFileChange,
  type SkillRevision,
  type SkillRevisionDiff,
  type SkippedSignal,
  type RunSummary,
  type StructuredResult,
  type Subagent,
  type Trigger,
  type Workflow,
  type WorkflowAction,
  type WorkflowIssues,
  type WorkflowSaveResult,
} from "@hercule/contract";
import { isLoopbackHost } from "@hercule/home";
import type { Outcome } from "./execute";
import type { Command } from "./tree";

/** A canonical lowercase UUIDv7; the only value shortened to a tail. */
const CANONICAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Returns the tail of a subagent's id that the CLI prints, which `--subagent`
 * accepts back. A subagent's id is the harness's own, not a Hercule id, so
 * `formatCell` would print it whole; an id no longer than a tail is printed
 * whole.
 */
const formatSubagentId = (id: string): string => toIdTail(id);

/**
 * Formats a value as the text of a table cell or of a `key  value` line. An
 * id is shortened to its tail, and characters a terminal would act on are
 * removed before the text is measured, so the columns stay aligned.
 */
const formatCell = (value: unknown): string => {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") {
    return CANONICAL_ID.test(value) ? toIdTail(value) : removeTerminalControls(value);
  }
  if (Array.isArray(value)) return value.map(formatCell).join(",");
  // JSON escapes the C0 control characters but not the C1 or bidirectional ones.
  if (typeof value === "object") return removeTerminalControls(JSON.stringify(value));
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return removeTerminalControls(JSON.stringify(value) ?? "");
};

/** Returns every key of any row, in order of first appearance. */
const listColumns = (rows: ReadonlyArray<Record<string, unknown>>): ReadonlyArray<string> => {
  const columns: Array<string> = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key);
  }
  return columns;
};

/**
 * Returns the first line of a multi-line table cell, followed by " ..." to
 * show that more lines follow, with each tab turned into a space. A cell with
 * a line break would break the table row, and a tab would move the columns
 * after it. The space before the dots keeps them apart from a full stop that
 * ends the first line.
 */
const keepOnOneLine = (text: string): string => {
  const lineBreak = text.search(/[\r\n]/);
  const firstLine = lineBreak === -1 ? text : `${text.slice(0, lineBreak).trimEnd()} ...`;
  return firstLine.replaceAll("\t", " ");
};

/**
 * Returns rows as a table with a column for every key of any row. `formatValue`
 * formats each cell; by default an id is shortened to its tail.
 */
const renderTable = (
  rows: ReadonlyArray<Record<string, unknown>>,
  formatValue: (item: unknown) => string = formatCell,
): ReadonlyArray<string> => renderTableColumns(rows, listColumns(rows), formatValue);

/** Same as `renderTable`, but prints only `columns`, in their order. */
const renderTableColumns = (
  rows: ReadonlyArray<Record<string, unknown>>,
  columns: ReadonlyArray<string>,
  formatValue: (item: unknown) => string = formatCell,
): ReadonlyArray<string> => {
  if (rows.length === 0) return ["no results"];
  const body = rows.map((row) => columns.map((column) => keepOnOneLine(formatValue(row[column]))));
  const widths = columns.map((column, index) =>
    Math.max(column.length, ...body.map((row) => row[index]!.length)),
  );
  const line = (cells: ReadonlyArray<string>): string =>
    cells
      .map((text, index) => (index === cells.length - 1 ? text : text.padEnd(widths[index]!)))
      .join("  ")
      .trimEnd();
  return [line(columns), ...body.map(line)];
};

/**
 * Flattens a nested object into dotted keys rather than printing JSON, so
 * `hercule settings read` shows the flat key set it really is. An array stays
 * one value: its elements are values, not sub-keys.
 */
const flatten = (
  value: Record<string, unknown>,
  prefix = "",
): ReadonlyArray<readonly [string, unknown]> =>
  Object.entries(value).flatMap(([key, item]) => {
    const name = `${prefix}${key}`;
    return typeof item === "object" && item !== null && !Array.isArray(item)
      ? flatten(item as Record<string, unknown>, `${name}.`)
      : [[name, item] as const];
  });

/**
 * Returns an object as aligned `key  value` lines. `formatValue` formats each
 * value; by default an id is shortened to its tail.
 */
const renderKeyValues = (
  value: Record<string, unknown>,
  formatValue: (item: unknown) => string = formatCell,
): ReadonlyArray<string> => {
  const entries = flatten(value);
  if (entries.length === 0) return ["ok"];
  const width = Math.max(...entries.map(([key]) => key.length));
  // A value of several lines keeps its later lines under its first one, in the
  // value column. Trim like the table's lines, so a key with an empty value has
  // no trailing padding.
  const indent = " ".repeat(width + 2);
  return entries.flatMap(([key, item]) =>
    formatValue(item)
      .split("\n")
      .map((line, index) => `${index === 0 ? key.padEnd(width) + "  " : indent}${line}`.trimEnd()),
  );
};

/**
 * Formats a value like `formatCell`, but keeps every id whole, in a list too.
 * The run commands print ids in full, as `run start` prints the id it
 * starts, so an id a reader copies from `run read`, such as a Connection an
 * input names, works in every other command.
 *
 * A list that holds an object or a list prints as indented JSON over several
 * lines, the way the CLI prints JSON elsewhere, because one line of nested
 * JSON is hard to read.
 */
const formatKeepingIds = (item: unknown): string => {
  if (typeof item === "string") return removeTerminalControls(item);
  if (!Array.isArray(item)) return formatCell(item);
  return item.some((element) => typeof element === "object" && element !== null)
    ? JSON.stringify(item, null, 2)
    : item.map(formatKeepingIds).join(",");
};

const isPage = (
  value: unknown,
): value is { items: Array<Record<string, unknown>>; nextCursor?: string } =>
  typeof value === "object" &&
  value !== null &&
  Array.isArray((value as { items?: unknown }).items);

/**
 * The fields of a normalized event that are left off a transcript line:
 *
 * - fields that tell the reader nothing: the event's id, the session every
 *   line belongs to, the time the line already starts with, and the turn and
 *   item ids, which a reader cannot look up;
 * - `_tag`, because the line prints it as its own column;
 * - `harnessRefs` and `raw`, the vendor's original data. A line with them
 *   would be a JSON dump; `--json` shows them, and `raw` only when the read
 *   asked for it with `--raw true`.
 *
 * What is left is the event's own payload, which is the part that differs
 * from line to line.
 */
const TRANSCRIPT_NOISE = new Set([
  "_tag",
  "eventId",
  "sessionId",
  "at",
  "harnessRefs",
  "raw",
  "turnId",
  "itemId",
]);

/** How many characters of one field's value a transcript line shows before truncating it. */
const TRANSCRIPT_FIELD = 100;

/**
 * Formats one value for a transcript line: on one line, and short. A merged
 * `content.delta` can hold a whole assistant message or a screenful of command
 * output, and a transcript is read for its outline. `hercule transcript read
 * --json` returns the full text.
 */
const abbreviateValue = (value: unknown): string =>
  truncateText(formatCell(value).replace(/\s+/g, " ").trim(), TRANSCRIPT_FIELD);

/**
 * Describes a turn's structured result (the value it returned under its
 * session's output schema), for the turn's own line. The result is what the
 * session was spawned for, so it is shown as a phrase rather than as one more
 * `field=value` next to the turn's state. The phrase gives the value, or the
 * reason there is no value.
 */
const describeResult = (structuredResult: unknown): string => {
  const answer = structuredResult as StructuredResult;
  switch (answer.outcome) {
    case "ok":
      return `result: ok ${abbreviateValue(answer.value)}`;
    case "schema-failure":
      return `result: schema-failure: ${abbreviateValue(answer.reason)}`;
  }
};

/**
 * Checks whether a transcript line shows a field of its event. Besides the
 * noise above, the line leaves out `subagentId`, the subagent an event belongs
 * to: a transcript read holds the rows of one agent, so the field would repeat
 * on every line. On `subagent.started` it is kept, because there it names the
 * new subagent, which a reader can pass to `--subagent`.
 */
const showsTranscriptField = (tag: unknown, key: string): boolean =>
  !TRANSCRIPT_NOISE.has(key) &&
  key !== "structuredResult" &&
  (key !== "subagentId" || tag === "subagent.started");

/**
 * Returns the fields a `request.opened` line shows in place of the request's
 * JSON: the request's whole id, which `--request` takes, its kind, and what
 * it asks, such as "Run rm -rf build?". The JSON would be cut off before the
 * part a reader needs; `--json` prints all of it.
 */
const listRequestFields = (request: OpenRequest): ReadonlyArray<string> => [
  `requestId=${removeTerminalControls(request.requestId)}`,
  `kind=${request.kind}`,
  `asks=${abbreviateValue(formatRequestQuestion(request))}`,
];

/**
 * Returns the fields a line about a `subagent` item shows in place of its
 * detail's JSON:
 *
 * - `subagentIds`: the whole ids of the subagents the item started, which a
 *   reader passes to `--subagent`;
 * - `description`: the task its parent gave the subagent.
 *
 * Each adapter shapes the detail its own way, so a field the detail does not
 * have is left out, and a detail with neither field is shown as JSON.
 */
const listSubagentItemFields = (detail: unknown): ReadonlyArray<string> => {
  const fields = readJsonObject(detail) ?? {};
  const subagentIds = readStringList(fields["subagentIds"]) ?? [];
  const description = readJsonObject(fields["input"])?.["description"] ?? fields["description"];
  const shown = [
    ...(subagentIds.length === 0
      ? []
      : [`subagentIds=${subagentIds.map(removeTerminalControls).join(",")}`]),
    ...(typeof description === "string" ? [`description=${abbreviateValue(description)}`] : []),
  ];
  return shown.length === 0 ? [`detail=${abbreviateValue(detail)}`] : shown;
};

/**
 * Returns the `key=value` text of one field of a transcript line. A request
 * and a subagent item's detail become several fields, so the list may hold
 * more than one.
 */
const listTranscriptFields = (
  event: Record<string, unknown>,
  key: string,
  value: unknown,
): ReadonlyArray<string> => {
  if (key === "request" && event["_tag"] === "request.opened") {
    return listRequestFields(value as OpenRequest);
  }
  if (key === "detail" && event["kind"] === "subagent") return listSubagentItemFields(value);
  return [`${key}=${abbreviateValue(value)}`];
};

/** Formats one transcript row as `<position>  <at>  <tag>  <the event's own fields>`. */
const renderTranscriptLine = (row: Record<string, unknown>): string => {
  const event = (row["event"] ?? {}) as Record<string, unknown>;
  const fields = Object.entries(event)
    .filter(([key]) => showsTranscriptField(event["_tag"], key))
    .flatMap(([key, value]) => listTranscriptFields(event, key, value));
  // Put the result right after the turn's state, not where the event happens
  // to have it. The result is what the reader looks for, and after the usage
  // figures it would wrap off a 120-column terminal.
  const answered = event["structuredResult"];
  if (answered !== undefined) {
    fields.splice(
      fields.findIndex((field) => field.startsWith("state=")) + 1,
      0,
      describeResult(answered),
    );
  }
  return [formatCell(row["position"]), formatCell(row["at"]), formatCell(event["_tag"]), ...fields]
    .join("  ")
    .trimEnd();
};

/**
 * Formats a transcript as lines rather than a table. A transcript is a
 * sequence, not a set of records: every row has the same three columns plus
 * fields that differ per event type, so a table would be mostly empty cells.
 */
const renderTranscript = (rows: ReadonlyArray<Record<string, unknown>>): ReadonlyArray<string> =>
  rows.length === 0 ? ["no results"] : rows.map(renderTranscriptLine);

/**
 * Returns the lines printed after a workflow is created or updated: its id,
 * whether it is enabled, and one line per warning with its path in the
 * definition. The source is not printed, because the caller has just sent it.
 */
const renderWorkflowSaveResult = (answer: WorkflowSaveResult): ReadonlyArray<string> => [
  ...renderKeyValues({ id: answer.workflow.id, enabled: answer.workflow.enabled }),
  ...answer.warnings.map((warning) => `warning: ${formatIssue(warning)}`),
];

/**
 * Returns the lines printed for `workflow validate`: one line per error and
 * per warning, each with its path in the definition, or one line that reports
 * the workflow as valid.
 */
const renderWorkflowIssues = (answer: WorkflowIssues): ReadonlyArray<string> =>
  answer.errors.length === 0 && answer.warnings.length === 0
    ? ["valid: no errors and no warnings"]
    : [
        ...answer.errors.map((error) => `error: ${formatIssue(error)}`),
        ...answer.warnings.map((warning) => `warning: ${formatIssue(warning)}`),
      ];

/**
 * Returns a workflow action as a table row. The params are listed by name,
 * with `?` after each optional one, because the full JSON Schema does not fit
 * on one line. `--json` prints the schema.
 */
const summarizeWorkflowAction = (action: WorkflowAction): Record<string, unknown> => {
  const properties = Object.keys(action.inputSchema["properties"] ?? {});
  const required = new Set((action.inputSchema["required"] ?? []) as ReadonlyArray<string>);
  // The `connection` param is not in the input schema, because the action
  // never receives it, but a step must still write it.
  const params = properties.map((name) => (required.has(name) ? name : `${name}?`));
  return {
    id: action.id,
    params: (action.connection === undefined ? params : ["connection", ...params]).join(" "),
    description: action.description,
  };
};

/**
 * Returns a trigger as a row of `trigger list`: every field, in the order the
 * contract gives them, with the nested ones on one short line each:
 *
 * - `on`: what the trigger fires on, as the web app shows it, such as
 *   "github.pr.labeled · any connection" or "0 9 * * 1-5 in Europe/Amsterdam".
 * - `filter`: an event trigger's filter. `renderTriggerList` prints it in
 *   the last column, because a filter is often long.
 * - `health`: `ok`, or `error: ` and the evaluation error.
 * - `skippedTicks`: the first and the last scheduled time a cron trigger
 *   missed.
 *
 * `--json` prints every field as the controller sent it, such as when the
 * error happened.
 */
const summarizeTrigger = (trigger: Trigger): Record<string, unknown> => ({
  ...trigger,
  on: describeTriggerOn(trigger.on),
  ...(trigger.health === undefined
    ? {}
    : { health: trigger.health.state === "ok" ? "ok" : `error: ${trigger.health.message}` }),
  ...(trigger.skippedTicks === undefined
    ? {}
    : { skippedTicks: `${trigger.skippedTicks.from} to ${trigger.skippedTicks.until}` }),
  ...(isSchedule(trigger.on) || trigger.on.filter === undefined
    ? {}
    : { filter: trigger.on.filter }),
});

/**
 * Returns the lines of `trigger list`: a table with a row per trigger, as
 * `summarizeTrigger` builds it. The filter column comes last, whichever row
 * first has a filter, so a long filter never pushes other columns to the
 * right.
 */
const renderTriggerList = (triggers: ReadonlyArray<Trigger>): ReadonlyArray<string> => {
  const rows = triggers.map(summarizeTrigger);
  const columns = listColumns(rows);
  return renderTableColumns(rows, [
    ...columns.filter((column) => column !== "filter"),
    ...columns.filter((column) => column === "filter"),
  ]);
};

/**
 * Returns the lines of `input list`: the generic table, with each status in
 * the words `describeInputStatus` gives it.
 */
const renderInputList = (inputs: ReadonlyArray<Input>): ReadonlyArray<string> =>
  renderTable(inputs.map((input) => ({ ...input, status: describeInputStatus(input.status) })));

/**
 * Returns the lines printed after `run start` and `run rerun`: the new run's
 * full id, and the command that subscribes to it. A caller who started a run
 * usually wants to know when it ends, and the subscription wakes it when the
 * run completes, fails or is cancelled.
 */
const renderRunStarted = (answer: RunStarted): ReadonlyArray<string> => [
  `run ${answer.runId} started`,
  "",
  `subscribe for updates: hercule subscription create run:${answer.runId}`,
];

/**
 * Describes who or what started a run, and how when not by hand, in the words
 * the web app uses: "you", "session 7c82ebeb through the API", "run 1f3a9c2e
 * at step spawn", "trigger on_issue on github.issue.opened". A run summary
 * holds no copy of the event, so a trigger run's row in `run list` reads
 * "trigger on_issue".
 */
const describeOrigin = (run: Run | RunSummary): string => {
  const { label, howStarted } = describeRunOrigin(run);
  return howStarted === undefined ? label : `${label} ${howStarted}`;
};

/**
 * Returns a run's status as the `run list` column shows it. What a reader
 * wants to know first follows the status in parentheses:
 *
 * - for a failed run, its failure reason: `failed (step-failed)`;
 * - for a running run, where it is: `running (at review)`, or
 *   `running (waiting for approved)` when it waits on signals. A running run
 *   with neither prints `running` alone.
 */
const describeRunStatus = (run: RunSummary): string => {
  if (run.status === "failed") return `${run.status} (${run.failureReason})`;
  if (run.status !== "running") return run.status;
  if (run.activeStepIds.length > 0) return `running (at ${run.activeStepIds.join(", ")})`;
  if (run.awaitedSignalIds.length > 0) {
    return `running (waiting for ${run.awaitedSignalIds.join(", ")})`;
  }
  return run.status;
};

/** Returns a run as a row of `run list`: its id, status, workflow, who started it, and its age. */
const summarizeRun = (run: RunSummary, now: Date): Record<string, unknown> => ({
  id: run.id,
  status: describeRunStatus(run),
  workflow: run.workflowName,
  startedBy: describeOrigin(run),
  age: formatAge(run.createdAt, now),
});

/** Returns the rows of `run list` as a table. */
const renderRunList = (runs: ReadonlyArray<RunSummary>): ReadonlyArray<string> => {
  const now = new Date();
  return renderTable(runs.map((run) => summarizeRun(run, now)));
};

/**
 * Returns a subagent as a row of `session subagent list`: its id and the id
 * of the subagent that started it, both as tails, its status, what it is, how
 * much it has done, how long it ran or has been running, and what it was
 * asked, is doing, or returned.
 *
 * Every row has every column, so the header is the same on every call. A
 * value the harness never reported is an empty cell, never 0.
 */
const summarizeSubagent = (subagent: Subagent, now: number): Record<string, unknown> => ({
  id: formatSubagentId(subagent.id),
  parent:
    subagent.parentSubagentId === undefined
      ? undefined
      : formatSubagentId(subagent.parentSubagentId),
  status: subagent.status,
  agentType: subagent.agentType,
  model: subagent.model,
  toolCalls: subagent.toolCalls,
  tokens:
    subagent.usageReport !== undefined
      ? describeTokenUsage(subagent.usageReport)
      : subagent.usage === undefined
        ? undefined
        : countUsedTokens(subagent.usage),
  // How long it ran, like a step's row in `run read`. A subagent lives within
  // one session's turn, so the time since it started would read "now" for
  // nearly every row.
  took: formatElapsed(measureElapsed(subagent.startedAt, subagent.endedAt, now) ?? 0),
  description: subagent.description,
  activity: subagent.activity,
  result: subagent.result,
});

/** Returns the rows of `session subagent list` as a table. */
const renderSubagentList = (subagents: ReadonlyArray<Subagent>): ReadonlyArray<string> => {
  const now = Date.now();
  return renderTable(subagents.map((subagent) => summarizeSubagent(subagent, now)));
};

/**
 * Describes the agent that asked an open Request: "own agent" for the
 * session's own agent, or "subagent" and the tail of the subagent's id.
 */
const describeAsker = (request: SessionRequest): string =>
  request.subagentId === undefined
    ? "own agent"
    : `subagent ${formatSubagentId(request.subagentId)}`;

/**
 * Returns an open Request as a row of a session's `open requests` table: its
 * whole id, which `--request` takes, its kind, the agent that asked it, the
 * decisions an approval accepts, and what it asks, such as "Run rm -rf
 * build?". What it asks comes last, because it is the longest.
 */
const summarizeOpenRequest = (request: SessionRequest): Record<string, unknown> => ({
  requestId: request.requestId,
  kind: request.kind,
  askedBy: describeAsker(request),
  decisions: request.kind === "question" ? "" : request.decisions.join(","),
  asks: formatRequestQuestion(request),
});

/**
 * Returns a session as a row of `session list`: every field, but with the
 * open Requests as a count, the Token Usage as the tokens used, and a
 * Thread's Done mark as the time it was marked, so the row is not stretched
 * by JSON objects. `session read` prints all three in full. The tool calls
 * sit beside the tokens, as they do in a row of `session subagent list`.
 */
/**
 * Describes a session's subagents in one cell, such as `3 (1 running)`, or
 * `0`. A value that holds no counts prints no cell.
 */
const describeSubagentCounts = (
  counts: Session["subagentCounts"] | undefined,
): { readonly subagents?: string } =>
  counts === undefined
    ? {}
    : {
        subagents:
          counts.running === 0
            ? String(counts.total)
            : `${String(counts.total)} (${String(counts.running)} running)`,
      };

const summarizeSession = ({
  openRequests,
  usage,
  usageReport,
  toolCalls,
  done,
  subagentCounts,
  ...fields
}: Session): Record<string, unknown> => ({
  ...fields,
  ...(done === undefined ? {} : { done: done.at }),
  openRequests: openRequests.length,
  toolCalls,
  ...describeSubagentCounts(subagentCounts),
  tokens:
    usageReport !== undefined
      ? describeTokenUsage(usageReport)
      : usage === undefined
        ? undefined
        : countUsedTokens(usage),
});

/**
 * Returns the lines printed for a session: its fields as key-value lines,
 * then its open Requests as a table under their own heading, left out when
 * there are none. Every operation that returns a session prints it this way.
 *
 * The table keeps each request id whole, because `--request` takes only a
 * whole id; a request id the harness chose may look like a Hercule id, which
 * would otherwise be shortened to a tail.
 */
const renderSession = (session: Session): ReadonlyArray<string> => {
  const { openRequests, subagentCounts, ...fields } = session;
  return [
    ...renderKeyValues({ ...fields, ...describeSubagentCounts(subagentCounts) }),
    ...(openRequests.length === 0
      ? []
      : [
          "",
          "open requests",
          ...renderTable(openRequests.map(summarizeOpenRequest), formatKeepingIds),
        ]),
  ];
};

/**
 * Returns the lines printed after `run cancel`: that the run is cancelled,
 * and the command that shows what its steps did. The whole run is left to
 * `run read`. The id is printed in full, as every run command prints it.
 */
const renderRunCancelled = (run: Run): ReadonlyArray<string> => [
  `run ${run.id} cancelled`,
  "",
  `see what its steps did with \`hercule run read ${run.id}\``,
];

/**
 * Returns a run's failure reason, the step it failed at, the edge it failed
 * at as `count -> file`, and what went wrong at that edge, as the fields of
 * `run read`, or no fields for a run that did not fail. A run the controller
 * could not carry out may have failed before it reached any step, and only a
 * run that failed at an edge has a failed edge and its message. A run a
 * trigger could not start has no step, only the message saying what did not
 * validate.
 */
const describeFailure = (run: Run): Record<string, string> => {
  if (run.status !== "failed") return {};
  if (run.failureReason === "validation-error") {
    return { failureReason: run.failureReason, failureMessage: run.failureMessage };
  }
  const planEdge = findFailedEdge(run);
  return {
    failureReason: run.failureReason,
    ...(run.failedStepId === undefined ? {} : { failedStep: run.failedStepId }),
    ...(planEdge === undefined ? {} : { failedEdge: `${planEdge.from} -> ${planEdge.to}` }),
    ...("failedEdge" in run && run.failedEdge !== undefined
      ? { failedEdgeMessage: run.failedEdge.message }
      : {}),
  };
};

/**
 * Returns the lines of a run's output under an `output` heading, or no lines
 * for a run without one: only a run that a terminal step ended has an
 * output. An object with fields prints as `key  value` lines, like the
 * inputs; any other value prints as indented JSON.
 */
const renderRunOutput = (run: Run): ReadonlyArray<string> => {
  if (run.status !== "completed" || run.output === undefined) return [];
  const fields = readJsonObject(run.output);
  return [
    "",
    "output",
    ...(fields !== undefined && Object.keys(fields).length > 0
      ? renderKeyValues(fields, formatKeepingIds)
      : JSON.stringify(run.output, null, 2).split("\n")),
  ];
};

/**
 * Returns the table of a run's step records, one row per record. The
 * iteration column shows only when a step has more than one record, so a run
 * with no loops reads as before. A signal's record has no duration, as on the
 * run's page.
 */
const renderStepTable = (run: Run, now: number): ReadonlyArray<string> => {
  const stepIds = new Set(run.steps.map((record) => record.stepId));
  const hasRepeats = stepIds.size < run.steps.length;
  return renderTable(
    run.steps.map((record) => ({
      step: record.stepId,
      ...(hasRepeats ? { iteration: record.iteration } : {}),
      status: record.status,
      took: describeStepDuration(
        readTimestamps(record),
        findStepLineKind(run.plan, record.stepId),
        now,
      ),
      error: record.status === "failed" ? `${record.error.code}: ${record.error.message}` : "",
    })),
  );
};

/**
 * Returns the lines printed for `run read`: a summary of the run, the inputs
 * it started with, the run's output when it has one, and a table with one
 * row per step record. A run with no inputs or no step records prints "none"
 * under that heading. The plan and the steps' outputs are left out, because
 * they are long; `--json` prints them.
 */
const renderRun = (run: Run, now: number): ReadonlyArray<string> => [
  ...renderKeyValues(
    {
      id: run.id,
      workflow: run.plan.name,
      status: run.status,
      ...describeFailure(run),
      startedBy: describeOrigin(run),
      createdAt: run.createdAt,
      ...readTimestamps(run),
    },
    formatKeepingIds,
  ),
  "",
  "inputs",
  ...(Object.keys(run.inputs).length === 0
    ? ["none"]
    : renderKeyValues(run.inputs, formatKeepingIds)),
  ...renderRunOutput(run),
  "",
  "steps",
  ...(run.steps.length === 0 ? ["none"] : renderStepTable(run, now)),
];

/**
 * Returns the answers of a decision or a signal as a table: each answer's id,
 * which `--action` takes, its label, what taking it does, what a typed reply
 * asks for, and the producer's description. The "does" column shows only for
 * an open record, because the controller describes only answers that can
 * still be taken. The "reply" column shows only when an answer takes a typed
 * reply, which `signal act --text-stdin` sends.
 */
const renderAnswerTable = (
  actions: ReadonlyArray<NotificationAction | SignalAction>,
): ReadonlyArray<string> =>
  renderTable(
    actions.map((action) => ({
      id: action.id,
      label: action.label,
      ...(action.describeLine === undefined
        ? {}
        : { does: formatDescribeLine(action.describeLine) }),
      ...(action.field === undefined ? {} : { reply: action.field.placeholder }),
      ...(action.description === undefined ? {} : { description: action.description }),
    })),
  );

/**
 * Returns a notification as a row of `notification list`: its id, kind,
 * title, status, the labels of its answers, and its age. The body, the
 * producer and what each answer does are left to `notification read`,
 * because they do not fit on one line.
 */
const summarizeNotification = (notification: Notification, now: Date): Record<string, unknown> => ({
  id: notification.id,
  kind: notification.kind,
  title: notification.title,
  status: notification.status,
  answers: notification.actions.map((action) => action.label).join(" / "),
  age: formatAge(notification.createdAt, now),
});

/** Returns the rows of `notification list` as a table. */
const renderNotificationList = (
  notifications: ReadonlyArray<Notification>,
): ReadonlyArray<string> => {
  const now = new Date();
  return renderTable(notifications.map((notification) => summarizeNotification(notification, now)));
};

/**
 * Returns the lines printed for `notification read`: the notification's fields
 * as key-value lines, then its markdown body and its answers under their own
 * headings. The body and the answers are left out when there are none.
 */
const renderNotification = (notification: Notification): ReadonlyArray<string> => {
  const { body, actions, ...fields } = notification;
  return [
    ...renderKeyValues(fields),
    ...(body === undefined ? [] : ["", "body", ...body.split("\n")]),
    ...(actions.length === 0 ? [] : ["", "answers", ...renderAnswerTable(actions)]),
  ];
};

/**
 * Returns the line printed after `notification act`: how the decision was
 * resolved. `notification.act` returns only a resolved decision, because a
 * failed operation fails the call instead. When an answer resolved the
 * decision, the line names that answer by its label. When the decision was
 * resolved another way first, such as withdrawn because its question stopped
 * existing, the line describes that resolution, so it never names an answer
 * that did not run.
 */
const renderNotificationDecided = (
  notification: Notification & { readonly resolution: Resolution },
): ReadonlyArray<string> => {
  const { resolution } = notification;
  const taken =
    resolution.kind === "decided"
      ? notification.actions.find((action) => action.id === resolution.actionId)
      : undefined;
  const outcome = taken === undefined ? describeResolution(resolution) : `decided: ${taken.label}`;
  return [`notification ${formatCell(notification.id)} ${outcome}`];
};

/**
 * Returns a signal as a row of `signal list`: its id, kind, priority, title,
 * who waits on the user, where the question is asked, and its age. The
 * blocks and the actions are left to `signal read`, because they do not fit
 * on one line.
 */
const summarizeSignal = (signal: Signal, now: Date): Record<string, unknown> => ({
  id: signal.id,
  kind: signal.kind,
  priority: signal.priority,
  title: signal.title,
  asker: signal.asker,
  place: signal.place,
  age: formatAge(signal.createdAt, now),
});

/** Returns the rows of a page of `signal list` as a table. */
const renderSignalList = (signals: ReadonlyArray<Signal>): ReadonlyArray<string> => {
  const now = new Date();
  return renderTable(signals.map((signal) => summarizeSignal(signal, now)));
};

/**
 * Returns the lines printed for `signal read`: the signal's fields as
 * key-value lines, including where it came from and how it was resolved,
 * then its blocks as text and its actions as a table, each under its own
 * heading. A heading is left out when there is nothing under it.
 */
const renderSignal = (signal: Signal): ReadonlyArray<string> => {
  const { blocks, actions, ...fields } = signal;
  return [
    ...renderKeyValues(fields),
    ...(blocks.length === 0 ? [] : ["", "blocks", ...formatBlocksAsText(blocks).split("\n")]),
    ...(actions.length === 0 ? [] : ["", "actions", ...renderAnswerTable(actions)]),
  ];
};

/** A signal as `signal.act` and `signal.withdraw` return it: always resolved. */
type ResolvedSignal = Signal & { readonly resolution: SignalResolution };

/**
 * Returns the line printed after `signal act` and `signal withdraw`: how the
 * signal was resolved and the outcome line the Done list shows, such as
 * "signal 0b1c2d3e decided: Approved #1293". Both operations return only a
 * resolved signal, because a failed call returns an error instead.
 */
const renderSignalResolved = (signal: ResolvedSignal): ReadonlyArray<string> => [
  `signal ${formatCell(signal.id)} ${signal.resolution.kind}: ${signal.resolution.outcome}`,
];

/**
 * Returns the lines printed after `signal hand-off`: the resolved signal's
 * line, then the run it started and the command that subscribes to it, as
 * after `run start`. The run's id is on the signal's resolution, where
 * `signal.handOff` always records it. The type makes it optional because the
 * resolution of any other answer has none, so a signal without it prints only
 * its own line.
 */
const renderSignalHandedOff = (signal: ResolvedSignal): ReadonlyArray<string> => {
  const runId = signal.resolution.runId;
  return runId === undefined
    ? renderSignalResolved(signal)
    : [...renderSignalResolved(signal), ...renderRunStarted({ runId })];
};

/**
 * Returns the lines printed after `signal done`: one line per signal the
 * command changed, such as "signal 0b1c2d3e done", then one per signal it skipped
 * because the signal was already resolved. A call that changed nothing and
 * skipped nothing prints one line saying so, because no output at all reads
 * like a failure.
 */
const renderSignalsMoved = (
  verb: string,
  changed: ReadonlyArray<string>,
  skipped: ReadonlyArray<SkippedSignal>,
): ReadonlyArray<string> => {
  const lines = [
    ...changed.map((id) => `signal ${formatCell(id)} ${verb}`),
    ...skipped.map(({ signalId }) => `signal ${formatCell(signalId)} skipped: already resolved`),
  ];
  return lines.length === 0 ? [`no signal ${verb}`] : lines;
};

/**
 * Returns the line printed after `signal raise`, with the new signal's full
 * id. The caller is usually an agent that keeps the id to withdraw the signal
 * later, and a full id never needs resolving.
 */
const renderSignalRaised = (result: SignalRaiseResult): ReadonlyArray<string> => [
  `signal ${result.signalId} raised`,
];

/**
 * Returns the lines of `harness list`: the generic table, with the newest
 * release of each harness as a `latest` column holding the version of its last
 * good read, empty until a read of the publisher has succeeded. The column sits before the
 * wide JSON cells, so it stays in view. The error of a failed read is left to
 * `--json`.
 */
const renderHarnessList = (harnesses: ReadonlyArray<Harness>): ReadonlyArray<string> =>
  renderTable(
    harnesses.map((harness) => ({
      id: harness.id,
      displayName: harness.displayName,
      binaryName: harness.binaryName,
      latest: harness.latestRelease.lastGoodRead?.version ?? "",
      declared: harness.declared,
      runs: harness.runs,
      runners: harness.runners,
    })),
  );

/**
 * Returns the lines of `provider-account list`: a table of the short fields of
 * each Provider Account. `failedAt` is when the provider refused the account's
 * credential, empty when it did not; the refusal's message is left out because
 * it can be long. Usage, Capability Snapshots, readiness and the catalog's
 * state are left out on purpose: the generic table pads every column to its
 * widest cell, and one snapshot holds a whole model catalog (over 100 KB), so
 * every row would be that wide. They are in `provider-account read` and
 * `--json`.
 */
const renderProviderAccountList = (
  accounts: ReadonlyArray<ProviderAccount>,
): ReadonlyArray<string> =>
  renderTable(
    accounts.map((account) => ({
      id: account.id,
      providerId: account.providerId,
      kind: account.kind,
      label: account.label,
      identity: account.identity,
      planLabel: account.planLabel,
      defaultHarnessId: account.defaultHarnessId,
      expiresAt: account.expiresAt,
      modelCount: account.modelCount,
      failedAt: account.failure?.failedAt ?? "",
    })),
  );

/** Returns the lines for the items of a page, or for every item of an `--all` read. */
type ItemsRenderer = (items: ReadonlyArray<Record<string, unknown>>) => ReadonlyArray<string>;

/**
 * Returns a runner with its `problems` replaced by how many there are, so a
 * list shows that a machine needs a look without a line of JSON per problem.
 * `runner read` shows the problems themselves.
 */
const countProblems = (runner: Runner): Record<string, unknown> => ({
  ...runner,
  problems: runner.problems.length,
});

/**
 * Returns an MCP Server with its `tools` replaced by how many there are. Each
 * tool carries its whole description, so the tools themselves would make one
 * line of tens of kilobytes per server, and pad every other row to it.
 * `mcp-server read` lists them, and `--json` keeps them.
 */
const countTools = (server: McpServer): Record<string, unknown> => ({
  ...server,
  tools: server.tools.length,
});

/**
 * The commands whose items are not printed as the generic table, by command
 * id. The derived client decoded each item with the operation's schema, so the
 * items of `run.query` are run summaries, those of `trigger.query` are
 * triggers, and so on.
 */
const ITEMS_RENDERERS: Partial<Record<OperationId, ItemsRenderer>> = {
  "transcript.read": renderTranscript,
  "run.query": (items) => renderRunList(items as ReadonlyArray<RunSummary>),
  "trigger.query": (items) => renderTriggerList(items as ReadonlyArray<Trigger>),
  "notification.query": (items) =>
    renderNotificationList(items as unknown as ReadonlyArray<Notification>),
  "session.query": (items) =>
    renderTable((items as unknown as ReadonlyArray<Session>).map(summarizeSession)),
  "session.querySubagents": (items) =>
    renderSubagentList(items as unknown as ReadonlyArray<Subagent>),
  "input.query": (items) => renderInputList(items as unknown as ReadonlyArray<Input>),
  "signal.query": (items) => renderSignalList(items as unknown as ReadonlyArray<Signal>),
  // The rule's text already names its kind and every value it matches, so
  // the match itself is left to `--json`.
  "ignoreRule.query": (items) =>
    renderTableColumns(items, ["id", "kind", "caughtCount", "lastCaughtAt", "text"]),
  "discussion.query": (items) =>
    renderDiscussionList(items as unknown as ReadonlyArray<DiscussionSummary>),
  // The repository by its name, never its Resource id alone (spec 19 section 3.5).
  "wikiPage.query": (items) =>
    renderTableColumns(items, ["id", "repository", "slug", "revision", "updatedAt", "title"]),
  "skill.query": (items) => renderSkillList(items as unknown as ReadonlyArray<Skill>),
  "harness.query": (items) => renderHarnessList(items as unknown as ReadonlyArray<Harness>),
  "providerAccount.query": (items) =>
    renderProviderAccountList(items as unknown as ReadonlyArray<ProviderAccount>),
  "runner.query": (items) =>
    renderTable((items as unknown as ReadonlyArray<Runner>).map(countProblems)),
  "mcpServer.query": (items) =>
    renderTable((items as unknown as ReadonlyArray<McpServer>).map(countTools)),
};

/**
 * Returns the lines printed after `session spawn`: the session, the access
 * mode fallback when the session runs in another mode than it asked for, and
 * a hint with the command that reads its transcript. The hint is the only one
 * this build prints after a command. A caller who has just spawned a session
 * wants to watch it. The hint does not suggest a subscription on the session:
 * no platform event about a session is emitted yet, so the controller would
 * reject it. It points at the transcript, which the caller can already read.
 * `transcript read` returns the rows so far and does not follow the session,
 * so the hint uses "read", not "watch".
 */
const renderSpawnedSession = (session: Session): ReadonlyArray<string> => {
  const fallback = describeAccessModeFallback(session.requestedAccessMode, session.accessMode);
  return [
    ...renderSession(session),
    ...(fallback === undefined ? [] : ["", fallback]),
    "",
    `read what it has done so far with \`hercule transcript read ${formatCell(session.id)}\``,
  ];
};

/**
 * Returns a workflow's source unchanged, so the output can be edited and
 * piped back into `workflow update`. The CLI ends each printed line with
 * `\n`. If the source's first line break is `\r\n`, a `\r` is added at the
 * end, so the output ends in `\r\n` and a CRLF file comes back byte for byte.
 */
const renderWorkflowSource = ({ source }: Workflow): ReadonlyArray<string> => [
  /^[^\n]*\r\n/.test(source) ? `${source}\r` : source,
];

/**
 * Returns the paste-ready `hercule promote` command for the new machine, then
 * the token's expiry. The command is one line so it can be copied as-is.
 *
 * `--from` is the URL the CLI reached the controller at. A loopback URL
 * reaches nothing from another machine, so in its place the command holds a
 * placeholder, and a last line asks the user to fill it in.
 */
const renderPromotionToken = (
  result: MintedPromotionToken,
  controllerUrl: string,
): ReadonlyArray<string> => {
  const reachable = !isLoopbackHost(new URL(controllerUrl).hostname);
  return [
    `hercule promote --from ${reachable ? controllerUrl : "<this-controller-url>"} --token ${result.token}`,
    `expires ${result.expiresAt}`,
    ...(reachable
      ? []
      : ["replace <this-controller-url> with the URL the new machine reaches this controller at"]),
  ];
};

/**
 * Returns how human output names the actor of a Post or a Wiki revision:
 * `session <id tail>`, `run <id tail>`, `plugin <id>`, `user` or `system`.
 * The tail is the one the CLI accepts back as an argument.
 */
export const formatActor = (actor: string): string => {
  const colon = actor.indexOf(":");
  if (colon === -1) return actor;
  const kind = actor.slice(0, colon);
  const id = actor.slice(colon + 1);
  return `${kind} ${CANONICAL_ID.test(id) ? toIdTail(id) : id}`;
};

/**
 * Returns a Discussion as a row of `discussion list`. The repository is
 * printed rather than the Resource's id, because a `worker` session cannot
 * look the id up.
 */
const summarizeDiscussion = (
  discussion: DiscussionSummary,
  now: Date,
): Record<string, unknown> => ({
  id: discussion.id,
  repository: discussion.repository,
  kind: discussion.kind,
  subject: discussion.subject,
  posts: discussion.postCount,
  files: discussion.sharedFileCount,
  lastPost: formatAge(discussion.lastPostAt, now),
});

/** Returns the rows of a page of `discussion list` as a table. */
const renderDiscussionList = (
  discussions: ReadonlyArray<DiscussionSummary>,
): ReadonlyArray<string> => {
  const now = new Date();
  return renderTable(discussions.map((discussion) => summarizeDiscussion(discussion, now)));
};

/**
 * Returns the lines of one Post: `posted <time>`, then its text between the
 * lines `--- post <id> by <actor> ---` and `--- end of post ---`. The marker
 * lines show an agent where another agent's words start and end. The Post's
 * id is printed whole because `discussion read --from` takes only a full id.
 *
 * The text is written by another agent, so it could hold a line that looks
 * like a marker and fake the end of the Post. `escapeMarkerLines` removes
 * its terminal controls and puts a backslash before every line that starts
 * with `---`, so no line of the text can equal a marker.
 */
const renderPost = (post: Post): ReadonlyArray<string> => [
  `posted ${post.createdAt}`,
  `--- post ${post.id} by ${formatActor(post.actor)} ---`,
  escapeMarkerLines(post.text),
  "--- end of post ---",
];

/**
 * Returns the lines printed for `discussion read`: the Discussion's subject,
 * repository and kind, its shared files with the tails of the sessions that
 * edited each one, then each Post, oldest first, with a blank line before it.
 */
const renderDiscussion = ({ discussion, posts }: DiscussionWithPosts): ReadonlyArray<string> => [
  ...renderKeyValues({
    id: discussion.id,
    subject: discussion.subject,
    repository: discussion.repository,
    kind: discussion.kind,
  }),
  ...(discussion.sharedFiles.length === 0
    ? []
    : [
        "",
        "shared files",
        ...renderTableColumns(
          discussion.sharedFiles.map(({ path, sessionIds }) => ({ path, sessions: sessionIds })),
          ["path", "sessions"],
        ),
      ]),
  ...posts.flatMap((post) => ["", ...renderPost(post)]),
];

/**
 * Returns the line printed after `discussion create`, with the new
 * Discussion's full id, which the caller keeps to post there later.
 */
const renderDiscussionCreated = ({ discussion }: DiscussionCreated): ReadonlyArray<string> => [
  `discussion ${discussion.id} created in ${discussion.repository}`,
];

/**
 * Returns the line printed after `task link` or `task unlink`. It says
 * whether the call changed anything, because a call with nothing to do
 * succeeds and the person should know it did nothing.
 */
const renderTaskEntityLinked = (
  { task, changed }: TaskChangeResult,
  words: { readonly done: string; readonly nothing: string },
): ReadonlyArray<string> => [`task ${toIdTail(task.id)}: ${changed ? words.done : words.nothing}`];

/**
 * Returns the lines of `entity group`: the label, one line per member (the
 * ref, then its title or "restricted", then the words "Last known state - ..."
 * for a member that lost access), then one line per link with who claims it
 * (`source <plugin>`, `you`, or `agent <name>` for an agent's link, such as
 * triage's). A cut group says so on the last line.
 */
const renderInboxGroup = (group: InboxGroupDetail): ReadonlyArray<string> => [
  `group  ${group.label} (${String(group.members.length)} ${group.members.length === 1 ? "thing" : "things"})`,
  ...group.members.map((member) =>
    [
      `  ${member.ref}`,
      member.restricted ? "restricted" : (member.title ?? ""),
      describeLostAccess(member.access),
    ]
      .filter((part) => part !== undefined)
      .join("  ")
      .trimEnd(),
  ),
  ...(group.links.length === 0 ? [] : ["links"]),
  ...group.links.map((link) => {
    const by =
      link.claim.type === "source"
        ? `source ${link.claim.plugin ?? ""}`.trim()
        : link.claim.type === "agent"
          ? `agent ${link.claim.agentName ?? link.claim.actor ?? ""}`.trim()
          : "you";
    const also = link.claim.type !== "person" && link.hasPersonClaim ? ", you too" : "";
    return `  ${link.fromRef} - ${link.toRef}  ${by}${also}`;
  }),
  ...(group.complete ? [] : ["the group is larger than this reply: members or links were cut"]),
];

/** Returns the line printed after `discussion post`, with the new Post's full id. */
const renderPosted = (post: Post): ReadonlyArray<string> => [
  `post ${post.id} added to discussion ${formatCell(post.discussionId)}`,
];

/**
 * Returns a memory document's body as it is stored, so an agent reads exactly
 * what it would write back. An empty document prints one line saying so,
 * because no output at all reads like a failure.
 */
const renderMemoryBody = ({ name, body }: MemoryDocument): ReadonlyArray<string> =>
  body === "" ? [`${name} is empty`] : [body];

/**
 * Returns one line saying which document changed, its new version, which a
 * later write can pass as `--expected-version`, and how full it is now.
 */
const renderMemorySaved = (
  verb: string,
  { name, size, version }: MemoryDocument,
): ReadonlyArray<string> => [
  `${verb} ${name} (version ${String(version)}): ${formatMemoryUsage(size, chooseMemoryCap(name))} characters`,
];

/**
 * Returns a Wiki Page as `wiki-page read` prints it: its title, summary and
 * revision, and for an archived page who archived it, when and why; then its
 * body between two marker lines, then one line per listed revision. The markers show an agent where text another agent wrote starts
 * and ends (spec 19 section 3.5).
 */
const renderWikiPage = ({ page, revisions }: WikiPageWithRevisions): ReadonlyArray<string> => {
  // The revisions are listed newest first, so the first is the current one.
  const current = revisions[0]?.revision ?? page.revision;
  const older = (revisions.at(-1)?.revision ?? 1) - 1;
  return [
    ...renderKeyValues({
      repository: page.repository,
      title: page.title,
      summary: page.summary,
      revision:
        page.revision === current
          ? String(page.revision)
          : `${String(page.revision)}, not the current one (${String(current)})`,
      // The reason is text another agent wrote, so it is kept on its one line.
      ...(page.archived === undefined
        ? {}
        : {
            archived: `${page.archived.at} by ${formatActor(page.archived.by)}: ${keepOnOneLine(page.archived.reason)}`,
          }),
    }),
    "",
    `--- wiki page ${page.slug}, revision ${String(page.revision)}, by ${formatActor(page.updatedBy)} ---`,
    escapeMarkerLines(page.body),
    "--- end of page ---",
    "",
    "revisions",
    ...revisions.map(
      ({ revision, at, actor, title }) =>
        `  ${String(revision)}  ${at}  ${formatActor(actor)}  ${keepOnOneLine(title)}`,
    ),
    // Only the newest revisions are listed; the older ones are still readable.
    ...(older > 0 ? [`  and ${String(older)} older; read one with --revision <n>`] : []),
  ];
};

/**
 * Returns the line printed after `wiki-page create` and `update`: the page,
 * its repository and the revision just written, which the next update passes
 * as `--expected-revision`.
 */
const renderWikiPageWritten = (page: WikiPage): ReadonlyArray<string> => [
  `wrote wiki page ${page.slug} (${formatCell(page.id)}) in ${page.repository}: revision ${String(page.revision)}`,
];

/**
 * Returns the line printed after `wiki-page archive`: the page, its
 * repository, and how to bring it back. The command to copy carries the full
 * id, so it needs no listing to resolve and no `wiki.read`.
 */
const renderWikiPageArchived = (page: WikiPageSummary): ReadonlyArray<string> => [
  `archived wiki page ${page.slug} (${formatCell(page.id)}) in ${page.repository}; bring it back with \`hercule wiki-page restore ${page.id}\``,
];

/** Returns the line printed after `wiki-page restore`: the page, its repository and its revision. */
const renderWikiPageRestored = (page: WikiPageSummary): ReadonlyArray<string> => [
  `restored wiki page ${page.slug} (${formatCell(page.id)}) in ${page.repository}: revision ${String(page.revision)}`,
];

/** Returns each matching document's name, with its snippets indented under it. */
const renderMemoryMatches = (matches: ReadonlyArray<MemoryMatch>): ReadonlyArray<string> =>
  matches.length === 0
    ? ["no results"]
    : matches.flatMap(({ name, snippets }) => [
        name,
        ...snippets.map((snippet) => `  ${keepOnOneLine(snippet)}`),
      ]);

/**
 * Returns what waits to be applied to a skill, as `skill list` and `skill
 * read` print it: "update", "2 proposed", both joined by ", ", or "" when
 * nothing waits.
 */
const describeSkillWaiting = (skill: Skill): string =>
  [
    ...(skill.availableRevisionHash === null ? [] : ["update"]),
    ...(skill.proposedCount === 0 ? [] : [`${String(skill.proposedCount)} proposed`]),
  ].join(", ");

/**
 * Returns the Skill Library as `skill list` prints it: one row per skill
 * with its name, where it comes from, the size of its current revision, and
 * its status: what waits to be applied, then "check failed" when its last
 * update check failed, as the desktop list marks it. The check's error is
 * left to `skill read`, because a table row holds one short line. The size
 * is empty for a skill that exists only as proposed revisions.
 */
const renderSkillList = (skills: ReadonlyArray<Skill>): ReadonlyArray<string> =>
  renderTable(
    skills.map((skill) => ({
      name: skill.name,
      source: describeSkillSource(skill.source),
      size:
        skill.currentFileCount === null || skill.currentSizeBytes === null
          ? ""
          : formatSkillSize(skill.currentFileCount, skill.currentSizeBytes),
      status: [describeSkillWaiting(skill), ...(skill.checkError === null ? [] : ["check failed"])]
        .filter((part) => part !== "")
        .join(", "),
    })),
  );

/**
 * Returns the branches of a repo as one table, the local branches first, each
 * kind newest first as the runner sorted them. A note after the table says
 * why nothing could be listed, or that more branches match than are shown.
 */
const renderResourceBranches = (answer: ResourceBranches): ReadonlyArray<string> => {
  const rows = [
    ...answer.local.map((name) => ({ kind: "local", name })),
    ...answer.remote.map((name) => ({ kind: "remote", name })),
  ];
  const notes = [
    ...(answer.unavailableReason === undefined
      ? []
      : [`no branches listed: ${answer.unavailableReason}`]),
    ...(answer.truncated
      ? ["more branches match; narrow the list with --text or raise --max"]
      : []),
  ].map((note) => `note: ${note}`);
  return [...renderTable(rows), ...(notes.length === 0 ? [] : ["", ...notes])];
};

/**
 * Returns the skills of `session skill list` and `session skill preview` as
 * the generic table, then one note for each skill folder that is not offered
 * and one for the reason the list may be incomplete. The notes are printed
 * because a missing skill must not look like one that was never there.
 */
const renderSessionSkillList = (answer: SessionSkillList): ReadonlyArray<string> => {
  const notes = [
    ...answer.skipped.map((each) => `skipped ${each.path}: ${each.reason}`),
    ...(answer.incompleteReason === undefined
      ? []
      : [`skills may be missing: ${answer.incompleteReason}`]),
  ].map((note) => `note: ${note}`);
  return [...renderTable(answer.items), ...(notes.length === 0 ? [] : ["", ...notes])];
};

/**
 * Returns one line per Skill Revision, indented under a heading: its full
 * hash, which every operation that names a revision takes, how it arrived,
 * and when and by whom it was last applied.
 */
const renderSkillRevisions = (
  heading: string,
  revisions: ReadonlyArray<SkillRevision>,
): ReadonlyArray<string> =>
  revisions.length === 0
    ? []
    : [
        "",
        heading,
        ...revisions.map((revision) =>
          [
            `  ${revision.revisionHash}  ${describeSkillRevisionOrigin(revision.origin)}`,
            ...(revision.appliedAt === null ? [] : [`applied ${revision.appliedAt}`]),
            ...(revision.appliedBy === null ? [] : [`by ${formatActor(revision.appliedBy)}`]),
          ].join("  "),
        ),
      ];

/**
 * Returns a skill as `skill read` prints it: its name, source, current
 * revision and what waits, when its last update check ended and that check's
 * error, if it failed (both only for a GitHub source), the warning lines for its approval effects, its
 * files, its `SKILL.md` between two marker lines, then its history and the
 * revisions waiting to be applied. The markers show an agent where text from
 * the skill's author starts and ends, so the `---` lines of the frontmatter
 * are escaped as `\---`, as `wiki-page read` escapes them.
 */
const renderSkillDetail = (detail: SkillDetail): ReadonlyArray<string> => {
  const { skill } = detail;
  return [
    ...renderKeyValues({
      name: skill.name,
      source: describeSkillSourceInFull(skill.source),
      revision: skill.currentRevisionHash ?? "none applied yet",
      waiting: describeSkillWaiting(skill),
      ...(skill.source.kind === "github" ? { checked: skill.lastCheckedAt ?? "not yet" } : {}),
      ...(skill.checkError === null ? {} : { "check error": skill.checkError }),
    }),
    ...listSkillApprovalWarnings(skill.name, skill.currentApprovalEffects),
    ...(detail.files.length === 0
      ? []
      : [
          "",
          "files",
          ...renderTableColumns(
            detail.files.map((file) => ({ ...file, size: formatBytes(file.sizeBytes) })),
            ["mode", "size", "path"],
          ).map((line) => `  ${line}`),
        ]),
    ...(detail.skillMd === null
      ? []
      : [
          "",
          `--- SKILL.md of ${skill.name} ---`,
          escapeMarkerLines(detail.skillMd),
          "--- end of SKILL.md ---",
        ]),
    ...renderSkillRevisions("history", detail.history),
    ...renderSkillRevisions(
      "update",
      detail.availableRevision === null ? [] : [detail.availableRevision],
    ),
    ...renderSkillRevisions("proposed", detail.proposedRevisions),
  ];
};

/**
 * Returns one line per skill of a skill folder command, then a line for the
 * skill that stopped the command, if one did, then the lock file line when a
 * `.skill-lock.json` could not be read:
 *
 * - a skill the controller took: `grilling: created`, `revised`,
 *   `proposed` or `unchanged`, with one indented warning line under it per approval effect
 *   its current revision now has (none under `proposed`: a proposal changes
 *   no current revision);
 * - a refused skill: `teach: refused: ` and why, with each issue of a
 *   validation error indented under it;
 * - the skill that stopped the command: `teach: refused, so the command
 *   stopped: ` and the controller's message, or `teach: failed, so the command
 *   stopped: ` and the error, such as a controller that cannot be reached.
 */
const renderSentSkills = (outcome: Extract<Outcome, { kind: "skills" }>): ReadonlyArray<string> => {
  const { stopped } = outcome;
  return [
    ...outcome.skills.flatMap((skill) => {
      if ("answer" in skill) {
        return [
          `${skill.name}: ${skill.answer.result}`,
          // A proposal changes no current revision, so the current revision's
          // approval effects are not what was proposed.
          ...(skill.answer.result === "proposed"
            ? []
            : listSkillApprovalWarnings(skill.name, skill.answer.skill.currentApprovalEffects).map(
                (warning) => `  ${warning}`,
              )),
        ];
      }
      const { refusal } = skill;
      if (typeof refusal === "string") return [`${skill.name}: refused: ${refusal}`];
      return [`${skill.name}: refused: ${refusal.message}`, ...indentIssues(refusal)];
    }),
    ...(stopped === null
      ? []
      : stopped.error instanceof ApiError
        ? [
            `${stopped.name}: refused, so the command stopped: ${stopped.error.message}`,
            ...indentIssues(stopped.error),
          ]
        : [`${stopped.name}: failed, so the command stopped: ${readErrorMessage(stopped.error)}`]),
    ...(outcome.lockFileProblem === null ? [] : [outcome.lockFileProblem]),
  ];
};

/**
 * Returns the line printed for a Skill that `skill apply` or `skill
 * apply-updates` changed, `grilling: applied <hash>`, with one indented
 * warning line under it per approval effect its current revision now has.
 */
const renderSkillApplied = (skill: Skill): ReadonlyArray<string> => [
  `${skill.name}: applied ${skill.currentRevisionHash ?? ""}`,
  ...listSkillApprovalWarnings(skill.name, skill.currentApprovalEffects).map(
    (warning) => `  ${warning}`,
  ),
];

/**
 * Returns the lines of one file of `skill diff`: a heading with how the file
 * changed, worded as the Skills screen words it, and its path, then its patch
 * with every line indented by two spaces, or one indented line saying why the
 * patch is left out. The heading of an added or modified file also gives its
 * mode in the revision, so a script that turns executable is seen. A file
 * whose mode alone changed has an empty patch, so only its heading is
 * printed. The patch is text from the skill's author, and the indent keeps
 * any of its lines from passing for a heading.
 */
const renderSkillFileChange = (file: SkillFileChange): ReadonlyArray<string> => {
  const showsMode = file.change === "added" || file.change === "modified";
  const heading = `${describeSkillFileChange(file)}: ${file.path}${showsMode ? `, mode ${file.mode ?? ""}` : ""}`;
  if (file.patchOmitted !== null) return [heading, `  ${describeOmittedPatch(file.patchOmitted)}`];
  if (file.patch === null) return [heading];
  return [heading, ...readSkillPatchLines(file.patch, Infinity).map(({ text }) => `  ${text}`)];
};

/**
 * Returns a waiting revision's diff as `skill diff` prints it: one warning
 * line per approval effect the revision has, then each changed file, with a
 * blank line between the parts. The answer does not hold the skill's name,
 * and the revision is not applied yet, so the warning lines are worded as a
 * skill's page words them under "What it changes": "After the update, lets
 * tools run without asking: `Bash(git:*)`".
 */
const renderSkillRevisionDiff = ({
  approvalEffects,
  files,
}: SkillRevisionDiff): ReadonlyArray<string> => {
  const warnings = listSkillApprovalEffectLines(approvalEffects, "afterUpdate").map(
    ({ text, tools }) => (tools.length === 0 ? text : `${text} \`${tools.join(" ")}\``),
  );
  const parts = [
    warnings,
    ...(files.length === 0
      ? [["no file differs from the current revision"]]
      : files.map(renderSkillFileChange)),
  ].filter((part) => part.length > 0);
  return parts.flatMap((part, index) => (index === 0 ? part : ["", ...part]));
};

/**
 * Returns a path as the CLI prints it: as it is, or as a JSON string when it
 * holds a control character, a quote, a backslash or ` -> `. Git allows a tab
 * or a line break in a file name, and printed raw it would break the table
 * or read as two files; the JSON form can be read back exactly, as git's own
 * quoted paths can.
 */
const formatPathForTerminal = (path: string): string =>
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f"\\]| -> /.test(path) ? JSON.stringify(path) : path;

/**
 * Returns the text of a Changed File's path: `old -> new` for a rename, else
 * the path, each written by `formatPathForTerminal`.
 */
const formatChangedPath = (file: ChangedFile): string =>
  file.previousPath === null
    ? formatPathForTerminal(file.path)
    : `${formatPathForTerminal(file.previousPath)} -> ${formatPathForTerminal(file.path)}`;

/**
 * Returns a checkout's changes as `workspace changes` prints them: a line
 * with the scope, the base and head commits and the totals, then a table of
 * the files, then the commits of a `branch` scope, newest first. A list the
 * runner cut ends with a line that says so.
 */
const renderWorkspaceChanges = (changes: WorkspaceChanges): ReadonlyArray<string> => {
  const scope =
    changes.scope.kind === "commit" ? `commit ${changes.scope.sha}` : changes.scope.kind;
  const files = changes.files.map((file) => ({
    change: file.change,
    path: formatChangedPath(file),
    added: file.binary ? "-" : String(file.additions),
    removed: file.binary ? "-" : String(file.deletions),
  }));
  return [
    `scope ${scope}, base ${changes.base ?? "none"}, head ${changes.head ?? "none"}`,
    `${String(changes.files.length)} ${changes.files.length === 1 ? "file" : "files"}, +${String(changes.additions)} -${String(changes.deletions)}`,
    "",
    ...(files.length === 0 ? ["no changed files"] : renderTable(files, String)),
    ...(changes.commits.length === 0
      ? []
      : [
          "",
          ...changes.commits.map(
            (commit) => `${commit.sha.slice(0, 12)}  ${keepOnOneLine(commit.subject)}`,
          ),
        ]),
    ...(changes.truncated
      ? ["", "the list is cut: the runner left some files or commits out"]
      : []),
  ];
};

/**
 * Returns a File Diff as `workspace diff` prints it: the patch as it is, so
 * the output can be applied with `git apply`, or one line saying why the
 * patch was left out.
 */
const renderFileDiff = (file: FileDiff): ReadonlyArray<string> =>
  file.patch === null
    ? [`${formatChangedPath(file)}: ${describeOmittedPatch(file.patchOmitted ?? "tooLarge")}`]
    : file.patch.replace(/\n$/, "").split("\n");

/**
 * Returns a page of a change's files as `entity changes` prints it: the base
 * and head commits and the totals of the whole change, then each file with
 * its patch indented by two spaces, or one indented line saying why its
 * patch is left out. The patch was written outside Hercule, and the indent
 * keeps any of its lines from passing for a heading. A page with a next page
 * ends with the cursor to read it; a cut list ends with a line that says so.
 */
const renderEntityChanges = (changes: EntityChanges): ReadonlyArray<string> => [
  `base ${changes.base}, head ${changes.head}`,
  `${String(changes.files.length)} ${changes.files.length === 1 ? "file" : "files"} on this page, +${String(changes.additions)} -${String(changes.deletions)} over the whole change`,
  ...changes.files.flatMap((file) => [
    "",
    `${file.change}: ${formatChangedPath(file)}${file.binary ? "" : `, +${String(file.additions)} -${String(file.deletions)}`}`,
    ...(file.patch === null
      ? [`  ${describeOmittedPatch(file.patchOmitted ?? "tooLarge")}`]
      : file.patch
          .replace(/\n$/, "")
          .split("\n")
          .map((line) => `  ${line}`)),
  ]),
  ...(changes.nextCursor === undefined
    ? []
    : ["", `more files: read the next page with --cursor ${changes.nextCursor}`]),
  ...(changes.truncated
    ? ["", "the list is cut: the source stopped listing files before the change's end"]
    : []),
];

/** The most lines of a thread's hunk `entity review-threads` prints: its end, which holds the commented line. */
const PRINTED_HUNK_LINES = 4;

/**
 * Returns the words for the lines a review thread is about: `line 12` or
 * `lines 10-12`, numbered as written for an outdated thread, or `the whole
 * file` for a thread on no line.
 */
const describeThreadLines = (thread: ReviewThread): string => {
  const end = thread.line ?? thread.originalLine;
  if (end === null) return "the whole file";
  const lines =
    thread.startLine === null || thread.startLine === end
      ? `line ${String(end)}`
      : `lines ${String(thread.startLine)}-${String(end)}`;
  return thread.line === null ? `outdated, written on ${lines}` : lines;
};

/**
 * Returns a change's review threads as `entity review-threads` prints them:
 * for each, a heading with whether it is open, its file, side and lines,
 * then the end of the hunk it was written on, then its comments with their
 * authors and times, then the first comment's address. Everything under a
 * heading is indented: it was written outside Hercule, and the indent keeps
 * any of its lines from passing for a heading.
 */
const renderEntityReviewThreads = (reply: EntityReviewThreads): ReadonlyArray<string> => [
  ...(reply.threads.length === 0 ? ["no review threads"] : []),
  ...reply.threads.flatMap((thread, index) => [
    ...(index === 0 ? [] : [""]),
    `${thread.resolved ? "resolved" : "open"}: ${formatPathForTerminal(thread.path)}, ${thread.side} side, ${describeThreadLines(thread)}`,
    ...thread.diffHunk
      .split("\n")
      .slice(-PRINTED_HUNK_LINES)
      .map((line) => `  | ${line}`),
    ...thread.comments.flatMap((comment) => [
      `  ${comment.author.name} at ${comment.createdAt}:`,
      ...comment.body.split("\n").map((line) => `    ${line}`),
    ]),
    `  ${thread.comments[0]?.url ?? ""}`,
  ]),
  ...(reply.truncated
    ? ["", "more threads exist at the source: these are the newest, open ones first"]
    : []),
];

/** Returns the issues of a `validation` error, one indented line each, or none for another error. */
const indentIssues = (error: ApiError): ReadonlyArray<string> =>
  (readValidationIssues(error) ?? []).map((issue) => `  ${formatIssue(issue)}`);

/**
 * The commands whose single result is not printed as generic key-value lines,
 * by command id. The derived client decoded the result with the operation's
 * schema, so each renderer may read it as that schema's type.
 */
const VALUE_RENDERERS: Partial<
  Record<OperationId, (value: unknown, controllerUrl: string) => ReadonlyArray<string>>
> = {
  "workflowAction.query": (value) =>
    renderTable((value as ReadonlyArray<WorkflowAction>).map(summarizeWorkflowAction)),
  "discussion.read": (value) => renderDiscussion(value as DiscussionWithPosts),
  "discussion.create": (value) => renderDiscussionCreated(value as DiscussionCreated),
  "discussion.post": (value) => renderPosted(value as Post),
  "task.linkEntity": (value) =>
    renderTaskEntityLinked(value as TaskChangeResult, {
      done: "linked",
      nothing: "already links it, nothing changed",
    }),
  "task.unlinkEntity": (value) =>
    renderTaskEntityLinked(value as TaskChangeResult, {
      done: "taken away and kept away",
      nothing: "does not link it, nothing changed",
    }),
  "externalEntity.readInboxGroup": (value) => renderInboxGroup(value as InboxGroupDetail),
  // In arrival order each thing is printed by its position, which is what
  // --after takes; the other modes print as any reply does.
  "externalEntity.queryInbox": (value) => {
    const reply = value as InboxReply;
    if (reply.mode !== "arrivals") return renderKeyValues(reply);
    return reply.things.length === 0
      ? ["nothing arrived after this position"]
      : [
          ...renderTable(
            reply.things.map((thing) => ({
              position: `${String(thing.arrival)}:${thing.ref}`,
              noun: thing.noun,
              title: thing.title,
            })),
          ),
          ...(reply.more ? ["", "more arrived after these: --after the last position"] : []),
        ];
  },
  // A target in neither list was linked already; the reply does not name it.
  "externalEntity.link": (value) => {
    const { created, refused = [] } = value as EntityLinkResult;
    if (created.length === 0 && refused.length === 0) return ["Already linked. Nothing changed."];
    return [
      created.length === 0
        ? "Nothing was linked."
        : `Linked ${String(created.length)}: ${created.join(", ")}.`,
      ...(refused.length === 0
        ? []
        : [
            `Refused ${String(refused.length)}, which the user called Not related: ${refused.join(", ")}. Never link them again.`,
          ]),
    ];
  },
  "memory.list": (value) =>
    renderTableColumns(value as ReadonlyArray<MemoryEntry>, ["name", "size", "gist"]),
  "memory.search": (value) => renderMemoryMatches(value as ReadonlyArray<MemoryMatch>),
  "memory.read": (value) => renderMemoryBody(value as MemoryDocument),
  "memory.write": (value) => renderMemorySaved("wrote", value as MemoryDocument),
  "memory.append": (value) => renderMemorySaved("appended to", value as MemoryDocument),
  "wikiPage.read": (value) => renderWikiPage(value as WikiPageWithRevisions),
  "session.querySkills": (value) => renderSessionSkillList(value as SessionSkillList),
  "session.previewSkills": (value) => renderSessionSkillList(value as SessionSkillList),
  "resource.listBranches": (value) => renderResourceBranches(value as ResourceBranches),
  "skill.read": (value) => renderSkillDetail(value as SkillDetail),
  "skill.check": () => [
    "update check started; run `hercule skill list` later to see what it found",
  ],
  "skill.diff": (value) => renderSkillRevisionDiff(value as SkillRevisionDiff),
  "workspace.readChanges": (value) => renderWorkspaceChanges(value as WorkspaceChanges),
  "workspace.readFileDiff": (value) => renderFileDiff(value as FileDiff),
  "skill.apply": (value) => renderSkillApplied(value as Skill),
  "skill.applyUpdates": (value) => {
    const { items } = value as { readonly items: ReadonlyArray<Skill> };
    return items.length === 0 ? ["no updates to apply"] : items.flatMap(renderSkillApplied);
  },
  "wikiPage.create": (value) => renderWikiPageWritten(value as WikiPage),
  "wikiPage.update": (value) => renderWikiPageWritten(value as WikiPage),
  "wikiPage.archive": (value) => renderWikiPageArchived(value as WikiPageSummary),
  "wikiPage.restore": (value) => renderWikiPageRestored(value as WikiPageSummary),
  // A create or an update prints no source, because the caller has just sent it.
  "workflow.read": (value) => renderWorkflowSource(value as Workflow),
  "workflow.create": (value) => renderWorkflowSaveResult(value as WorkflowSaveResult),
  "workflow.update": (value) => renderWorkflowSaveResult(value as WorkflowSaveResult),
  "workflow.validate": (value) => renderWorkflowIssues(value as WorkflowIssues),
  "run.start": (value) => renderRunStarted(value as RunStarted),
  "run.rerun": (value) => renderRunStarted(value as RunStarted),
  "run.read": (value) => renderRun(value as Run, Date.now()),
  "run.cancel": (value) => renderRunCancelled(value as Run),
  "notification.read": (value) => renderNotification(value as Notification),
  "notification.act": (value) =>
    renderNotificationDecided(value as Notification & { readonly resolution: Resolution }),
  "signal.read": (value) => renderSignal(value as Signal),
  // The record's status by its label, and whether it is a change to review;
  // the facts, repository and URL are left to `entity read` and `--json`.
  "externalEntity.listForTask": (value) => {
    const { items } = value as TaskLinkedEntities;
    return items.length === 0
      ? ["no linked things"]
      : renderTable(
          items.map((item) => ({
            id: item.id,
            noun: item.noun,
            identifier: item.identifier,
            status: item.status?.label,
            access: item.access,
            review: item.hasChangeReview,
            title: item.title,
          })),
        );
  },
  "externalEntity.readChanges": (value) => renderEntityChanges(value as EntityChanges),
  "externalEntity.readReviewThreads": (value) =>
    renderEntityReviewThreads(value as EntityReviewThreads),
  "externalEntity.readBlocks": (value) => {
    const { blocks } = value as EntityBlocks;
    return blocks.length === 0 ? ["no blocks"] : formatBlocksAsText(blocks).split("\n");
  },
  "signal.raise": (value) => renderSignalRaised(value as SignalRaiseResult),
  "signal.act": (value) => renderSignalResolved(value as ResolvedSignal),
  "signal.handOff": (value) => renderSignalHandedOff(value as ResolvedSignal),
  "signal.withdraw": (value) => renderSignalResolved(value as ResolvedSignal),
  "signal.markDone": (value) => {
    const { done, skipped } = value as SignalMarkDoneResult;
    return renderSignalsMoved("done", done, skipped);
  },
  "session.spawn": (value) => renderSpawnedSession(value as Session),
  "session.read": (value) => renderSession(value as Session),
  "session.update": (value) => renderSession(value as Session),
  "session.interrupt": (value) => renderSession(value as Session),
  "session.respondToApprovalRequest": (value) => renderSession(value as Session),
  "session.respondToQuestion": (value) => renderSession(value as Session),
  "session.stop": (value) => renderSession(value as Session),
  "session.continue": (value) => renderSession(value as Session),
  // All three return the Threads they moved, as a table like `session list`.
  "session.markDone": (value) =>
    renderTable((value as ReadonlyArray<Session>).map(summarizeSession)),
  "session.reopen": (value) => renderTable((value as ReadonlyArray<Session>).map(summarizeSession)),
  "session.archive": (value) =>
    renderTable((value as ReadonlyArray<Session>).map(summarizeSession)),
  "controller.createPromotionToken": (value, controllerUrl) =>
    renderPromotionToken(value as MintedPromotionToken, controllerUrl),
};

/**
 * Returns the lines for a successful command without `--json`, before
 * `renderHuman` removes the characters a terminal would act on.
 */
const renderLines = (
  outcome: Outcome,
  command: Command,
  controllerUrl: string,
): ReadonlyArray<string> => {
  if (outcome.kind === "skills") return renderSentSkills(outcome);
  const renderItems = ITEMS_RENDERERS[command.id] ?? renderTable;
  if (outcome.kind === "items") return renderItems(outcome.items);

  const value = outcome.value;
  const renderValue = VALUE_RENDERERS[command.id];
  if (renderValue !== undefined) return renderValue(value, controllerUrl);
  if (isPage(value)) {
    const lines = [...renderItems(value.items)];
    if (value.nextCursor !== undefined) {
      lines.push("", `more results: --cursor ${value.nextCursor}, or --all`);
    }
    return lines;
  }
  // A short, complete list comes back as an array instead of a page, and is
  // printed like the items of a page.
  if (Array.isArray(value)) return renderItems(value as ReadonlyArray<Record<string, unknown>>);
  if (typeof value === "object" && value !== null) {
    return renderKeyValues(value as Record<string, unknown>);
  }
  return [formatCell(value)];
};

/**
 * Returns the lines the CLI prints for a successful command without `--json`.
 * `controllerUrl` is the URL the CLI reached the controller at.
 *
 * Every line has the characters a terminal would act on removed, except the
 * source that `workflow read` prints, which must come back byte for byte.
 * `formatCell` has already removed them from table cells, so the columns
 * line up; this pass covers the text printed any other way, such as a
 * notification's body.
 */
export const renderHuman = (
  outcome: Outcome,
  command: Command,
  controllerUrl: string,
): ReadonlyArray<string> => {
  const lines = renderLines(outcome, command, controllerUrl);
  return command.id === "workflow.read" ? lines : lines.map(removeTerminalControls);
};
