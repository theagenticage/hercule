import { describe, expect, it } from "vitest";
import { buildInboxAsk, buildInboxThing } from "./cards.testing";
import {
  describeAnswerFailure,
  describeAnswerSending,
  describeAnswerSent,
  describeAnswerTooLate,
  describeDismissAll,
  describeDismissalReturn,
  describeHandOff,
  describeHandOffLabel,
  describeDoneEffect,
  describeHeldSignalAnswer,
  describeHiddenAsks,
  describeMarkedDone,
  describePaneTask,
  describeSelectedThings,
  describeUnreadable,
  describeUnsentSignalAnswer,
} from "./inbox-pane-words";

const NOW = new Date("2026-11-12T09:00:00.000Z");
const DISMISSED = "2026-11-11T08:00:00.000Z";
const after = "2026-11-12T01:00:00.000Z";

describe("inbox-pane-words", () => {
  it("formats held, sent, sending, too-late, failed, and unsent signal-answer wording", () => {
    expect(
      describeHeldSignalAnswer({ label: "Approve", identifier: "ENG-1", sourceName: "GitHub" }),
    ).toEqual({ text: "Approve ENG-1 on GitHub", note: "Sends in 8s" });
    expect(
      describeHeldSignalAnswer({
        label: "Reply",
        identifier: "ENG-1",
        sourceName: "GitHub",
        replyTo: "Mei",
      }).text,
    ).toBe("Reply to Mei on GitHub");

    expect(describeAnswerSent("Linear")).toBe("Sent to Linear.");
    expect(describeAnswerTooLate("Linear")).toBe(
      "Already sent to Linear, so it can’t be taken back here. Answer again on Linear if it needs changing.",
    );
    expect(describeAnswerSending("Linear")).toBe(
      "It is being sent to Linear, so it can’t be taken back here.",
    );
    expect(
      describeAnswerFailure(
        { label: "Approve", identifier: "ENG-1", sourceName: "Linear" },
        "no access",
      ),
    ).toBe("Approve ENG-1 was not sent to Linear: no access. Try again.");

    const answer = { label: "Approve", identifier: "ENG-1", sourceName: "GitHub" };
    expect(describeUnsentSignalAnswer(answer, { reason: "interrupted", message: "" })).toBe(
      "The app closed before it was sent.",
    );
    expect(
      describeUnsentSignalAnswer(answer, { reason: "interrupted-while-sending", message: "" }),
    ).toBe("The app closed while it was being sent, so it may have been sent.");
    expect(
      describeUnsentSignalAnswer(answer, { reason: "send-failed", message: "no access" }),
    ).toBe("Approve ENG-1 was not sent to GitHub: no access. Try again.");
  });

  it("formats dismissal return lines across never-dismissed, single, filtered, multi-ask, and bare cases", () => {
    const thing = (
      asks: ReturnType<typeof buildInboxAsk>[],
      dismissedAt: string | null = DISMISSED,
    ) => buildInboxThing("1", { asks, ...(dismissedAt === null ? {} : { dismissedAt }) });
    const mention = (asker: string | null, createdAt: string) =>
      buildInboxAsk(`m-${asker ?? "system"}`, asker, { noun: "mention", createdAt });

    expect(describeDismissalReturn(thing([mention("Kwame", after)], null), NOW)).toBeUndefined();
    expect(describeDismissalReturn(thing([mention("Kwame", after)]), NOW)).toBe(
      "Dismissed 1 day ago, back for Kwame’s mention",
    );
    expect(
      describeDismissalReturn(
        thing([mention("Kwame", after), mention("Omar", "2026-11-10T00:00:00.000Z")]),
        NOW,
      ),
    ).toBe("Dismissed 1 day ago, back for Kwame’s mention");

    const multi = [
      mention(null, "2026-11-12T03:00:00.000Z"),
      mention("Kwame", "2026-11-12T01:00:00.000Z"),
      mention("Omar", "2026-11-12T02:00:00.000Z"),
    ];
    expect(describeDismissalReturn(thing(multi), NOW)).toBe(
      "Dismissed 1 day ago, back for Kwame’s mention, Omar’s mention and the mention",
    );
    expect(describeDismissalReturn(thing(multi.slice(0, 2)), NOW)).toBe(
      "Dismissed 1 day ago, back for Kwame’s mention and the mention",
    );
    expect(describeDismissalReturn(thing([]), NOW)).toBe("Dismissed 1 day ago");
  });

  it("formats pane task strip, done effects, selection counts, hand-off labels, and unreadable notices", () => {
    const task = { id: "t1", title: "Install with Bun", workingThreadCount: 0 };
    const review = { workflowId: "w1", name: "Review PR" };

    expect(describePaneTask({ task, liveWorkflows: [] })).toEqual({
      title: "Install with Bun",
      activity: "Nothing running",
      faceSeed: undefined,
    });
    expect(
      describePaneTask({ task: { ...task, workingThreadCount: 1 }, liveWorkflows: [review] }),
    ).toEqual({
      title: "Install with Bun",
      activity: "Review PR running · 1 thread working",
      faceSeed: "w1",
    });
    expect(describePaneTask({ liveWorkflows: [review] })).toBeUndefined();

    expect(describeDoneEffect("GitHub")).toBe("Ends this ask here. GitHub is not told.");
    expect(describeMarkedDone("GitHub")).toBe(
      "Marked done. GitHub was not told, and it can’t be undone here.",
    );
    expect(describeHiddenAsks(3)).toBe("3 more");
    expect(describeSelectedThings(1)).toBe("1 thing selected");
    expect(describeSelectedThings(4)).toBe("4 things selected");
    expect(describeDismissAll(3)).toBe("Dismiss all 3");

    const one = { kind: "one", name: "Triage", faceSeed: "w1" } as const;
    const several = { kind: "several", faceSeeds: ["w1", "w2"] } as const;
    expect(describeHandOff(one)).toBe("Hand to Triage");
    expect(describeHandOffLabel(one)).toBe("Triage");
    expect(describeHandOff(several)).toBe("Hand to…");
    expect(describeHandOffLabel(several)).toBe("Hand to…");
    expect(describeUnreadable("ask", "The runner is away.")).toBe(
      "This ask could not be read. The runner is away.",
    );
  });
});
