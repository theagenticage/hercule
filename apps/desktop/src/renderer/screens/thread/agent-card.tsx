/**
 * The hover card of an agent row in the Thread Card (#1458) and in the
 * Subagents pane (#1455): what the agent
 * is called, what it runs on, where it stands, and what it is doing, asks or
 * found, so the user reads an agent without leaving their thread.
 *
 * It opens after the pointer rests on a row for `OPEN_DELAY_MS`, or at once
 * when the keyboard focuses the row; moving to the next row while one is open,
 * or just after, swaps it at once. A press, Esc, leaving the row or the window
 * losing focus closes it. It is information only: the pointer passes through
 * it, it takes no focus, and it lies in the top layer, so it never moves a row
 * and never changes what the group's hold (use-hold.ts) or a press does. The
 * row keeps its accessible description, so the card is hidden from screen
 * readers rather than read twice.
 *
 * One store per Agents group keeps which row's card is open. Each row asks it
 * whether its own card is open, so a move from row to row draws two rows, and
 * only the open row draws a card, from what the row already read.
 */
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useSyncExternalStore,
  type FocusEvent,
  type JSX,
  type PointerEvent,
} from "react";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { describeAgent, buildProviderAccountName } from "@hercule/client-core";
import { describeAgentCardState, type AgentLine } from "@hercule/client-core/thread-card";
import { useAgeWords } from "../../app/age-clock";
import { providerAccountsQuery, providersQuery } from "../../app/queries";
import { takeEscapeFirst } from "../changes/draft-escape";
import { AgentMark } from "./agent-mark";
import "./agent-card.css";

/** How long the pointer rests on a row before its card opens, in ms. */
const OPEN_DELAY_MS = 400;
/** How soon after a card closed the next row's card opens at once, in ms. */
const SWAP_WINDOW_MS = 300;

/** The row whose card is open, and the row's press element, which the card is placed against. */
interface OpenCard {
  readonly key: string;
  readonly anchor: HTMLElement;
}

/** Keeps which row of an Agents group has its card open. */
export interface AgentCardStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly read: () => OpenCard | null;
  /** The pointer came to a row: open its card after the delay, or at once while or just after another is open. */
  readonly approach: (key: string, anchor: HTMLElement) => void;
  /** Open a row's card at once, as the keyboard's focus does. */
  readonly open: (key: string, anchor: HTMLElement) => void;
  /** Close a row's card, or stop it opening. */
  readonly close: (key: string) => void;
}

/** Returns a store with no card open. */
export const createAgentCardStore = (): AgentCardStore => {
  let current: OpenCard | null = null;
  let closedAt = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const set = (next: OpenCard | null): void => {
    if (next?.key === current?.key && next?.anchor === current?.anchor) return;
    if (next === null) closedAt = performance.now();
    current = next;
    for (const listener of listeners) listener();
  };
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read: () => current,
    approach: (key, anchor) => {
      clearTimeout(timer);
      if (current !== null || performance.now() - closedAt < SWAP_WINDOW_MS) {
        set({ key, anchor });
        return;
      }
      timer = setTimeout(() => {
        set({ key, anchor });
      }, OPEN_DELAY_MS);
    },
    open: (key, anchor) => {
      clearTimeout(timer);
      set({ key, anchor });
    },
    close: (key) => {
      clearTimeout(timer);
      if (current?.key === key) set(null);
    },
  };
};

/** The store of the Agents group a row sits in; a row outside one opens no card. */
export const AgentCardContext = createContext<AgentCardStore | null>(null);

/** What a row spreads on its press for its card. */
interface AgentCardTriggerProps {
  readonly onPointerEnter: (event: PointerEvent<HTMLElement>) => void;
  readonly onPointerLeave: () => void;
  readonly onPointerDown: () => void;
  readonly onFocus: (event: FocusEvent<HTMLElement>) => void;
  readonly onBlur: () => void;
}

/**
 * Returns the press element of the row `key` while its card is open, else
 * null, and the handlers its press spreads. A press closes the card and keeps
 * it closed until the pointer leaves the row, so the card never reopens under
 * a click. The window losing focus closes it, and so does Esc wherever the
 * focus is, as in the composer under a card the pointer opened: the card takes
 * the key before a floating Thread Card around it would close.
 */
