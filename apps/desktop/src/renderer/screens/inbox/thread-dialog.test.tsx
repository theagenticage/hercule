import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DesktopPlatform } from "../../../ipc/platform/desktop-platform";
import { HERCULE_LOOK } from "../../faces";
import { ThingChips, type ThingChip } from "./thread-dialog-chips";
import { ThreadDialog, type StartedPhase, type WritingPhase } from "./thread-dialog";

const THINGS: readonly ThingChip[] = [
  {
    id: "a",
    pluginId: "linear",
    identifier: "SHOP-142",
    title: "Show the delivery cost before the payment step",
  },
  {
    id: "b",
    pluginId: "github",
    identifier: "#6244",
    title: "Show the delivery cost on the payment step",
  },
];

const STARTERS = [
  { starter: "investigate", label: "Investigate" },
  { starter: "fix", label: "Fix" },
  { starter: "own", label: "Your own words" },
] as const;

const buildWriting = (overrides: Partial<WritingPhase> = {}): WritingPhase => ({
  kind: "writing",
  title: "Show the delivery cost",
  starters: STARTERS,
  chosenStarter: "investigate",
  composer: <textarea aria-label="Message" />,
  reason: [{ text: "webshop", strong: true }, { text: " because #6244 is in storefront-web." }],
  onTitleChange: vi.fn(),
  onPickStarter: vi.fn(),
  onStart: vi.fn(),
  ...overrides,
});

const buildStarted = (overrides: Partial<StartedPhase> = {}): StartedPhase => ({
  kind: "started",
  title: "Show the delivery cost",
  summary: "Thread started · webshop · Opus 5.5 · High",
  transcript: <p>Look into these 4</p>,
  note: "All 4 are on this Task now",
  onOpenThread: vi.fn(),
  ...overrides,
});

const renderDialog = (
  phase: WritingPhase | StartedPhase,
  {
    onClose = vi.fn(),
    platform = "linux",
  }: { onClose?: () => void; platform?: DesktopPlatform } = {},
) => {
  const view = render(
    <ThreadDialog phase={phase} look={HERCULE_LOOK} platform={platform} onClose={onClose} />,
  );
  return { ...view, onClose };
};

describe("ThreadDialog", () => {
  it("handles writing phase: title edits, starter radio focus/selection, platform submit shortcut, and single-fire close", async () => {
    const onTitleChange = vi.fn();
    const onPickStarter = vi.fn();
    const onStart = vi.fn();
    const linux = renderDialog(buildWriting({ onTitleChange, onPickStarter, onStart }));

    await userEvent.type(screen.getByLabelText("The Task’s name"), "!");
    expect(onTitleChange).toHaveBeenCalledWith("Show the delivery cost!");

    // Arrow moves focus between starters without picking; click picks.
    const group = screen.getByRole("radiogroup", { name: "Start from" });
    within(group).getByRole("radio", { name: "Investigate" }).focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(within(group).getByRole("radio", { name: "Fix" }));
    expect(onPickStarter).not.toHaveBeenCalled();
    await userEvent.click(within(group).getByRole("radio", { name: "Fix" }));
    expect(onPickStarter).toHaveBeenCalledExactlyOnceWith("fix");

    // Ctrl+Enter submits on linux, Meta+Enter ignored, prevented keydown ignored.
    const field = screen.getByLabelText("Message");
    field.focus();
    await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
    expect(onStart).not.toHaveBeenCalled();
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    expect(onStart).toHaveBeenCalledTimes(1);

    field.addEventListener("keydown", (event) => event.preventDefault());
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    expect(onStart).toHaveBeenCalledTimes(1);

    // Cancel event prevents default and reports close once.
    const dialog = screen.getByRole("dialog", { name: "Start a thread" });
    const cancel = new Event("cancel", { cancelable: true });
    fireEvent(dialog, cancel);
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    expect(cancel.defaultPrevented).toBe(true);
    expect(linux.onClose).toHaveBeenCalledOnce();
    linux.unmount();

    // Mac uses Cmd+Enter, not Ctrl+Enter.
    onStart.mockClear();
    renderDialog(buildWriting({ onStart }), { platform: "mac" });
    screen.getByLabelText("Message").focus();
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    expect(onStart).not.toHaveBeenCalled();
    await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
    expect(onStart).toHaveBeenCalledOnce();
  });

  it("focuses Open the thread on transition to started, and routes Enter appropriately", async () => {
    const onOpenThread = vi.fn();
    const onClose = vi.fn();
    const { rerender } = renderDialog(buildWriting(), { onClose });

    rerender(
      <ThreadDialog
        phase={buildStarted({ onOpenThread })}
        look={HERCULE_LOOK}
        platform="linux"
        onClose={onClose}
      />,
    );
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open the thread" }));

    await userEvent.keyboard("{Enter}");
    expect(onOpenThread).toHaveBeenCalledOnce();

    onOpenThread.mockClear();
    screen.getByRole("button", { name: "Back to the Inbox" }).focus();
    await userEvent.keyboard("{Enter}");
    expect(onOpenThread).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("measures layout only once on writing -> started transition, not on typing rerenders", () => {
    const measure = vi.spyOn(Element.prototype, "getBoundingClientRect");
    const composer = <div className="composer-card" />;
    const view = render(
      <ThreadDialog
        phase={buildWriting({ composer })}
        look={HERCULE_LOOK}
        platform="linux"
        onClose={vi.fn()}
      />,
    );
    for (const title of ["a", "ab", "abc"]) {
      view.rerender(
        <ThreadDialog
          phase={buildWriting({ composer, title })}
          look={HERCULE_LOOK}
          platform="linux"
          onClose={vi.fn()}
        />,
      );
    }
    expect(measure).not.toHaveBeenCalled();

    view.rerender(
      <ThreadDialog
        phase={buildStarted()}
        look={HERCULE_LOOK}
        platform="linux"
        onClose={vi.fn()}
      />,
    );
    expect(measure).toHaveBeenCalledTimes(2);
    measure.mockRestore();
  });

  it("removes a chip on click and hides the remove button on the last chip", async () => {
    const onRemove = vi.fn();
    const { rerender } = render(<ThingChips things={THINGS} plugins={[]} onRemove={onRemove} />);
    await userEvent.click(screen.getByRole("button", { name: "Leave #6244 out" }));
    expect(onRemove).toHaveBeenCalledExactlyOnceWith("b");

    rerender(<ThingChips things={[THINGS[0]!]} plugins={[]} onRemove={onRemove} />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
