/**
 * Tests the functions the conversation screens read their data through:
 * - `findWebConversation(items)` picks the assistant's web conversation from
 *   the result of `conversation.query`.
 * - `flattenMessagePages(pages)` turns the pages of
 *   `conversation.queryMessages`, read newest first, into one list, oldest
 *   first.
 * - `mergeNewestMessagePage(held, newest)` joins a fresh read of the newest
 *   page into the pages already held.
 * - `mergeSentMessage(held, message)` joins a message the owner just sent
 *   into the pages already held, or tells the screen to read the newest page.
 * - `findAnsweredAssistantId(session)` names the assistant a session answered.
 * - `canSteerOrCancelQueuedInputs(session)` tells whether the session view
 *   offers Steer and Cancel on queued inputs.
 * - `chooseMessageStamps(messages, timezone)` picks the time separators shown
 *   above the messages.
 */
import { describe, expect, it } from "vitest";
import type { Conversation, ConversationMessage } from "@hercule/contract";
import { buildSession } from "../threads/workspaces.testing";
import {
  canSteerOrCancelQueuedInputs,
  chooseMessageStamps,
  findAnsweredAssistantId,
  findWebConversation,
  flattenMessagePages,
  mergeNewestMessagePage,
  mergeSentMessage,
  type MessagePage,
} from "./conversation";

const WEB: Conversation = {
  id: "01a06d02-c000-7000-8000-000000000001",
  assistantId: "01a06d02-a000-7000-8000-000000000001",
  channel: "web",
  containerKey: null,
  createdAt: "2026-09-25T09:00:00.000Z",
};

/** Builds the owner's message at `position` in the web conversation. */
const buildMessage = (position: number): ConversationMessage => ({
  id: `01a06d02-d000-7000-8000-00000000000${String(position)}`,
  conversationId: WEB.id,
  containerKey: null,
  position,
  senderRole: "owner",
  senderLabel: "You",
  text: `message ${String(position)}`,
  sessionId: null,
  turnId: null,
  itemId: null,
  actor: "user",
  createdAt: `2026-09-25T09:0${String(position)}:00.000Z`,
});

describe("findWebConversation and flattenMessagePages", () => {
  it("finds the web conversation and flattens newest-first pages into oldest-first messages", () => {
    expect(findWebConversation([WEB])).toEqual(WEB);
    expect(findWebConversation([])).toBeNull();

    const pages = [
      { items: [buildMessage(5), buildMessage(4), buildMessage(3)], nextCursor: "after-3" },
      { items: [buildMessage(2), buildMessage(1)] },
    ];
    expect(flattenMessagePages(pages).map((message) => message.position)).toEqual([1, 2, 3, 4, 5]);
    expect(flattenMessagePages([])).toEqual([]);
  });
});

/** Builds a message at `position`, with `text` to tell a fresh copy from a held one. */
const buildPositioned = (position: number, text = "held"): ConversationMessage => ({
  ...buildMessage(1),
  id: `message-${String(position)}`,
  position,
  text,
});

/** Builds a page holding the messages from `from` down to `to`, newest first. */
const buildPage = (from: number, to: number, text?: string, nextCursor?: string): MessagePage => ({
  items: Array.from({ length: from - to + 1 }, (_, index) => buildPositioned(from - index, text)),
  ...(nextCursor === undefined ? {} : { nextCursor }),
});

/** Returns each page as "<position>:<text>" per message, newest first. */
const describePages = (pages: readonly MessagePage[]) =>
  pages.map((page) => page.items.map((message) => `${String(message.position)}:${message.text}`));