export const useAgentCard = (
  key: string,
): { readonly anchor: HTMLElement | null; readonly triggerProps: AgentCardTriggerProps } => {
  const store = useContext(AgentCardContext);
  const open = useSyncExternalStore(store?.subscribe ?? noSubscribe, () => {
    const current = store?.read() ?? null;
    return current?.key === key ? current : null;
  });
  const pressed = useRef(false);
  const isOpen = open !== null;
  useEffect(() => {
    if (!isOpen || store === null) return;
    return takeEscapeFirst(() => {
      store.close(key);
    });
  }, [isOpen, store, key]);
  useEffect(() => {
    if (store === null) return;
    const close = (): void => {
      store.close(key);
    };
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("blur", close);
      // A row that goes, as when its thread leaves the work, takes its card with it.
      store.close(key);
    };
  }, [store, key]);
  return {
    anchor: open?.anchor ?? null,
    triggerProps: {
      onPointerEnter: (event) => {
        if (event.pointerType === "touch" || pressed.current) return;
        store?.approach(key, event.currentTarget);
      },
      onPointerLeave: () => {
        pressed.current = false;
        store?.close(key);
      },
      onPointerDown: () => {
        pressed.current = true;
        store?.close(key);
      },
      onFocus: (event) => {
        if (event.currentTarget.matches(":focus-visible")) store?.open(key, event.currentTarget);
      },
      onBlur: () => {
        store?.close(key);
      },
    },
  };
};

/** The subscription of a row outside an Agents group, which never hears of a change. */
const noSubscribe = (): (() => void) => () => undefined;

/** The age since an agent came to rest, in words ("20 minutes ago"), on the app's age clock. */
function CardAge({ at }: { readonly at: string }): JSX.Element {
  return <span className="agent-card-age">{useAgeWords(at, true)}</span>;
}

/**
 * Renders the card of `line`, which runs on the provider `providerId`,
 * against `anchor`, the row's press: beside the Thread Card or the side pane
 * the row sits in, on the side of the transcript, its top on the row's top,
 * or its bottom on the row's bottom when there is no room below. With no room
 * beside them, as in a maximized side pane, it sits under or over the row. `facts` are the further lines another
 * thread's card shows: its subagents, and its comments that wait on the user.
 *
 * While it is mounted, it names `anchor` and the Thread Card for CSS anchor
 * positioning, through the CSSOM, which the Content-Security-Policy allows, as
 * `SkillHoverCard` does.
 */
export function AgentCard({
  line,
  providerId,
  anchor,
  facts,
}: {
  readonly line: AgentLine;
  readonly providerId: string | undefined;
  readonly anchor: HTMLElement;
  readonly facts: readonly string[];
}): JSX.Element {
  const card = useRef<HTMLDivElement>(null);
  // The id `useId` returns holds characters a CSS ident may not, so they are stripped.
  const id = useId().replace(/\W/g, "");
  const rowName = `--agent-card-row-${id}`;
  const sideName = `--agent-card-side-${id}`;
  useEffect(() => {
    const side = anchor.closest<HTMLElement>(".thread-card, .side-pane") ?? anchor;
    anchor.style.setProperty("anchor-name", rowName);
    side.style.setProperty("anchor-name", sideName);
    card.current?.showPopover();
    return () => {
      anchor.style.removeProperty("anchor-name");
      side.style.removeProperty("anchor-name");
    };
  }, [anchor, rowName, sideName]);
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const account = useSuspenseQuery({
    ...providerAccountsQuery(client),
    select: (accounts) => accounts.find((each) => each.id === line.runsOn.providerAccountId),
  }).data;
  const providers = useSuspenseQuery(providersQuery(client)).data;
  const { model, harnessId } = line.runsOn;
  const runsOn =
    model !== undefined
      ? describeAgent(providers, account, harnessId, model)
      : account === undefined
        ? undefined
        : buildProviderAccountName(providers, account);
  const state = describeAgentCardState(line);
  return (
    <div
      ref={card}
      className="pop agent-card"
      popover="manual"
      aria-hidden="true"
      style={{ positionAnchor: rowName, right: `calc(anchor(${sideName} left) + 8px)` }}
    >
      <div className="agent-card-head">
        <span className="agent-card-mark">
          <AgentMark harnessId={harnessId} providerId={providerId} />
        </span>
        <span className="agent-card-name">{line.name}</span>
      </div>
      <div className="agent-card-meta">
        {[line.roleLabel, runsOn].filter((part) => part !== undefined).join(" · ")}
      </div>
      <div className="agent-card-state" data-tone={state.tone}>
        <span className="agent-card-pip" />
        <span className="agent-card-words">{state.words}</span>
        {state.tone === "rest" || state.tone === "quiet" || state.tone === "fail" ? (
          line.restedAt === undefined ? null : (
            <CardAge at={line.restedAt} />
          )
        ) : null}
      </div>
      {line.summary === undefined ? null : (
        <div className="agent-card-summary">
          {state.summaryLabel === undefined ? null : (
            <span className="agent-card-summary-label">{state.summaryLabel}</span>
          )}
          <span className="agent-card-summary-text">{line.summary}</span>
        </div>
      )}
      {facts.length === 0 ? null : (
        <div className="agent-card-facts">
          {facts.map((fact) => (
            <span key={fact}>{fact}</span>
          ))}
        </div>
      )}
    </div>
  );
}
