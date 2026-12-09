import { useState, type JSX } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { SignalAnswer } from "@hercule/client-core";
import { DONE_ACTION_ID } from "@hercule/contract";
import {
  InboxAnswers,
  InboxUnsentAnswers,
  type InboxAnswersProps,
  type OpenReply,
  type UnsentAnswer,
} from "./inbox-answers";

const ANSWERS: ReadonlyArray<SignalAnswer> = [
  {
    action: {
      id: "approve",
      label: "Approve",
      operation: null,
      primary: true,
      describeLine: [
        { kind: "text", text: "Approves " },
        { kind: "marked", text: "PR 41" },
        { kind: "text", text: " on GitHub" },
      ],
    },
    style: "plain",
    suggested: true,
    workflowId: null,
  },
  {
    action: {
      id: "reply",
      label: "Reply…",
      operation: null,
      field: { name: "body", placeholder: "Reply to Mei…" },
      describeLine: [{ kind: "text", text: "Posts your reply" }],
    },
    style: "reply",
    suggested: false,
    workflowId: null,
  },
  {
    action: { id: "hand-to-review", label: "Hand to Review PR", operation: null },
    style: "plain",
    suggested: false,
    workflowId: "01a0ec64-6e80-7000-8000-0000000000f8",
  },
  {
    action: { id: DONE_ACTION_ID, label: "Done", operation: null },
    style: "done",
    suggested: false,
    workflowId: null,
  },
];

const renderAnswers = (overrides: Partial<InboxAnswersProps> = {}) => {
  const calls = {
    onAnswer: vi.fn(),
    onDone: vi.fn(),
    onOpenReply: vi.fn(),
    onCloseReply: vi.fn(),
    onDraftChange: vi.fn(),
  };
  const view = render(
    <InboxAnswers
      answers={ANSWERS}
      isCurrent
      sourceName="GitHub"
      chosen={undefined}
      reply={null}
      platform="mac"
      {...calls}
      {...overrides}
    />,
  );
  return { ...calls, unmount: view.unmount };
};

describe("InboxAnswers", () => {
  it("marks suggested shortcut only on current ask, excludes hand-off, wires callbacks, and updates describe line on focus", async () => {
    const user = userEvent.setup();
    const calls = renderAnswers();

    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Approve↩",
      "Reply…",
      "Done",
    ]);
    expect(screen.getByRole("button", { name: /Approve/ }).getAttribute("aria-keyshortcuts")).toBe(
      "Enter",
    );

    const line = (): string => document.querySelector(".sig-desc")?.textContent ?? "";
    expect(line()).toBe("Approves PR 41 on GitHub");
    await user.tab();
    await user.tab();
    expect(line()).toBe("Posts your reply");
    await user.tab();
    expect(line()).toBe("Ends this ask here. GitHub is not told.");

    await user.click(screen.getByRole("button", { name: /Approve/ }));
    await user.click(screen.getByRole("button", { name: "Reply…" }));
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(calls.onAnswer).toHaveBeenCalledWith("approve");
    expect(calls.onOpenReply).toHaveBeenCalledWith("reply");
    expect(calls.onDone).toHaveBeenCalledOnce();
    calls.unmount();

    renderAnswers({ isCurrent: false });
    expect(
      screen.getByRole("button", { name: "Approve" }).getAttribute("aria-keyshortcuts"),
    ).toBeNull();
  });

  it("marks a chosen answer aria-pressed and blocks other answers while held or unsent", async () => {
    const user = userEvent.setup();
    const held = renderAnswers({ chosen: { actionId: "approve", state: "held" } });
    expect(screen.getByRole("button", { name: "Approve" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(held.onDone).not.toHaveBeenCalled();
    held.unmount();

    const unsent = renderAnswers({ chosen: { actionId: "approve", state: "unsent" } });
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(unsent.onDone).not.toHaveBeenCalled();
  });

  it("focuses reply box, ignores empty submit, preserves draft across Esc, and sends on Cmd+Enter", async () => {
    function Harness({
      onAnswer,
    }: {
      readonly onAnswer: (id: string, text?: string) => void;
    }): JSX.Element {
      const [reply, setReply] = useState<OpenReply | null>(null);
      const [draft, setDraft] = useState("");
      return (
        <InboxAnswers
          answers={ANSWERS}
          isCurrent
          sourceName="GitHub"
          chosen={undefined}
          reply={reply === null ? null : { ...reply, draft }}
          platform="mac"
          onAnswer={onAnswer}
          onDone={vi.fn()}
          onOpenReply={(actionId) => setReply({ actionId, draft })}
          onCloseReply={() => setReply(null)}
          onDraftChange={setDraft}
        />
      );
    }

    const user = userEvent.setup();
    const onAnswer = vi.fn();
    render(<Harness onAnswer={onAnswer} />);

    await user.click(screen.getByRole("button", { name: "Reply…" }));
    const box = screen.getByRole("textbox", { name: "Reply" });
    expect(box).toBe(document.activeElement);

    await user.click(screen.getByRole("button", { name: "Reply" }));
    expect(onAnswer).not.toHaveBeenCalled();

    await user.type(box, "Looks good{Escape}");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Reply…" }));

    await user.click(screen.getByRole("button", { name: "Reply…" }));
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("Looks good");
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    expect(onAnswer).toHaveBeenCalledWith("reply", "Looks good");
  });

  it("renders unsent alerts, wires Send again/Discard, and hides Send again when closed", async () => {
    const unsent = (overrides: Partial<UnsentAnswer> = {}): UnsentAnswer => ({
      id: "one",
      sentence: "GitHub did not answer.",
      isInterrupted: false,
      words: undefined,
      canSendAgain: true,
      onSendAgain: vi.fn(),
      onDiscard: vi.fn(),
      ...overrides,
    });
    const first = unsent({ id: "a" });
    const closed = unsent({ id: "b", canSendAgain: false, words: "Looks good to me" });
    render(<InboxUnsentAnswers answers={[first, closed]} />);

    expect(screen.getAllByRole("alert")).toHaveLength(2);
    expect(screen.getByText("Looks good to me")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Send again" })).toHaveLength(1);

    await userEvent.click(screen.getByRole("button", { name: "Send again" }));
    await userEvent.click(screen.getAllByRole("button", { name: "Discard" })[0]!);
    expect(first.onSendAgain).toHaveBeenCalledOnce();
    expect(first.onDiscard).toHaveBeenCalledOnce();
  });
});
