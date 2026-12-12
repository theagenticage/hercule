/**
 * A bare message list for the browser tests of `useMessageList`
 * (e2e/desktop/message-list.test.ts): forty blocks of fixed heights, in a
 * scrolling element laid out as the thread's transcript lays out its own,
 * with the blocks in normal flow between two spacers and the browser's scroll
 * anchoring off. Nothing else of the app is drawn, so a test changes a block's
 * height directly (`[data-block]`) and nothing else moves the view. A field
 * outside the list, "Reply", stands in for the composer, and its "Send"
 * button calls `scrollToBottom`, as sending a message does.
 *
 * The page marks `<html>` with `data-ready` once the list has opened at the
 * bottom, and with `data-following`, `"true"` or `"false"`, each time the list
 * reports that the reader reached the bottom or left it.
 */
import type { JSX } from "react";
import { createRoot } from "react-dom/client";
import { useMessageList } from "../screens/session/message-list";

/** How many blocks the list holds. */
const BLOCK_COUNT = 40;

/** The space above the first block, as the transcript's header clearance. */
const SCROLL_MARGIN = 108;

/** The space below the last block, as the transcript's before the composer is measured. */
const END_PADDING = 360;

/** Returns the height of block `index`: three heights in turn, so the blocks differ. */
const readBlockHeight = (index: number): number => 120 + (index % 3) * 40;

const getItemKey = (index: number): string => String(index);

/** Notes on `<html>` whether the list follows the bottom. */
const noteFollowing = (following: boolean): void => {
  document.documentElement.dataset.following = String(following);
};

function MessageListSpecimen(): JSX.Element {
  "use no memo";
  const { virtualizer, scrollRef, columnRef, noteScroll, scrollToBottom } = useMessageList({
    count: BLOCK_COUNT,
    estimateSize: readBlockHeight,
    getItemKey,
    scrollMargin: SCROLL_MARGIN,
    composerStack: null,
    onBottomChange: noteFollowing,
  });
  const items = virtualizer.getVirtualItems();
  const first = items[0];
  const last = items.at(-1);
  const end = SCROLL_MARGIN + virtualizer.getTotalSize();
  return (
    <>
      <section
        ref={scrollRef}
        aria-label="Transcript"
        onScroll={noteScroll}
        style={{ height: "100vh", overflowY: "auto", overflowAnchor: "none" }}
      >
        <div
          ref={columnRef}
          style={{
            paddingTop: SCROLL_MARGIN,
            paddingBottom: END_PADDING,
            width: 640,
            margin: "0 auto",
          }}
        >
          {first === undefined ? null : <div style={{ height: first.start - SCROLL_MARGIN }} />}
          {items.map(({ index, key }) => (
            <div key={key} ref={virtualizer.measureElement} data-index={index}>
              <div
                data-block={index}
                style={{ height: readBlockHeight(index), borderBottom: "1px solid #ccc" }}
              >
                Block {index}
              </div>
            </div>
          ))}
          {last === undefined ? null : <div style={{ height: end - last.end }} />}
        </div>
      </section>
      <textarea
        aria-label="Reply"
        style={{ position: "fixed", left: 16, bottom: 16, width: 320 }}
      />
      <button
        type="button"
        onClick={scrollToBottom}
        style={{ position: "fixed", left: 352, bottom: 16 }}
      >
        Send
      </button>
    </>
  );
}

document.body.style.margin = "0";
noteFollowing(true);
createRoot(document.getElementById("root")!).render(<MessageListSpecimen />);
// Two frames: one for the blocks to be measured, one for the list to follow the measured bottom.
for (let frame = 0; frame < 2; frame++) {
  await new Promise((resolve) => requestAnimationFrame(resolve));
}
document.documentElement.dataset.ready = "";
