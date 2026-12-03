/**
 * One file of a diff, as the Changes surface and the Entity surface's Review
 * mode draw it (spec 17 §Change views, Files): its sticky header and, while
 * it is unfolded, its diff with the Review Comments on it. It reads nothing:
 * the caller gives it the file, its diff once read, and what the user can do
 * with it, so a checkout's file read from the runner and a pull request's
 * file read from its source draw alike.
 */
import { useEffect, useRef, useState, type JSX, type ReactNode, type Ref } from "react";
import {
  cutExcerpt,
  describeCommentPlace,
  extractPatchLines,
  placeFileComments,
  readFirstSection,
  waitsOnUser,
} from "@hercule/client-core/changes";
import type { ChangedFile, FileDiff, ReviewComment, ReviewCommentAnchor } from "@hercule/contract";
import { CheckIcon } from "../../icons/check";
import { ChevronDownIcon } from "../../icons/chevron-down";
import { ChevronRightIcon } from "../../icons/chevron-right";
import { useReviewCommentActions } from "../review/use-review-comments";
import { ChangeCounts, ChangeMark } from "./change-counts";
import { CommentBubble } from "./comment-bubble";
import { CommentCard, CommentForm } from "./comment-card";
import { DiffView, type DiffLines, type DiffLook, type DiffNote } from "./diff-view";

declare module "react" {
  interface CSSProperties {
    /** About how many rows a file's diff takes, as `estimateDiffRows` works it out. */
    "--diff-rows"?: number;
  }
}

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
  readonly lines: DiffLines;
  readonly excerpt: string | undefined;
}

/** The words of a form's failure when the lines picked are not all in the diff's hunks. */
const LINES_NOT_IN_DIFF = "These lines are not all in the diff. Pick lines the diff shows.";

/**
 * Returns the outdated strip's heading for `count` comments: on a diff with
 * a patch (`placeable`), the lines they quote changed; on one without, such
 * as a binary file, the diff is not shown.
 */
const describeOutdated = (count: number, placeable: boolean): string =>
  `${count === 1 ? "1 comment" : `${String(count)} comments`} ${placeable ? (count === 1 ? "quotes lines that changed" : "quote lines that changed") : "cannot be shown on this diff"}.`;

/** The most rows a placeholder makes room for, so a huge file does not push the rest far away. */
const MAX_ESTIMATED_ROWS = 80;

/**
 * Returns about how many rows the diff of `file` takes: its changed lines
 * and a few lines of context around them, at most `MAX_ESTIMATED_ROWS`.
 */
export const estimateDiffRows = (file: ChangedFile): number =>
  Math.min(MAX_ESTIMATED_ROWS, file.additions + file.deletions + 6);

/** The lines a new comment is about, with the file's path and what they quote, to point an anchor at. */
export interface AnchorLines extends DiffLines {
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
 * Renders `file`, one file of a diff:
 *
 * - its header sticks to the top of the list while its diff scrolls under
 *   it: a fold button with the change's mark and the path (`previous → path`
 *   for a rename), "Not current" when `notCurrent` says why the diff shown is
 *   from an earlier read, the bubble of its comments that wait on the user,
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
 * `comments` are the comments of the thread `sessionId` on this file. Once
 * its diff is read, each sits under the lines its excerpt matches
 * (`placeFileComments`); one that matches nowhere, or any on a diff with no
 * patch, goes to the outdated strip above the diff, with the lines it
 * quotes. With `canComment`, the gutter's "+" and a drag over line numbers
 * open the form a comment is written in, under its lines; it saves the lines
 * it quotes with the text, pointed at by `anchorFor`, and the comment goes
 * with the next message. The card of the comment `focusCommentId` takes the
 * focus once drawn, and `onCommentFocused` is called.
 */
