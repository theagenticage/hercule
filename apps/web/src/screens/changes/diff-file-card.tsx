/**
 * One file of a diff, as the Changes surface draws it (spec 14 §Change views
 * on the thread surface): its sticky header and, while it is unfolded, its
 * diff with the Review Comments and outside review threads on it. It reads
 * nothing: the caller gives it the file, its diff once read, and what the
 * user can do with it, so a checkout's file read from the runner
 * (`DiffFile`) and a pull request's file read from its source
 * (`EntityReview`) draw alike.
 */
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type ReactNode,
  type Ref,
} from "react";
import {
  cutExcerpt,
  describeCommentRange,
  extractPatchLines,
  placeFileComments,
  placeFileQuotes,
  quoteReviewThread,
  readFirstSection,
  waitsOnUser,
  type PickedLines,
} from "@hercule/client-core/changes";
import type {
  ChangedFile,
  FileDiff,
  ReviewComment,
  ReviewCommentAnchor,
  ReviewThread,
} from "@hercule/contract";
import { ChoiceInput, cn } from "@hercule/ui";
import { CommentBubble } from "../comment-bubble";
import { SourceMark } from "../source-mark";
import { ChangeCounts, ChangeMark } from "./change-counts";
import { CommentCard, DraftCommentForm } from "./comment-card";
import { DiffView, type DiffLook, type DiffNote } from "./diff-view";
import { ReviewThreadCard, type ThreadEntity } from "./review-thread-card";

/**
 * The comment being written in a file: a number no other form of the file
 * has, the thread it is for, the section of the diff it was opened on, the
 * lines, and what they quote there (undefined when not all of them are in
 * the section's hunks).
 */
interface Draft {
  readonly id: number;
  readonly sessionId: string;
  readonly section: string;
  readonly lines: PickedLines;
  readonly excerpt: string | undefined;
}

/** The words of a form's failure when the lines picked are not all in the diff's hunks. */
const LINES_NOT_IN_DIFF = "These lines are not all in the diff. Pick lines the diff shows.";

/**
 * Returns the outdated strip's heading for `count` comments, or review
 * threads with `threads`: on a diff with a patch (`placeable`), the lines
 * they quote are not in it; on one without, such as a binary file, the diff
 * is not shown.
 */
const describeOutdated = (count: number, placeable: boolean, threads?: boolean): string => {
  const noun = threads === true ? "review thread" : "comment";
  const one = count === 1;
  const what = placeable
    ? threads === true
      ? `${one ? "quotes" : "quote"} lines this diff does not hold`
      : `${one ? "quotes" : "quote"} lines that changed`
    : "cannot be shown on this diff";
  return `${one ? `1 ${noun}` : `${String(count)} ${noun}s`} ${what}.`;
};

/**
 * An outside review thread on a file, with the entity it is of and the
 * session's Review Comment that already quotes it (`findThreadComment`).
 */
export interface FileThread {
  readonly entity: ThreadEntity;
  readonly thread: ReviewThread;
  readonly comment: ReviewComment | undefined;
}

/** Returns "N open review threads", for the header's count of them. */
const describeOpenThreads = (count: number): string =>
  `${String(count)} open review ${count === 1 ? "thread" : "threads"}`;

/** The most rows a placeholder makes room for, so a huge file does not push the rest far away. */
const MAX_ESTIMATED_ROWS = 80;

/**
 * Returns about how many rows the diff of `file` takes: its changed lines
 * and a few lines of context around them, at most `MAX_ESTIMATED_ROWS`.
 */
const estimateDiffRows = (file: ChangedFile): number =>
  Math.min(MAX_ESTIMATED_ROWS, file.additions + file.deletions + 6);

/** The lines a new comment is about, with the file's path and what they quote, to point an anchor at. */
export interface AnchorLines extends PickedLines {
  readonly path: string;
  readonly excerpt: string;
}

/** The Viewed checkbox of a file's header: whether it is checked, and whether it can be changed now. */
export interface ViewedControl {
  readonly checked: boolean;
  /** Why it cannot be changed now; undefined while it can. */
  readonly lockedBecause: string | undefined;
  readonly onToggle: () => void;
}

