/**
 * The two folds of Review mode's head (spec 14 §Change views on the thread
 * surface): the compact Checks, which name every check not passing without
 * unfolding, and the description, folded to its first line. Both are drawn
 * from the blocks the source gives (`externalEntity.readBlocks`).
 */
import { useState, type JSX, type ReactNode } from "react";
import { summarizeDetails } from "@hercule/client-core/changes";
import type { Block, ChangeBlock, ChecksBlock } from "@hercule/contract";
import { CheckLine, CheckLog, EntityBlocks } from "./entity-blocks";

/** A fold's box: a `--line-soft` hairline and the control radius, as the Review Threads' box. */
export const FOLD_BOX = "rounded-control border border-line-soft text-meta";

/** A fold's head row: 32px, its words in the row's muted ink, its title in ink. */
export const FOLD_HEAD = "flex min-h-8 w-full items-center gap-2 px-2.5 text-left text-muted";

/** A chevron that points right while its fold is closed, and down while it is open. */
export function Chevron({ open }: { readonly open: boolean }): JSX.Element {
  return (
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
  );
}

/**
 * One fold: a head that unfolds it when it has something to unfold, and what
 * it holds. `line` follows the head only while the fold is closed, as a
 * glimpse of what unfolding shows.
 */
function Fold({
  label,
  head,
  line,
  folded,
  unfolded,
}: {
  readonly label: string;
  readonly head: ReactNode;
  readonly line?: string;
  readonly folded: ReactNode;
  readonly unfolded: ReactNode;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label={label} className={FOLD_BOX}>
      {unfolded === null ? (
        <div className={FOLD_HEAD}>
          {/* Room for the chevron the others carry, so the titles line up. */}
          <span className="size-3 shrink-0" />
          {head}
        </div>
      ) : (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
          }}
          className={`${FOLD_HEAD} cursor-pointer rounded-control hover:bg-line-soft focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-live`}
        >
          <Chevron open={open} />
          {head}
          {open || line === undefined || line === "" ? null : (
            <span className="min-w-0 flex-1 truncate">{line}</span>
          )}
        </button>
      )}
      {open ? unfolded : folded}
    </section>
  );
}

/** Returns "N <noun>" for each count above nothing, joined by " · ". */
const joinCounts = (counts: readonly (readonly [number, string])[]): string =>
  counts
    .filter(([count]) => count > 0)
    .map(([count, noun]) => `${String(count)} ${noun}`)
    .join(" · ");

/**
 * Renders a change's checks as one compact fold: "Checks" and the counts of
 * the latest commit's checks (`totals`, from the change block), then, folded,
 * the name of each check that failed or has not finished (`checks`, the
 * checks block). Unfolded, each such check also links to its run and shows
 * the end of its log. A change whose checks all passed has nothing to
 * unfold; one with no checks draws nothing.
 */
export function ChecksFold({
  checks,
  totals,
}: {
  readonly checks: ChecksBlock | undefined;
  readonly totals: ChangeBlock["checks"];
}): JSX.Element | null {
  const rows = checks?.rows ?? [];
  const failed = totals?.failed ?? rows.filter((row) => row.state === "failed").length;
  const pending = totals?.pending ?? rows.filter((row) => row.state === "pending").length;
  const passed = totals?.passed ?? checks?.passed ?? 0;
  if (failed + pending + passed === 0) return null;
  const more =
    checks === undefined || checks.omitted === 0 ? null : (
      <p className="pl-4 text-faint">and {checks.omitted} more</p>
    );
  const list = (unfolded: boolean): ReactNode =>
    rows.length === 0 ? null : (
      <div className="flex flex-col pr-2.5 pb-1.5 pl-[30px]">
        {rows.map((row, index) => (
          // Two checks can share a name, and the rows never change order.
          <div key={index} className="flex flex-col gap-1">
            <CheckLine state={row.state} name={row.name} url={unfolded ? row.url : undefined} />
            {unfolded && row.log !== undefined ? <CheckLog log={row.log} /> : null}
          </div>
        ))}
        {more}
      </div>
    );
  return (
    <Fold
      label="Checks"
      head={
        <>
          <b className="shrink-0 font-emph text-ink">Checks</b>
          <span className="min-w-0 truncate">
            {joinCounts([
              [failed, "failed"],
              [pending, "pending"],
              [passed, "passed"],
            ])}
          </span>
        </>
      }
      folded={list(false)}
      unfolded={list(true)}
    />
  );
}

/**
 * Renders the blocks of a change other than its totals and its checks, such
 * as its description, as one fold: the first block's title and, folded, the
 * first line of its text. Unfolded, every block (`EntityBlocks`), the first
 * without the title the head shows. Draws nothing when there are none.
 */
export function DetailsFold({
  blocks,
  timezone,
  now,
}: {
  readonly blocks: readonly Block[];
  readonly timezone: string;
  readonly now: Date;
}): JSX.Element | null {
  if (blocks.length === 0) return null;
  const { title, line } = summarizeDetails(blocks);
  return (
    <Fold
      label={title}
      head={<b className="shrink-0 font-emph text-ink">{title}</b>}
      line={line}
      folded={null}
      unfolded={
        <div className="px-2.5 pt-1 pb-3">
          {/* The head already names the first block. */}
          <EntityBlocks blocks={blocks} timezone={timezone} now={now} leadTitled />
        </div>
      }
    />
  );
}
