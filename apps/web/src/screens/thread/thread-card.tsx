/**
 * The Thread Card (spec 14 §Change views on the thread surface): the rows
 * `buildThreadCard` builds, drawn beside the transcript or floating over it
 * (`ThreadCardHost`). Each row is one line; its tooltip is
 * `describeCardRow`'s sentence, and an agent row's also names its model.
 *
 * The agent rows hold still while the pointer, a press or the keyboard is on
 * them (`useHold`), so a row never moves away as the user reaches for it. A
 * fold glides open and shut (`FoldBody`).
 *
 * A Changes row opens that checkout's Changes tab in the side pane, and an
 * entity's row that entity's Entity tab; the entity's link to its source
 * shows on the row's hover and focus, only when its url is a web address
 * (`isWebUrl`).
 */
import { useLayoutEffect, useRef, useState, type JSX, type ReactNode, type RefObject } from "react";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  SUBAGENTS_TAB,
  findModelName,
  openSidePaneTab,
  type HerculeClient,
} from "@hercule/client-core";
import {
  buildSiblingLine,
  buildSubagentLine,
  describeAgentLine,
  describeCardRow,
  describeSiblingRow,
  isWebUrl,
  listSiblingSubagents,
  nestSubagents,
  signalCardRow,
  splitSiblings,
  type AgentLine,
  type CardSignal,
  type ChangesCardRow,
  type EntityCardRow,
  type NestedSubagent,
  type SiblingCardRow,
  type SubagentsCardRow,
  type ThreadCard as ThreadCardModel,
  type ThreadCardRow,
} from "@hercule/client-core/thread-card";
import type { Subagent } from "@hercule/contract";
import { TaskGlyph, cn } from "@hercule/ui";
import { providerAccountsQuery, subagentsQuery } from "../../app/screen-queries";
import { CommentBubble } from "../comment-bubble";
import { changeSidePaneLayout } from "../side-pane/use-side-pane";
import { SourceMark } from "../source-mark";
import { AgentMark } from "./agent-mark";
import { useLinkedUnfolded } from "./thread-card-state";
import { useHeldValue, useHold } from "./use-hold";

/** How far one step of indent moves a row, in px. */
const INDENT_STEP = 12;

/** The part of a row that takes its click: a button, a link, or the row's text when it opens nothing. */
const PRESS =
  "flex h-[30px] min-w-0 flex-1 items-center gap-2.5 rounded-control px-2 text-left text-row text-ink";

/** What a press that opens something adds to `PRESS`. */
const PRESSABLE =
  "cursor-pointer hover:bg-line-soft focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-live";

/** The colour of a signal's word, by its tone: colour at word scale only. */
const TONE_COLOURS: Readonly<Record<CardSignal["tone"], string>> = {
  need: "text-attn",
  fail: "text-fail",
  live: "text-live",
  quiet: "text-faint",
};

/** The fill of an agent's state dot, by its tone; a quiet agent draws no dot. */
const DOT_COLOURS: Readonly<Record<Exclude<CardSignal["tone"], "quiet">, string>> = {
  need: "bg-attn",
  fail: "bg-fail",
  live: "bg-live",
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

/** A chevron that points right while its fold is closed, and turns a quarter to point down while it is open. */
function Chevron({ open }: { readonly open: boolean }): JSX.Element {
  return (
    <svg
      viewBox="0 0 12 12"
      className={cn("size-3 shrink-0 motion-safe:transition-transform", open && "rotate-90")}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.3}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4.5 3l3 3-3 3" />
    </svg>
  );
}

/** Renders a row's end: `signal`'s word, in its tone. */
function SignalWord({ signal }: { readonly signal: CardSignal | undefined }): JSX.Element | null {
  return signal === undefined ? null : (
    <span className={cn("shrink-0 text-meta", TONE_COLOURS[signal.tone])}>{signal.text}</span>
  );
}

