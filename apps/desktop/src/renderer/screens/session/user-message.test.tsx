import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { stubCopyCommand, stubResizeObserver, THREAD_FIXTURES } from "../../app/testing";
import { renderThreadPart } from "../thread/testing";
import { UserMessage } from "./messages";

const THREAD = THREAD_FIXTURES.finished;
const SKILLS_PATH = `/api/v1/sessions/${THREAD.session.id}/skills`;
const REVIEW = { source: "library", name: "review", description: "Review a diff" };

const renderPlain = (text: string) =>
  render(
    <UserMessage
      text={text}
      attachments={[]}
      at="2026-09-29T09:14:00.000Z"
      timezone="UTC"
      today={Date.UTC(2026, 8, 29)}
    />,
  );

const renderMessage = (text: string, skills: readonly string[], items: readonly object[]) =>
  renderThreadPart(
    () => (
      <UserMessage
        text={text}
        attachments={[]}
        at="2026-09-29T09:14:00.000Z"
        timezone="UTC"
        today={Date.UTC(2026, 8, 29)}
        skills={skills}
        sessionId={THREAD.session.id}
      />
    ),
    {
      thread: THREAD,
      handlers: { [`GET ${SKILLS_PATH}`]: () => ({ body: { items, skipped: [] } }) },
    },
  );

const queryCard = (): HTMLElement | null => screen.queryByRole("tooltip", { hidden: true });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("UserMessage", () => {
  it("escapes user HTML and wires the copy button for raw text, skill names, feedback timer, failure, and empty messages", async () => {
    vi.useFakeTimers();
    const clipboard = stubCopyCommand(true);

    // Escapes HTML and copies raw Markdown.
    const first = renderPlain("make it <b>bold</b>\n\n`code`");
    expect(first.container.querySelector("b")).toBeNull();
    expect(screen.getByText(/make it <b>bold<\/b>/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
    expect(clipboard.get("text/plain")).toBe("make it <b>bold</b>\n\n`code`");
    expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.getByRole("button", { name: "Copy message" })).toBeTruthy();
    first.unmount();

    // Reports failure when clipboard refuses.
    stubCopyCommand(false);
    const second = renderPlain("hello");
    fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
    expect(screen.getByRole("button", { name: "Copy failed" })).toBeTruthy();
    second.unmount();

    // Omitted for empty text.
    const third = renderPlain("");
    expect(screen.queryByRole("button", { name: "Copy message" })).toBeNull();
    third.unmount();

    // Copies `$name` for skill chips so pasting back into composer restores chips.
    vi.useRealTimers();
    const skillClipboard = stubCopyCommand(true);
    await renderMessage("please $review the diff", ["review"], [REVIEW]);
    fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
    expect(skillClipboard.get("text/plain")).toBe("please $review the diff");
  });

  it("collapses tall messages with toggle and auto-expands only on keyboard focus-visible", () => {
    // Short message (<= 10 lines): no collapse button.
    let resize = stubResizeObserver();
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(217);
    const short = renderPlain("a message");
    act(() => resize());
    expect(screen.queryByRole("button", { name: "Show full message" })).toBeNull();
    short.unmount();

    // Tall message: collapsed to 162px, toggles open and closed.
    resize = stubResizeObserver();
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(400);
    const tall = renderPlain("a message");
    act(() => resize());
    const textEl = tall.container.querySelector<HTMLElement>("[data-collapsed]")!;
    const toggle = screen.getByRole("button", { name: "Show full message" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(textEl.style.maxHeight).toBe("162px");

    fireEvent.click(toggle);
    expect(toggle.textContent).toBe("Show less");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(textEl.style.maxHeight).toBe("");

    fireEvent.click(toggle);
    expect(toggle.textContent).toBe("Show full message");
    expect(textEl.style.maxHeight).toBe("162px");
    tall.unmount();

    // Focus-visible inside cut code block auto-expands; non-focus-visible click stays collapsed.
    Element.prototype.scrollIntoView = vi.fn();
    // oxlint-disable-next-line typescript/unbound-method -- called with `this` below
    const matches = Element.prototype.matches;
    for (const focusIsVisible of [true, false]) {
      resize = stubResizeObserver();
      vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(400);
      vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector) {
        return selector === ":focus-visible"
          ? focusIsVisible && this === document.activeElement
          : matches.call(this, selector);
      });
      const view = renderPlain("Run this:\n\n```sh\nls\n```");
      act(() => resize());
      const body = view.container.querySelector<HTMLElement>("[data-collapsed]")!;
      body.scrollTop = 212;
      const btn = screen.getByRole("button", { name: "Show full message" });
      const wrap = screen.getByRole("button", { name: "Wrap lines" });
      wrap.focus();

      expect(btn.getAttribute("aria-expanded")).toBe(String(focusIsVisible));
      expect(body.hasAttribute("data-collapsed")).toBe(!focusIsVisible);
      if (focusIsVisible) {
        expect(body.scrollTop).toBe(0);
        expect(document.activeElement).toBe(wrap);
      }
      view.unmount();
    }
  });

  it("renders skill chips only for translated names, with hover cards only when the session still has the skill", async () => {
    // Translated skill gets chip + hover card; untranslated skill stays text.
    await renderMessage(
      "$review then $debug",
      ["review"],
      [REVIEW, { source: "library", name: "debug", description: "Debug" }],
    );
    const chips = [...document.querySelectorAll("[data-skill]")];
    expect(chips.map((c) => c.textContent)).toEqual(["$review"]);
    expect(chips[0]!.getAttribute("data-placement")).toBe("message");
    fireEvent.pointerEnter(chips[0]!);
    await waitFor(() => {
      expect(queryCard()?.textContent).toContain("Review a diff");
    });
    cleanup();

    // Typo (empty translated list) renders no chip.
    await renderMessage("please $reveiw the diff", [], [REVIEW]);
    expect(document.querySelector("[data-skill]")).toBeNull();
    expect(screen.getByText("please $reveiw the diff")).toBeTruthy();
    cleanup();

    // Skill missing from session still renders chip, with no hover card.
    await renderMessage("run $gone now", ["gone"], [REVIEW]);
    const goneChip = document.querySelector("[data-skill='gone']")!;
    expect(goneChip.textContent).toBe("$gone");
    fireEvent.pointerEnter(goneChip);
    expect(queryCard()).toBeNull();
    cleanup();

    // Failed skills read still renders chip, with no hover card.
    await renderThreadPart(
      () => (
        <UserMessage
          text="run $review"
          attachments={[]}
          at="2026-09-29T09:14:00.000Z"
          timezone="UTC"
          today={Date.UTC(2026, 8, 29)}
          skills={["review"]}
          sessionId={THREAD.session.id}
        />
      ),
      { thread: THREAD },
    );
    const fallbackChip = document.querySelector("[data-skill='review']")!;
    fireEvent.pointerEnter(fallbackChip);
    expect(queryCard()).toBeNull();
  });

  it("names the artifact a message was sent from", () => {
    render(
      <UserMessage
        text="Show March"
        attachments={[]}
        at="2026-09-29T09:14:00.000Z"
        timezone="UTC"
        today={Date.UTC(2026, 8, 29)}
        artifact={{
          artifactId: "019b0a4e-7c3d-7a11-8f00-3c2b1a0000a1",
          revision: 2,
          title: "Commits per week",
        }}
      />,
    );
    expect(screen.getByText("From Commits per week")).toBeTruthy();
  });
});
