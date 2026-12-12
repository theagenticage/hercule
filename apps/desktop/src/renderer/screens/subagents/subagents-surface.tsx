/**
 * The Subagents surface of the side pane: every subagent of the thread,
 * running and finished, as a tree in which a subagent sits on a rail under
 * the one that started it, with a footer that sums them up (spec 14
 * §Subagents on the thread surface). Each row is the Thread Card's agent row
 * (#1455), with the subagent's activity or result under it, and opens the
 * same hover card, so a subagent reads the same in both places.
 */
import { useId, useRef, useState, type JSX } from "react";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Link, useRouteContext } from "@tanstack/react-router";
import {
  buildSubagentTree,
  countUsedTokens,
  describeSubagentLine,
  describeSubagentState,
  describeSubagentStop,
  formatTokenCount,
  isSubagentWaiting,
  readErrorMessage,
  summarizeSubagents,
  type HerculeClient,
  type SubagentNode,
} from "@hercule/client-core";
import {
  describeAgentLine,
  pickCardSession,
  type CardSession,
} from "@hercule/client-core/thread-card";
import type { SessionRequest, Subagent } from "@hercule/contract";
import { useDurationText } from "../../app/age-clock";
import { useIsOnScreen, useScreenWatcher, type ScreenWatcher } from "../../app/screen-watcher";
import { sessionQuery, subagentsQuery } from "../../app/queries";
import { StopIcon } from "../../icons/stop";
import {
  AgentCard,
  AgentCardContext,
  createAgentCardStore,
  useAgentCard,
} from "../thread/agent-card";
import { AgentLineBody } from "../thread/agent-line-body";
import { useSubagentLine } from "../thread/use-subagent-line";
import { useStopAgent } from "../use-stop-agent";
import "./subagents-surface.css";

declare module "react" {
  interface CSSProperties {
    /** How far from a nested list's left edge its rail runs, as `<n>px`. */
    "--rail-x"?: string;
  }
}

/** The size of each row's mark, in pixels (agent-line-body.css). */
const GLYPH_SIZE = 16;

/** The left padding of a top-level row, in pixels. */
const ROW_PADDING = 10;

/** How much further right each level of the tree starts, in pixels. */
const INDENT_STEP = 20;

/**
 * How far from the left edge of a top-level row's nested list the rail runs,
 * in pixels: under the middle of the row's mark, less about half the rail's
 * 1.5px width so the rail is centred there. Each level adds `INDENT_STEP`.
 */
const RAIL_X = ROW_PADDING + GLYPH_SIZE / 2 - 1;

/** What every row of the tree reads besides its own subagent. */
interface TreeContext {
  readonly client: HerculeClient;
  readonly sessionId: string;
  /** The session, as the Thread Card reads it: what its subagents run on and ask. */
  readonly parent: CardSession;
  /** Every subagent of the session, oldest first. */
  readonly subagents: readonly Subagent[];
  readonly openRequests: readonly SessionRequest[];
  /** The subagent whose page is open in the main pane, whose row is marked current. */
  readonly openSubagentId: string | undefined;
  readonly watchScreen: ScreenWatcher;
}

/**
 * Renders the Subagents surface of the session `sessionId`. With no
 * subagents yet, it says so and what will appear. `openSubagentId` is the
 * subagent whose page is open in the main pane; undefined on the thread's
 * own page.
 *
 * The thread's loader has read the session and its subagents, and the
 * thread's layout keeps them current, so nothing here waits.
 */
export function SubagentsSurface({
  sessionId,
  openSubagentId,
}: {
  readonly sessionId: string;
  readonly openSubagentId: string | undefined;
}): JSX.Element {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const session = useSuspenseQuery(sessionQuery(client, sessionId)).data;
  const subagents = useSuspenseQuery(subagentsQuery(client, sessionId)).data;
  const stopAgent = useStopAgent(client, sessionId);
  const headingId = useId();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const watchScreen = useScreenWatcher(scrollerRef);
  const [cardStore] = useState(createAgentCardStore);

  if (subagents.length === 0) {
    return (
      <div className="subagents-empty">
        <p className="subagents-empty-title">No subagents yet</p>
        <p>
          When an agent of this thread starts subagents, each one shows here with what it is doing.
        </p>
      </div>
    );
  }

  const tree = buildSubagentTree(subagents);
  const running = subagents.some((subagent) => subagent.status === "running");
  const context: TreeContext = {
    client,
    sessionId,
    parent: pickCardSession(session),
    subagents,
    openRequests: session.openRequests,
    openSubagentId,
    watchScreen,
  };
  return (
    <div className="subagents">
      <div ref={scrollerRef} className="subagents-scroll">
        <h4 id={headingId} className="subagents-section">
          Started by the main agent · {tree.length}
        </h4>
        <AgentCardContext value={cardStore}>
          <ul aria-labelledby={headingId} className="subagents-tree">
            {tree.map((node) => (
              <SubagentRow key={node.subagent.id} node={node} depth={0} context={context} />
            ))}
          </ul>
        </AgentCardContext>
      </div>
      {stopAgent.error === null ? null : (
        <p role="alert" className="subagents-error subagents-error--foot">
          {readErrorMessage(stopAgent.error)}
        </p>
      )}
      <footer className="subagents-foot">
        <span>{summarizeSubagents(subagents)}</span>
        {running ? (
          <button
            type="button"
            className="btn btn--quiet btn--sm subagents-stop"
            // Not `disabled`, so the button keeps the focus while the stop
            // is on its way. `stop` ignores a second click meanwhile.
            aria-disabled={stopAgent.isPending || undefined}
            onClick={() => {
              stopAgent.stop();
            }}
          >
            <StopIcon size={12} />
            Stop all
          </button>
        ) : null}
        <span className="spacer" />
        {/* The session's usage counts its own agent and every subagent. A
            harness that has reported none leaves the total out, rather
            than showing 0. */}
        {session.usage === undefined ? null : (
          <span>Σ {formatTokenCount(countUsedTokens(session.usage))} tok</span>
        )}
      </footer>
    </div>
  );
}

