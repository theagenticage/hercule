/**
 * Tests how a composer's card takes images (picker, paste, drop, blocked,
 * read-only) and how step controls replace Send while answering a question.
 */
import { describe, expect, it, vi, type Mock } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ShelfItem } from "@hercule/client-core";
import { readFieldText } from "../../app/testing";
import { ComposerCard, type ComposerAttachments, type ComposerStep } from "./composer-frame";

const IMAGE = new File(["png"], "shot.png", { type: "image/png" });

const SHELF: readonly ShelfItem[] = [
  { key: "k-1", name: "shot.png", sizeBytes: 3, file: IMAGE, status: "uploading" },
];

const renderCard = (attachments?: ComposerAttachments, readOnly = false) =>
  render(
    <ComposerCard
      text=""
      onTextChange={() => {}}
      placeholder="Message"
      readOnly={readOnly}
      canSend={false}
      onSend={() => {}}
      error={null}
      attachments={attachments}
      fieldRef={null}
    />,
  );

const buildAttachments = (
  attachBlockedReason: string | null = null,
): ComposerAttachments & { readonly onFiles: Mock<(files: readonly File[]) => void> } => ({
  shelf: SHELF,
  model: { imageInput: { maxBytes: null }, modelName: "Opus 5.5" },
  onRemove: () => {},
  onRetry: () => {},
  attachBlockedReason,
  onFiles: vi.fn<(files: readonly File[]) => void>(),
});

const buildFileClipboard = (files: readonly File[]): object => ({
  files,
  types: ["Files", "text/plain"],
  getData: (type: string) => (type === "text/plain" ? (files[0]?.name ?? "") : ""),
});

const readPicker = (): HTMLInputElement => document.querySelector("input[type=file]")!;