describe("mergeNewestMessagePage and mergeSentMessage", () => {
  it("merges newest pages across empty/undefined held, overlapping/contiguous/gapped/cross-page updates, without mutating input", () => {
    const newest5 = buildPage(5, 1);
    expect(mergeNewestMessagePage(undefined, newest5)).toEqual({
      pages: [newest5],
      pageParams: [undefined],
    });

    const newest1 = buildPage(1, 1);
    expect(
      mergeNewestMessagePage({ pages: [{ items: [] }], pageParams: [undefined] }, newest1),
    ).toEqual({ pages: [newest1], pageParams: [undefined] });

    const heldTwo = {
      pages: [buildPage(10, 6, "held", "c5"), buildPage(5, 1)],
      pageParams: [undefined, "c5"],
    };
    const merged = mergeNewestMessagePage(heldTwo, buildPage(12, 8, "fresh", "c7"));
    expect(describePages(merged.pages)).toEqual([
      ["12:fresh", "11:fresh", "10:fresh", "9:fresh", "8:fresh", "7:held", "6:held"],
      ["5:held", "4:held", "3:held", "2:held", "1:held"],
    ]);
    expect(merged.pages[0]?.nextCursor).toBe("c5");
    expect(merged.pages[1]?.nextCursor).toBeUndefined();
    expect(merged.pageParams).toEqual([undefined, "c5"]);

    const held3 = { pages: [buildPage(3, 1)], pageParams: [undefined] };
    expect(describePages(mergeNewestMessagePage(held3, buildPage(3, 1, "fresh")).pages)).toEqual([
      ["3:fresh", "2:fresh", "1:fresh"],
    ]);

    const contiguous = mergeNewestMessagePage(
      { pages: [buildPage(5, 1)], pageParams: [undefined] },
      buildPage(10, 6, "fresh", "c5"),
    );
    expect(contiguous.pages.map((page) => page.items.length)).toEqual([10]);
    expect(contiguous.pages[0]?.nextCursor).toBeUndefined();
    expect(contiguous.pageParams).toEqual([undefined]);

    const gapped = buildPage(20, 16, "fresh", "c15");
    expect(mergeNewestMessagePage(heldTwo, gapped)).toEqual({
      pages: [gapped],
      pageParams: [undefined],
    });

    const emptyNewest = { items: [] };
    expect(mergeNewestMessagePage(held3, emptyNewest)).toEqual({
      pages: [emptyNewest],
      pageParams: [undefined],
    });

    const threePages = {
      pages: [buildPage(6, 5, "held", "c4"), buildPage(4, 3, "held", "c2"), buildPage(2, 1)],
      pageParams: [undefined, "c4", "c2"],
    };
    const crossPage = mergeNewestMessagePage(threePages, buildPage(7, 3, "fresh", "c2"));
    expect(describePages(crossPage.pages)).toEqual([
      ["7:fresh", "6:fresh", "5:fresh", "4:fresh", "3:fresh"],
      [],
      ["2:held", "1:held"],
    ]);
    expect(crossPage.pages.map((page) => page.nextCursor)).toEqual(["c4", "c2", undefined]);
    expect(crossPage.pageParams).toEqual([undefined, "c4", "c2"]);
    expect(flattenMessagePages(crossPage.pages).map((message) => message.position)).toEqual([
      1, 2, 3, 4, 5, 6, 7,
    ]);

    const before = structuredClone(held3);
    mergeNewestMessagePage(held3, buildPage(4, 2, "fresh"));
    expect(held3).toEqual(before);
  });

  it("merges sent messages or requests newest page on gaps or empty cache", () => {
    expect(mergeSentMessage(undefined, buildPositioned(4, "sent"))).toEqual({
      kind: "nothing-held",
    });

    const held = {
      pages: [buildPage(3, 2, "held", "c1"), buildPage(1, 1)],
      pageParams: [undefined, "c1"],
    };
    const appended = mergeSentMessage(held, buildPositioned(4, "sent"));
    expect(appended.kind).toBe("merged");
    if (appended.kind === "merged") {
      expect(describePages(appended.pages.pages)).toEqual([
        ["4:sent", "3:held", "2:held"],
        ["1:held"],
      ]);
      expect(appended.pages.pageParams).toEqual([undefined, "c1"]);
    }

    const replaced = mergeSentMessage(
      { pages: [buildPage(4, 1)], pageParams: [undefined] },
      buildPositioned(4, "sent"),
    );
    expect(replaced.kind === "merged" && describePages(replaced.pages.pages)).toEqual([
      ["4:sent", "3:held", "2:held", "1:held"],
    ]);

    expect(
      mergeSentMessage(
        { pages: [buildPage(3, 1)], pageParams: [undefined] },
        buildPositioned(5, "sent"),
      ),
    ).toEqual({ kind: "needs-newest-page" });
    expect(
      mergeSentMessage(
        { pages: [{ items: [] }], pageParams: [undefined] },
        buildPositioned(1, "sent"),
      ),
    ).toEqual({ kind: "needs-newest-page" });
  });
});

describe("session helpers and chooseMessageStamps", () => {
  it("identifies answered assistant and whether queued inputs can be steered or cancelled", () => {
    const inConv = buildSession({ id: "s1", agentId: "ada", conversationId: "c1" });
    const outsideConv = buildSession({ id: "s1", agentId: "ada" });
    const thread = buildSession({ id: "t1" });

    expect(findAnsweredAssistantId(inConv)).toBe("ada");
    expect(findAnsweredAssistantId(outsideConv)).toBeNull();
    expect(findAnsweredAssistantId(thread)).toBeNull();

    expect(canSteerOrCancelQueuedInputs(thread)).toBe(true);
    expect(canSteerOrCancelQueuedInputs(outsideConv)).toBe(true);
    expect(canSteerOrCancelQueuedInputs(inConv)).toBe(false);
  });

  it("chooses timezone-aware time stamps for owner messages only, deduplicating same-minute runs", () => {
    const buildSentMessage = (
      position: number,
      senderRole: ConversationMessage["senderRole"],
      createdAt: string,
    ): ConversationMessage => ({ ...buildMessage(position), senderRole, createdAt });

    expect(
      chooseMessageStamps(
        [
          buildSentMessage(1, "owner", "2026-09-25T09:00:00.000Z"),
          buildSentMessage(2, "owner", "2026-09-25T10:30:00.000Z"),
        ],
        "Europe/Amsterdam",
      ),
    ).toEqual(["25 Sep 11:00", "25 Sep 12:30"]);

    expect(
      chooseMessageStamps(
        [
          buildSentMessage(1, "owner", "2026-09-25T09:00:00.000Z"),
          buildSentMessage(2, "assistant", "2026-09-25T09:05:00.000Z"),
          buildSentMessage(3, "notice", "2026-09-25T09:06:00.000Z"),
        ],
        "UTC",
      ),
    ).toEqual(["25 Sep 09:00", undefined, undefined]);

    expect(
      chooseMessageStamps(
        [
          buildSentMessage(1, "owner", "2026-09-25T09:00:05.000Z"),
          buildSentMessage(2, "assistant", "2026-09-25T09:00:20.000Z"),
          buildSentMessage(3, "owner", "2026-09-25T09:00:40.000Z"),
          buildSentMessage(4, "owner", "2026-09-25T09:01:00.000Z"),
        ],
        "UTC",
      ),
    ).toEqual(["25 Sep 09:00", undefined, undefined, "25 Sep 09:01"]);
  });
});
