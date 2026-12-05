/**
 * `hercule review-comment add <session-id> (--checkout <id> | --entity <id>)
 * --path <path> --lines <start>[-<end>] [--side old|new]`, with the body on
 * stdin.
 *
 * A Review Comment keeps an excerpt of the lines it is about, and the CLI
 * quotes them from the diff before it creates the comment, then calls
 * `reviewComment.create`:
 *
 * - for a checkout, it reads the session (for its workspace), the workspace
 *   (for the checkout), and the file's diff;
 * - for an External Entity, such as a pull request, it reads the pages of
 *   its files (`externalEntity.readChanges`) until it finds the path.
 *
 * The command-table executor makes one call, so this command is run by
 * hand, as `hercule mcp-server sign-in` is. Its table row still gives it its
 * spelling, its help, its `<session-id>` positional and its stdin body.
 */
import { createClient, type HerculeClient } from "@hercule/client-core";
import { cutExcerpt, extractPatchLines } from "@hercule/client-core/changes";
import type { FileDiff, ReviewCommentSide } from "@hercule/contract";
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
      notes: "this or --entity",
      help: "The checkout whose diff the lines are in, by its id or a tail of eight or more characters, as `hercule workspace read` lists the session's workspace's checkouts.",
    },
    {
      label: "--entity <id>",
      notes: "this or --checkout",
      help: "The change whose diff the lines are in, such as a pull request, by its full id, as `hercule entity linked` lists it.",
    },
    {
      label: "--path <path>",
      notes: "required",
      help: "The file's path in the diff, as `hercule workspace changes` or `hercule entity changes` lists it.",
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
  readonly entity?: string;
  readonly path?: string;
  readonly lines?: string;
  readonly side?: string;
}

/** The spellings of the flags `AnchorFlags` holds. */
const ANCHOR_FLAGS = ["checkout", "entity", "path", "lines", "side"] as const;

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

/** The lines of one file a comment is about. */
interface QuotedLines {
  readonly path: string;
  readonly side: ReviewCommentSide;
  readonly startLine: number;
  readonly endLine: number;
}

/**
 * Returns the excerpt of `lines` from the file's diff, cut in the middle when
 * it is long (`cutExcerpt`). Throws a `UsageError` that says why there is
 * none when the file's patch is left out, the lines are not in a hunk on
 * that side (`showDiff` is the command that shows the hunks), or they are
 * one empty line.
 */
const quoteLines = (
  file: Pick<FileDiff, "patch" | "patchOmitted">,
  lines: QuotedLines,
  showDiff: string,
  help: string,
): string => {
  const { path, side, startLine, endLine } = lines;
  const named = startLine === endLine ? `line ${startLine}` : `lines ${startLine}-${endLine}`;
  if (file.patch === null) {
    throw new UsageError(
      `the diff of ${path} is left out (${file.patchOmitted === "binary" ? "a binary file" : "too large to send"}), so there are no lines to quote`,
      help,
    );
  }
  const excerpt = extractPatchLines(file.patch, side, startLine, endLine);
  if (excerpt === undefined) {
    throw new UsageError(
      `${named} of ${path} are not all in a hunk on the ${side} side of the diff; \`${showDiff}\` shows the hunks`,
      help,
    );
  }
  // One empty line quotes as an empty text, and a comment keeps at least one character.
  if (excerpt === "") {
    throw new UsageError(
      `${named} of ${path} is empty, so there is nothing to quote; give --lines a range that takes in a line with text`,
      help,
    );
  }
  return cutExcerpt(excerpt);
};

/** How many times the pages of a change are read from the first when its base or head moves. */
const MAX_CHANGE_READS = 3;

/** The most pages of a change read in one pass, so a source that never stops paging cannot hold the command. */
const MAX_CHANGE_PAGES = 100;

/**
 * Reads the pages of the files of the change `entityId`
 * (`externalEntity.readChanges`) from the first, and returns the file `path`
 * from the first page that holds it with the head commit of that page (the
 * commit GitHub numbers the file's lines against), or `moved` when the change's base or
 * head commit moved between two pages: the files of the earlier pages then
 * belong to another diff. Throws a `UsageError` when the path is in no page, or
 * when the pages never end or a cursor repeats; and the client's `ApiError`
 * when a page cannot be read.
 */