/**
 * Renders one subagent's row, which opens its page, and under it, on a rail,
 * the rows of the subagents it started. `depth` is how many subagents sit
 * above it. The row is the Thread Card's agent row, with the subagent's
 * activity, request or result on a second line; resting on it opens the
 * same hover card. A running row shows Stop while the pointer is over it or
 * keyboard focus is inside it, over its end.
 *
 * A running subagent's duration counts up at the row's end on the app's one
 * age clock, so it draws at most once a second, and only while the row is
 * inside the visible part of the surface and the window is shown. An ended
 * subagent's row says how long ago it ended, as the Thread Card's does.
 */
function SubagentRow({
  node,
  depth,
  context,
}: {
  readonly node: SubagentNode;
  readonly depth: number;
  readonly context: TreeContext;
}): JSX.Element {
  const { subagent, children } = node;
  const { client, sessionId, parent, subagents, openRequests } = context;
  const waiting = isSubagentWaiting(subagent, openRequests);
  const running = subagent.status === "running";
  const rowRef = useRef<HTMLDivElement>(null);
  // Off until the observer first reports, which it does as soon as the row
  // is watched. The first render reads the duration either way.
  const onScreen = useIsOnScreen(context.watchScreen, rowRef, running);
  const duration = useDurationText(
    subagent.startedAt,
    running && onScreen,
    (now) => describeSubagentState(subagent, waiting, new Date(now)).duration,
  );
  const { line, providerId, modelName, modelLabel, facts } = useSubagentLine(subagent, parent);
  const { anchor, triggerProps } = useAgentCard(subagent.id);
  const summary = describeSubagentLine(subagent, openRequests);
  // Each row stops on its own, so a stop on its way from one row neither
  // blocks another row's Stop nor shows its failure there.
  const stopAgent = useStopAgent(client, sessionId);
  const stop = describeSubagentStop(subagent, subagents);
  const current = subagent.id === context.openSubagentId;
  const paddingLeft = ROW_PADDING + depth * INDENT_STEP;

  return (
    <li>
      <div ref={rowRef} className={current ? "subagent-row is-on" : "subagent-row"}>
        <Link
          to="/threads/$sessionId/subagents/$subagentId"
          params={{ sessionId, subagentId: subagent.id }}
          aria-current={current ? "page" : undefined}
          // The name alone names the link, as it did before the row took the
          // Thread Card's; the description says the rest once.
          aria-label={line.name}
          aria-description={describeAgentLine(line, modelName)}
          className="subagent-row-press"
          style={{ paddingLeft }}
          {...triggerProps}
        >
          <span className="subagent-row-head">
            <AgentLineBody
              line={line}
              providerId={providerId}
              modelLabel={modelLabel}
              before={
                running ? (
                  <span className="agent-line-end" data-subagent-duration={subagent.id}>
                    {duration}
                  </span>
                ) : null
              }
            />
          </span>
          {summary === null ? null : (
            <span className="subagent-row-line" data-hue={summary.hue}>
              {summary.text}
            </span>
          )}
        </Link>
        {stopAgent.error === null ? null : (
          <span
            role="alert"
            className="subagents-error subagent-row-error"
            style={{ paddingLeft: paddingLeft + GLYPH_SIZE + 10 }}
          >
            {readErrorMessage(stopAgent.error)}
          </span>
        )}
        {stop === null ? null : (
          <button
            type="button"
            className="btn btn--quiet btn--sm subagents-stop subagent-row-stop"
            title={stop.title}
            // Not `disabled`, so the button keeps the focus while the stop
            // is on its way. `stop` ignores a second click meanwhile.
            aria-disabled={stopAgent.isPending || undefined}
            onClick={() => {
              stopAgent.stop(subagent.id);
            }}
          >
            <StopIcon size={12} />
            {stop.label}
          </button>
        )}
      </div>
      {anchor === null ? null : (
        <AgentCard line={line} providerId={providerId} anchor={anchor} facts={facts} />
      )}
      {children.length === 0 ? null : (
        <ul
          className="subagents-tree subagents-tree--nested"
          style={{ "--rail-x": `${String(RAIL_X + depth * INDENT_STEP)}px` }}
        >
          {children.map((child) => (
            <SubagentRow key={child.subagent.id} node={child} depth={depth + 1} context={context} />
          ))}
        </ul>
      )}
    </li>
  );
}