/** Renders a row's end: what `signalCardRow` says, in its tone. */
function Signal({ row }: { readonly row: ThreadCardRow }): JSX.Element | null {
  return <SignalWord signal={signalCardRow(row)} />;
}

/** A small dot in the slot of a row's glyph: filled with `fill`, else a faint ring. */
function StateDot({ fill }: { readonly fill: string | undefined }): JSX.Element {
  return (
    <span className="grid size-3 shrink-0 place-items-center" aria-hidden="true">
      <span className={cn("size-1.5 rounded-full", fill ?? "border-[1.5px] border-faint")} />
    </span>
  );
}

/**
 * The glyph of an agent row. A row that draws its model's mark
 * (`line.drawsMark`) has the agent's state as a dot on the mark's corner:
 * green while it works, amber while it waits on the user, red when it
 * failed, none at rest. A row without the mark, a subagent on its thread's
 * model, has the dot alone, a faint ring at rest. The word at the row's end
 * says the same, so the state is never told by colour alone.
 */
function AgentGlyph({
  client,
  line,
  providerId,
}: {
  readonly client: HerculeClient;
  readonly line: AgentLine;
  readonly providerId: string | undefined;
}): JSX.Element {
  const tone = line.signal?.tone;
  const dot = tone === undefined || tone === "quiet" ? undefined : DOT_COLOURS[tone];
  if (!line.drawsMark) return <StateDot fill={dot} />;
  return (
    <span
      className="relative grid size-3 shrink-0 place-items-center text-muted"
      aria-hidden="true"
    >
      <AgentMark
        client={client}
        harnessId={line.runsOn.harnessId}
        providerId={providerId}
        className={cn("size-[13px] shrink-0", dot !== undefined && "hercule-agent-mark-cut")}
      />
      {dot === undefined ? null : (
        <span className={cn("absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full", dot)} />
      )}
    </span>
  );
}

/**
 * Returns the provider of the Provider Account an agent runs on, and the
 * display name of its model. The provider is undefined when the account is
 * gone, and the name is undefined when the agent's model is not known.
 */
function useRunsOn(
  client: HerculeClient,
  { providerAccountId, harnessId, model }: AgentLine["runsOn"],
): { readonly providerId: string | undefined; readonly modelName: string | undefined } {
  return useSuspenseQuery({
    ...providerAccountsQuery(client),
    select: (accounts) => {
      const account = accounts.find((each) => each.id === providerAccountId);
      return {
        providerId: account?.providerId,
        modelName: model === undefined ? undefined : findModelName(account, harnessId, model),
      };
    },
  }).data;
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

/**
 * The chevron that unfolds the rows under a row: a target of its own beside
 * the row's press. `onIntent` is called when the pointer or the focus comes
 * to it, the time to start reading what the rows under it need.
 */
function Unfold({
  open,
  label,
  onToggle,
  onIntent,
  triggerRef,
}: {
  readonly open: boolean;
  readonly label: string;
  readonly onToggle: () => void;
  readonly onIntent?: () => void;
  /** Set to the button, for the fold's body to return the focus to it. */
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
}): JSX.Element {
  return (
    <button
      ref={triggerRef}
      type="button"
      aria-expanded={open}
      aria-label={label}
      title={label}
      onClick={onToggle}
      onPointerEnter={onIntent}
      onFocus={onIntent}
      className="flex size-[30px] shrink-0 cursor-pointer items-center justify-center rounded-control text-faint hover:bg-line-soft hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-live"
    >
      <Chevron open={open} />
    </button>
  );
}

/**
 * The rows of a fold, drawn the moment the fold first opens and kept drawn
 * after, so that closing can glide (`.hercule-fold` in the app's stylesheet)
 * and opening again is at once. Closed, the body is inert at once, so no row
 * takes the keyboard or is read out while the close plays, and focus inside
 * it goes back to the fold's trigger, `triggerRef`. Only the body of a fold
 * the user pressed open (`pressed`) grows from 0 when it is inserted; a fold
 * that is open when it is drawn shows open at once.
 */
function FoldBody({
  open,
  pressed,
  triggerRef,
  children,
}: {
  readonly open: boolean;
  /** Whether the user's press of the fold's trigger is what opens it. */
  readonly pressed: boolean;
  /** The fold's trigger, the button that opens and closes it. */
  readonly triggerRef: RefObject<HTMLElement | null>;
  readonly children: ReactNode;
}): JSX.Element | null {
  const [opened, setOpened] = useState(open);
  // Whether a press inserted the body, kept from the moment of insertion,
  // whatever `pressed` says after.
  const [grows, setGrows] = useState(pressed);
  if (open && !opened) {
    setOpened(true);
    setGrows(pressed);
  }
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (open || body.current === null || !body.current.contains(document.activeElement)) return;
    triggerRef.current?.focus();
  }, [open, triggerRef]);
  return opened ? (
    <div
      ref={body}
      className="hercule-fold"
      data-open={open ? "" : undefined}
      data-pressed={grows ? "" : undefined}
      inert={!open}
    >
      <div className="flex flex-col">{children}</div>
    </div>
  ) : null;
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

