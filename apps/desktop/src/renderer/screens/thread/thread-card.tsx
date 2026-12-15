/**
 * The Thread Card (spec 17 §Change views): the rows `buildThreadCard` builds,
 * drawn beside the transcript or floating over it. Each row is one line; its
 * tooltip and accessible description are `describeCardRow`'s sentence.
 */
import {
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from "react";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Link, useRouteContext } from "@tanstack/react-router";
import {
  SUBAGENTS_TAB,
  findModelName,
  openSidePaneTab,
  type SidePaneTab,
} from "@hercule/client-core";
import {
  buildSiblingLine,
  buildSubagentLine,
  describeAgentLine,
  describeCardRow,
  describeSiblingRow,
  isWebUrl,
  labelModels,
  labelSiblingModels,
  listSiblingFacts,
  listSiblingSubagents,
  nestSubagents,
  signalCardRow,
  splitSiblings,
  type ChangesCardRow,
  type EntityCardRow,
  type NestedSubagent,
  type SiblingCardRow,
  type SubagentsCardRow,
  type ThreadCard as ThreadCardModel,
  type ThreadCardRow,
} from "@hercule/client-core/thread-card";
import type { ProviderAccount, Subagent } from "@hercule/contract";
import { providerAccountsQuery, providersQuery, subagentsQuery } from "../../app/queries";
import { useWindowVisible } from "../../app/window-visibility";
import { BranchIcon } from "../../icons/branch";
import { ChevronRightIcon } from "../../icons/chevron-right";
import { CrewIcon } from "../../icons/crew";
import { DiffIcon } from "../../icons/diff";
import { ExternalIcon } from "../../icons/external";
import { LaptopIcon } from "../../icons/laptop";
import { LinkIcon } from "../../icons/link";
import { MoreIcon } from "../../icons/more";
import { TasksIcon } from "../../icons/tasks";
import { ChangeCounts } from "../changes/change-counts";
import { CommentBubble } from "../changes/comment-bubble";
import { EntityStatusIcon } from "../desk/status-shape";
import { changeSidePaneLayout } from "../side-pane/use-side-pane";
import { WorkspaceDetailsTrigger } from "../workspace/details-trigger";
import { AgentCard, AgentCardContext, createAgentCardStore, useAgentCard } from "./agent-card";
import { findAgentMarkKey } from "./agent-mark";
import { AgentLineBody, FoldOpenContext } from "./agent-line-body";
import { useLinkedUnfolded } from "./thread-card-state";
import { useHeldValue, useHold } from "./use-hold";
import "./thread-card.css";

/** How far one step of indent moves a row, in px. */
const INDENT_STEP = 12;

/** The class of a row's press, the part that takes the row's click. */
const PRESS = "thread-card-press";
/** The press of an agent row: its name may take two lines. */
const AGENT_PRESS = "thread-card-press thread-card-press--agent";

/** Renders a row's end: what `signalCardRow` says, in its tone. */
function Signal({ row }: { readonly row: ThreadCardRow }): JSX.Element | null {
  const signal = signalCardRow(row);
  return signal === undefined ? null : (
    <span className="thread-card-signal" data-tone={signal.tone}>
      {signal.text}
    </span>
  );
}

/**
 * The chevron that unfolds the rows under a row: a target of its own beside
 * the row's press. It turns a quarter while `open`. `onIntent` is called when
 * the pointer or the focus comes to it, the time to start what the rows under
 * it need.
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
      className="thread-card-unfold"
      aria-expanded={open}
      aria-label={label}
      title={label}
      onClick={onToggle}
      onPointerEnter={onIntent}
      onFocus={onIntent}
    >
      <ChevronRightIcon size={12} />
    </button>
  );
}

/**
 * The rows of a fold, drawn at their final layout the moment the fold first
 * opens and kept drawn after, so that closing can animate and opening again
 * is at once. `thread-card.css` grows and shrinks its height. Closed, the
 * body is inert at once, so no row takes the keyboard or is read out while
 * the last pixels of the close play. Focus inside a body that closes goes to
 * the fold's trigger, `triggerRef`. A fold that is open when it is drawn, remembered or set so, shows
 * open at once: only a body of a pressed fold grows from 0 when it is inserted.
 */
