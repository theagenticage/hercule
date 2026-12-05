/**
 * Where the Thread Card sits: inline beside the transcript, or floating over
 * it (spec 14 §Change views on the thread surface).
 */
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from "react";
import type { HerculeClient } from "@hercule/client-core";
import { decideThreadCardPlacement, hasThreadCardRoom } from "@hercule/client-core/thread-card";
import { cn } from "@hercule/ui";
import { placeFloatingCard } from "./floating-card-place";
import { ThreadCard } from "./thread-card";
import {
  ThreadCardToggleContext,
  useThreadCardShown,
  type ThreadCardToggle,
} from "./thread-card-state";
import { useThreadCard } from "./use-thread-card";

/** The transcript column's width, as `ContentColumn` draws it. */
const TRANSCRIPT_COLUMN_WIDTH = 800;

/** The card's own look: the lit layer, a hairline and the controls' radius family. */
const CARD =
  "flex w-[264px] flex-col overflow-auto rounded-card border border-line bg-raised text-ink";

/** Returns `px` as a CSS length, or `auto` for none. */
const toLength = (px: number | undefined): string =>
  px === undefined ? "auto" : `${String(px)}px`;

/**
 * Places the floating card `card` by the header's Thread Card toggle
 * (`placeFloatingCard`), kept inside the window.
 */
const placeUnderToggle = (card: HTMLElement): void => {
  const toggle = document.querySelector("[data-thread-card-toggle]");
  if (toggle === null) return;
  const place = placeFloatingCard(toggle.getBoundingClientRect(), {
    width: document.documentElement.clientWidth,
    height: window.innerHeight,
  });
  card.style.top = toLength(place.top);
  card.style.bottom = toLength(place.bottom);
  card.style.right = toLength(place.right);
  card.style.width = toLength(place.width);
  card.style.maxHeight = toLength(place.maxHeight);
};

/**
 * Renders `children`, the open agent's page, with the Thread Card of the
 * thread `sessionId`, whose work is `workKey`, and gives the header's Thread
 * Card toggle what it draws and does (`ThreadCardToggleContext`).
 *
 * - **Inline**, while the main pane has room for the card and the side pane
 *   is closed (`decideThreadCardPlacement`), the card sits at the main
 *   pane's top right, under the header, and stays there while the
 *   transcript scrolls, as long as the user shows it, a choice kept in this
 *   browser (`useThreadCardShown`). The page then carries
 *   `data-inline-card`, by which the content column keeps clear of the card
 *   (`ContentColumn`) and the composer hides its lip, which says what the
 *   card says.
 * - **Floating**, otherwise, it is the browser's popover, hung under the
 *   toggle, which is its invoker, and kept inside the window
 *   (`placeFloatingCard`). The browser closes it on Esc and on a
 *   press outside it, before Esc can leave a maximized pane, and a row that
 *   opens a surface, a thread or a page closes it, and so does the side
 *   pane opening or showing another tab, which no press outside it closed.
 *   Its rows are drawn only while it is open.
 *
 * Without `showsCard`, on a subagent's page, neither the card nor its toggle
 * is drawn, and the card's own reads are not made. A card with no row is not
 * drawn either, and its toggle is disabled. The card is built from selected
 * fields only (`useThreadCard`), so the session's once-a-second push draws
 * none of it. `paneSurface` is what the side pane shows, as text, and null
 * while it is closed.
 *
 * The main pane's width is kept only as whether it has room for the card,
 * read on the next frame after a resize, so a resize renders this again
 * only when that changes.
 */
