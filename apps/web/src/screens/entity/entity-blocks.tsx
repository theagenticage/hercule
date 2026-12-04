/**
 * The blocks a linked thing's source shows of it (`externalEntity.readBlocks`),
 * as the Entity surface draws them (spec 14 §Change views on the thread
 * surface): text, messages, a change, checks, fields, a trend and code, and
 * one quiet line for a block of a type this app does not know. They are the
 * blocks the desktop app's Inbox draws, in the web app's design language.
 */
import type { JSX, ReactNode } from "react";
import {
  UNKNOWN_BLOCK_TEXT,
  describeChecks,
  describeDaysAgo,
  formatMessageTime,
  isKnownBlock,
} from "@hercule/client-core";
import type {
  Block,
  ChangeBlock,
  ChecksBlock,
  CodeBlock,
  FieldsBlock,
  MessagesBlock,
  ThreadMessage,
  TrendBlock,
} from "@hercule/contract";
import { cn } from "@hercule/ui";
import { Markdown } from "../markdown";
import { ChangeCounts } from "../changes/change-counts";

/** A quiet line of words under a block. */
const FINE = "text-fine text-faint";

/** Prose from the source, as a transcript's prose reads. */
const PROSE = "text-row leading-[1.55] wrap-break-word text-ink [&>*+*]:mt-2";

/** Returns `count` and the noun, made plural when the count is not one: "1 file", "3 files". */
const formatCount = (count: number, noun: string): string =>
  `${String(count)} ${noun}${count === 1 ? "" : "s"}`;

/**
 * Renders `blocks` one under the other, in the source's order. Times are
 * shown in `timezone`, and a trend counts back from `now`. With
 * `leadTitled`, the caller already shows the first block's title, so the
 * block leaves it out. Draws nothing at all for no blocks.
 */
export function EntityBlocks({
  blocks,
  timezone,
  now,
  leadTitled,
}: {
  readonly blocks: readonly Block[];
  readonly timezone: string;
  readonly now: Date;
  readonly leadTitled?: boolean;
}): JSX.Element | null {
  if (blocks.length === 0) return null;
  return (
    <div className="flex flex-col gap-5">
      {blocks.map((block, index) => (
        // Blocks hold no id and never change order, so the position is the block's identity.
        <EntityBlock
          key={index}
          block={block}
          untitled={index === 0 && leadTitled === true}
          timezone={timezone}
          now={now}
        />
      ))}
    </div>
  );
}

/** A block's box: its title as a quiet heading, when it has one, then what it holds. */
function Section({
  title,
  children,
}: {
  readonly title: string | undefined;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <section className="flex min-w-0 flex-col gap-1.5">
      {title === undefined ? null : (
        <h3 className="text-label font-emph tracking-[0.1em] text-faint uppercase">{title}</h3>
      )}
      {children}
    </section>
  );
}

/**
 * Renders one block, or the one quiet line for a type this app does not
 * know; `untitled` leaves out its own title.
 */
function EntityBlock({
  block,
  untitled,
  timezone,
  now,
}: {
  readonly block: Block;
  readonly untitled: boolean;
  readonly timezone: string;
  readonly now: Date;
}): JSX.Element {
  if (!isKnownBlock(block)) return <p className={FINE}>{UNKNOWN_BLOCK_TEXT}</p>;
  const title = (own: string | undefined): string | undefined => (untitled ? undefined : own);
  switch (block.type) {
    case "text":
      return (
        <Section title={title(block.title)}>
          <div className={PROSE}>
            <Markdown text={block.markdown} />
          </div>
        </Section>
      );
    case "messages":
      return <MessagesView block={block} timezone={timezone} now={now} />;
    case "change":
      return <ChangeView block={block} />;
    case "checks":
      return <ChecksView block={block} />;
    case "fields":
      return <FieldsView block={block} title={title(block.title)} />;
    case "trend":
      return <TrendView block={block} now={now} />;
    case "code":
      return <CodeView block={block} title={title(block.title)} />;
  }
}

/**
 * Renders a thread's messages, oldest first. The first message is always
 * kept, so "and N more" for the messages the producer left out sits right
 * after it.
 */