const scanEntityFiles = async (
  client: HerculeClient,
  entityId: string,
  path: string,
  help: string,
): Promise<{ readonly file: FileDiff; readonly head: string } | "moved"> => {
  let commits: { readonly base: string; readonly head: string } | undefined;
  let cursor: string | undefined;
  const cursors = new Set<string>();
  for (let pages = 1; ; pages++) {
    const page = await client.externalEntity.readChanges({
      params: { id: entityId },
      query: cursor === undefined ? {} : { cursor },
    });
    commits ??= { base: page.base, head: page.head };
    // A push moves the head; a new target branch moves the base alone.
    if (page.base !== commits.base || page.head !== commits.head) return "moved";
    const file = page.files.find((candidate) => candidate.path === path);
    if (file !== undefined) return { file, head: page.head };
    if (page.nextCursor === undefined) {
      throw new UsageError(
        `${path} is not in the change's diff${page.truncated ? ", as far as the source lists its files: it stopped listing before the change's end" : ""}; \`hercule entity changes ${entityId}\` lists the files`,
        help,
      );
    }
    if (cursors.has(page.nextCursor) || pages >= MAX_CHANGE_PAGES) {
      throw new UsageError(
        `the source of the change did not stop paging its files, so ${path} could not be found; try again later`,
        help,
      );
    }
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
};

/**
 * Returns the file `path` of the change `entityId` and its head commit (`scanEntityFiles`),
 * reading the pages again from the first when the change's base or head
 * moved, at most `MAX_CHANGE_READS` times in all. Throws a `UsageError` when
 * the change kept moving, and as `scanEntityFiles` throws.
 */
const findEntityFile = async (
  client: HerculeClient,
  entityId: string,
  path: string,
  help: string,
): Promise<{ readonly file: FileDiff; readonly head: string }> => {
  for (let read = 1; read <= MAX_CHANGE_READS; read++) {
    const file = await scanEntityFiles(client, entityId, path, help);
    if (file !== "moved") return file;
  }
  throw new UsageError(
    `the change moved to a new commit while its files were read, ${MAX_CHANGE_READS} times; try again once it settles`,
    help,
  );
};

/** Returns the entityDiff anchor of `lines` in the change `entityId`, with the commit they are numbered at. */
const quoteEntityLines = async (
  client: HerculeClient,
  entityId: string,
  lines: QuotedLines,
  help: string,
) => {
  const { file, head } = await findEntityFile(client, entityId, lines.path, help);
  return {
    kind: "entityDiff" as const,
    entityId,
    commit: head,
    ...lines,
    excerpt: quoteLines(file, lines, `hercule entity changes ${entityId}`, help),
  };
};

/**
 * Returns the anchor fields of `lines` in a checkout's diff: the checkout
 * `given` names among those of the session's workspace, and the excerpt
 * quoted from the file's diff in the checkout's default scope. Throws a
 * `UsageError` when the session has no workspace or the checkout is not one
 * of its, and as `quoteLines` throws; and the client's `ApiError` when the
 * diff cannot be read, such as for a path that is not in it.
 */
const quoteCheckoutLines = async (
  client: HerculeClient,
  sessionId: string,
  given: string,
  lines: QuotedLines,
  help: string,
): Promise<QuotedLines & { readonly checkoutId: string; readonly excerpt: string }> => {
  const session = await client.session.read({ params: { id: sessionId } });
  if (session.workspaceId === null) {
    throw new UsageError(
      "the session has no workspace, so it has no checkout diff to comment on",
      help,
    );
  }
  const workspace = await client.workspace.read({ params: { id: session.workspaceId } });
  const checkoutId = findCheckout(workspace.checkouts, given, help);
  // A path that is not in the diff fails here, with the runner's reason.
  const diff = await client.workspace.readFileDiff({
    params: { id: workspace.id },
    query: { checkoutId, path: lines.path },
  });
  const showDiff = `hercule workspace diff ${workspace.id} --checkout ${checkoutId} --path ${lines.path}`;
  return { ...lines, checkoutId, excerpt: quoteLines(diff, lines, showDiff, help) };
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
  const missing = (["path", "lines"] as const).filter((flag) => !(flag in anchor));
  const diffProblems =
    anchor.checkout === undefined && anchor.entity === undefined
      ? ["--checkout or --entity is required"]
      : anchor.checkout !== undefined && anchor.entity !== undefined
        ? ["give --checkout or --entity, not both"]
        : [];
  const problems = [...diffProblems, ...missing.map((flag) => `--${flag} is required`)];
  if (problems.length > 0) throw UsageError.ofProblems(problems, help);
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

  const lines = { path: anchor.path!, side, startLine, endLine } as const;
  const commentAnchor =
    anchor.entity === undefined
      ? {
          kind: "workspaceDiff" as const,
          ...(await quoteCheckoutLines(client, sessionId, anchor.checkout!, lines, help)),
        }
      : await quoteEntityLines(client, anchor.entity, lines, help);

  // A comment written here quotes no outside review thread: only the user
  // does that, from the apps, so `origin` is never sent.
  const comment = await client.reviewComment.create({
    params: { id: sessionId },
    payload: { anchor: commentAnchor, body: args.payload.body as string },
  });
  if (args.json) io.out(JSON.stringify(comment, null, 2));
  else
    for (const line of renderHuman({ kind: "value", value: comment }, command, credential.url))
      io.out(line);
  return EXIT.ok;
};