export function ThreadCardHost({
  client,
  sessionId,
  workKey,
  showsCard,
  paneSurface,
  children,
}: {
  readonly client: HerculeClient;
  readonly sessionId: string;
  readonly workKey: string;
  readonly showsCard: boolean;
  readonly paneSurface: string | null;
  readonly children: ReactNode;
}): JSX.Element {
  const card = useThreadCard(client, sessionId, showsCard);
  const [shown, setShown] = useThreadCardShown();
  const pageRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLElement>(null);
  const popoverId = useId();
  const [hasRoom, setHasRoom] = useState(false);
  const [floatingOpen, setFloatingOpen] = useState(false);
  useLayoutEffect(() => {
    const page = pageRef.current!;
    const measure = (): void => {
      setHasRoom(hasThreadCardRoom(page.offsetWidth, TRANSCRIPT_COLUMN_WIDTH));
    };
    measure();
    // Moving the card inside the observer's callback would resize what other
    // observers watch in the same pass, which the browser reports as a loop.
    // So the change waits for the next frame.
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    observer.observe(page);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, []);

  const placement = decideThreadCardPlacement(hasRoom, paneSurface !== null);
  const drawn = showsCard && !card.isEmpty;
  const inline = drawn && placement === "inline" && shown;
  const floating = drawn && placement === "floating";
  // A floating card that leaves the page closes with it, so it is closed
  // when it comes back.
  const [wasFloating, setWasFloating] = useState(floating);
  if (wasFloating !== floating) {
    setWasFloating(floating);
    setFloatingOpen(false);
  }
  useEffect(() => {
    popoverRef.current?.hidePopover();
  }, [paneSurface]);
  // The floating card hangs under the toggle, which moves with the window's width.
  useEffect(() => {
    if (!floatingOpen) return undefined;
    const onResize = (): void => {
      placeUnderToggle(popoverRef.current!);
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
    };
  }, [floatingOpen]);

  const hideFloating = (): void => {
    popoverRef.current?.hidePopover();
  };
  const toggle: ThreadCardToggle | undefined = showsCard
    ? {
        disabled: card.isEmpty,
        pressed: placement === "inline" ? shown : floatingOpen,
        popoverTarget: floating ? popoverId : undefined,
        onPress: () => {
          if (placement === "inline") setShown(!shown);
        },
      }
    : undefined;

  return (
    <ThreadCardToggleContext value={toggle}>
      <div
        ref={pageRef}
        className="group/thread flex flex-1 flex-col"
        data-inline-card={inline ? "" : undefined}
      >
        {inline ? (
          // A box of no height that sticks to the top of the scrolling main pane, so the
          // card hangs from it and stays in view while the transcript scrolls beneath.
          <div className="sticky top-0 z-10 h-0">
            {/* 69px down: the header row's 61px, then the content column's 8px, so the
                card's top lines up with the column's; 24px in, the column's own inset;
                and 18px free below it. */}
            <aside
              aria-label="Thread card"
              className={cn(
                CARD,
                "absolute top-[69px] right-6 max-h-[calc(100dvh_-_87px)] shadow-card",
              )}
            >
              <ThreadCard
                client={client}
                card={card}
                sessionId={sessionId}
                workKey={workKey}
                onOpened={() => undefined}
              />
            </aside>
          </div>
        ) : null}
        {floating ? (
          <aside
            ref={popoverRef}
            id={popoverId}
            popover="auto"
            aria-label="Thread card"
            // An open comment form takes Esc before the card does (changes/draft-escape.ts).
            data-thread-card=""
            onBeforeToggle={(event) => {
              if (event.newState === "open") placeUnderToggle(event.currentTarget);
            }}
            onToggle={(event) => {
              setFloatingOpen(event.newState === "open");
            }}
            // The browser's own popover inset, margin and padding are taken off: the card
            // is placed under the toggle (`placeUnderToggle`).
            className={cn(
              CARD,
              "fixed inset-auto m-0 p-0 shadow-lift [&:not(:popover-open)]:hidden",
            )}
          >
            {floatingOpen ? (
              <ThreadCard
                client={client}
                card={card}
                sessionId={sessionId}
                workKey={workKey}
                onOpened={hideFloating}
              />
            ) : null}
          </aside>
        ) : null}
        {children}
      </div>
    </ThreadCardToggleContext>
  );
}
