/**
 * The divider under a turn that shows how long the agent worked, or how the
 * turn ended; `describeTurnDivider` in client-core picks the words. A turn
 * with tool items can open the divider into a quiet mono list with one
 * `verb · target · result` line per item, and under a todo list's line one
 * indented line per step. A compaction line that has a summary opens, with the
 * same chevron, to the summary the harness wrote, as wrapped prose in the UI
 * face in a quiet box that scrolls past about ten lines; a compaction with no
 * summary is a plain line. A reasoning line with text opens the same way, to
 * what the agent thought, drawn as Markdown at the box's size. A turn whose
 * only items are reasoning opens straight to that text, with no list. Every
 * line of the list wraps at any character, so a long path never overflows a
 * narrow column. A turn with no tool items has nothing to list, so its divider
 * is plain text with no chevron. Spec 14 §The thread surface owns the divider.
 *
 * While the turn is live, the time updates every second and shimmers in the
 * live colour. With `prefers-reduced-motion`, the shimmer stops and the colour
 * stays (design language §Semantic encodings). Only the stylesheet handles
 * that: `.hercule-thread-shimmer` in `@hercule/ui` has the media query, so
 * there is no second copy of the rule here that could drift.
 */
import { useEffect, useState, type JSX, type ReactNode } from "react";
import { cn } from "@hercule/ui";
import {
  describeThreadItem,
  describeTurnDivider,
  findParkedSince,
  isReasoningOnly,
  type ThreadItem,
  type ThreadTurn,
} from "@hercule/client-core";
import type { TodoStep } from "@hercule/contract";
import { Markdown } from "../markdown";

/**
 * Returns the text colour class for a tool item's result: the live colour
 * while it runs, the attention colour while it awaits approval, and none
 * otherwise.
 */
const chooseResultHue = (result: ThreadItem["result"]): string | undefined =>
  result === "running" ? "text-live" : result === "awaiting approval" ? "text-attn" : undefined;

/**
 * The mark and the accessible name of each todo step status, and its text
 * colour class. The marks are three circles that the mono face draws at the
 * same size and weight, filling up as the step does: a full circle for done,
 * a half circle in the live colour for the step the agent is on, an empty
 * circle for one still waiting. A check or a dot beside them draws larger or
 * smaller, so no check is used.
 */
const STEP_MARKS: Record<
  TodoStep["status"],
  { readonly mark: string; readonly name: string; readonly hue: string | undefined }
> = {
  completed: { mark: "●", name: "Completed", hue: undefined },
  in_progress: { mark: "◐", name: "In progress", hue: "text-live" },
  pending: { mark: "○", name: "Pending", hue: undefined },
};

