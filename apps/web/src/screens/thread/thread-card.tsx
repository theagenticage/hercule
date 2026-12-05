/**
 * The Thread Card (spec 14 §Change views on the thread surface): the rows
 * `buildThreadCard` builds, drawn beside the transcript or floating over it
 * (`ThreadCardHost`). Each row is one line; its tooltip is
 * `describeCardRow`'s sentence.
 *
 * A Changes row opens that checkout's Changes tab in the side pane, and an
 * entity's row that entity's Entity tab; the entity's link to its source
 * shows on the row's hover and focus, only when its url is a web address
 * (`isWebUrl`).
 */
import { useState, type JSX, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  SUBAGENTS_TAB,
  nameSubagent,
  openSidePaneTab,
  type HerculeClient,
} from "@hercule/client-core";
import {
  describeCardRow,
  isWebUrl,
  listSiblingSubagents,
  nestSubagents,
  signalCardRow,
  splitSiblings,
  type ChangesCardRow,
  type EntityCardRow,
  type SiblingCardRow,
  type ThreadCard as ThreadCardModel,
  type ThreadCardRow,
} from "@hercule/client-core/thread-card";
import { TaskGlyph, cn } from "@hercule/ui";
import { subagentsQuery } from "../../app/screen-queries";
import { CommentBubble } from "../comment-bubble";
import { changeSidePaneLayout } from "../side-pane/use-side-pane";
import { SourceMark } from "../source-mark";
import { useLinkedUnfolded } from "./thread-card-state";

/** How far one step of indent moves a row, in px. */
const INDENT_STEP = 12;

/** The part of a row that takes its click: a button, a link, or the row's text when it opens nothing. */
const PRESS =
  "flex h-[30px] min-w-0 flex-1 items-center gap-2.5 rounded-control px-2 text-left text-row text-ink";

/** What a press that opens something adds to `PRESS`. */
const PRESSABLE =
  "cursor-pointer hover:bg-line-soft focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-live";

/** The colour of a signal's word, by its tone: colour at word scale only. */
const TONE_COLOURS: Readonly<
  Record<NonNullable<ReturnType<typeof signalCardRow>>["tone"], string>
> = {
  need: "text-attn",
  fail: "text-fail",
  live: "text-live",
  quiet: "text-faint",
};

/** The glyphs of the card's rows, each 12px drawn on a 12px grid in the row's muted ink. */
const GLYPHS = {
  runner: "M2 2.5h8v5.5H2zM1 10h10",
  branch: "M3.5 2v8M3.5 7.5c0-2.5 5-1.5 5-4.5M8.5 1.5v1.5",
  changes: "M3 1.5v4M1 3.5h4M7 9h4M2 10.5l8-9",
  link: "M5 7l2-2M4.2 5.6 3 6.8a1.7 1.7 0 0 0 2.4 2.4l1.2-1.2M7.8 6.4 9 5.2a1.7 1.7 0 0 0-2.4-2.4L5.4 4",
  more: "M2.5 6h.01M6 6h.01M9.5 6h.01",
} as const;

/** Renders the glyph `name`, at the start of a row. */
function Glyph({ name }: { readonly name: keyof typeof GLYPHS }): JSX.Element {
  return (
    <svg
      viewBox="0 0 12 12"
      className="size-3 shrink-0 text-muted"
      fill="none"
      stroke="currentColor"
      strokeWidth={name === "more" ? 2 : 1.15}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={GLYPHS[name]} />
    </svg>
  );
}

