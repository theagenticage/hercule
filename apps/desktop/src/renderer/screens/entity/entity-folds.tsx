/**
 * The two folds of Review mode's head (spec 17 §Change views, The Entity
 * surface): the compact Checks, which name every check not passing without
 * unfolding, and the description, folded to its first line. Both are drawn
 * from the blocks the source gives (`externalEntity.readBlocks`), so the
 * Inbox's own drawing of those blocks stays as it is.
 */
import { useState, type JSX, type ReactNode } from "react";
import { summarizeDetails } from "@hercule/client-core/changes";
import type { Block, ChangeBlock, ChecksBlock } from "@hercule/contract";
import { ChevronDownIcon } from "../../icons/chevron-down";
import { ChevronRightIcon } from "../../icons/chevron-right";
import { InboxBlocks } from "../inbox/inbox-blocks";

/** One fold: a head that unfolds it when it has something to unfold, and what it holds. */
function Fold({
  head,
  folded,
  unfolded,
}: {
  readonly head: ReactNode;
  readonly folded: ReactNode;
  readonly unfolded: ReactNode;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <section className="entity-fold">
      {unfolded === null ? (
        <div className="entity-fold-head">{head}</div>
      ) : (
        <button
          type="button"
          className="entity-fold-head"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
          }}
        >
          {open ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
          {head}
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
      <p className="entity-check-more">and {checks.omitted} more</p>
    );
  return (
    <Fold
      head={
        <>
          <b>Checks</b>
          <span>
            {joinCounts([
              [failed, "failed"],
              [pending, "pending"],
              [passed, "passed"],
            ])}
          </span>
        </>
      }
      folded={
        rows.length === 0 ? null : (
          <div className="entity-checks">
            {rows.map((row, index) => (
              // Two checks can share a name, and the rows never change order.
              <p key={index} className="entity-check">
                <span className="entity-check-dot" data-state={row.state} />
                {row.name}
                <span className="entity-check-state">· {row.state}</span>
              </p>
            ))}
            {more}
          </div>
        )
      }
      unfolded={
        rows.length === 0 ? null : (
          <div className="entity-checks">
            {rows.map((row, index) => (
              <div key={index}>
                <p className="entity-check">
                  <span className="entity-check-dot" data-state={row.state} />
                  {row.url === undefined ? (
                    row.name
                  ) : (
                    <a href={row.url} target="_blank" rel="noreferrer">
                      {row.name}
                    </a>
                  )}
                  <span className="entity-check-state">· {row.state}</span>
                </p>
                {row.log === undefined ? null : <pre className="entity-check-log">{row.log}</pre>}
              </div>
            ))}
            {more}
          </div>
        )
      }
    />
  );
}

/**
 * Renders the blocks of a change other than its totals and its checks, such
 * as its description, as one fold: the first block's title and, folded, the
 * first line of its text. Unfolded, every block, drawn by the Inbox's blocks.
 * Draws nothing when there are none.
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
      head={
        <>
          <b>{title}</b>
          {line === "" ? null : <span className="entity-fold-line">{line}</span>}
        </>
      }
      folded={null}
      unfolded={
        <div className="entity-details">
          <InboxBlocks blocks={blocks} timezone={timezone} now={now} />
        </div>
      }
    />
  );
}