function MessagesView({
  block,
  timezone,
  now,
}: {
  readonly block: MessagesBlock;
  readonly timezone: string;
  readonly now: Date;
}): JSX.Element {
  const [first, ...rest] = block.messages;
  return (
    <ol className="flex flex-col gap-4">
      <Message message={first!} timezone={timezone} now={now} />
      {block.omitted > 0 ? <li className={FINE}>and {block.omitted} more</li> : null}
      {rest.map((message, index) => (
        // The messages hold no id and never change order.
        <Message key={index} message={message} timezone={timezone} now={now} />
      ))}
    </ol>
  );
}

/**
 * Renders one message: the author's initial in a circle, the name, the file
 * and line of a review comment, the time, the text as markdown, and under it
 * the attachments' names and "Read the rest" when the producer cut the text.
 * A message that mentions the user carries a rule in the attention hue.
 */
function Message({
  message,
  timezone,
  now,
}: {
  readonly message: ThreadMessage;
  readonly timezone: string;
  readonly now: Date;
}): JSX.Element {
  const { author, location, attachments } = message;
  const time = formatMessageTime(new Date(message.at), timezone, now);
  const readTheRest = message.truncated === true && message.url !== undefined;
  return (
    <li
      className={cn(
        "flex min-w-0 gap-2.5",
        message.mentionsYou === true && "-ml-3 border-l-2 border-attn pl-2.5",
      )}
    >
      <span
        aria-hidden="true"
        className="flex size-6 shrink-0 items-center justify-center rounded-full bg-line-soft text-fine font-emph text-muted"
      >
        {Array.from(author.name.trim())[0]?.toUpperCase()}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="flex min-w-0 items-baseline gap-2 text-meta">
          <b className="truncate font-emph text-ink">{author.name}</b>
          {location === undefined ? null : (
            <span className="min-w-0 truncate font-mono text-fine text-muted">
              {location.line === undefined ? location.path : `${location.path}:${location.line}`}
            </span>
          )}
          {time === undefined ? null : (
            <time dateTime={message.at} className="ml-auto shrink-0 text-fine text-faint">
              {time}
            </time>
          )}
        </p>
        <div className={PROSE}>
          <Markdown text={message.text} breaks />
        </div>
        {attachments === undefined && !readTheRest ? null : (
          <p className={FINE}>
            {attachments?.map((attachment) => attachment.name).join(", ")}
            {attachments !== undefined && readTheRest ? " · " : null}
            {readTheRest ? (
              <a href={message.url} target="_blank" rel="noreferrer" className="underline">
                Read the rest
              </a>
            ) : null}
          </p>
        )}
      </div>
    </li>
  );
}

/** Renders a change: its branch pair, its size, and its checks' summary. */
function ChangeView({ block }: { readonly block: ChangeBlock }): JSX.Element {
  const checks = block.checks === undefined ? "" : describeChecks(block.checks);
  return (
    <Section title={undefined}>
      <p className="flex min-w-0 items-center gap-1.5 text-meta text-muted">
        <code className="truncate font-mono text-fine text-ink">{block.from}</code>
        <span aria-label="into">→</span>
        <code className="truncate font-mono text-fine text-ink">{block.to}</code>
      </p>
      <p className="flex flex-wrap items-center gap-x-2.5 text-meta text-muted">
        <span>{formatCount(block.files, "file")}</span>
        <ChangeCounts additions={block.additions} deletions={block.deletions} />
        {block.commits === undefined ? null : <span>{formatCount(block.commits, "commit")}</span>}
        {checks === "" ? null : <span>{checks}</span>}
      </p>
    </Section>
  );
}

/**
 * Renders the failed and pending checks, one row each with its log under it
 * when it has one, then the passed count and "and N more" for the rows the
 * producer left out.
 */
function ChecksView({ block }: { readonly block: ChecksBlock }): JSX.Element {
  const fine = [
    ...(block.passed > 0 ? [`${String(block.passed)} passed`] : []),
    ...(block.omitted > 0 ? [`and ${String(block.omitted)} more`] : []),
  ].join(" · ");
  return (
    <Section title="Checks">
      {block.rows.map((row, index) => (
        // Two checks can share a name, and the rows never change order.
        <div key={index} className="flex flex-col gap-1">
          <CheckLine state={row.state} name={row.name} url={row.url} />
          {row.log === undefined ? null : <CheckLog log={row.log} />}
        </div>
      ))}
      {fine === "" ? null : <p className={FINE}>{fine}</p>}
    </Section>
  );
}

/**
 * Renders one check: a dot, filled in the failure hue when it failed, a ring
 * in the attention hue while it has not finished, its name, linked to its run
 * when it has one, and its state in words.
 */
