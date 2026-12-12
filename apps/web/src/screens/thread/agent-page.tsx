/**
 * One agent's page on the thread surface: a centred 800px column of the
 * agent's turns that streams live. The agent is the session's own agent, or
 * one of its subagents.
 *
 * - The session's own agent has the composer floating at the bottom.
 * - A subagent takes no messages, so its page opens with the brief its
 *   parent gave it and has a status card in the composer's place.
 *
 * An assistant's session uses the thread's page with two changes: the crumb
 * links back to the assistant's conversation, and a card pointing to that
 * conversation takes the composer's place, because the user talks to an
 * assistant in its conversation. A step session's crumb links to the run
 * that started it. Spec 14 §The thread surface owns the layout.
 */
import { Fragment, useLayoutEffect, type JSX } from "react";
import { notFound } from "@tanstack/react-router";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import {
  buildSessionAgentState,
  buildSubagentAgentState,
  buildTurns,
  chooseStamps,
  findAnsweredAssistantId,
  findSubagentBrief,
  type HerculeClient,
  type Live,
  type RuntimeNote,
} from "@hercule/client-core";
import {
  inputsQuery,
  sessionQuery,
  subagentsQuery,
  transcriptQuery,
} from "../../app/screen-queries";
import { Composer } from "../composer/composer";
import { ThreadServersProvider } from "../thread-servers";
import { ContentColumn } from "../content-column";
import { BriefCard } from "../subagents/brief-card";
import { SpawnLines } from "../subagents/spawn-lines";
import { StatusCard } from "../subagents/status-card";
import { TallyPill } from "../subagents/tally-pill";
import { useStickToBottom } from "../use-stick-to-bottom";
import { ConversationSessionNotice } from "./conversation-session-notice";
import { useHasMcpLine } from "./use-has-mcp-line";
import { QueuedInputs } from "./queued-inputs";
import { SendingMessages } from "./sending-messages";
import { UnsentMessages } from "./unsent-messages";
import { RequestDock } from "./request-dock";
import { NoteLine } from "./note-line";
import { RuntimeNoteLine } from "./runtime-note-line";
import { AgentChrome } from "./thread-chrome";
import { Turn } from "./turn";
import { useAgentLive } from "./use-agent-live";

/**
 * Returns the note that closes a transcript whose stream the page cannot read,
 * from the moment (an ISO time) the stream became unreadable. The web app is
 * served by the controller, so reloading fetches the page that matches it.
 */
const buildUnreadableStreamNote = (streamUnreadableAt: string): RuntimeNote => ({
  key: "stream-unreadable",
  severity: "error",
  message:
    "The rest of this thread can't be shown because this page is out of date. Reload the page to see it.",
  at: streamUnreadableAt,
});