/** A faint row that says how many rows a list leaves out, or why it shows none. */
function MoreRow({
  indent,
  text,
}: {
  readonly indent: number;
  readonly text: string;
}): JSX.Element {
  return <Row indent={indent} press={<span className={cn(PRESS, "text-faint")}>{text}</span>} />;
}

/** The thread a subagent runs in: its subagents run on its account and harness. */
type SubagentParent = Pick<
  SiblingCardRow | SubagentsCardRow,
  "sessionId" | "providerAccountId" | "harnessId" | "model" | "subagentAsks"
>;

/**
 * The row of one subagent of `parent`, nested `indent` steps: its glyph, its
 * name and its end. A subagent of another thread opens its own page
 * (`opens: "page"`); one of this thread's opens the Subagents tab.
 */
function SubagentRow({
  subagent,
  parent,
  indent,
  opens,
  actions,
}: {
  readonly subagent: Subagent;
  readonly parent: SubagentParent;
  readonly indent: number;
  readonly opens: "page" | "tab";
  readonly actions: CardActions;
}): JSX.Element {
  const line = buildSubagentLine(subagent, parent);
  const { providerId, modelName } = useRunsOn(actions.client, line.runsOn);
  const title = describeAgentLine(line, modelName);
  const body = (
    <>
      <AgentGlyph client={actions.client} line={line} providerId={providerId} />
      <Label>{line.name}</Label>
      <SignalWord signal={line.signal} />
    </>
  );
  return (
    <Row
      indent={indent}
      press={
        opens === "page" ? (
          <Link
            to="/threads/$sessionId/subagents/$subagentId"
            params={{ sessionId: parent.sessionId, subagentId: subagent.id }}
            title={title}
            onClick={actions.onOpened}
            className={cn(PRESS, PRESSABLE)}
          >
            {body}
          </Link>
        ) : (
          <button
            type="button"
            title={title}
            onClick={() => {
              openSubagentsTab(actions);
            }}
            className={cn(PRESS, PRESSABLE)}
          >
            {body}
          </button>
        )
      }
    />
  );
}

/**
 * The rows of another thread's subagents, which its row read as it unfolded:
 * the most recently active first (running ones, then ended ones), at most
 * six, then "and N more". While `holding`, the rows and the cut-off stay as
 * they were when the hold began.
 */
