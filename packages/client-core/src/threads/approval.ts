/**
 * Builds all the text of the permission card: what the harness is asking, and
 * what each answer the request offers will do. It lives here rather than in a
 * component because no screen may drop or reword the line that describes an
 * answer: the user must see what a click does, in the same words on every
 * screen (spec 10 §7.4, spec 14 §Answers as a ledger).
 */
import {
  APPROVAL_ANSWER_LABELS,
  describeApprovalAnswer,
  type ApprovalDecision,
  type DescribeLine,
  type OpenRequest,
} from "@hercule/contract";

/**
 * One answer row, in the shape the answer ledger takes. The whole row is the
 * button; the label is its left column.
 */
export interface ApprovalRow {
  /** The decision the row sends, which also tells the rows apart. */
  readonly id: ApprovalDecision;
  readonly label: string;
  /**
   * Always `false`: no answer to an approval carries more weight than the
   * others, here or in the notification center.
   */
  readonly primary: false;
  /**
   * What the answer does, as one text part. The card already shows what the
   * request is about above its answers, so the line does not repeat it.
   */
  readonly describeLine: DescribeLine;
}

/**
 * One option of a question, kept as two parts rather than one line: the card
 * shows the label and its meaning in the same two columns as the answer rows
 * below it (spec 14 §Measurements).
 */
export interface ApprovalOption {
  /** The short label the harness put on the option. */
  readonly label: string;
  /** What choosing the option would mean. Absent when the agent wrote no description. */
  readonly description?: string;
}

/**
 * One question of a `question` request, as the card shows it. A question is
 * not an approval: it has its own chip, text and answers. The two only share
 * the card's place on screen, not its layout. The user answers it by picking
 * options or typing their own answer, kept in the draft `buildQuestionDraft`
 * starts.
 */
export interface ApprovalQuestion {
  /** The short chip label the harness gave the question. */
  readonly header: string;
  /** The question, in the agent's own words. */
  readonly question: string;
  /** The question's options, each with its label and what choosing it would mean. */
  readonly options: readonly ApprovalOption[];
  /** Whether the user may pick more than one option. */
  readonly multiSelect: boolean;
  /** A note shown when the question accepts more than one answer, else `null`. */
  readonly note: string | null;
  /**
   * A warning shown when the harness asked to keep the answer secret, else
   * `null`. Nothing keeps it secret, so the user is told before they type it.
   */
  readonly secretWarning: string | null;
}

/** One change a `file_change_approval` states, as the harness sent it. */
type ProposedChange = NonNullable<
  Extract<OpenRequest, { kind: "file_change_approval" }>["detail"]["changes"]
>[number];

/**
 * One line of a proposed change: a line the change keeps, removes, or adds,
 * or a note on the change. A kept line is one the old and new text
 * share at their start or end, as an edit's text often carries a line around
 * the change to place it. A note says what the lines cannot show: that the
 * line above has no newline at its end, that only line endings change, or
 * that a new file is empty.
 */
export interface ProposedChangeLine {
  readonly kind: "context" | "removed" | "added" | "note";
  readonly text: string;
  /**
   * What the line's `-` or `+` mark means, for a screen reader, which does
   * not read the mark's colour: "Removed" or "Added". `null` for a kept line
   * and a note, which have no mark to name.
   */
  readonly label: string | null;
}

/**
 * One replacement a request proposes. `note` says what the lines alone do
 * not: that every match in the file is replaced, not only the one shown.
 */
export interface ProposedHunk {
  readonly note: string | null;
  readonly lines: readonly ProposedChangeLine[];
}

/**
 * The changes a request proposes to one file, in the order it states them.
 * A write of the whole file is one hunk of added lines only.
 */
export interface ProposedFileChange {
  readonly path: string;
  readonly hunks: readonly ProposedHunk[];
}

export interface ApprovalCard {
  /** The card's title: a question that names what is being asked about. */
  readonly title: string;
  /** What the request is about, verbatim: the command, the paths, the questions. */
  readonly subject: readonly string[];
  /**
   * Whether the subject is machine text (a command, a path) rather than prose.
   * Mono is for ids, paths and commands; a question the agent wrote is a
   * sentence and is shown as one (design language §Typography).
   */
  readonly code: boolean;
  /**
   * The changes a `file_change_approval` proposes, one entry per file, when
   * its harness stated them (spec 06 §6.5). Empty for every other kind, and
   * for a request that names only paths. A path shown here is not repeated
   * in `subject`.
   */
  readonly changes: readonly ProposedFileChange[];
  /**
   * A quiet line under the changes when they are only part of what the
   * request would change: the runner left changes out or cut a text short,
   * or the card leaves lines out past `MAX_PROPOSED_LINES`. Else `null`.
   */
  readonly changesNote: string | null;
  /** The questions of a `question` request; empty for every approval kind. */
  readonly questions: readonly ApprovalQuestion[];
  /**
   * One row per decision the approval offers, in the approval's order. Empty
   * for a question, which takes answers only: to turn it down, the user stops
   * the turn.
   */
  readonly rows: readonly ApprovalRow[];
}