export function AgentPage({
  client,
  live,
  sessionId,
  subagentId,
  timezone,
}: {
  readonly client: HerculeClient;
  readonly live: Live;
  readonly sessionId: string;
  /** The subagent whose page this is; undefined for the session's own agent. */
  readonly subagentId: string | undefined;
  readonly timezone: string;
}): JSX.Element {
  const queryClient = useQueryClient();

  const session = useSuspenseQuery(sessionQuery(client, sessionId)).data;
  const subagents = useSuspenseQuery(subagentsQuery(client, sessionId)).data;
  const rows = useSuspenseQuery(transcriptQuery(client, sessionId, subagentId)).data;
  const subagent =
    subagentId === undefined ? undefined : subagents.find((each) => each.id === subagentId);
  // The route's loader has checked that the subagent exists, and a subagent
  // record is never deleted, so this only guards the type. The router acts on
  // a thrown `notFound`, which is a plain descriptor rather than an Error.
  // oxlint-disable-next-line typescript/only-throw-error
  if (subagentId !== undefined && subagent === undefined) throw notFound();
  // The agent's state: an item it is parked on shows `awaiting approval` in
  // the transcript instead of `running`, and it decides whether the last
  // turn may still be running.
  const agent =
    subagent === undefined
      ? buildSessionAgentState(session)
      : buildSubagentAgentState(subagent, session);
  const { turns, outsideRuntimeNotes } = buildTurns(rows, agent);
  // A line about MCP servers draws its buttons from the servers as they are
  // now. The page's servers (see `ThreadServersProvider`) read them once for
  // every line and keep the live topic, and a page without a line does neither.
  const hasMcpNote = useHasMcpLine(`${sessionId}/${subagentId ?? ""}`, {
    turns,
    outsideRuntimeNotes,
  });
  // A subagent's page shows its brief in the brief card, so the turn that
  // opens with the brief leaves that opening message out.
  const brief = subagent === undefined ? undefined : findSubagentBrief(turns);
  const { followIfAtBottom, scrollToBottom } = useStickToBottom();
  const { tailRef, streamUnreadableAt } = useAgentLive(
    live,
    queryClient,
    sessionId,
    subagentId,
    rows,
    followIfAtBottom,
  );
  const lastIndex = turns.length - 1;
  // A runtime note outside every turn, such as a start failure, sits between the
  // turns around it: `turnsBefore` of them lie above it.
  const drawRuntimeNotesAfter = (turnCount: number): JSX.Element[] =>
    outsideRuntimeNotes
      .filter((note) => note.turnsBefore === turnCount)
      .map((note) => <NoteLine key={note.key} note={note} />);
  // Turns started in the same minute share one time separator.
  const stamps = chooseStamps(
    turns.map((turn) => turn.startedAt),
    timezone,
  );

  // The queued list above the composer is the third way the column grows. The
  // other two, a new stream row and a tap flush, are covered by `rows` and
  // `useAgentLive` above. Reading the same cache that `QueuedInputs` reads
  // costs nothing extra and needs no prop passed down. A subagent's page has
  // no queued list, so it reads nothing.
  const queuedCount = (
    useQuery({ ...inputsQuery(client, sessionId), enabled: subagent === undefined }).data?.items ??
    []
  ).filter((row) => row.status === "queued").length;

  const assistantId = findAnsweredAssistantId(session);
  const openRequestIds = session.openRequests.map((request) => request.requestId).join(" ");
  const isStreamUnreadable = streamUnreadableAt !== undefined;

  // Runs after the DOM has updated with whatever just grew. A change in
  // `rows.length` or `queuedCount` triggers it, and `followIfAtBottom` decides
  // whether the growth should move the scroll position. The user counts as at
  // the bottom until they scroll, so the first run opens the page on its
  // latest turn.
  useLayoutEffect(() => {
    followIfAtBottom();
    // A Request docking above the composer takes space from the column just
    // like a queued row, so a change in the open Requests also triggers a
    // follow. So does the reload note that closes the column once the stream
    // is unreadable: a reader at the bottom would otherwise not see it.
  }, [rows.length, queuedCount, openRequestIds, isStreamUnreadable, followIfAtBottom]);

  return (
    <ThreadServersProvider thread={{ kind: "started", session, hasMcpLine: hasMcpNote }}>
      <div className="flex flex-1 flex-col">
        <AgentChrome client={client} session={session} subagents={subagents} subagent={subagent} />
        <ContentColumn className="gap-6">
          {/* The turns take the height the composer leaves, so the composer
            stays at the foot of a short thread. Their bottom padding and the
            column gap leave 40px above the composer, as on an assistant's
            conversation. */}
          <div className="flex flex-1 flex-col gap-6 pb-4">
            {subagent === undefined ? null : (
              <BriefCard subagents={subagents} subagent={subagent} brief={brief} />
            )}
            {turns.map((turn, index) => {
              // Only the last turn can still be running.
              //
              // - An earlier turn with no `turn.completed` was abandoned by an
              //   interrupt.
              // - An unfinished last turn of an agent that cannot be running a
              //   turn was abandoned: its session runs no harness, or the
              //   subagent has ended. A session that reads `idle` has only not
              //   been read again since the turn started.
              //
              // Neither abandoned turn is running, so both show as finished
              // with no duration, rather than as working since they were last
              // updated.
              const isLive =
                agent.mayBeRunningTurn && index === lastIndex && turn.duration === null;
              return (
                <Fragment key={turn.turnId}>
                  {drawRuntimeNotesAfter(index)}
                  <Turn
                    turn={turn}
                    spawnLines={
                      <SpawnLines
                        session={session}
                        subagents={subagents}
                        agentSubagentId={subagentId}
                        turn={turn}
                      />
                    }
                    live={isLive}
                    // The tap buffer holds one item's text at a time, so only the
                    // live last turn gets the live tail element.
                    tailRef={isLive ? tailRef : undefined}
                    stamp={stamps[index]}
                    hidesOpeningMessage={turn.turnId === brief?.turnId}
                  />
                </Fragment>
              );
            })}
            {drawRuntimeNotesAfter(turns.length)}
            {isStreamUnreadable ? (
              <RuntimeNoteLine note={buildUnreadableStreamNote(streamUnreadableAt)} />
            ) : null}
            {subagent === undefined ? (
              <>
                <SendingMessages client={client} sessionId={sessionId} />
                <UnsentMessages client={client} sessionId={sessionId} />
              </>
            ) : null}
          </div>
          {/* The foot has the page's background, so the transcript scrolling
            beneath it never shows through beside the tally or between the
            cards. */}
          <div className="sticky bottom-0 flex flex-col gap-2 bg-bg">
            <TallyPill session={session} subagents={subagents} />
            {subagent === undefined ? <QueuedInputs client={client} sessionId={sessionId} /> : null}
            <div className="flex flex-col">
              <RequestDock
                client={client}
                session={session}
                subagents={subagents}
                subagent={subagent}
                composer={
                  assistantId !== null ? "none" : subagent === undefined ? "below" : "elsewhere"
                }
              />
              {subagent !== undefined ? (
                <StatusCard
                  client={client}
                  session={session}
                  subagents={subagents}
                  subagent={subagent}
                />
              ) : assistantId === null ? (
                <Composer thread={{ kind: "active", session }} onSend={scrollToBottom} />
              ) : (
                <ConversationSessionNotice
                  client={client}
                  sessionId={sessionId}
                  assistantId={assistantId}
                  busy={session.status === "busy"}
                />
              )}
            </div>
          </div>
        </ContentColumn>
      </div>
    </ThreadServersProvider>
  );
}