describe("ComposerCard", () => {
  it("wires image picker when enabled, and disables Attach when absent, blocked, or read-only", async () => {
    const user = userEvent.setup();

    // Without attachments: Attach is disabled, no picker or shelf.
    const first = renderCard();
    const disabledAttach = screen.getByRole("button", { name: "Attach" });
    expect(disabledAttach.getAttribute("aria-disabled")).toBe("true");
    await user.click(disabledAttach);
    expect(readPicker()).toBeNull();
    expect(screen.queryByRole("list", { name: "Attached images" })).toBeNull();
    first.unmount();

    // Enabled: opens picker with image types and hands picked files on.
    const attachments = buildAttachments();
    const second = renderCard(attachments);
    expect(screen.getByRole("list", { name: "Attached images" })).toBeTruthy();
    const attach = screen.getByRole("button", { name: "Attach" });
    expect(attach.hasAttribute("aria-disabled")).toBe(false);
    const picker = readPicker();
    expect(picker.accept).toBe("image/png,image/jpeg,image/gif,image/webp");
    expect(picker.multiple).toBe(true);
    const opened = vi.spyOn(picker, "click");
    await user.click(attach);
    expect(opened).toHaveBeenCalledOnce();
    await user.upload(picker, IMAGE);
    expect(attachments.onFiles).toHaveBeenCalledWith([IMAGE]);
    second.unmount();

    // Blocked reason: Attach disabled with title, click does not open picker, paste still reaches onFiles.
    const blocked = buildAttachments("`glm-5.3` does not accept images.");
    const third = renderCard(blocked);
    const blockedAttach = screen.getByRole("button", { name: "Attach" });
    expect(blockedAttach.getAttribute("aria-disabled")).toBe("true");
    expect(blockedAttach.title).toBe("`glm-5.3` does not accept images.");
    const blockedOpen = vi.spyOn(readPicker(), "click");
    await user.click(blockedAttach);
    expect(blockedOpen).not.toHaveBeenCalled();
    fireEvent.paste(screen.getByRole("textbox"), { clipboardData: buildFileClipboard([IMAGE]) });
    expect(blocked.onFiles).toHaveBeenCalledWith([IMAGE]);
    third.unmount();

    // Read-only: Attach disabled and paste ignored.
    const ro = buildAttachments();
    renderCard(ro, true);
    expect(screen.getByRole("button", { name: "Attach" }).getAttribute("aria-disabled")).toBe(
      "true",
    );
    fireEvent.paste(screen.getByRole("textbox"), { clipboardData: buildFileClipboard([IMAGE]) });
    expect(ro.onFiles).not.toHaveBeenCalled();
  });

  it("attaches pasted and dropped image files without inserting text, and ignores dragged text", () => {
    const attachments = buildAttachments();
    const { container } = renderCard(attachments);
    const field = screen.getByRole("textbox", { name: "Message" });

    // Paste files.
    const pasted = fireEvent.paste(field, { clipboardData: buildFileClipboard([IMAGE]) });
    expect(pasted).toBe(false);
    expect(attachments.onFiles).toHaveBeenCalledWith([IMAGE]);
    expect(readFieldText(field)).toBe("");
    attachments.onFiles.mockClear();

    // Drag and drop files across nested elements.
    const card = container.firstElementChild as HTMLElement;
    const dataTransfer = { types: ["Files"], files: [IMAGE], dropEffect: "none" };
    fireEvent.dragEnter(card, { dataTransfer });
    fireEvent.dragEnter(field, { dataTransfer });
    fireEvent.dragLeave(card, { dataTransfer });
    expect(screen.getByText("Drop images to attach")).toBeTruthy();

    const drop = new MouseEvent("drop", {
      bubbles: true,
      cancelable: true,
      clientX: 0,
      clientY: 0,
    });
    Object.defineProperty(drop, "dataTransfer", {
      value: { ...dataTransfer, getData: () => "shot.png" },
    });
    fireEvent(field, drop);
    expect(screen.queryByText("Drop images to attach")).toBeNull();
    expect(attachments.onFiles).toHaveBeenCalledWith([IMAGE]);
    expect(readFieldText(field)).toBe("");

    // Dragged plain text does not show overlay.
    fireEvent.dragEnter(card, { dataTransfer: { types: ["text/plain"], files: [] } });
    expect(screen.queryByText("Drop images to attach")).toBeNull();
  });

  it("replaces Send with step controls, keeps Stop beside them, and marks unready controls without removing from tab order", async () => {
    const user = userEvent.setup();
    const buildStep = (over: Partial<ComposerStep> = {}): ComposerStep => ({
      label: "Next",
      showsPrevious: true,
      canGoBack: true,
      ready: true,
      onPrevious: vi.fn<() => void>(),
      onStep: vi.fn<() => void>(),
      ...over,
    });

    const step = buildStep();
    const view = render(
      <ComposerCard
        text=""
        onTextChange={() => {}}
        placeholder="Message"
        readOnly={false}
        canSend
        onSend={() => {}}
        stop={{ stopping: false, onStop: () => {} }}
        error={null}
        step={step}
        fieldRef={null}
      />,
    );
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    const buttons = screen
      .getAllByRole("button")
      .map((b) => b.getAttribute("title") ?? b.textContent);
    expect(buttons.slice(-3)).toEqual(["Previous", "Next", "Stop"]);

    await user.click(screen.getByRole("button", { name: "Previous" }));
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(step.onPrevious).toHaveBeenCalledOnce();
    expect(step.onStep).toHaveBeenCalledOnce();

    view.rerender(
      <ComposerCard
        text=""
        onTextChange={() => {}}
        placeholder="Message"
        readOnly={false}
        canSend
        onSend={() => {}}
        error={null}
        step={buildStep({ ready: false, canGoBack: false })}
        fieldRef={null}
      />,
    );
    for (const name of ["Previous", "Next"]) {
      const button = screen.getByRole("button", { name });
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(button.hasAttribute("data-unready")).toBe(true);
      expect((button as HTMLButtonElement).disabled).toBe(false);
    }
  });
});