/** A chevron that points right while its fold is closed, and down while it is open. */
function Chevron({ open }: { readonly open: boolean }): JSX.Element {
  return (
    <svg
      viewBox="0 0 12 12"
      className="size-3 shrink-0"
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

/** Renders a row's end: what `signalCardRow` says, in its tone. */
function Signal({ row }: { readonly row: ThreadCardRow }): JSX.Element | null {
  const signal = signalCardRow(row);
  return signal === undefined ? null : (
    <span className={cn("shrink-0 text-meta", TONE_COLOURS[signal.tone])}>{signal.text}</span>
  );
}

/** The small dot of an agent: filled in the live hue while it works, a faint ring at rest. */
function StateDot({ working }: { readonly working: boolean }): JSX.Element {
  return (
    <span className="flex w-3 shrink-0 justify-center" aria-hidden="true">
      <span
        className={cn("size-1.5 rounded-full", working ? "bg-live" : "border-[1.5px] border-faint")}
      />
    </span>
  );
}

/** The label of a row, cut at its end when it is too long. */
function Label({ children }: { readonly children: ReactNode }): JSX.Element {
  return <span className="min-w-0 flex-1 truncate">{children}</span>;
}

/**
 * One line of the card: `press`, the element that takes its click, with
 * `unfold` beside it when the row unfolds rows of its own, and `out` over
 * its right end while the row is hovered or holds the focus. `indent` steps
 * it in, for a row inside a fold, whose text is muted.
 */
function Row({
  press,
  unfold,
  out,
  indent = 0,
}: {
  readonly press: ReactNode;
  readonly unfold?: ReactNode;
  readonly out?: ReactNode;
  readonly indent?: number;
}): JSX.Element {
  return (
    <div
      className={cn(
        "group/row relative flex items-center",
        indent > 0 && "[&>*:first-child]:h-7 [&>*:first-child]:text-muted",
      )}
      style={indent === 0 ? undefined : { paddingLeft: indent * INDENT_STEP }}
    >
      {press}
      {unfold}
      {out}
    </div>
  );
}

/** The chevron that unfolds the rows under a row: a target of its own beside the row's press. */
function Unfold({
  open,
  label,
  onToggle,
}: {
  readonly open: boolean;
  readonly label: string;
  readonly onToggle: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={label}
      title={label}
      onClick={onToggle}
      className="flex size-[30px] shrink-0 cursor-pointer items-center justify-center rounded-control text-faint hover:bg-line-soft hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-live"
    >
      <Chevron open={open} />
    </button>
  );
}

/** What the card does when a row opens a surface, a thread or a page. */
interface CardActions {
  readonly client: HerculeClient;
  readonly workKey: string;
  /** Called after a row opened something, so a floating card closes. */
  readonly onOpened: () => void;
}

/** Opens the Subagents tab in the side pane of the work, then lets the card close. */
const openSubagentsTab = ({ workKey, onOpened }: CardActions): void => {
  changeSidePaneLayout(workKey, (layout) => openSidePaneTab(layout, SUBAGENTS_TAB));
  onOpened();
};

/**
 * The row of a checkout's Changes: its name, the comments that wait on the
 * user, and its totals. It opens the checkout's Changes tab in the side pane.
 */
function ChangesRow({
  row,
  actions,
}: {
  readonly row: ChangesCardRow;
  readonly actions: CardActions;
}): JSX.Element {
  return (
    <Row
      press={
        <button
          type="button"
          title={describeCardRow(row)}
          onClick={() => {
            changeSidePaneLayout(actions.workKey, (layout) =>
              openSidePaneTab(layout, {
                kind: "changes",
                workspaceId: row.workspaceId,
                checkoutId: row.checkoutId,
              }),
            );
            actions.onOpened();
          }}
          className={cn(PRESS, PRESSABLE)}
        >
          <Glyph name="changes" />
          <Label>{row.repoName === undefined ? "Changes" : `Changes · ${row.repoName}`}</Label>
          <CommentBubble count={row.waiting} />
          {row.totals === undefined ? null : (
            <span className="shrink-0 font-mono text-fine tabular-nums">
              <span className="text-ok">+{row.totals.additions}</span>{" "}
              <span className="text-fail">−{row.totals.deletions}</span>
            </span>
          )}
        </button>
      }
    />
  );
}

/**
 * The row of a linked External Entity: its identifier, its title and its
 * state. It opens the entity's Entity tab in the side pane. While the row is
 * hovered or holds the focus, a link over its right end opens the entity at
 * its source, in a new tab, when its url is a web address; a plugin's url
 * that is not one is never opened.
 */
function EntityRow({
  row,
  indent = 0,
  actions,
}: {
  readonly row: EntityCardRow;
  readonly indent?: number;
  readonly actions: CardActions;
}): JSX.Element {
  const { entity } = row;
  return (
    <Row
      indent={indent}
      press={
        <button
          type="button"
          title={describeCardRow(row)}
          onClick={() => {
            changeSidePaneLayout(actions.workKey, (layout) =>
              openSidePaneTab(layout, { kind: "entity", entityId: entity.id }),
            );
            actions.onOpened();
          }}
          className={cn(
            PRESS,
            PRESSABLE,
            // Room for the link to the source, so it never covers the row's state.
            isWebUrl(entity.url) && "group-focus-within/row:pr-8 group-hover/row:pr-8",
          )}
        >
          <Glyph name="link" />
          <Label>
            <span className="text-muted">{entity.identifier}</span> {entity.title}
          </Label>
          <Signal row={row} />
        </button>
      }
      out={
        // A plugin's url that is not a web address is never opened.
        isWebUrl(entity.url) ? (
          <a
            href={entity.url}
            target="_blank"
            rel="noreferrer"
            aria-label={`Open ${entity.identifier} at its source`}
            title={`Open ${entity.identifier} at its source`}
            onClick={actions.onOpened}
            className="invisible absolute top-1/2 right-[3px] flex size-6 -translate-y-1/2 items-center justify-center rounded-control border border-line-soft bg-raised text-muted group-focus-within/row:visible group-hover/row:visible hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-live"
          >
            <SourceMark />
          </a>
        ) : undefined
      }
    />
  );
}

/** How many subagents an agent has, as a mark on its row: the number, and a live dot while one works. */
function SubagentMark({
  total,
  running,
}: {
  readonly total: number;
  readonly running: number;
}): JSX.Element | null {
  if (total === 0) return null;
  return (
    <span
      className="flex shrink-0 items-center gap-1 font-mono text-fine text-faint tabular-nums"
      title={`${String(total)} ${total === 1 ? "subagent" : "subagents"}`}
    >
      {running > 0 ? <span className="size-1.5 rounded-full bg-live" aria-hidden="true" /> : null}
      {total}
    </span>
  );
}

/** A faint row that says how many rows a list leaves out. */
function MoreRow({
  indent,
  text,
}: {
  readonly indent: number;
  readonly text: string;
}): JSX.Element {
  return <Row indent={indent} press={<span className={cn(PRESS, "text-faint")}>{text}</span>} />;
}

/**
 * The rows of another thread's subagents, read when the row unfolds: the
 * most recently active first (running ones, then ended ones), at most six,
 * then "and N more". Each opens that subagent's page.
 */
function SiblingSubagentRows({
  sessionId,
  indent,
  actions,
}: {
  readonly sessionId: string;
  readonly indent: number;
  readonly actions: CardActions;
}): JSX.Element | null {
  // Read again on each unfold: no live topic keeps another thread's subagents current.
  const subagents = useQuery({
    ...subagentsQuery(actions.client, sessionId),
    refetchOnMount: "always",
  }).data;
  if (subagents === undefined) return null;
  const { shown, folded } = listSiblingSubagents(subagents);
  const more = folded.length;
  return (
    <>
      {shown.map((subagent) => (
        <Row
          key={subagent.id}
          indent={indent}
          press={
            <Link
              to="/threads/$sessionId/subagents/$subagentId"
              params={{ sessionId, subagentId: subagent.id }}
              onClick={actions.onOpened}
              className={cn(PRESS, PRESSABLE)}
            >
              <StateDot working={subagent.status === "running"} />
              <Label>{nameSubagent(subagent)}</Label>
              {subagent.status === "running" ? (
                <span className="shrink-0 text-meta text-live">working</span>
              ) : null}
            </Link>
          }
        />
      ))}
      {more === 0 ? null : <MoreRow indent={indent} text={`and ${String(more)} more`} />}
    </>
  );
}

/**
 * Another thread of the work: its state at the row's end, its subagents'
 * mark, and the chevron that unfolds them beneath it. The row opens the
 * thread.
 */
function SiblingRow({
  row,
  indent,
  actions,
}: {
  readonly row: SiblingCardRow;
  readonly indent: number;
  readonly actions: CardActions;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const { total, running } = row.subagentCounts;
  return (
    <>
      <Row
        indent={indent}
        press={
          <Link
            to="/threads/$sessionId"
            params={{ sessionId: row.sessionId }}
            title={describeCardRow(row)}
            onClick={actions.onOpened}
            className={cn(PRESS, PRESSABLE)}
          >
            <StateDot working={row.state === "working"} />
            <Label>{row.roleLabel ?? row.name}</Label>
            <Signal row={row} />
            <CommentBubble count={row.findings} />
            <SubagentMark total={total} running={running} />
          </Link>
        }
        unfold={
          total === 0 ? undefined : (
            <Unfold
              open={open}
              label={`Subagents of ${row.roleLabel ?? row.name}`}
              onToggle={() => {
                setOpen(!open);
              }}
            />
          )
        }
      />
      {open ? (
        <SiblingSubagentRows sessionId={row.sessionId} indent={indent + 1} actions={actions} />
      ) : null}
    </>
  );
}

/** A row that unfolds the rows under it, with `end` and a chevron at its end. */
function Fold({
  glyph,
  label,
  title,
  end,
  open,
  onToggle,
  children,
}: {
  readonly glyph: keyof typeof GLYPHS;
  readonly label: string;
  readonly title: string;
  readonly end?: ReactNode;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <>
      <Row
        press={
          <button
            type="button"
            aria-expanded={open}
            title={title}
            onClick={onToggle}
            className={cn(PRESS, PRESSABLE)}
          >
            <Glyph name={glyph} />
            <Label>{label}</Label>
            <span className="flex shrink-0 items-center gap-1.5 text-faint">
              {end}
              <Chevron open={open} />
            </span>
          </button>
        }
      />
      {open ? children : null}
    </>
  );
}

/** The Linked group: one fold, closed at first, kept per work. */
function LinkedFold({
  linked,
  actions,
}: {
  readonly linked: NonNullable<ThreadCardModel["linked"]>;
  readonly actions: CardActions;
}): JSX.Element {
  const [open, setOpen] = useLinkedUnfolded(actions.workKey);
  const { task } = linked;
  return (
    <Fold
      glyph="link"
      label="Linked"
      title={`${String(linked.count)} linked to this work`}
      end={<span className="font-mono text-fine tabular-nums">{linked.count}</span>}
      open={open}
      onToggle={() => {
        setOpen(!open);
      }}
    >
      {task === undefined ? null : (
        <Row
          indent={1}
          press={
            <Link
              to="/tasks"
              search={{ task: task.taskId }}
              title={describeCardRow(task)}
              onClick={actions.onOpened}
              className={cn(PRESS, PRESSABLE)}
            >
              <TaskGlyph className="size-3 shrink-0" />
              <Label>{task.title}</Label>
              <span className="shrink-0 text-meta text-faint">{task.stage}</span>
            </Link>
          }
        />
      )}
      {linked.entities.map((row) => (
        <EntityRow key={row.entity.id} row={row} indent={1} actions={actions} />
      ))}
      {linked.more === 0 ? null : <MoreRow indent={1} text={`and ${String(linked.more)} more`} />}
    </Fold>
  );
}

/** The work's other threads past the first five, behind one fold. */
function FoldedSiblings({
  folded,
  label,
  actions,
}: {
  readonly folded: readonly SiblingCardRow[];
  readonly label: string;
  readonly actions: CardActions;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <Fold
      glyph="more"
      label={label}
      title={folded.map(describeCardRow).join(" ")}
      open={open}
      onToggle={() => {
        setOpen(!open);
      }}
    >
      {folded.map((row) => (
        <SiblingRow key={row.sessionId} row={row} indent={1} actions={actions} />
      ))}
    </Fold>
  );
}

/** The thread's own subagents, one row each, each under the one that started it. */
function OwnSubagentRows({
  sessionId,
  actions,
}: {
  readonly sessionId: string;
  readonly actions: CardActions;
}): JSX.Element | null {
  // The thread's loader read them, and the thread's `subagent` topic keeps them current.
  const subagents = useQuery(subagentsQuery(actions.client, sessionId)).data;
  if (subagents === undefined) return null;
  return (
    <>
      {nestSubagents(subagents).map(({ subagent, depth }) => (
        <Row
          key={subagent.id}
          indent={1 + depth}
          press={
            <button
              type="button"
              onClick={() => {
                openSubagentsTab(actions);
              }}
              className={cn(PRESS, PRESSABLE)}
            >
              <StateDot working={subagent.status === "running"} />
              <Label>{nameSubagent(subagent)}</Label>
              {subagent.status === "running" ? (
                <span className="shrink-0 text-meta text-live">working</span>
              ) : null}
            </button>
          }
        />
      ))}
    </>
  );
}

/** The Agents group: the work's other threads most recently active first, then the thread's own subagents. */
function AgentsGroup({
  agents,
  actions,
}: {
  readonly agents: NonNullable<ThreadCardModel["agents"]>;
  readonly actions: CardActions;
}): JSX.Element {
  const { subagents } = agents;
  // Unset until the user presses the chevron, so the rows follow the setting,
  // which may answer after the card first draws.
  const [unfolded, setUnfolded] = useState<boolean | undefined>(undefined);
  const subagentsOpen = unfolded ?? subagents?.startsUnfolded ?? false;
  const { shown, folded, foldedLabel } = splitSiblings(agents.siblings);
  return (
    <Group>
      {shown.map((row) => (
        <SiblingRow key={row.sessionId} row={row} indent={0} actions={actions} />
      ))}
      {foldedLabel === undefined ? null : (
        <FoldedSiblings folded={folded} label={foldedLabel} actions={actions} />
      )}
      {subagents === undefined ? null : (
        <>
          <Row
            press={
              <button
                type="button"
                title={describeCardRow(subagents)}
                onClick={() => {
                  openSubagentsTab(actions);
                }}
                className={cn(PRESS, PRESSABLE)}
              >
                <StateDot working={subagents.running > 0} />
                <Label>
                  {subagents.total} {subagents.total === 1 ? "subagent" : "subagents"}
                </Label>
                <Signal row={subagents} />
              </button>
            }
            unfold={
              <Unfold
                open={subagentsOpen}
                label="This thread's subagents"
                onToggle={() => {
                  setUnfolded(!subagentsOpen);
                }}
              />
            }
          />
          {subagentsOpen ? (
            <OwnSubagentRows sessionId={subagents.sessionId} actions={actions} />
          ) : null}
        </>
      )}
    </Group>
  );
}

/** One group of the card's rows, a hairline above every group but the first. */
function Group({ children }: { readonly children: ReactNode }): JSX.Element {
  return (
    <section className="flex flex-col p-1 [&+&]:border-t [&+&]:border-line-soft">
      {children}
    </section>
  );
}

/**
 * Renders the card `card` of the thread `sessionId`, whose work is `workKey`:
 * its groups in order, each left out when it has no row. `onOpened` is called
 * when a row opened a surface, a thread or a page, so a floating card closes.
 */
export function ThreadCard({
  client,
  card,
  sessionId,
  workKey,
  onOpened,
}: {
  readonly client: HerculeClient;
  readonly card: ThreadCardModel;
  /** The thread the card sits beside. */
  readonly sessionId: string;
  readonly workKey: string;
  readonly onOpened: () => void;
}): JSX.Element {
  const actions: CardActions = { client, workKey, onOpened };
  return (
    <>
      {card.where.length === 0 ? null : (
        <Group>
          {card.where.map((row) => (
            <Row
              key={row.kind === "runner" ? "runner" : row.checkoutId}
              press={
                <span className={PRESS} title={describeCardRow(row)}>
                  <Glyph name={row.kind === "runner" ? "runner" : "branch"} />
                  <Label>
                    {row.kind === "runner" ? (
                      row.name
                    ) : (
                      <>
                        <span className="font-mono text-meta">{row.branch ?? "No branch"}</span>
                        {row.repoName === undefined ? null : (
                          <span className="text-muted"> · {row.repoName}</span>
                        )}
                      </>
                    )}
                  </Label>
                  <Signal row={row} />
                </span>
              }
            />
          ))}
        </Group>
      )}
      {card.active.length === 0 ? null : (
        <Group>
          {card.active.map((row) =>
            row.kind === "changes" ? (
              <ChangesRow key={row.checkoutId} row={row} actions={actions} />
            ) : (
              <EntityRow key={row.entity.id} row={row} actions={actions} />
            ),
          )}
        </Group>
      )}
      {card.linked === undefined ? null : (
        <Group>
          <LinkedFold linked={card.linked} actions={actions} />
        </Group>
      )}
      {card.agents === undefined ? null : (
        // Keyed by the thread, because the thread's layout keeps the card while the user
        // moves between sibling threads: what one thread unfolded never shows on another.
        <AgentsGroup key={sessionId} agents={card.agents} actions={actions} />
      )}
    </>
  );
}
