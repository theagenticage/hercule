/**
 * `hercule review-comment add <session-id> --checkout <id> --path <path>
 * --lines <start>[-<end>] [--side old|new]`, with the body on stdin.
 *
 * A Review Comment keeps an excerpt of the lines it is about, and the CLI
 * quotes them from the checkout's diff before it creates the comment: it
 * reads the session (for its workspace), the workspace (for the checkout),
 * and the file's diff, then `reviewComment.create`. The command-table
 * executor makes one call, so this command is run by hand, as
 * `hercule mcp-server sign-in` is. Its table row still gives it its
 * spelling, its help, its `<session-id>` positional and its stdin body.
 */
import { createClient, type HerculeClient } from "@hercule/client-core";
import { cutExcerpt, extractPatchLines } from "@hercule/client-core/changes";
import type { ReviewCommentSide } from "@hercule/contract";
import { coerceFieldValue, parseArguments } from "./commands/args";
import { resolveTails } from "./commands/execute";
import type { HandWrittenHelp } from "./commands/help";
import { renderHuman } from "./commands/render";
import type { Command } from "./commands/tree";
import { resolveCredential } from "./credentials";
import { EXIT, UsageError } from "./exit";
import type { Io } from "./io";
import { buildStdinReader } from "./stdin";

/** What this command adds to the help of its table row: the flags that say which lines it is about. */
export const ADD_REVIEW_COMMENT_HELP: HandWrittenHelp = {
  flags: [
    {
      label: "--checkout <id>",
      notes: "required",
      help: "The checkout whose diff the lines are in, by its id or a tail of eight or more characters, as `hercule workspace read` lists the session's workspace's checkouts.",
    },
    {
      label: "--path <path>",
      notes: "required",
      help: "The file's path in the diff, relative to the checkout, as `hercule workspace changes` lists it.",
    },
    {
      label: "--lines <start>[-<end>]",
      notes: "required",
      help: "The line, or the first and last lines, numbered as the diff numbers them on --side.",
    },
    {
      label: "--side <side>",
      notes: "optional; one of: old, new; default: new",
      help: "`new` for lines of the file after the change (added or unchanged), `old` for lines before it (removed or unchanged).",
    },
  ],
  prints: "The comment, as `hercule review-comment read` prints it.",
};

/** The flags this command reads itself, as given. */
interface AnchorFlags {
  readonly checkout?: string;
  readonly path?: string;
  readonly lines?: string;
  readonly side?: string;
}

/** The spellings of the flags `AnchorFlags` holds. */
const ANCHOR_FLAGS = ["checkout", "path", "lines", "side"] as const;

/**
 * Splits the command line into the flags that say which lines the comment is
 * about, which this command reads itself, and the rest, which the table's
 * parser reads. A flag is written `--<flag> <value>` or `--<flag>=<value>`.
 * Throws a `UsageError` for a flag given twice or with no value.
 */
export const separateAnchorFlags = (
  tokens: ReadonlyArray<string>,
  help: string,
): { readonly anchor: AnchorFlags; readonly rest: ReadonlyArray<string> } => {
  const anchor: Record<string, string> = {};
  const rest: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    const [name, inline] = token.startsWith("--") ? token.slice(2).split(/=(.*)/s, 2) : [];
    if (name === undefined || !(ANCHOR_FLAGS as ReadonlyArray<string>).includes(name)) {
      rest.push(token);
      continue;
    }
    const value = inline ?? tokens[++index];
    if (value === undefined || value === "") throw new UsageError(`--${name} needs a value`, help);
    if (name in anchor) throw new UsageError(`--${name} is given more than once`, help);
    anchor[name] = value;
  }
  return { anchor, rest };
};

/** The lines a `--lines` value names, or a usage error. */
const parseLines = (
  text: string,
  help: string,
): { readonly startLine: number; readonly endLine: number } => {
  const match = /^([1-9][0-9]*)(?:-([1-9][0-9]*))?$/.exec(text);
  const startLine = Number(match?.[1]);
  const endLine = Number(match?.[2] ?? match?.[1]);
  if (match === null || endLine < startLine) {
    throw new UsageError(
      `--lines takes a line number or a range of them, such as 42 or 42-45, with the first line first; ${text} is neither`,
      help,
    );
  }
  return { startLine, endLine };
};

/**
 * Returns the id of the checkout of `checkouts` that `given` names, in full or
 * by a tail of eight or more characters. Throws a `UsageError` when none or
 * several do.
 */
const findCheckout = (
  checkouts: ReadonlyArray<{ readonly checkoutId: string }>,
  given: string,
  help: string,
): string => {
  const matches = checkouts.filter(
    ({ checkoutId }) => checkoutId === given || (given.length >= 8 && checkoutId.endsWith(given)),
  );
  if (matches.length === 1) return matches[0]!.checkoutId;
  throw new UsageError(
    matches.length === 0
      ? `--checkout ${given} is no checkout of the session's workspace; its checkouts are ${checkouts.map(({ checkoutId }) => checkoutId).join(", ") || "none"}`
      : `--checkout ${given} names more than one checkout; give more of its id`,
    help,
  );
};