/**
 * The room a diff the user can comment on keeps between each line's number
 * and its code for the gutter's "+" (diff-view.tsx, DIFF_CSS): 3px, the 16px
 * button, 3px. A number ends 9px before the gutter's right edge and the code
 * starts 1ch after it, so 6px more room makes the 22px. It inherits into the
 * diff's shadow root.
 */
const COMMENTING_ROOM = { "--diff-utility-room": "6px" } as CSSProperties;

/**
 * A file's unfolded body. The box's sides and foot are drawn over the code: a
 * line's band and the row for unchanged lines reach the diff's edges, and
 * would cover an edge drawn under them.
 */
const BODY =
  "relative overflow-hidden rounded-b-card pb-1 after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:border after:border-t-0 after:border-line-soft after:content-['']";

/** What a file's "Reading the diff…" note adds to its rows' room: the note's padding. */
const NOTE_PADDING = 20;

/** A line of words in a file's body: a note in place of the diff. */
const NOTE = "m-0 px-3.5 pt-3 pb-2 text-meta text-muted";

/**
 * Renders `file`, one file of a diff:
 *
 * - its header sticks to the top of the list while its diff scrolls under
 *   it: a fold button with the change's mark and the path (`previous → path`
 *   for a rename), "Not current" when `notCurrent` says why the diff shown is
 *   from an earlier read, the count of its comments that wait on the user,
 *   its lines added and removed, and the Viewed checkbox when `viewed` is
 *   given;
 * - while `open`, its diff once `diff` holds it. A binary file, a diff too
 *   large to send, a diff that holds no changed line and a read that failed
 *   (`failure`) each say so in words; until then the file keeps about the
 *   room its diff takes.
 *
 * Once read, the file draws `diff`'s own fields, its header and whether it
 * is binary, because a file read on its own can pair a rename the list did
 * not. With `takeFocus`, the fold button takes the focus once drawn, and
 * `onFocusTaken` is called. `sectionRef` is the file's element, for a caller
 * that reads its diff when it comes near the screen.
 *
 * Unless `drawn`, an unfolded file draws only its header and an empty body
 * as tall as its body last was in this look (or the room its diff takes,
 * before it was drawn), so a list that draws only the files near its view
 * keeps every file where it is. While `arriving`, the body carries
 * `data-diff-arriving`, which fades it in once (styles.css), and
 * `onArrivalEnd` is called when an animation in it ends.
 *
 * `comments` are the comments of the thread `sessionId` on this file. Once
 * its diff is read, each sits under the lines its excerpt matches
 * (`placeFileComments`); one that matches nowhere, or any on a diff with no
 * patch, such as a binary file's, goes to the outdated strip above the diff,
 * with the lines it quotes. With `canComment`, the gutter's "+" and a drag
 * over line numbers open the form a comment is written in, under its lines;
 * it saves the lines it quotes with the text, pointed at by `anchorFor`, and
 * the comment goes with the next message. The form is bound to the thread
 * and to the section of the diff it was opened on: a move to another thread,
 * a diff read again with other lines, or `canComment` turning false closes
 * it. The card of the comment `focusCommentId` takes the focus once drawn,
 * and `onCommentFocused` is called.
 *
 * `threads` are the outside review threads on this file, placed by the lines
 * they quote with the same engine (`quoteReviewThread`), never by their line
 * numbers; one that matches nowhere goes to the outdated strip. The header
 * counts `openThreads`, the file's open threads from the thread list alone,
 * so a folded file, or one not read yet, shows them too, beside the source's
 * mark (`SourceMark`) the thread cards carry, so it never reads as the
 * attention count of the comments that wait on the user. The thread
 * `focusThreadId`'s card takes the focus once drawn, and `onCommentFocused`
 * is called.
 */
