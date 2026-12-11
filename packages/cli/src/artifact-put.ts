/**
 * `hercule artifact put <file> [--data <file>] [flags]`: stores an HTML
 * artifact, or a new revision of one, and prints the reference that shows it
 * in a reply, `![<title>](artifact:<id>@<revision>)`.
 *
 * It reads the HTML and the data from files, which one call of the table's
 * executor cannot do, so it is run by hand. Its table row still gives it its
 * spelling, its flags and its first line of help; the rest of its help is the
 * agent guide (`ARTIFACT_PUT_HELP`).
 */
import { readFileSync } from "node:fs";
import { createClient } from "@hercule/client-core";
import { parseArguments } from "./commands/args";
import type { HandWrittenHelp } from "./commands/help";
import type { Command } from "./commands/tree";
import { resolveCredential } from "./credentials";
import { EXIT, UsageError } from "./exit";
import type { Io } from "./io";

/** The controller's limit on a request body, which holds the HTML and the data together. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;

/**
 * The characters that would end a reference's alt text, or turn part of it
 * into markup, unless escaped with a backslash.
 */
const ALT_TEXT_MARKUP = /[\\[\]*_`<&~]/g;

/** The flags of the table's row that take no value. */
const VALUELESS_FLAGS = new Set(["json"]);

/** What this command adds to the help of its table row: its two files, and the agent guide. */
export const ARTIFACT_PUT_HELP: HandWrittenHelp = {
  arguments: [{ label: "<file>", help: "The HTML file to store." }],
  flags: [
    {
      label: "--data <file>",
      notes: "optional",
      help: "A JSON file the page reads as hercule.data. A revision without it keeps the previous revision's data.",
    },
  ],
  prints: "The reference to paste in your reply: ![<title>](artifact:<id>@<revision>).",
  guide: `WHEN TO USE
  When seeing beats reading:
  - a design question: mock the screen, or 2-4 options side by side, in real HTML
  - a flow, a structure, a timeline, a state machine
  - numbers with a shape: a trend, a ranking, a distribution
  - several items compared on several points: a table
  Not for an answer a sentence or a short list gives, not for code (use a code
  block), not when the user asked for text. A question that mentions a chart
  ("why does the chart break?") is not a request to draw one.

HOW IT IS SHOWN
  Inside your reply, at the reply's width: about 700px on a desktop, 360px on a
  phone, under a header that shows its --title: start with the content, never
  the title again. Its height follows its content. The user can open it beside
  the thread or full screen. It wears the app's theme and follows it when it
  changes.

WHAT TO WRITE
  These rules win over any other chart or design guide you know.
  The smallest page that answers, not a dashboard. A fragment: no <html>,
  <head> or <body>; content plus any <style> and <script>. Scripts run once,
  in order. Use one script in a { } block; bind events with addEventListener.
  The page has no network: no fetch, no remote scripts, styles, images or
  fonts, and no libraries are loaded. Plain DOM, CSS and inline SVG do
  everything; images are data: URLs.
  The base sheet styles plain elements in the app's look: headings, p, a, code,
  pre, table, button, input, select, textarea, label. Classes: .sub (subtitle),
  .muted, .card, .row (flex), .grid (columns that wrap), .stats (big numbers,
  <small> labels), .chips (toggles; set aria-pressed), button.primary, td.num,
  .axis and .grid-line in SVG. data-tip="text" gives any element a tooltip.
  Colours come only from the theme: var(--ink) --muted --faint --surface
  --sunken --raised --line --line-soft --divider --hover --selected --ok --fail,
  --accent for a fill with --accent-fg for text on it, --accent-ink for accent
  text; data series use --series-1 to --series-8, in order.
  Mock UI with the same variables and it looks like the app.
  Never set a page background, never hard-code a colour, never wrap everything
  in a card, border or side padding: the thread draws the frame. Use fluid
  widths (%, flex, grid, an SVG viewBox with width="100%"); no vh, no
  height:100%, nothing fixed wider than 340px. Text in an SVG shrinks with it,
  so give an SVG with labels a viewBox about 360 wide, width="100%",
  style="max-width:480px" and text of 12px or more.

DATA
  --data <file.json> hands the file to the page as hercule.data. Any data the
  page draws, raw rows or numbers you computed from them, goes in that file;
  the HTML only draws hercule.data. Write query results straight to the file:
  the rows never enter your context.

INTERACTION
  Interaction inside the page is free: tabs, filters, sorting, hover, toggles.
  --input true lets the page send messages to this thread, as the user, with
  hercule.send(text), and only from a click or key press. Use it only where you
  would otherwise end your turn asking the user to decide: pick one of the
  options shown, fill in a short form, approve a plan. One explicit button
  ("Send choice") sends. Never send from a hover, a filter, a data point or on
  load: every send starts a turn of yours.

REVISING
  Change the file with your edit tool, then put it again with --id <artifact>
  and a --note saying what changed. Never rewrite the page for a small change.
  Earlier replies keep showing the revision they were written with.

IN YOUR REPLY
  put prints ![<title>](artifact:<id>@<rev>). Paste it where it belongs in your
  reply. The reader sees the artifact: never repeat its numbers, rows or list
  in words; say only what it doesn't show, such as a caveat or a next step.

ERRORS
  put refuses a script that does not parse. An error in the user's view shows
  under the artifact, and the user can send it to you.`,
};

/**
 * Splits the command line into the HTML file, the `--data` file, and the
 * rest, which the table's parser reads. The HTML file is the one word that is
 * neither a flag nor a flag's value. Throws a `UsageError` for no file or
 * more than one, and for `--data` given twice or with no value.
 */
export const separateArtifactFiles = (
  tokens: ReadonlyArray<string>,
  help: string,
): { readonly file: string; readonly data?: string; readonly rest: ReadonlyArray<string> } => {
  const files: string[] = [];
  const rest: string[] = [];
  let data: string | undefined;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (!token.startsWith("--")) {
      files.push(token);
      continue;
    }
    const [name, inline] = token.slice(2).split(/=(.*)/s, 2);
    if (name === "data") {
      const value = inline ?? tokens[++index];
      if (value === undefined || value === "") throw new UsageError("--data needs a file", help);
      if (data !== undefined) throw new UsageError("--data is given more than once", help);
      data = value;
      continue;
    }
    rest.push(token);
    // A flag's value is the next word, unless it was written inline.
    if (inline === undefined && !VALUELESS_FLAGS.has(name!) && index + 1 < tokens.length) {
      rest.push(tokens[++index]!);
    }
  }
  if (files.length !== 1) {
    throw new UsageError(
      files.length === 0
        ? "give the HTML file to store"
        : `give one HTML file, not ${files.join(", ")}`,
      help,
    );
  }
  return { file: files[0]!, ...(data === undefined ? {} : { data }), rest };
};

/** Returns the text of `path`, or throws a `UsageError` saying why it cannot be read. */
const readText = (path: string, help: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new UsageError(`cannot read ${path}: ${(error as Error).message}`, help);
  }
};

/**
 * Runs `hercule artifact put` with the tokens after its words. Returns the
 * exit code. Fails with a `UsageError` for a bad command line, a file it
 * cannot read, data that is not JSON, or a request over the controller's
 * body limit; and with the client's `ApiError` or `ConnectionError` when the
 * call fails.
 */
export const putArtifact = async (
  command: Command,
  tokens: ReadonlyArray<string>,
  home: string,
  io: Io,
): Promise<number> => {
  const help = command.spelling;
  const { file, data, rest } = separateArtifactFiles(tokens, help);
  const args = await parseArguments(command, rest, () => Promise.resolve(""), io.isTty());
  const html = readText(file, help);
  let parsed: unknown;
  if (data !== undefined) {
    try {
      parsed = JSON.parse(readText(data, help));
    } catch (error) {
      if (error instanceof UsageError) throw error;
      throw new UsageError(`${data} is not JSON: ${(error as Error).message}`, help);
    }
  }
  const payload = { ...args.payload, html, ...(data === undefined ? {} : { data: parsed }) };
  if (Buffer.byteLength(JSON.stringify(payload)) > MAX_BODY_BYTES) {
    throw new UsageError("the HTML and data together must be under 2 MiB", help);
  }

  const credential = resolveCredential(home, io.env);
  const client = createClient({
    baseUrl: credential.url,
    token: credential.token,
    fetch: io.fetch,
  });
  const artifact = await client.artifact.put({ payload: payload as never });
  if (args.json) io.out(JSON.stringify(artifact, null, 2));
  else {
    const title = artifact.newest.title.replace(ALT_TEXT_MARKUP, "\\$&");
    io.out(`![${title}](artifact:${artifact.id}@${String(artifact.newest.revision)})`);
  }
  return EXIT.ok;
};
