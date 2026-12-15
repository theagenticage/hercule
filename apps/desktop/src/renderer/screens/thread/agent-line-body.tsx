/**
 * What one agent row of the Thread Card draws inside its press: the mark of
 * its model's maker with the agent's state on its corner, the agent's name
 * and role label, and its end. The name has the room first and takes two lines
 * when it needs them; everything else stands on the first line.
 */
import { createContext, useContext, type JSX, type ReactNode } from "react";
import type { AgentLine } from "@hercule/client-core/thread-card";
import { useAgeLabel } from "../../app/age-clock";
import { AgentMark } from "./agent-mark";
import "./agent-line-body.css";

/**
 * Whether the fold a row sits in is open. A fold keeps its rows drawn while
 * it is closed, and their ages stop counting then. Outside a fold it is true.
 */
export const FoldOpenContext = createContext(true);

/** The age since an agent came to rest, on the app's age clock, counting only while its fold is open. */
function AgentAge({ restedAt }: { readonly restedAt: string }): JSX.Element {
  const foldOpen = useContext(FoldOpenContext);
  const age = useAgeLabel(restedAt, foldOpen);
  return <span className="agent-line-end">{age}</span>;
}

/**
 * Renders `line`, which runs on the provider `providerId` (undefined when its
 * account is gone), inside the press that the caller gives. `modelLabel`
 * names its model where its mark alone cannot tell it from another agent's
 * (`labelModels`), first after the name. `before` is drawn ahead of the end,
 * such as a thread's findings and its subagents.
 *
 * The end says what is not normal (a question, an approval, failed,
 * stopped), and otherwise the age since the agent came to rest. A working
 * agent says nothing there: its pip says it.
 */
export function AgentLineBody({
  line,
  providerId,
  modelLabel,
  before,
}: {
  readonly line: AgentLine;
  readonly providerId: string | undefined;
  readonly modelLabel?: string | undefined;
  readonly before?: ReactNode;
}): JSX.Element {
  const { signal } = line;
  return (
    <>
      <span className="agent-line-glyph">
        {line.drawsMark ? (
          <AgentMark harnessId={line.runsOn.harnessId} providerId={providerId} />
        ) : null}
        {signal === undefined || signal.tone === "quiet" ? null : (
          <span className="agent-line-pip" data-tone={signal.tone} />
        )}
      </span>
      <span className="agent-line-text">
        <span className="agent-line-name">{line.name}</span>
        {line.roleLabel === undefined ? null : (
          <span className="agent-line-mark">
            <span className="agent-line-gate" />
            <span className="agent-line-mark-text">{line.roleLabel}</span>
          </span>
        )}
      </span>
      <span className="agent-line-tail">
        {modelLabel === undefined ? null : <span className="agent-line-model">{modelLabel}</span>}
        {before}
        {signal?.tone === "live" ? null : signal !== undefined ? (
          <span className="agent-line-end" data-tone={signal.tone}>
            {signal.text}
          </span>
        ) : line.restedAt === undefined ? null : (
          <AgentAge restedAt={line.restedAt} />
        )}
      </span>
    </>
  );
}
