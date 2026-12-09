import { describe, expect, it } from "vitest";
import { buildSignalLine } from "./cards.testing";
import {
  NO_PANE_ASK_CHOICE,
  decidePaneAsk,
  decideReturnPress,
  reducePaneAskChoice,
  type PaneAskChoice,
  type PaneAskMove,
} from "./inbox-ask-choice";

const line = (id: string, createdAt: string, overrides = {}) =>
  buildSignalLine(id, id, { createdAt, ...overrides });

const sections = [
  line("new", "2026-11-07T12:00:00.000Z", { kind: "acme/mention" }),
  line("mid", "2026-11-07T11:00:00.000Z", { kind: "acme/review-requested" }),
  line("old", "2026-11-07T10:00:00.000Z", { kind: "acme/review-requested" }),
];
const target = { thingId: "t1", sections, savedQueryKinds: [] as readonly string[] };

const play = (...moves: PaneAskMove[]): PaneAskChoice =>
  moves.reduce(reducePaneAskChoice, NO_PANE_ASK_CHOICE);

describe("inbox-ask-choice", () => {
  it("picks the current ask from explicit choice, saved-query kinds, or newest fallback", () => {
    for (const [label, kinds, chosen, expected] of [
      ["the chosen ask while it is a section", ["acme/review-requested"], "old", "old"],
      [
        "the newest of the saved query's kinds with no choice",
        ["acme/review-requested"],
        undefined,
        "mid",
      ],
      ["the saved query's kind over a stale choice", ["acme/review-requested"], "gone", "mid"],
      ["the newest when the saved query names no kind here", ["acme/other"], undefined, "new"],
      ["the newest when the saved query names none", [], "gone", "new"],
    ] as const) {
      const choice =
        chosen === undefined
          ? NO_PANE_ASK_CHOICE
          : {
              ...NO_PANE_ASK_CHOICE,
              chosen: new Map([["t1", { signalId: chosen, isFolded: false }]]),
            };
      expect(decidePaneAsk(choice, "t1", sections, kinds).currentId, label).toBe(expected);
    }

    expect(decidePaneAsk(NO_PANE_ASK_CHOICE, "t1", [], [])).toEqual({
      currentId: undefined,
      isOpen: false,
      reply: null,
    });
  });

  it("handles toggling, folding, unfolding, stepping per thing, and reply-box lifecycle", () => {
    const folded = play({ kind: "toggle", signalId: "new", ...target });
    expect(decidePaneAsk(folded, "t1", sections, [])).toMatchObject({
      currentId: "new",
      isOpen: false,
    });
    expect(
      decidePaneAsk(
        reducePaneAskChoice(folded, { kind: "toggle", signalId: "new", ...target }),
        "t1",
        sections,
        [],
      ).isOpen,
    ).toBe(true);

    expect(
      decidePaneAsk(play({ kind: "toggle", signalId: "old", ...target }), "t1", sections, []),
    ).toMatchObject({ currentId: "old", isOpen: true });

    expect(decidePaneAsk(folded, "t1", sections.slice(1), [])).toMatchObject({
      currentId: "mid",
      isOpen: true,
    });

    expect(
      decidePaneAsk(
        play({ kind: "toggle", signalId: "new", ...target }, { kind: "unfold", ...target }),
        "t1",
        sections,
        [],
      ).isOpen,
    ).toBe(true);

    const down = play({ kind: "step", by: 1, ...target }, { kind: "step", by: 1, ...target });
    expect(decidePaneAsk(down, "t1", sections, []).currentId).toBe("old");
    expect(
      decidePaneAsk(
        reducePaneAskChoice(down, { kind: "step", by: 1, ...target }),
        "t1",
        sections,
        [],
      ).currentId,
    ).toBe("old");
    expect(
      decidePaneAsk(
        play({ kind: "toggle", signalId: "new", ...target }, { kind: "step", by: -1, ...target }),
        "t1",
        sections,
        [],
      ),
    ).toMatchObject({ currentId: "new", isOpen: true });

    const multiThing = play(
      { kind: "step", by: 1, ...target },
      { kind: "step", by: 1, ...target, thingId: "t2" },
    );
    expect(decidePaneAsk(multiThing, "t1", sections, []).currentId).toBe("mid");
    expect(decidePaneAsk(multiThing, "t2", sections, []).currentId).toBe("mid");
    expect(
      reducePaneAskChoice(NO_PANE_ASK_CHOICE, { kind: "step", by: 1, ...target, sections: [] }),
    ).toBe(NO_PANE_ASK_CHOICE);

    const openReply = play({ kind: "open-reply", actionId: "reply", ...target });
    expect(decidePaneAsk(openReply, "t1", sections, []).reply).toEqual({
      signalId: "new",
      actionId: "reply",
    });
    const closedReply = reducePaneAskChoice(openReply, { kind: "close-reply" });
    expect(decidePaneAsk(closedReply, "t1", sections, []).reply).toBeNull();
    expect(reducePaneAskChoice(closedReply, { kind: "close-reply" })).toBe(closedReply);

    const reopened = play(
      { kind: "toggle", signalId: "old", ...target },
      { kind: "toggle", signalId: "old", ...target },
      { kind: "reopen-reply", thingId: "t1", signalId: "old", actionId: "reply" },
    );
    expect(decidePaneAsk(reopened, "t1", sections, [])).toEqual({
      currentId: "old",
      isOpen: true,
      reply: { signalId: "old", actionId: "reply" },
    });

    const switched = reducePaneAskChoice(openReply, { kind: "toggle", signalId: "mid", ...target });
    expect(decidePaneAsk(switched, "t1", sections, []).reply).toBeNull();
  });

  it("decides Return key behavior across ask visibility, fold, readiness, and suggested action", () => {
    const ready = { isShowing: true, canAnswer: true };
    const open = { currentId: "a", isOpen: true };

    const cases = [
      [
        "nothing with no ask",
        { currentId: undefined, isOpen: false },
        { ...ready, suggested: undefined },
        "nothing",
      ],
      [
        "nothing while the pane does not show the thing",
        open,
        { ...ready, isShowing: false, suggested: { style: "plain" } },
        "nothing",
      ],
      [
        "unfold on a folded ask",
        { currentId: "a", isOpen: false },
        { ...ready, canAnswer: false, suggested: undefined },
        "unfold",
      ],
      [
        "nothing while the ask is not read or has an answer on its way",
        open,
        { ...ready, canAnswer: false, suggested: { style: "plain" } },
        "nothing",
      ],
      [
        "focus the answers when none is suggested",
        open,
        { ...ready, suggested: undefined },
        "focus-answers",
      ],
      [
        "open the reply box for a suggested reply",
        open,
        { ...ready, suggested: { style: "reply" } },
        "open-reply",
      ],
      [
        "answer for any other suggested answer",
        open,
        { ...ready, suggested: { style: "plain" } },
        "answer",
      ],
    ] as const;
    for (const [label, ask, input, expected] of cases) {
      expect(decideReturnPress(ask, input), label).toBe(expected);
    }
  });
});