function FoldBody({
  open,
  pressed,
  triggerRef,
  children,
}: {
  readonly open: boolean;
  /** The fold's trigger, the button that opens and closes it. */
  readonly triggerRef: RefObject<HTMLElement | null>;
  /** Whether the user's press of the fold's trigger is what opens it: only a press moves a fold. */
  readonly pressed: boolean;
  readonly children: ReactNode;
}): JSX.Element | null {
  const outer = useContext(FoldOpenContext);
  const [opened, setOpened] = useState(open);
  // Whether the body was inserted by a press, and so grows from 0: kept from
  // the moment of insertion, whatever `pressed` says after.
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
      className="thread-card-fold"
      data-open={open ? "" : undefined}
      data-pressed={grows ? "" : undefined}
      inert={!open}
    >
      <FoldOpenContext value={outer && open}>{children}</FoldOpenContext>
    </div>
  ) : null;
}

/**
 * One line of the card: `press`, the element that takes its click, with
 * `unfold` beside it when the row unfolds rows of its own, and `out` over
 * its end, a second target that shows while the pointer is on the row or it
 * has the focus. `indent` steps it in, for a row inside a fold.
 */
function Row({
  press,
  unfold,
  out,
  indent,
}: {
  readonly press: ReactNode;
  readonly unfold?: ReactNode;
  readonly out?: ReactNode;
  readonly indent?: number | undefined;
}): JSX.Element {
  const steps = indent ?? 0;
  return (
    <div
      className="thread-card-row"
      data-indent={steps === 0 ? undefined : ""}
      data-unfolds={unfold === undefined ? undefined : ""}
      data-out={out === undefined ? undefined : ""}
      style={steps === 0 ? undefined : { paddingLeft: steps * INDENT_STEP }}
    >
      {press}
      {unfold}
      {out}
    </div>
  );
}

/** The label of a row, cut at its end when it is too long. */
function Label({ children }: { readonly children: ReactNode }): JSX.Element {
  return <span className="thread-card-label">{children}</span>;
}

/** What the card does when a row opens a surface, a thread or a page. */
interface CardActions {
  readonly workKey: string;
  /** Called after a row opened something, so a floating card closes. */
  readonly onOpened: () => void;
}

/** Opens `tab` in the side pane of the work, then lets the card close. */
const openTab = ({ workKey, onOpened }: CardActions, tab: SidePaneTab): void => {
  changeSidePaneLayout(workKey, (layout) => openSidePaneTab(layout, tab));
  onOpened();
};

/** The row of a checkout's Changes: opens its Changes tab. */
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
          className={PRESS}
          title={describeCardRow(row)}
          onClick={() => {
            openTab(actions, {
              kind: "changes",
              workspaceId: row.workspaceId,
              checkoutId: row.checkoutId,
            });
          }}
        >
          <DiffIcon size={16} />
          <Label>{row.repoName === undefined ? "Changes" : `Changes · ${row.repoName}`}</Label>
          <CommentBubble count={row.waiting} />
          {row.totals === undefined ? null : (
            <ChangeCounts additions={row.totals.additions} deletions={row.totals.deletions} />
          )}
        </button>
      }
    />
  );
}

/**
 * The row of a linked External Entity: its status icon, identifier and title.
 * It opens the entity's tab in the side pane, beside the thread; the link at
 * its end, shown while the pointer is on the row, opens it at its source.
 */
function EntityRow({
  row,
  indent,
  actions,
}: {
  readonly row: EntityCardRow;
  readonly indent?: number | undefined;
  readonly actions: CardActions;
}): JSX.Element {
  const { entity } = row;
  return (
    <Row
      indent={indent}
      press={
        <button
          type="button"
          className={PRESS}
          title={describeCardRow(row)}
          onClick={() => {
            openTab(actions, { kind: "entity", entityId: entity.id });
          }}
        >
          {entity.status === undefined ? (
            <LinkIcon size={16} />
          ) : (
            <span className="thread-card-icon">
              <EntityStatusIcon status={entity.status} size={14} />
            </span>
          )}
          <Label>
            <span className="thread-card-entity">
              <span className="thread-card-dim">{entity.identifier}</span>
              <span className="thread-card-entity-title">{entity.title}</span>
            </span>
          </Label>
          <Signal row={row} />
        </button>
      }
      out={
        // A plugin's url that is not a web address is never opened.
        isWebUrl(entity.url) ? (
          <a
            className="thread-card-out"
            href={entity.url}
            target="_blank"
            rel="noreferrer"
            aria-label={`Open ${entity.identifier} at its source`}
            title={`Open ${entity.identifier} at its source`}
            onClick={actions.onOpened}
          >
            <ExternalIcon size={12} />
          </a>
        ) : undefined
      }
    />
  );
}

