/**
 * `hercule session context <id> [--json]`: what surrounds a session, printed
 * in one go. It is a command, not an operation (spec 11 section 6.3), so it
 * has no row in the CLI table; its help and its test live here.
 *
 * It reads in two phases, each phase's reads at once:
 *
 * 1. the session (`session.read`) and its Review Comments that are not `sent`
 *    or `dismissed` (`reviewComment.query`, at most 500);
 * 2. once the session names them, its workspace with each checkout's Change
 *    Totals (`workspace.read`) and the things its Task links
 *    (`externalEntity.listForTask`).
 *
 * A read that is refused, or that does not apply (no workspace, no Task),
 * prints one line saying so, and the rest still prints.
 */
import {
  ApiError,
  ConnectionError,
  createClient,
  readErrorMessage,
  type HerculeClient,
} from "@hercule/client-core";
import { MAX_PAGE_LIMIT, type ReviewComment, type Session } from "@hercule/contract";
import { coerceFieldValue } from "./commands/args";
import { resolveTails, type Outcome } from "./commands/execute";
import { renderHuman } from "./commands/render";
import { findCommandByWords, type Command } from "./commands/tree";
import { resolveCredential } from "./credentials";
import { EXIT, UsageError } from "./exit";
import type { Io } from "./io";

const HELP = [
  "usage: hercule session context <id> [--json]",
  "",
  "Prints what surrounds a session, in one go: the session, its workspace with each",
  "checkout's Change Totals, the things its Task links, and its Review Comments that",
  "are open or included. A read that is refused, or that does not apply (no workspace,",
  "no Task), prints one line saying so, and the rest still prints. Past 500 comments it",
  "prints the first 500 and the cursor to read the rest with `hercule review-comment list`.",
  "It needs the grants of the reads: session.read, review.read, workspace.read and",
  "task.read.",
  "",
  "arguments:",
  "  <id>    the session's id, or a tail of eight or more characters",
  "",
  "flags:",
  "  --json  print one object: { session, workspace, linkedEntities, reviewComments },",
  "          each the reply of its read, null when the read does not apply, or",
  "          { error } when it failed",
];

/** Returns the help text of `hercule session context`, one line per entry. */
export const getSessionContextHelp = (): ReadonlyArray<string> => HELP;

/** What one read of the command ended with. */
type Read<T> =
  | { readonly kind: "read"; readonly value: T }
  | { readonly kind: "none"; readonly reason: string }
  | { readonly kind: "failed"; readonly error: unknown };

/** Runs a read, and keeps its failure instead of throwing it. */
const settle = async <T>(read: () => Promise<T>): Promise<Read<T>> => {
  try {
    return { kind: "read", value: await read() };
  } catch (error) {
    return { kind: "failed", error };
  }
};

/** Returns a read's part of the `--json` object. */
const toJson = (read: Read<unknown>): unknown =>
  read.kind === "read"
    ? read.value
    : read.kind === "none"
      ? null
      : {
          error:
            read.error instanceof ApiError
              ? read.error.toJSON().error
              : { message: readErrorMessage(read.error) },
        };

/** Returns the table's command for `words`, which the tree always holds. */
const findTableCommand = (words: string): Command => findCommandByWords(words.split(" "))!;

/** Parses `<id> [--json]`, or throws a `UsageError`. */
const parseTokens = (
  tokens: ReadonlyArray<string>,
): { readonly given: string; readonly json: boolean } => {
  const positionals = tokens.filter((token) => !token.startsWith("-"));
  const unknown = tokens.filter((token) => token.startsWith("-") && token !== "--json");
  if (unknown.length > 0) throw new UsageError(`unknown flag ${unknown[0]}`, "session context");
  if (positionals.length !== 1) {
    throw new UsageError("session context takes one session id", "session context");
  }
  return { given: positionals[0]!, json: tokens.includes("--json") };
};

/** The open and included Review Comments of a session, at most `MAX_PAGE_LIMIT`, and the cursor past them. */
const readActiveComments = (client: HerculeClient, sessionId: string) =>
  client.reviewComment.query({
    params: { id: sessionId },
    query: { state: ["open", "included"], limit: MAX_PAGE_LIMIT },
  });

/**
 * Runs `hercule session context` with the tokens after its words, and
 * prints what it read. Returns the exit code: 0 once the session was read,
 * whatever the other reads did. When the session itself could not be read,
 * it is the connection code for a controller that could not be reached, and
 * the API error's code for any other failure. The comments read beside it are printed either
 * way, and the reads that need the session say they were not made. Fails
 * with a `UsageError` for a bad command line.
 */