export function DiffFileCard({
  sectionRef,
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
}: {
  readonly sectionRef?: Ref<HTMLElement>;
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
}): JSX.Element {
  const foldRef = useRef<HTMLButtonElement>(null);
  const shown = diff ?? file;

  useEffect(() => {
    if (!takeFocus) return;
    foldRef.current!.focus({ preventScroll: true });
    onFocusTaken();
  }, [takeFocus, onFocusTaken]);

  const actions = useReviewCommentActions(sessionId);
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
  const openDraft = (lines: DiffLines): void => {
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
  /** Saves `saved`'s comment for its own thread, then closes its form, unless a newer one took its place. */
  const saveDraft = async (saved: Draft, body: string): Promise<void> => {
    if (saved.excerpt === undefined) throw new Error(LINES_NOT_IN_DIFF);
    await actions.create(
      saved.sessionId,
      anchorFor({ path: shown.path, ...saved.lines, excerpt: cutExcerpt(saved.excerpt) }),
      body,
    );
    setDraft((current) => (current?.id === saved.id ? undefined : current));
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
              <CommentForm
                key={`draft-${String(draft.id)}`}
                place={describeCommentPlace({ path: shown.path, ...draft.lines })}
                saveLabel="Add to message"
                onSave={(body) => saveDraft(draft, body)}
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
  ];
  const waiting = comments.filter(waitsOnUser).length;

  let body: ReactNode;
  if (shown.binary || diff?.patchOmitted === "binary") {
    body = <p className="changes-file-note">A binary file. Its changes are not shown.</p>;
  } else if (diff?.patchOmitted === "tooLarge") {
    body = <p className="changes-file-note">This diff is too large to show here.</p>;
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
          <p className="changes-file-note">
            {diff.change === "renamed" ? "Renamed, with no changed lines." : "No changed lines."}
          </p>
        }
      />
    );
  } else if (failure !== undefined) {
    body = (
      <p className="changes-file-note" role="alert">
        Could not read this diff: {failure}
      </p>
    );
  } else {
    // Until it is read, the file keeps about the room its diff takes, so the files
    // under it stay where they will be and only the files near the screen are read.
    body = (
      <p
        className="changes-file-note changes-file-reading"
        style={{ "--diff-rows": estimateDiffRows(file) }}
      >
        Reading the diff…
      </p>
    );
  }

  const slash = shown.path.lastIndexOf("/");
  return (
    <section
      ref={sectionRef}
      className="changes-file"
      data-file-path={file.path}
      data-open={open ? "" : undefined}
      data-commenting={canComment ? "" : undefined}
    >
      <header className="changes-file-head">
        <button
          type="button"
          className="changes-file-fold"
          aria-expanded={open}
          ref={foldRef}
          title={shown.previousPath === null ? shown.path : `${shown.previousPath} → ${shown.path}`}
          onClick={() => {
            onSetOpen(file.path, !open);
          }}
        >
          {open ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
          <ChangeMark change={shown.change} />
          <span className="changes-path">
            {shown.previousPath === null ? null : (
              <>
                <span className="changes-path-dir">{shown.previousPath}</span>
                <span className="changes-path-arrow" aria-label="renamed to">
                  →
                </span>
              </>
            )}
            <span className="changes-path-dir">{shown.path.slice(0, slash + 1)}</span>
            <span className="changes-path-name">{shown.path.slice(slash + 1)}</span>
          </span>
        </button>
        {notCurrent === undefined ? null : (
          <span className="changes-tag" title={notCurrent}>
            Not current
          </span>
        )}
        <CommentBubble count={waiting} />
        {shown.binary ? null : (
          <ChangeCounts additions={shown.additions} deletions={shown.deletions} />
        )}
        {viewed === undefined ? null : (
          <label className="changes-viewed">
            <span className="choice-box">
              <input
                type="checkbox"
                checked={viewed.checked}
                disabled={viewed.lockedBecause !== undefined}
                title={viewed.lockedBecause}
                onChange={viewed.onToggle}
              />
              <CheckIcon size={12} />
            </span>
            Viewed
          </label>
        )}
      </header>
      {open ? (
        <div className="changes-file-body">
          {placed === undefined || placed.outdated.length === 0 ? null : (
            <div className="changes-outdated" role="group" aria-label="Outdated comments">
              <p className="changes-outdated-head">
                {describeOutdated(placed.outdated.length, patch !== null)}
              </p>
              {placed.outdated.map((comment) => renderCard(comment, true))}
            </div>
          )}
          {body}
        </div>
      ) : null}
    </section>
  );
}