export function CheckLine({
  state,
  name,
  url,
}: {
  readonly state: ChecksBlock["rows"][number]["state"];
  readonly name: string;
  readonly url: string | undefined;
}): JSX.Element {
  return (
    <p className="flex min-h-6 min-w-0 items-center gap-2 text-meta text-ink">
      <span
        aria-hidden="true"
        className={cn(
          "size-2 shrink-0 rounded-full",
          state === "failed" ? "bg-fail" : "border-[1.5px] border-attn",
        )}
      />
      {url === undefined ? (
        <span className="min-w-0 truncate">{name}</span>
      ) : (
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="min-w-0 truncate hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-live"
        >
          {name}
        </a>
      )}
      <span className="shrink-0 text-faint">· {state}</span>
    </p>
  );
}

/** Renders the end of a check's log, in the code face, scrolling inside its box. */
export function CheckLog({ log }: { readonly log: string }): JSX.Element {
  return (
    <pre className="ml-4 max-h-40 overflow-auto rounded-control border border-line-soft bg-surface px-2 py-1.5 font-mono text-fine leading-5 text-ink">
      {log}
    </pre>
  );
}

/** Renders a fields block under `title`: its rows as a label and a value each. */
function FieldsView({
  block,
  title,
}: {
  readonly block: FieldsBlock;
  readonly title: string | undefined;
}): JSX.Element {
  return (
    <Section title={title}>
      <dl className="grid grid-cols-[minmax(80px,max-content)_1fr] gap-x-4 gap-y-1 text-meta">
        {block.rows.map((row, index) => (
          // Two rows can share a label, and the rows never change order.
          <div key={index} className="contents">
            <dt className="text-muted">{row.label}</dt>
            <dd className="min-w-0 wrap-break-word text-ink">{row.value}</dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}

/** The trend's drawing space is 100 wide and 32 high. The line runs between the top margin and the baseline. */
const TREND_HEIGHT = 32;
const TREND_BASELINE = 30;
const TREND_ROOM = 26;

/**
 * Returns the points of the trend's line in a 100 by 32 box: spread evenly
 * from left to right, and scaled so the highest value nearly touches the
 * top. A series of only zeros lies along the bottom.
 */
const buildTrendPoints = (points: TrendBlock["points"]): string => {
  const highest = Math.max(...points.map((point) => point.value));
  const step = 100 / (points.length - 1);
  return points
    .map((point, index) => {
      const height = highest === 0 ? 0 : (point.value / highest) * TREND_ROOM;
      return `${(index * step).toFixed(2)},${(TREND_BASELINE - height).toFixed(2)}`;
    })
    .join(" ");
};

/**
 * Renders a trend block: its caption, a line through its points, and under
 * it how long ago the first point was and the last value. The line's label
 * says the caption and the last value, because the line holds no words.
 */
function TrendView({
  block,
  now,
}: {
  readonly block: TrendBlock;
  readonly now: Date;
}): JSX.Element {
  const first = block.points[0]!;
  const last = block.points.at(-1)!;
  const lastValue = new Intl.NumberFormat("en").format(last.value);
  const lastWords = `${lastValue} ${describeDaysAgo(last.at, now)}`;
  return (
    <Section title={block.caption}>
      <svg
        viewBox={`0 0 100 ${String(TREND_HEIGHT)}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`${block.caption}, ${lastWords}`}
        className="h-8 w-full text-live"
      >
        <polyline
          points={buildTrendPoints(block.points)}
          vectorEffect="non-scaling-stroke"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
          strokeLinejoin="round"
        />
      </svg>
      <p aria-hidden="true" className={cn(FINE, "flex justify-between")}>
        <span>{describeDaysAgo(first.at, now)}</span>
        <span>{lastWords}</span>
      </p>
    </Section>
  );
}

/**
 * Renders a code block under `title`: plain text in a box, with no
 * highlighting, and a note when the producer cut it.
 */
function CodeView({
  block,
  title,
}: {
  readonly block: CodeBlock;
  readonly title: string | undefined;
}): JSX.Element {
  return (
    <Section title={title}>
      <pre className="overflow-x-auto rounded-control border border-line-soft bg-surface px-2.5 py-2 font-mono text-fine leading-5 text-ink">
        {block.text}
      </pre>
      {block.truncated === true ? <p className={FINE}>Cut short.</p> : null}
    </Section>
  );
}