/** How many subagents an agent has, as a mark on its row: the crew glyph and the number. */
function SubagentMark({ total }: { readonly total: number }): JSX.Element | null {
  if (total === 0) return null;
  return (
    <span className="thread-card-crew">
      <CrewIcon size={12} />
      <span className="thread-card-num">{total}</span>
    </span>
  );
}

/**
 * The row of one subagent, nested `indent` steps: it opens the subagent's page
 * in `sessionId`, the thread that started it, which runs on `parent`'s
 * account and harness.
 */
function SubagentRow({
  subagent,
  sessionId,
  parent,
  indent,
  actions,
}: {
  readonly subagent: Subagent;
  readonly sessionId: string;
  readonly parent: Pick<
    SiblingCardRow,
    "providerAccountId" | "harnessId" | "model" | "subagentAsks"
  >;
  readonly indent: number;
  readonly actions: CardActions;
}): JSX.Element {
  const line = buildSubagentLine(subagent, parent);
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const { providerId, modelName, modelLabel } = useSuspenseQuery({
    ...providerAccountsQuery(client),
    select: (accounts) => {
      const account = accounts.find((each) => each.id === parent.providerAccountId);
      const nameOf = (model: string): string => findModelName(account, parent.harnessId, model);
      return {
        providerId: account?.providerId,
        modelName: subagent.model === undefined ? undefined : nameOf(subagent.model),
        // A subagent draws its mark only on a model other than its thread's, so the mark then says
        // "another model" and the label says which.
        modelLabel:
          subagent.model === undefined || !line.drawsMark
            ? undefined
            : labelModels([parent.model, subagent.model], nameOf).get(subagent.model),
      };
    },
  }).data;
  const { anchor, triggerProps } = useAgentCard(`subagent:${sessionId}:${subagent.id}`);
  return (
    <>
      <Row
        indent={indent}
        press={
          <Link
            className={AGENT_PRESS}
            to="/threads/$sessionId/subagents/$subagentId"
            params={{ sessionId, subagentId: subagent.id }}
            aria-description={describeAgentLine(line, modelName)}
            onClick={actions.onOpened}
            {...triggerProps}
          >
            <AgentLineBody line={line} providerId={providerId} modelLabel={modelLabel} />
          </Link>
        }
      />
      {anchor === null ? null : (
        <AgentCard line={line} providerId={providerId} anchor={anchor} facts={NO_FACTS} />
      )}
    </>
  );
}

/** What a subagent's card shows under its state: nothing more. */
const NO_FACTS: readonly string[] = [];