/** Draws the steps of a todo list, one indented line per step, under the list's own line. */
function TodoSteps({ steps }: { readonly steps: readonly TodoStep[] }): JSX.Element {
  return (
    <ul className="mt-0.5 flex flex-col gap-0.5 pl-4">
      {steps.map((step, index) => {
        const { mark, name, hue } = STEP_MARKS[step.status];
        return (
          // A step has no id and its text can repeat; the list keeps its order, so the position names it.
          <li key={index} className={cn("flex gap-1.5", hue)}>
            <span role="img" aria-label={name}>
              {mark}
            </span>
            <span>{step.text}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** The ring a focused line draws, as every other focusable control in the web app does. */
const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-live";

/**
 * The quiet box a compaction's summary and what the agent thought are drawn
 * in: the UI face at the list's small size in the muted ink, scrolling past
 * about ten lines. The inset is a transparent border outside the scrolling
 * area, so no half line shows at the bottom. A heading in Markdown keeps the
 * box's size, so nothing in it reads louder than the list around it.
 */
const QUIET_BOX = cn(
  "max-h-54 overflow-y-auto rounded-card border-x-12 border-y-8 border-transparent bg-surface",
  "font-sans text-fine leading-5 wrap-break-word text-muted [&_:is(h1,h2)]:text-fine",
  "outline outline-1 -outline-offset-1 outline-line-soft",
  FOCUS_RING,
);

/**
 * Draws `children` in the quiet box, as a region named `label`. It is a stop
 * in the tab order, so a keyboard user can scroll it.
 */
function QuietBox({
  label,
  className,
  children,
}: {
  readonly label: string;
  readonly className: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div role="region" aria-label={label} tabIndex={0} className={cn(QUIET_BOX, className)}>
      {children}
    </div>
  );
}

/**
 * Draws what the reasoning `items` thought: each item's text as Markdown of
 * its own, so a fence or a list one item leaves open never runs into the
 * next. Each is keyed by its item, so it keeps its drawing when an earlier
 * item's text lands. Headings and bold text are in the ink, as on the desktop.
 */
function ReasoningTexts({ items }: { readonly items: readonly ThreadItem[] }): JSX.Element {
  return (
    <div className="space-y-3 [&_strong]:text-ink [&_:is(h1,h2,h3,h4,h5,h6)]:text-ink">
      {items.map((item) => (
        <div key={item.itemId}>
          <Markdown text={item.reasoningText} />
        </div>
      ))}
    </div>
  );
}

/**
 * Draws an item's `line` as a disclosure, closed at first, that opens to
 * `children` in the quiet box, named `label`. The box mounts only while the
 * disclosure is open, so a closed line parses no Markdown and loads no image.
 */
function DetailsLine({
  line,
  label,
  children,
}: {
  readonly line: string;
  readonly label: string;
  readonly children: ReactNode;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="group/details"
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
      }}
    >
      <summary
        className={cn(
          "w-fit cursor-pointer list-none rounded-control [&::-webkit-details-marker]:hidden",
          FOCUS_RING,
        )}
      >
        {line}
        {/* Inline after the last word, so a wrapped line keeps the chevron beside its text. */}
        <span
          aria-hidden="true"
          className="ml-1.5 inline-block transition-transform group-open/details:rotate-90"
        >
          ›
        </span>
      </summary>
      {open ? (
        <QuietBox label={label} className="mt-1 mb-1 ml-4">
          {children}
        </QuietBox>
      ) : null}
    </details>
  );
}

/** Draws an item's line in the list: a disclosure when it has a summary or a thought to show, else plain text. */
function ItemLine({ item }: { readonly item: ThreadItem }): JSX.Element {
  const line = describeThreadItem(item);
  if (item.compactionSummary !== undefined) {
    return (
      <DetailsLine line={line} label="Compaction summary">
        <p className="whitespace-pre-wrap">{item.compactionSummary}</p>
      </DetailsLine>
    );
  }
  if (item.kind === "reasoning") {
    return (
      <DetailsLine line={line} label="Reasoning">
        <ReasoningTexts items={[item]} />
      </DetailsLine>
    );
  }
  return <>{line}</>;
}

export function TurnDivider({
  turn,
  live,
}: {
  readonly turn: ThreadTurn;
  /** Whether the turn is running; its elapsed time is shown instead of its duration. */
  readonly live: boolean;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  // A turn parked on a Request stands still, so nothing ticks until the Request closes.
  const counting = live && findParkedSince(turn.waits) === null;
  useEffect(() => {
    if (!counting) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [counting]);

  const reading = describeTurnDivider(turn, live, now);
  const style = cn(
    "flex items-center gap-1.5 font-mono text-fine tabular-nums",
    live ? "hercule-thread-shimmer" : "text-faint",
  );

  if (turn.items.length === 0) return <p className={style}>{reading}</p>;
  const reasoningOnly = isReasoningOnly(turn.items);

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
        className={cn(style, "rounded-control", FOCUS_RING)}
      >
        {reading}
        {/* One glyph, turned when the list is open, so the chevron keeps
            its baseline, as the pulse's chevron does. */}
        <span aria-hidden="true" className={cn("transition-transform", open && "rotate-90")}>
          ›
        </span>
      </button>
      {!open ? null : reasoningOnly ? (
        <QuietBox label="Reasoning" className="mt-1">
          <ReasoningTexts items={turn.items} />
        </QuietBox>
      ) : (
        <ul className="mt-1 flex flex-col gap-0.5 font-mono text-fine wrap-anywhere text-muted">
          {turn.items.map((item) => (
            <li key={item.itemId} className={chooseResultHue(item.result)}>
              <ItemLine item={item} />
              {item.todoSteps.length > 0 ? <TodoSteps steps={item.todoSteps} /> : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