/**
 * Builds the title of a card about files, from the verb and the paths the
 * request names. A request may name no path, such as a listing of the
 * workspace, and then the title names no file either.
 */
const buildFilesTitle = (verb: string, paths: readonly string[]): string => {
  if (paths.length === 0) return `${verb} files?`;
  return paths.length === 1 ? `${verb} this file?` : `${verb} these files?`;
};

const buildCardTitle = (request: OpenRequest): string => {
  switch (request.kind) {
    case "command_approval":
      return "Run this command?";
    case "file_change_approval":
      return buildFilesTitle("Change", request.detail.paths);
    case "file_read_approval":
      return buildFilesTitle("Read", request.detail.paths);
    case "tool_approval":
      return `Run ${request.detail.toolName}?`;
    case "question":
      return request.detail.questions.length === 1
        ? "The agent needs an answer."
        : "The agent needs answers.";
  }
};

/**
 * The most lines the card draws for all of a request's changes together. The
 * protocol's bounds allow 16 changes of 4096 characters on each side, which
 * could be over 100,000 one-character lines; the card scrolls past about
 * fifteen, so a few hundred is more than anyone reads there.
 */
export const MAX_PROPOSED_LINES = 400;

const REPLACE_ALL_NOTE = "Replaces every match in the file.";

const NO_NEWLINE_NOTE = "No newline at end of the shown text";

const EMPTY_FILE_NOTE = "Empty file.";

const NO_CHANGE_NOTE = "The shown text does not change.";

const INCOMPLETE_NOTE = "Only part of the change is shown.";

const LINE_LABELS: Record<ProposedChangeLine["kind"], string | null> = {
  context: null,
  removed: "Removed",
  added: "Added",
  note: null,
};

const buildLine = (kind: ProposedChangeLine["kind"], text: string): ProposedChangeLine => ({
  kind,
  text,
  label: LINE_LABELS[kind],
});

/** Returns the lines of `text`; an empty text has none, and a last newline starts no line. */
const splitLines = (text: string): readonly string[] =>
  text === "" ? [] : text.replace(/\n$/, "").split("\n");

/** Drops a line's `\r`, which no screen draws, so a CRLF line shows its text alone. */
const dropCarriageReturn = (line: string): string => line.replace(/\r$/, "");

/**
 * Returns the note that says the removed and added lines differ only in
 * their line endings, which would otherwise look the same, or none.
 */
const describeLineEndings = (
  removed: readonly string[],
  added: readonly string[],
): readonly ProposedChangeLine[] => {
  // Lines that match outright differ only in the final newline, which has its own note.
  if (removed.length !== added.length || removed.every((line, index) => line === added[index])) {
    return [];
  }
  if (
    !removed.every((line, index) => dropCarriageReturn(line) === dropCarriageReturn(added[index]!))
  ) {
    return [];
  }
  const crlf = (lines: readonly string[]) => lines.every((line) => line.endsWith("\r"));
  const lf = (lines: readonly string[]) => lines.every((line) => !line.endsWith("\r"));
  const direction =
    crlf(removed) && lf(added)
      ? " (CRLF to LF)"
      : lf(removed) && crlf(added)
        ? " (LF to CRLF)"
        : "";
  return [buildLine("note", `Only the line endings change${direction}.`)];
};

/**
 * Returns the lines of one replacement of `oldText` by `newText`: the lines
 * both share at their start and end as context, and the rest as removed old
 * lines followed by added new ones. No old text means the new text is all
 * added, as for a new file.
 *
 * A text a harness sends is often a snippet, not the whole file, so what is
 * said about its end is said about the shown text. When one text ends with a
 * newline and the other does not, their last lines differ even if their
 * characters match, and the side without one gets the note "No newline at
 * end of the shown text", as a unified diff marks it. When the runner says
 * it cut a text (`truncated`), a text's real end is unknown, so the lines
 * are still drawn as changed but the note is left out: the cut is not always
 * visible in the text, as at a surrogate pair.
 * Lines that differ only in their line endings get a note that says so. An
 * empty new file says "Empty file.", and a replacement that changes nothing
 * says so after its lines.
 */