/**
 * The rows of another thread's subagents, which its row read as it unfolded:
 * the most recently active first, at most six, then "and N more". While
 * `holding`, the rows and the cut-off stay as they were when the hold began.
 * Each opens that subagent's page.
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
  /** Whether the group holds its rows still. */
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
          sessionId={parent.sessionId}
          parent={parent}
          indent={indent}
          actions={actions}
        />
      ))}
      {folded.length === 0 ? null : (
        <MoreRow indent={indent} text={`and ${String(folded.length)} more`} />
      )}
    </>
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
  return (
    <Row indent={indent} press={<span className={`${PRESS} thread-card-more`}>{text}</span>} />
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
  group,
  actions,
}: {
  readonly row: SiblingCardRow;
  readonly indent: number;
  readonly group: GroupState;
  readonly actions: CardActions;
}): JSX.Element {
  const { anchor, triggerProps } = useAgentCard(`thread:${row.sessionId}`);
  // The group keeps whether the fold is open, so it stays open when the thread
  // moves between the shown rows and the folded ones and this row is drawn anew.
  const open = group.openFolds.has(row.sessionId);
  // Whether the user pressed the chevron since this row was drawn: only a press grows the body.
  const [pressed, setPressed] = useState(false);
  const unfoldRef = useRef<HTMLButtonElement>(null);
  const { total } = row.subagentCounts;
  const line = buildSiblingLine(row);
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const { providerId, modelName } = useSuspenseQuery({
    ...providerAccountsQuery(client),
    select: (accounts) => {
      const account = accounts.find((each) => each.id === row.providerAccountId);
      return {
        providerId: account?.providerId,
        modelName:
          row.model === undefined ? undefined : findModelName(account, row.harnessId, row.model),
      };
    },
  }).data;
  const queryClient = useQueryClient();
  const visible = useWindowVisible();
  const read = subagentsQuery(client, row.sessionId);
  // No live topic keeps another thread's subagents current, and the read
  // never goes stale on its own: the chevron reads them again as the pointer
  // or the focus comes to it and as it is pressed, unless the last read is
  // under 5 s old. Closed, the row reads nothing and listens to no push; rows
  // read earlier show at once when it opens, and the new read updates them.
  const readAgain = (): void => {
    void queryClient.prefetchQuery({ ...read, staleTime: 5_000 });
  };
  const subagentsRead = useQuery({ ...read, enabled: open, subscribed: open && visible });
  const subagents = subagentsRead.data;
  return (
    <>
      <Row
        indent={indent}
        press={
          <Link
            className={AGENT_PRESS}
            to="/threads/$sessionId"
            params={{ sessionId: row.sessionId }}
            aria-description={describeSiblingRow(row, modelName)}
            onClick={actions.onOpened}
            {...triggerProps}
          >
            <AgentLineBody
              line={line}
              providerId={providerId}
              modelLabel={group.modelLabels.get(row.sessionId)}
              before={
                <>
                  <CommentBubble count={row.findings} />
                  <SubagentMark total={total} />
                </>
              }
            />
          </Link>
        }
        unfold={
          total === 0 ? undefined : (
            <Unfold
              open={open}
              label={`Subagents of ${row.name}`}
              onToggle={() => {
                if (!open) readAgain();
                setPressed(true);
                group.toggleSiblingFold(row.sessionId);
              }}
              onIntent={readAgain}
              triggerRef={unfoldRef}
            />
          )
        }
      />
      {anchor === null ? null : (
        <AgentCard
          line={line}
          providerId={providerId}
          anchor={anchor}
          facts={listSiblingFacts(row)}
        />
      )}
      {/* The body comes once its rows are read, or the read failed, and only while the fold is open, so it opens with them. */}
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

/**
 * A row that unfolds the rows under it, with a chevron at its end and,
 * before it, `end`. Linked keeps whether it is open per work; the others
 * keep it while they are drawn.
 */
function Fold({
  icon,
  label,
  title,
  end,
  open,
  onToggle,
  children,
}: {
  readonly icon: JSX.Element;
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
            className={PRESS}
            aria-expanded={open}
            title={title}
            onClick={() => {
              setPressed(true);
              onToggle();
            }}
          >
            {icon}
            <Label>{label}</Label>
            <span className="thread-card-end">
              {end}
              <ChevronRightIcon size={12} />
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
      icon={<LinkIcon size={16} />}
      label="Linked"
      title={`${String(linked.count)} linked to this work`}
      end={<span className="thread-card-num">{linked.count}</span>}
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
              className={PRESS}
              to="/work"
              search={{ task: task.taskId }}
              title={describeCardRow(task)}
              onClick={actions.onOpened}
            >
              <TasksIcon size={16} />
              <Label>{task.title}</Label>
              <span className="thread-card-signal" data-tone="quiet">
                {task.stage}
              </span>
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
  /** The model label of each sibling whose mark another sibling on another model shares (`labelSiblingModels`), by session id. */
  readonly modelLabels: ReadonlyMap<string, string>;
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
      icon={<MoreIcon size={16} />}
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

/** The thread's own subagents, one row each, each under the one that started it. */
function OwnSubagentRows({
  parent,
  open,
  holding,
  actions,
}: {
  readonly parent: SubagentsCardRow;
  /** Whether its fold is open; closed, the rows listen to no push. */
  readonly open: boolean;
  /** Whether the group holds its rows still. */
  readonly holding: boolean;
  readonly actions: CardActions;
}): JSX.Element {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  // The thread's loader read them, and the thread's stream keeps them current.
  const subagents: readonly Subagent[] | undefined = useQuery({
    ...subagentsQuery(client, parent.sessionId),
    subscribed: open,
  }).data;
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
          sessionId={parent.sessionId}
          parent={parent}
          indent={1 + depth}
          actions={actions}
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
  // The rows hold still, with the split between shown and folded, while the
  // pointer is over the group, a press is on it or the keyboard is in it.
  const { holding, handlers } = useHold();
  const live = splitSiblings(agents.siblings);
  const heldSplit = useHeldValue(live, holding);
  const { shown, folded, foldedLabel } =
    heldSplit === undefined ? live : splitSiblings(agents.siblings, heldSplit);
  const [openFolds, setOpenFolds] = useState<ReadonlySet<string>>(() => new Set());
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const accounts = useSuspenseQuery(providerAccountsQuery(client)).data;
  const providers = useSuspenseQuery(providersQuery(client)).data;
  const [cardStore] = useState(createAgentCardStore);
  const accountOf = (row: SiblingCardRow): ProviderAccount | undefined =>
    accounts.find((each) => each.id === row.providerAccountId);
  const group: GroupState = {
    holding,
    openFolds,
    modelLabels: labelSiblingModels(
      agents.siblings,
      (row) => {
        const providerId = accountOf(row)?.providerId;
        return findAgentMarkKey(
          row.harnessId,
          providers.find((each) => each.id === providerId),
        );
      },
      (row) => findModelName(accountOf(row), row.harnessId, row.model),
    ),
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
    <section className="thread-card-group" {...handlers}>
      <AgentCardContext value={cardStore}>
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
                  className={PRESS}
                  title={describeCardRow(subagents)}
                  onClick={() => {
                    openTab(actions, SUBAGENTS_TAB);
                  }}
                >
                  <span className="agent-line-glyph">
                    <CrewIcon size={16} />
                    {subagents.running > 0 ? (
                      <span className="agent-line-pip" data-tone="live" />
                    ) : null}
                  </span>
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
            <FoldBody
              open={subagentsOpen}
              pressed={unfolded !== undefined}
              triggerRef={ownUnfoldRef}
            >
              <OwnSubagentRows
                parent={subagents}
                open={subagentsOpen}
                holding={holding}
                actions={actions}
              />
            </FoldBody>
          </>
        )}
      </AgentCardContext>
    </section>
  );
}

/**
 * Renders the card `card` of the thread `sessionId`, whose work is `workKey`: its groups
 * in order, each left out when it has no row. `onOpened` is called when a row
 * opened a surface, a thread or a page, so a floating card closes; the rows
 * of the workspace open its details over the card and leave it open.
 */
export function ThreadCard({
  card,
  sessionId,
  workKey,
  onOpened,
}: {
  readonly card: ThreadCardModel;
  /** The thread the card sits beside. */
  readonly sessionId: string;
  readonly workKey: string;
  readonly onOpened: () => void;
}): JSX.Element {
  const actions: CardActions = { workKey, onOpened };
  return (
    <>
      {card.where.length === 0 ? null : (
        <section className="thread-card-group">
          {card.where.map((row) => (
            <Row
              key={row.kind === "runner" ? "runner" : row.checkoutId}
              press={
                <WorkspaceDetailsTrigger
                  workspaceId={row.workspaceId}
                  className={PRESS}
                  // Named after what the row shows, and what a press opens, as the composer's
                  // lip names its own trigger, which the card hides while it sits inline.
                  label={`${row.kind === "runner" ? row.name : (row.branch ?? "No branch")}, workspace details`}
                  title={describeCardRow(row)}
                >
                  {row.kind === "runner" ? <LaptopIcon size={16} /> : <BranchIcon size={16} />}
                  <Label>
                    {row.kind === "runner" ? (
                      row.name
                    ) : (
                      <>
                        <span className="thread-card-mono">{row.branch ?? "No branch"}</span>
                        {row.repoName === undefined ? null : (
                          <span className="thread-card-dim"> · {row.repoName}</span>
                        )}
                      </>
                    )}
                  </Label>
                  <Signal row={row} />
                </WorkspaceDetailsTrigger>
              }
            />
          ))}
        </section>
      )}
      {card.active.length === 0 ? null : (
        <section className="thread-card-group">
          {card.active.map((row) =>
            row.kind === "changes" ? (
              <ChangesRow key={row.checkoutId} row={row} actions={actions} />
            ) : (
              <EntityRow key={row.entity.id} row={row} actions={actions} />
            ),
          )}
        </section>
      )}
      {card.linked === undefined ? null : (
        <section className="thread-card-group">
          <LinkedFold linked={card.linked} actions={actions} />
        </section>
      )}
      {card.agents === undefined ? null : (
        // Keyed by the thread, because the split keeps the card while the user moves
        // between sibling threads: what one thread unfolded never shows on another.
        <AgentsGroup key={sessionId} agents={card.agents} actions={actions} />
      )}
    </>
  );
}