export function DiffFileCard({
  sectionRef,
  drawn = true,
  arriving = false,
  onArrivalEnd,
  file,
  diff,
  failure,
  notCurrent,
  open,
  look,
  takeFocus,
  viewed,
  onSetOpen,
  onFocusTaken,
  sessionId,
  comments,
  canComment,
  anchorFor,
  focusCommentId,
  onCommentFocused,
  threads,
  openThreads,
  focusThreadId,
}: {
  readonly sectionRef?: Ref<HTMLElement>;
  readonly drawn?: boolean;
  readonly arriving?: boolean;
  readonly onArrivalEnd?: () => void;
  readonly file: ChangedFile;
  readonly diff: FileDiff | undefined;
  readonly failure: string | undefined;
  readonly notCurrent: string | undefined;
  readonly open: boolean;
  readonly look: DiffLook;
  readonly takeFocus: boolean;
  readonly viewed: ViewedControl | undefined;
  readonly onSetOpen: (path: string, open: boolean) => void;
  readonly onFocusTaken: () => void;
  readonly sessionId: string;
  readonly comments: readonly ReviewComment[];
  readonly canComment: boolean;
  readonly anchorFor: (lines: AnchorLines) => ReviewCommentAnchor;
  readonly focusCommentId: string | undefined;
  readonly onCommentFocused: () => void;
  readonly threads: readonly FileThread[];
  readonly openThreads: number;
  readonly focusThreadId: string | undefined;
}): JSX.Element {
  const foldRef = useRef<HTMLButtonElement>(null);
  const shown = diff ?? file;

  // How tall the body was when last drawn, in the look it was drawn in: what it keeps undrawn.
  const bodyRef = useRef<HTMLDivElement>(null);
  const lookKey = `${look.layout}:${String(look.wrap)}`;
  const [bodyHeight, setBodyHeight] = useState<{ look: string; height: number } | undefined>(
    undefined,
  );
  useEffect(() => {
    if (!open || !drawn) return;
    const body = bodyRef.current!;
    // The content box, without the body's foot, which the body keeps undrawn too.
    const observer = new ResizeObserver(([entry]) => {
      setBodyHeight({ look: lookKey, height: entry!.contentRect.height });
    });
    observer.observe(body);
    return () => {
      observer.disconnect();
    };
  }, [open, drawn, lookKey]);

  useEffect(() => {
    if (!takeFocus) return;
    foldRef.current!.focus({ preventScroll: true });
    onFocusTaken();
  }, [takeFocus, onFocusTaken]);

  const patch = diff?.patch ?? null;
  // The section the diff draws: the first, for a file whose type changed.
  const section = patch === null ? null : readFirstSection(patch);
  // The comment being written: its thread, the diff it was opened on and the lines it quotes
  // from there. A form opened on another thread or another diff, or where the user can no
  // longer comment, is closed, so it never saves one thread's words for another, nor quotes
  // lines the user did not see.
  const [heldDraft, setDraft] = useState<Draft | undefined>(undefined);
  const draftCount = useRef(0);
  const draftIsStale =
    heldDraft !== undefined &&
    (heldDraft.sessionId !== sessionId || heldDraft.section !== section || !canComment);
  if (draftIsStale) setDraft(undefined);
  const draft = draftIsStale ? undefined : heldDraft;
  const openDraft = (lines: PickedLines): void => {
    if (section === null) return;
    draftCount.current += 1;
    setDraft({
      id: draftCount.current,
      sessionId,
      section,
      lines,
      excerpt: extractPatchLines(section, lines.side, lines.startLine, lines.endLine),
    });
  };
  // A file the list calls binary is never read, and a diff read with no patch places nothing:
  // either way its comments wait in the strip, so none is out of reach.
  const placed =
    diff === undefined
      ? file.binary
        ? { placed: [], outdated: comments }
        : undefined
      : section === null
        ? { placed: [], outdated: comments }
        : placeFileComments(comments, section);
  const placedThreads =
    diff === undefined
      ? file.binary
        ? { placed: [], outdated: threads }
        : undefined
      : section === null
        ? { placed: [], outdated: threads }
        : placeFileQuotes(threads, section, (each) => quoteReviewThread(each.thread));
  const renderThread = (each: FileThread, quoted: boolean): JSX.Element => (
    <ReviewThreadCard
      key={`thread:${each.thread.id}`}
      sessionId={sessionId}
      entity={each.entity}
      thread={each.thread}
      comment={each.comment}
      quoted={quoted}
      takeFocus={focusThreadId === each.thread.id}
      onFocusTaken={onCommentFocused}
    />
  );
  const renderCard = (comment: ReviewComment, quoted: boolean): JSX.Element => (
    <CommentCard
      key={comment.id}
      sessionId={sessionId}
      comment={comment}
      quoted={quoted}
      takeFocus={focusCommentId === comment.id}
      onFocusTaken={onCommentFocused}
    />
  );
  /** Returns the comment `draft`'s form saves with `body`, or throws when its lines are not all in the diff. */
  const buildDraftPayload = (draft: Draft, body: string) => {
    if (draft.excerpt === undefined) throw new Error(LINES_NOT_IN_DIFF);
    return {
      anchor: anchorFor({ path: shown.path, ...draft.lines, excerpt: cutExcerpt(draft.excerpt) }),
      body,
    };
  };
  // The form comes first, so it keeps its slot, and its text, while cards come and go.
  const notes: DiffNote[] = [
    ...(draft === undefined
      ? []
      : [
          {
            key: "draft",
            side: draft.lines.side,
            line: draft.lines.endLine,
            content: (
              // Saved for the form's own thread; it closes unless a newer form took its place.
              <DraftCommentForm
                key={`draft-${String(draft.id)}`}
                owner={draft.sessionId}
                place={describeCommentRange(draft.lines)}
                buildPayload={(body) => buildDraftPayload(draft, body)}
                onSaved={() => {
                  setDraft((current) => (current?.id === draft.id ? undefined : current));
                }}
                onCancel={() => {
                  setDraft(undefined);
                }}
              />
            ),
          },
        ]),
    ...(placed?.placed ?? []).map(({ comment, endLine }) => ({
      key: comment.id,
      side: comment.anchor.side,
      line: endLine,
      content: renderCard(comment, false),
    })),
    ...(placedThreads?.placed ?? []).map(({ item, endLine }) => ({
      key: `thread:${item.thread.id}`,
      side: item.thread.side,
      line: endLine,
      content: renderThread(item, false),
    })),
  ];
  const waiting = comments.filter(waitsOnUser).length;

  let body: ReactNode;
  if (shown.binary || diff?.patchOmitted === "binary") {
    body = <p className={NOTE}>A binary file. Its changes are not shown.</p>;
  } else if (diff?.patchOmitted === "tooLarge") {
    body = <p className={NOTE}>This diff is too large to show here.</p>;
  } else if (diff !== undefined && diff.patch !== null) {
    body = (
      <DiffView
        patch={diff.patch}
        look={look}
        notes={notes}
        commenting={
          canComment ? { owner: sessionId, draft: draft?.lines, onComment: openDraft } : undefined
        }
        emptyNotice={
          <p className={NOTE}>
            {diff.change === "renamed" ? "Renamed, with no changed lines." : "No changed lines."}
          </p>
        }
      />
    );
  } else if (failure !== undefined) {
    body = (
      <p role="alert" className={NOTE}>
        Could not read this diff: {failure}
      </p>
    );
  } else {
    // Until it is read, the file keeps about the room its diff takes, 20px per row, the
    // diff's line height, so the files under it stay where they will be and only the files
    // near the screen are read. The note is replaced when the diff arrives, so the browser
    // does not anchor the view to it (see the body below).
    body = (
      <p
        className={NOTE}
        style={{ minHeight: estimateDiffRows(file) * 20, overflowAnchor: "none" }}
      >
        Reading the diff…
      </p>
    );
  }

  const slash = shown.path.lastIndexOf("/");
  return (
    <section
      ref={sectionRef}
      data-file-path={file.path}
      data-open={open ? "" : undefined}
      style={canComment ? COMMENTING_ROOM : undefined}
      className="mb-2.5 rounded-card bg-(--diff-code-bg)"
    >
      <header
        className={cn(
          "sticky top-0 z-[3] flex h-9 items-center gap-2 border border-line-soft bg-(--diff-code-bg) pr-3 pl-1.5",
          open ? "rounded-t-card" : "rounded-card",
        )}
      >
        <button
          type="button"
          aria-expanded={open}
          ref={foldRef}
          title={shown.previousPath === null ? shown.path : `${shown.previousPath} → ${shown.path}`}
          onClick={() => {
            onSetOpen(file.path, !open);
          }}
          className="flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-control px-1.5 text-left text-muted hover:bg-line-soft focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-live"
        >
          <svg
            viewBox="0 0 12 12"
            className="size-3 shrink-0 text-faint"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.3}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d={open ? "M3 4.5l3 3 3-3" : "M4.5 3l3 3-3 3"} />
          </svg>
          <ChangeMark change={shown.change} />
          <span className="flex min-w-0 font-mono text-fine whitespace-nowrap">
            {shown.previousPath === null ? null : (
              <>
                <span className="min-w-0 shrink truncate text-faint">{shown.previousPath}</span>
                <span className="shrink-0 px-1.5 text-faint" aria-label="renamed to">
                  →
                </span>
              </>
            )}
            {/* A long path loses the end of its folders, so the file's name stays. */}
            <span className="min-w-0 shrink truncate text-faint">
              {shown.path.slice(0, slash + 1)}
            </span>
            <span className="shrink-0 font-emph text-ink">{shown.path.slice(slash + 1)}</span>
          </span>
        </button>
        {notCurrent === undefined ? null : (
          <span title={notCurrent} className="shrink-0 text-fine whitespace-nowrap text-attn">
            Not current
          </span>
        )}
        <CommentBubble count={waiting} />
        {openThreads === 0 ? null : (
          <span
            role="img"
            aria-label={describeOpenThreads(openThreads)}
            title={describeOpenThreads(openThreads)}
            className="flex shrink-0 items-center gap-1 font-mono text-fine text-muted tabular-nums"
          >
            <SourceMark />
            {openThreads}
          </span>
        )}
        {shown.binary ? null : (
          <ChangeCounts additions={shown.additions} deletions={shown.deletions} />
        )}
        {viewed === undefined ? null : (
          <label
            title={viewed.lockedBecause}
            className="flex shrink-0 cursor-pointer items-center gap-1.5 text-meta text-muted"
          >
            <ChoiceInput
              type="checkbox"
              checked={viewed.checked}
              disabled={viewed.lockedBecause !== undefined}
              onChange={viewed.onToggle}
            />
            Viewed
          </label>
        )}
      </header>
      {open ? (
        // One element, drawn or not, whose own style never changes: the browser keeps the view
        // still by anchoring it to the body, and drops that correction for an anchor whose
        // height changes. So the room an undrawn body keeps is a spacer inside it that is never
        // the anchor, and a far jump that lands among undrawn files stays put as they draw.
        <div
          ref={bodyRef}
          data-diff-arriving={drawn && arriving ? "" : undefined}
          onAnimationEnd={onArrivalEnd}
          className={BODY}
        >
          {drawn ? (
            <>
              {placed === undefined || placed.outdated.length === 0 ? null : (
                <div
                  role="group"
                  aria-label="Outdated comments"
                  className="border-b border-line-soft pt-1.5 pb-0.5"
                >
                  <p className="mx-3.5 mt-1 mb-0.5 text-meta text-muted">
                    {describeOutdated(placed.outdated.length, patch !== null)}
                  </p>
                  {placed.outdated.map((comment) => renderCard(comment, true))}
                </div>
              )}
              {placedThreads === undefined || placedThreads.outdated.length === 0 ? null : (
                <div
                  role="group"
                  aria-label="Outdated review threads"
                  className="border-b border-line-soft pt-1.5 pb-0.5"
                >
                  <p className="mx-3.5 mt-1 mb-0.5 text-meta text-muted">
                    {describeOutdated(placedThreads.outdated.length, patch !== null, true)}
                  </p>
                  {placedThreads.outdated.map((each) => renderThread(each, true))}
                </div>
              )}
              {body}
            </>
          ) : (
            <div
              style={{
                overflowAnchor: "none",
                height:
                  bodyHeight?.look === lookKey
                    ? bodyHeight.height
                    : estimateDiffRows(file) * 20 + NOTE_PADDING,
              }}
            />
          )}
        </div>
      ) : null}
    </section>
  );
}