/**
 * Reads the excerpt of the lines from the checkout's diff, cut in the middle
 * when it is long (`cutExcerpt`). Throws a `UsageError` that says why there is
 * none when the file's patch is left out, the lines are not in a hunk on that
 * side, or they are one empty line, and the client's `ApiError`
 * when the diff cannot be read, such as for a path that is not in it.
 */
const readExcerpt = async (
  client: HerculeClient,
  location: {
    readonly workspaceId: string;
    readonly checkoutId: string;
    readonly path: string;
    readonly side: ReviewCommentSide;
    readonly startLine: number;
    readonly endLine: number;
  },
  help: string,
): Promise<string> => {
  const { workspaceId, checkoutId, path, side, startLine, endLine } = location;
  const lines = startLine === endLine ? `line ${startLine}` : `lines ${startLine}-${endLine}`;
  // A path that is not in the diff fails here, with the runner's reason.
  const diff = await client.workspace.readFileDiff({
    params: { id: workspaceId },
    query: { checkoutId, path },
  });
  if (diff.patch === null) {
    throw new UsageError(
      `the diff of ${path} is left out (${diff.patchOmitted === "binary" ? "a binary file" : "too large to send"}), so there are no lines to quote`,
      help,
    );
  }
  const excerpt = extractPatchLines(diff.patch, side, startLine, endLine);
  if (excerpt === undefined) {
    throw new UsageError(
      `${lines} of ${path} are not all in a hunk on the ${side} side of the diff; \`hercule workspace diff ${workspaceId} --checkout ${checkoutId} --path ${path}\` shows the hunks`,
      help,
    );
  }
  // One empty line quotes as an empty text, and a comment keeps at least one character.
  if (excerpt === "") {
    throw new UsageError(
      `${lines} of ${path} is empty, so there is nothing to quote; give --lines a range that takes in a line with text`,
      help,
    );
  }
  return cutExcerpt(excerpt);
};

/**
 * Runs `hercule review-comment add` with the tokens after its words. Returns
 * the exit code. Fails with a `UsageError` for a bad command line or lines it
 * cannot quote, and with the client's `ApiError` or `ConnectionError` when a
 * call fails. Nothing is created unless the lines were quoted.
 */
export const addReviewComment = async (
  command: Command,
  tokens: ReadonlyArray<string>,
  home: string,
  io: Io,
): Promise<number> => {
  const help = command.spelling;
  const { anchor, rest } = separateAnchorFlags(tokens, help);
  const missing = (["checkout", "path", "lines"] as const).filter((flag) => !(flag in anchor));
  if (missing.length > 0) {
    throw UsageError.ofProblems(
      missing.map((flag) => `--${flag} is required`),
      help,
    );
  }
  const side = anchor.side ?? "new";
  if (side !== "old" && side !== "new") {
    throw new UsageError(`--side takes old or new, not ${side}`, help);
  }
  const { startLine, endLine } = parseLines(anchor.lines!, help);
  // The hint for a terminal shows the whole command line, the flags this
  // command reads itself included, so it can be run as shown.
  const args = await parseArguments(
    command,
    rest,
    buildStdinReader(command, tokens, io),
    io.isTty(),
  );

  const credential = resolveCredential(home, io.env);
  const client = createClient({
    baseUrl: credential.url,
    token: credential.token,
    fetch: io.fetch,
  });
  const idField = command.positionals[0]!;
  const sessionId = (
    await resolveTails(
      client,
      command,
      [idField],
      { [idField.name]: coerceFieldValue(idField, args.positionals[0]!, help) },
      {},
    )
  )[idField.name] as string;

  const session = await client.session.read({ params: { id: sessionId } });
  if (session.workspaceId === null) {
    throw new UsageError(
      "the session has no workspace, so it has no checkout diff to comment on",
      help,
    );
  }
  const workspace = await client.workspace.read({ params: { id: session.workspaceId } });
  const checkoutId = findCheckout(workspace.checkouts, anchor.checkout!, help);
  const path = anchor.path!;
  const excerpt = await readExcerpt(
    client,
    { workspaceId: workspace.id, checkoutId, path, side, startLine, endLine },
    help,
  );

  const comment = await client.reviewComment.create({
    params: { id: sessionId },
    payload: {
      anchor: { kind: "workspaceDiff", checkoutId, path, side, startLine, endLine, excerpt },
      body: args.payload.body as string,
    },
  });
  if (args.json) io.out(JSON.stringify(comment, null, 2));
  else
    for (const line of renderHuman({ kind: "value", value: comment }, command, credential.url))
      io.out(line);
  return EXIT.ok;
};