function SiblingSubagentRows({
  parent,
  subagents,
  indent,
  holding,
  actions,
}: {
  readonly parent: SiblingCardRow;
  readonly subagents: readonly Subagent[];
  readonly indent: number;
  readonly holding: boolean;
  readonly actions: CardActions;
}): JSX.Element {
  const live = listSiblingSubagents(subagents);
  const held = useHeldValue(live, holding);
  const { shown, folded } = held === undefined ? live : listSiblingSubagents(subagents, held);
  return (
    <>
      {shown.map((subagent) => (
        <SubagentRow
          key={subagent.id}
          subagent={subagent}
          parent={parent}
          indent={indent}
          opens="page"
          actions={actions}
        />
      ))}
      {folded.length === 0 ? null : (
        <MoreRow indent={indent} text={`and ${String(folded.length)} more`} />
      )}
    </>
  );
}

/** What the Agents group keeps for the rows drawn inside it. */
interface GroupState {
  /** Whether the group holds its rows still. */
  readonly holding: boolean;
  /**
   * The sibling threads whose subagent fold is open. Kept here, not in the
   * row, because a thread that changes state moves between the shown rows and
   * the folded ones, and its row is then drawn anew.
   */
  readonly openFolds: ReadonlySet<string>;
  readonly toggleSiblingFold: (sessionId: string) => void;
}

/**
 * Another thread of the work: its model's mark with its state, its state at
 * the row's end, its subagents' mark, and the chevron that unfolds them
 * beneath it. The row opens the thread.
 */
function SiblingRow({
  row,
  indent,
  group,
  actions,
}: {
  readonly row: SiblingCardRow;
  readonly indent: number;
  readonly group: GroupState;
  readonly actions: CardActions;
}): JSX.Element {
  const open = group.openFolds.has(row.sessionId);
  // Whether the user pressed the chevron since this row was drawn: only a press grows the body.
  const [pressed, setPressed] = useState(false);
  const unfoldRef = useRef<HTMLButtonElement>(null);
  const { total, running } = row.subagentCounts;
  const line = buildSiblingLine(row);
  const { providerId, modelName } = useRunsOn(actions.client, line.runsOn);
  const queryClient = useQueryClient();
  // No live topic keeps another thread's subagents current: the chevron reads
  // them as the pointer or the focus comes to it, and the fold reads them as
  // it opens, unless the last read is under 5 s old. Closed, the row reads nothing.
  const read = { ...subagentsQuery(actions.client, row.sessionId), staleTime: 5_000 };
  const subagentsRead = useQuery({ ...read, enabled: open });
  const subagents = subagentsRead.data;
  const name = row.roleLabel ?? row.name;
  return (
    <>
      <Row
        indent={indent}
        press={
          <Link
            to="/threads/$sessionId"
            params={{ sessionId: row.sessionId }}
            title={describeSiblingRow(row, modelName)}
            onClick={actions.onOpened}
            className={cn(PRESS, PRESSABLE)}
          >
            <AgentGlyph client={actions.client} line={line} providerId={providerId} />
            <Label>{name}</Label>
            <Signal row={row} />
            <CommentBubble count={row.findings} />
            <SubagentMark total={total} running={running} />
          </Link>
        }
        unfold={
          total === 0 ? undefined : (
            <Unfold
              open={open}
              label={`Subagents of ${name}`}
              onToggle={() => {
                setPressed(true);
                group.toggleSiblingFold(row.sessionId);
              }}
              onIntent={() => {
                void queryClient.prefetchQuery(read);
              }}
              triggerRef={unfoldRef}
            />
          )
        }
      />
      {/* The body comes once its rows are read, or the read failed, so it opens with them. */}
      {subagents === undefined && !subagentsRead.isError ? null : (
        <FoldBody open={open} pressed={pressed} triggerRef={unfoldRef}>
          {subagents === undefined ? (
            <MoreRow indent={indent + 1} text="Could not read the subagents" />
          ) : subagents.length === 0 ? (
            <MoreRow indent={indent + 1} text="No subagents" />
          ) : (
            <SiblingSubagentRows
              parent={row}
              subagents={subagents}
              indent={indent + 1}
              holding={group.holding}
              actions={actions}
            />
          )}
        </FoldBody>
      )}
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
  const [pressed, setPressed] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Row
        press={
          <button
            ref={triggerRef}
            type="button"
            aria-expanded={open}
            title={title}
            onClick={() => {
              setPressed(true);
              onToggle();
            }}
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
      <FoldBody open={open} pressed={pressed} triggerRef={triggerRef}>
        {children}
      </FoldBody>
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
  group,
  actions,
}: {
  readonly folded: readonly SiblingCardRow[];
  readonly label: string;
  readonly group: GroupState;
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
        <SiblingRow key={row.sessionId} row={row} indent={1} group={group} actions={actions} />
      ))}
    </Fold>
  );
}