export const printSessionContext = async (
  tokens: ReadonlyArray<string>,
  home: string,
  io: Io,
): Promise<number> => {
  const { given, json } = parseTokens(tokens);
  const credential = resolveCredential(home, io.env);
  const client = createClient({
    baseUrl: credential.url,
    token: credential.token,
    fetch: io.fetch,
  });
  const readCommand = findTableCommand("session read");
  const idField = readCommand.positionals[0]!;
  const sessionId = (
    await resolveTails(
      client,
      readCommand,
      [idField],
      { [idField.name]: coerceFieldValue(idField, given, "session context") },
      {},
    )
  )[idField.name] as string;

  const [session, comments] = await Promise.all([
    settle(() => client.session.read({ params: { id: sessionId } })),
    settle(() => readActiveComments(client, sessionId)),
  ]);
  const [workspace, linked] = await Promise.all([
    readWorkspace(client, session),
    readLinkedThings(client, session),
  ]);

  if (json) {
    io.out(
      JSON.stringify(
        {
          session: toJson(session),
          workspace: toJson(workspace),
          linkedEntities: toJson(linked),
          reviewComments: toJson(comments),
        },
        null,
        2,
      ),
    );
  } else {
    const parts = { sessionId, session, workspace, linked, comments };
    for (const line of buildHumanLines(parts, credential.url)) {
      io.out(line);
    }
  }
  if (session.kind === "read") return EXIT.ok;
  // As for any command: a controller that could not be reached is told apart
  // from one that refused, so a script knows to retry.
  return session.kind === "failed" && session.error instanceof ConnectionError
    ? EXIT.connection
    : EXIT.api;
};

/** Why the reads that need the session were not made. */
const NO_SESSION = "Not read, because the session could not be read.";

/** Reads the session's workspace, when the session was read and has one. */
const readWorkspace = (client: HerculeClient, session: Read<Session>): Promise<Read<unknown>> => {
  if (session.kind !== "read") return Promise.resolve({ kind: "none", reason: NO_SESSION });
  const { workspaceId } = session.value;
  return workspaceId === null
    ? Promise.resolve({ kind: "none", reason: "The session has no workspace." })
    : settle(() => client.workspace.read({ params: { id: workspaceId } }));
};

/** Reads the things the session's Task links, when the session was read and is on a Task. */
const readLinkedThings = (
  client: HerculeClient,
  session: Read<Session>,
): Promise<Read<{ readonly items: ReadonlyArray<unknown> }>> => {
  if (session.kind !== "read") return Promise.resolve({ kind: "none", reason: NO_SESSION });
  const { taskId } = session.value;
  return taskId === undefined
    ? Promise.resolve({ kind: "none", reason: "The session is on no Task." })
    : settle(() => client.externalEntity.listForTask({ params: { taskId } }));
};

/** Returns the lines of one read under its heading, as its own command prints it. */
const renderSection = <T>(
  heading: string,
  read: Read<T>,
  words: string,
  toOutcome: (value: T) => Outcome,
  url: string,
): ReadonlyArray<string> => {
  switch (read.kind) {
    case "none":
      return [`${heading}: ${read.reason}`];
    case "failed":
      return [`${heading}: could not be read: ${readErrorMessage(read.error)}`];
    case "read":
      return [
        `${heading}:`,
        ...renderHuman(toOutcome(read.value), findTableCommand(words), url).map(
          (line) => `  ${line}`,
        ),
      ];
  }
};

/** Builds the human output: the session, then its workspace, its Task's things and its comments. */
const buildHumanLines = (
  {
    sessionId,
    session,
    workspace,
    linked,
    comments,
  }: {
    readonly sessionId: string;
    readonly session: Read<Session>;
    readonly workspace: Read<unknown>;
    readonly linked: Read<{ readonly items: ReadonlyArray<unknown> }>;
    readonly comments: Read<{
      readonly items: ReadonlyArray<ReviewComment>;
      readonly nextCursor?: string;
    }>;
  },
  url: string,
): ReadonlyArray<string> => {
  const lines = [
    ...renderSection(
      "Session",
      session,
      "session read",
      (value) => ({ kind: "value", value }),
      url,
    ),
    "",
    ...renderSection(
      "Workspace",
      workspace,
      "workspace read",
      (value) => ({ kind: "value", value }),
      url,
    ),
    "",
    ...renderSection(
      "Linked things",
      linked,
      "entity linked",
      (value) => ({ kind: "value", value }),
      url,
    ),
    "",
    ...renderSection(
      "Open and included Review Comments",
      comments,
      "review-comment list",
      (value) => ({ kind: "items", items: value.items as ReadonlyArray<Record<string, unknown>> }),
      url,
    ),
  ];
  if (comments.kind === "read" && comments.value.nextCursor !== undefined) {
    lines.push(
      `  More comments exist. Read them with \`hercule review-comment list ${sessionId} --state open --state included --cursor ${comments.value.nextCursor}\`.`,
    );
  }
  return lines;
};