const buildChangeLines = (
  oldText: string | undefined,
  newText: string,
  truncated: boolean,
): readonly ProposedChangeLine[] => {
  const before = splitLines(oldText ?? "");
  const after = splitLines(newText);
  const oldEnds = oldText?.endsWith("\n") ?? false;
  const newEnds = newText.endsWith("\n");
  const newlineDiffers = before.length > 0 && after.length > 0 && oldEnds !== newEnds;
  // With the newline differing, the last lines are compared with it, so they never match.
  const same = (beforeIndex: number, afterIndex: number): boolean =>
    before[beforeIndex] === after[afterIndex] &&
    !(newlineDiffers && (beforeIndex === before.length - 1 || afterIndex === after.length - 1));
  let start = 0;
  while (start < before.length && start < after.length && same(start, start)) start++;
  let end = 0;
  while (
    end < before.length - start &&
    end < after.length - start &&
    same(before.length - 1 - end, after.length - 1 - end)
  )
    end++;
  const removed = before.slice(start, before.length - end);
  const added = after.slice(start, after.length - end);
  const lines = (kind: ProposedChangeLine["kind"], from: readonly string[]) =>
    from.map((text) => buildLine(kind, dropCarriageReturn(text)));
  const noNewline = (missing: boolean) =>
    newlineDiffers && missing && !truncated ? [buildLine("note", NO_NEWLINE_NOTE)] : [];
  const drawn = [
    ...lines("context", before.slice(0, start)),
    ...lines("removed", removed),
    ...noNewline(!oldEnds),
    ...lines("added", added),
    ...noNewline(!newEnds),
    ...describeLineEndings(removed, added),
    ...lines("context", before.slice(before.length - end)),
  ];
  if (oldText === undefined && after.length === 0) return [buildLine("note", EMPTY_FILE_NOTE)];
  if (removed.length > 0 || added.length > 0 || newlineDiffers) return drawn;
  return [...drawn, buildLine("note", NO_CHANGE_NOTE)];
};

/**
 * Groups the changes by file, in the order each file is first named, and
 * draws at most `MAX_PROPOSED_LINES` lines in all. A change past the bound is
 * left out, and a file none of whose changes is drawn is not listed. Returns
 * whether it left lines out.
 */
const buildFileChanges = (
  changes: readonly ProposedChange[],
  truncated: boolean,
): { readonly files: readonly ProposedFileChange[]; readonly cut: boolean } => {
  const files = new Map<string, ProposedHunk[]>();
  let left = MAX_PROPOSED_LINES;
  let cut = false;
  for (const change of changes) {
    if (left === 0) {
      cut = true;
      break;
    }
    const lines = buildChangeLines(change.oldText, change.newText, truncated);
    if (lines.length > left) cut = true;
    const shown = lines.slice(0, left);
    left -= shown.length;
    const hunks = files.get(change.path) ?? [];
    hunks.push({ note: change.replaceAll === true ? REPLACE_ALL_NOTE : null, lines: shown });
    files.set(change.path, hunks);
  }
  return { files: [...files].map(([path, hunks]) => ({ path, hunks })), cut };
};

/** Returns the card's changes, and the note that says when they are not all of the change. */
const buildCardChanges = (request: OpenRequest): Pick<ApprovalCard, "changes" | "changesNote"> => {
  if (request.kind !== "file_change_approval" || request.detail.changes === undefined) {
    return { changes: [], changesNote: null };
  }
  const truncated = request.detail.changesTruncated === true;
  const { files, cut } = buildFileChanges(request.detail.changes, truncated);
  return {
    changes: files,
    changesNote: cut || truncated ? INCOMPLETE_NOTE : null,
  };
};

/**
 * Returns what the request is about, as lines. For a file change, that is
 * every path it names or states a change to, less the paths the card's drawn
 * `changes` already head, so a file whose change the card left out is still
 * named.
 */
const buildCardSubject = (
  request: OpenRequest,
  changes: readonly ProposedFileChange[],
): readonly string[] => {
  switch (request.kind) {
    case "command_approval":
      return [request.detail.command];
    case "file_change_approval": {
      const named = new Set([
        ...request.detail.paths,
        ...(request.detail.changes ?? []).map((change) => change.path),
      ]);
      const drawn = new Set(changes.map((file) => file.path));
      return [...named].filter((path) => !drawn.has(path));
    }
    case "file_read_approval":
      return request.detail.paths;
    case "tool_approval":
      return [];
    case "question":
      // The questions are shown with their own structure, so a flat list of
      // lines would only repeat them.
      return [];
  }
};

const MULTI = "More than one answer may be chosen.";

const SECRET =
  "The agent asked to keep this answer secret. It is stored in the thread like any other answer.";

const buildCardQuestions = (request: OpenRequest): readonly ApprovalQuestion[] =>
  request.kind === "question"
    ? request.detail.questions.map((question) => ({
        header: question.header,
        question: question.question,
        options: question.options,
        multiSelect: question.multiSelect,
        note: question.multiSelect ? MULTI : null,
        secretWarning: question.secret === true ? SECRET : null,
      }))
    : [];

/** Returns the permission card for an open request. */
export const buildApprovalCard = (request: OpenRequest): ApprovalCard => {
  const { changes, changesNote } = buildCardChanges(request);
  return {
    title: buildCardTitle(request),
    subject: buildCardSubject(request, changes),
    code: request.kind !== "question",
    changes,
    changesNote,
    questions: buildCardQuestions(request),
    rows:
      request.kind === "question"
        ? []
        : request.decisions.map((decision) => ({
            id: decision,
            label: APPROVAL_ANSWER_LABELS[decision],
            primary: false,
            describeLine: [{ kind: "text", text: describeApprovalAnswer(decision, request.kind) }],
          })),
  };
};