/** What the thread's own subagents are before they are read. */
const NO_SUBAGENTS: readonly NestedSubagent[] = [];

/**
 * The thread's own subagents, one row each, each under the one that started
 * it. While `holding`, the rows keep the order they had when the hold began.
 */
function OwnSubagentRows({
  parent,
  holding,
  actions,
}: {
  readonly parent: SubagentsCardRow;
  readonly holding: boolean;
  readonly actions: CardActions;
}): JSX.Element {
  // The thread's loader read them, and the thread's `subagent` topic keeps them current.
  const subagents = useQuery(subagentsQuery(actions.client, parent.sessionId)).data;
  const live = subagents === undefined ? NO_SUBAGENTS : nestSubagents(subagents);
  const held = useHeldValue(
    live.map((each) => each.subagent.id),
    holding,
  );
  const nested =
    subagents === undefined || held === undefined ? live : nestSubagents(subagents, held);
  return (
    <>
      {nested.map(({ subagent, depth }) => (
        <SubagentRow
          key={subagent.id}
          subagent={subagent}
          parent={parent}
          indent={1 + depth}
          opens="tab"
          actions={actions}
        />
      ))}
    </>
  );
}

/**
 * The Agents group: the work's other threads most recently active first, then
 * the thread's own subagents. The rows hold still, with the split between
 * shown and folded, while the pointer is over the group, a press is on it or
 * the keyboard is in it (`useHold`); what each row says stays live.
 */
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
  const { holding, handlers } = useHold();
  const live = splitSiblings(agents.siblings);
  const heldSplit = useHeldValue(live, holding);
  const { shown, folded, foldedLabel } =
    heldSplit === undefined ? live : splitSiblings(agents.siblings, heldSplit);
  const [openFolds, setOpenFolds] = useState<ReadonlySet<string>>(() => new Set());
  const group: GroupState = {
    holding,
    openFolds,
    toggleSiblingFold: (sessionId) => {
      setOpenFolds((current) => {
        const next = new Set(current);
        if (!next.delete(sessionId)) next.add(sessionId);
        return next;
      });
    },
  };
  const ownUnfoldRef = useRef<HTMLButtonElement>(null);
  return (
    <Group {...handlers}>
      {shown.map((row) => (
        <SiblingRow key={row.sessionId} row={row} indent={0} group={group} actions={actions} />
      ))}
      {foldedLabel === undefined ? null : (
        <FoldedSiblings folded={folded} label={foldedLabel} group={group} actions={actions} />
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
                <StateDot fill={subagents.running > 0 ? DOT_COLOURS.live : undefined} />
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
                triggerRef={ownUnfoldRef}
              />
            }
          />
          <FoldBody open={subagentsOpen} pressed={unfolded !== undefined} triggerRef={ownUnfoldRef}>
            <OwnSubagentRows parent={subagents} holding={holding} actions={actions} />
          </FoldBody>
        </>
      )}
    </Group>
  );
}

/**
 * One group of the card's rows, a hairline above every group but the first.
 * The Agents group passes the handlers of its hold (`useHold`).
 */
function Group({
  children,
  ...handlers
}: { readonly children: ReactNode } & Partial<
  ReturnType<typeof useHold>["handlers"]
>): JSX.Element {
  return (
    <section className="flex flex-col p-1 [&+&]:border-t [&+&]:border-line-soft" {...handlers}>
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
