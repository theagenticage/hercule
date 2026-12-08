/**
 * Tests the message field's skill support: `$` / `/` popups, filtering, loading
 * and error states, keyboard/ARIA combobox contract, picking, chip creation and
 * dissolution, hover card, historyKey resets, and `skills={undefined}`.
 */
import { useEffect, useState, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Editor } from "@tiptap/core";
import type { SessionSkill } from "@hercule/contract";
import { readFieldText } from "../../app/testing";
import { MessageField, type ComposerSkills } from "./message-field";

type FieldProps = ComponentProps<typeof MessageField>;

const SKILLS = [
  { source: "library", name: "implement", description: "Implement a locked SPEC" },
  { source: "library", name: "review", description: "Review a diff" },
  {
    source: "repository",
    name: "webshop:release",
    description: "Walk the release checklist",
    path: "webshop/.claude/skills/release",
  },
] as unknown as ReadonlyArray<SessionSkill>;

function Controlled({
  fieldProps,
  setterRef,
}: {
  readonly fieldProps: FieldProps;
  readonly setterRef: { current: ((text: string) => void) | null };
}) {
  const [text, setText] = useState(fieldProps.text);
  useEffect(() => {
    setterRef.current = setText;
  }, [setterRef]);
  return (
    <MessageField
      {...fieldProps}
      text={text}
      onTextChange={(next) => {
        fieldProps.onTextChange(next);
        setText(next);
      }}
    />
  );
}

const renderField = (over: Partial<FieldProps> = {}) => {
  const skills =
    "skills" in over
      ? over.skills
      : { skills: SKILLS, failure: undefined, refreshIfStale: vi.fn<() => void>() };
  const onTextChange = vi.fn<(text: string) => void>();
  const onSend = vi.fn<() => void>();
  const setterRef: { current: ((text: string) => void) | null } = { current: null };
  const props: FieldProps = {
    text: "",
    onTextChange,
    placeholder: "Message the thread",
    readOnly: false,
    onSend,
    ref: null,
    ...over,
    skills,
  };
  const view = render(<Controlled fieldProps={props} setterRef={setterRef} />);
  return {
    onTextChange,
    onSend,
    skills,
    setTextFromOutside: (text: string): void => {
      act(() => setterRef.current!(text));
    },
    changeSkills: (changed: ComposerSkills | undefined): void => {
      view.rerender(
        <Controlled fieldProps={{ ...props, skills: changed }} setterRef={setterRef} />,
      );
    },
    unmount: view.unmount,
  };
};

const readField = (): HTMLElement => screen.getByRole("textbox", { name: "Message" });
const readEditor = (): HTMLElement =>
  document.querySelector<HTMLElement>("[contenteditable='true']")!;
const readOpenField = (): HTMLElement => screen.getByRole("combobox", { name: "Message" });
const readRows = (): HTMLElement[] => within(screen.getByRole("listbox")).getAllByRole("option");
const readActiveRow = (): string =>
  readRows().find((row) => row.getAttribute("aria-selected") === "true")?.textContent ?? "";
const lastText = (onTextChange: ReturnType<typeof vi.fn>): string =>
  onTextChange.mock.lastCall?.[0] as string;

describe("MessageField skills", () => {
  it("opens and filters $ skills and / commands lists, calls refreshIfStale, and ignores non-triggers and code", async () => {
    const user = userEvent.setup();
    const { skills } = renderField();

    await user.type(readField(), "$");
    expect(screen.getByRole("listbox", { name: "Skills" })).toBeTruthy();
    expect(readRows()).toHaveLength(3);
    expect(skills?.refreshIfStale).toHaveBeenCalledTimes(1);

    await user.type(readOpenField(), "rev");
    expect(readRows()).toHaveLength(1);
    expect(readRows()[0]!.textContent).toContain("review");

    await user.clear(readOpenField());
    await user.type(readField(), "/");
    expect(screen.getByRole("listbox", { name: "Commands" })).toBeTruthy();
    expect(readRows()[0]!.textContent).toContain("/skill:implement");

    await user.type(readOpenField(), "skill:rev");
    expect(readRows()).toHaveLength(1);
    expect(readRows()[0]!.textContent).toContain("/skill:review");

    for (const ignored of ["/tmp/x", "$20", "word$", "`$", "```{Shift>}{Enter}{/Shift}$"]) {
      await user.clear(readEditor());
      await user.type(readField(), ignored);
      expect(screen.queryByRole("listbox")).toBeNull();
    }
  });

  it("shows reading and failure notices when skills are unknown, and keeps known skills if a later read fails", async () => {
    const user = userEvent.setup();
    const loading = renderField({
      skills: { skills: undefined, failure: undefined, refreshIfStale: vi.fn() },
    });
    await user.type(readField(), "$");
    expect(screen.getByText("Reading skills…")).toBeTruthy();
    expect(screen.queryByText("This thread has no skills")).toBeNull();
    loading.changeSkills({ skills: SKILLS, failure: undefined, refreshIfStale: vi.fn() });
    expect(screen.queryByText("Reading skills…")).toBeNull();
    expect(readRows()).toHaveLength(3);
    loading.unmount();

    const failed = renderField({
      skills: { skills: undefined, failure: "Runner offline.", refreshIfStale: vi.fn() },
    });
    await user.type(readField(), "/");
    expect(screen.getByText("Couldn't read this thread's skills")).toBeTruthy();
    expect(screen.getByText("Runner offline.")).toBeTruthy();
    failed.unmount();

    renderField({
      skills: { skills: SKILLS, failure: "Runner offline.", refreshIfStale: vi.fn() },
    });
    await user.type(readField(), "$");
    expect(readRows()).toHaveLength(3);
    expect(screen.queryByText("Couldn't read this thread's skills")).toBeNull();
  });

  it("exposes combobox ARIA attributes, wraps arrow navigation, closes on Escape/caret-move, and sends on Enter with no match", async () => {
    const user = userEvent.setup();
    const { onSend } = renderField();

    await user.type(readField(), "$");
    const field = readOpenField();
    const listbox = screen.getByRole("listbox");
    expect(field.getAttribute("aria-controls")).toBe(listbox.id);
    expect(field.getAttribute("aria-expanded")).toBe("true");
    expect(field.getAttribute("aria-autocomplete")).toBe("list");
    expect(field.getAttribute("aria-activedescendant")).toBe(readRows()[0]!.id);
    expect(readActiveRow()).toContain("implement");

    await user.keyboard("{ArrowDown}");
    expect(readActiveRow()).toContain("review");
    expect(field.getAttribute("aria-activedescendant")).toBe(readRows()[1]!.id);
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(readActiveRow()).toContain("webshop:release");
    await user.keyboard("{ArrowDown}");
    expect(readActiveRow()).toContain("implement");

    // Escape closes and removes combobox ARIA attributes until token changes.
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    const closed = readField();
    for (const attr of [
      "aria-controls",
      "aria-expanded",
      "aria-autocomplete",
      "aria-activedescendant",
    ]) {
      expect(closed.hasAttribute(attr)).toBe(false);
    }
    expect(closed.getAttribute("aria-multiline")).toBe("true");
    await user.keyboard("r");
    expect(screen.getByRole("listbox")).toBeTruthy();

    // Moving caret outside token closes list.
    const textNode = readEditor().querySelector("p")!.firstChild!;
    act(() => {
      window.getSelection()!.collapse(textNode, 0);
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(screen.queryByRole("listbox")).toBeNull();

    // Enter sends when no row matches.
    await user.clear(readField());
    await user.type(readField(), "$zzz");
    expect(screen.getByRole("listbox").textContent).toContain("No skill matches");
    await user.keyboard("{Enter}");
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("picks skills via Enter, Tab, and click (preserving trailing space and ignoring IME Enter)", async () => {
    const user = userEvent.setup();

    // Enter picks without sending.
    const first = renderField();
    await user.type(readField(), "Run $");
    await user.keyboard("{ArrowDown}{Enter}");
    expect(first.onSend).not.toHaveBeenCalled();
    expect(lastText(first.onTextChange)).toBe("Run $review ");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(readEditor().querySelector("[data-skill='review']")).not.toBeNull();
    expect(readFieldText(readEditor())).toBe("Run $review ");
    first.unmount();

    // IME Enter (keyCode 229) neither picks nor sends.
    const ime = renderField();
    await user.type(readField(), "Run $");
    fireEvent.keyDown(readOpenField(), { key: "Enter", keyCode: 229 });
    expect(ime.onSend).not.toHaveBeenCalled();
    expect(readEditor().querySelector("[data-skill]")).toBeNull();
    expect(lastText(ime.onTextChange)).not.toContain("implement");
    ime.unmount();

    // Tab picks and advances caret; /command picks as $skill; click picks.
    const second = renderField();
    await user.type(readField(), "$rev");
    await user.keyboard("{Tab}more");
    expect(lastText(second.onTextChange)).toBe("$review more");
    await user.clear(readField());
    await user.type(readField(), "/rel");
    await user.keyboard("{Enter}");
    expect(lastText(second.onTextChange)).toBe("$webshop:release ");
    await user.clear(readField());
    await user.type(readField(), "$");
    await user.click(readRows()[1]!);
    expect(lastText(second.onTextChange)).toBe("$review ");
    second.unmount();

    // Reuses existing space after token rather than doubling it.
    const third = renderField();
    third.setTextFromOutside("Run $rev now");
    const { editor } = readEditor() as HTMLElement & { editor: Editor };
    act(() => {
      readEditor().focus();
      editor.commands.setTextSelection("Run $rev".length + 1);
    });
    expect(screen.getByRole("listbox")).toBeTruthy();
    await user.keyboard("{Enter}");
    expect(lastText(third.onTextChange)).toBe("Run $review now");
    await user.keyboard("!");
    expect(lastText(third.onTextChange)).toBe("Run $review !now");
  });

  it("creates, dissolves, undoes, and rescans skill chips from typing, paste, external text, and skill list updates", async () => {
    const user = userEvent.setup();

    // Typing: no chip while caret is at token end; space creates chip; unknown stays text; one undo step.
    const typed = renderField();
    await user.type(readField(), "$review");
    expect(readEditor().querySelector("[data-skill]")).toBeNull();
    await user.keyboard(" ");
    expect(readEditor().querySelector("[data-skill='review']")).not.toBeNull();
    typed.onTextChange.mockClear();
    await user.keyboard("{Meta>}z{/Meta}");
    expect(readEditor().querySelector("[data-skill]")).toBeNull();
    expect(lastText(typed.onTextChange)).toBe("");
    await user.type(readField(), "Use $reveiw ");
    expect(readEditor().querySelector("[data-skill]")).toBeNull();
    typed.unmount();

    // Paste, external text (no onTextChange), and code exclusion.
    const external = renderField();
    external.setTextFromOutside("Do $implement then $review");
    expect(readEditor().querySelectorAll("[data-skill]")).toHaveLength(2);
    expect(external.onTextChange).not.toHaveBeenCalled();
    external.setTextFromOutside("Run `$review` now");
    expect(readEditor().querySelector("[data-skill]")).toBeNull();
    external.setTextFromOutside("");
    fireEvent.paste(readField(), {
      clipboardData: {
        files: [],
        getData: (t: string) => (t === "text/plain" ? "Do $review" : ""),
      },
    });
    expect(readEditor().querySelector("[data-skill='review']")).not.toBeNull();
    expect(readFieldText(readEditor())).toBe("Do $review");
    external.unmount();

    // Editing right after chip: whitespace keeps chip; name char dissolves (undo restores).
    const kept = renderField();
    kept.setTextFromOutside("$review ");
    act(() => readEditor().focus());
    await user.keyboard("{Backspace} then");
    expect(readEditor().querySelectorAll("[data-skill='review']")).toHaveLength(1);
    kept.unmount();

    const dissolved = renderField();
    dissolved.setTextFromOutside("$review ");
    act(() => readEditor().focus());
    await user.keyboard("{Backspace}er");
    expect(readEditor().querySelector("[data-skill]")).toBeNull();
    expect(readFieldText(readEditor())).toBe("$reviewer");
    await user.keyboard("{Meta>}z{/Meta}");
    expect(readEditor().querySelector("[data-skill='review']")).not.toBeNull();
    dissolved.unmount();

    // Skills arriving later create chips (except at caret); loading/error preserve chips; removal dissolves chip.
    const dynamic = renderField({
      skills: { skills: undefined, failure: undefined, refreshIfStale: vi.fn() },
    });
    await user.type(readField(), "Do $review");
    dynamic.changeSkills({ skills: SKILLS, failure: undefined, refreshIfStale: vi.fn() });
    expect(readEditor().querySelector("[data-skill]")).toBeNull();
    dynamic.setTextFromOutside("Do $review now");
    expect(readEditor().querySelector("[data-skill='review']")).not.toBeNull();
    dynamic.changeSkills({ skills: undefined, failure: undefined, refreshIfStale: vi.fn() });
    expect(readEditor().querySelector("[data-skill='review']")).not.toBeNull();
    dynamic.changeSkills({ skills: undefined, failure: "offline", refreshIfStale: vi.fn() });
    expect(readEditor().querySelector("[data-skill='review']")).not.toBeNull();
    dynamic.changeSkills({
      skills: SKILLS.filter((s) => s.name !== "review"),
      failure: undefined,
      refreshIfStale: vi.fn(),
    });
    expect(readEditor().querySelector("[data-skill]")).toBeNull();
    expect(readFieldText(readEditor())).toBe("Do $review now");
  });

  it("shows hover card on chip pointerover and resets popup, hover card, and chips on historyKey change", async () => {
    const user = userEvent.setup();
    const baseProps: FieldProps = {
      text: "Do $review",
      onTextChange: vi.fn<(text: string) => void>(),
      placeholder: "Message the thread",
      readOnly: false,
      onSend: vi.fn<() => void>(),
      ref: null,
      skills: { skills: SKILLS, failure: undefined, refreshIfStale: vi.fn<() => void>() },
      historyKey: "draft",
    };

    const view = render(<MessageField {...baseProps} />);
    const chip = readEditor().querySelector("[data-skill='review']")!;
    fireEvent.pointerOver(chip);
    expect(screen.getByRole("tooltip", { hidden: true }).textContent).toContain("Review a diff");
    fireEvent.pointerLeave(readEditor().parentElement!);
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();

    // Open both hover card and popup, then switch historyKey.
    fireEvent.pointerOver(chip);
    expect(screen.getByRole("tooltip", { hidden: true })).toBeTruthy();
    act(() => readEditor().focus());
    await user.keyboard(" $");
    expect(screen.getByRole("listbox")).toBeTruthy();

    view.rerender(<MessageField {...baseProps} text="Look at $" historyKey="other" />);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
    expect(readEditor().querySelector("[data-skill]")).toBeNull();

    view.rerender(<MessageField {...baseProps} text="Do $review now" historyKey="third" />);
    expect(readEditor().querySelector("[data-skill='review']")).not.toBeNull();
    expect(readFieldText(readEditor())).toBe("Do $review now");
  });

  it("disables lists and chips when skills is undefined, and toggles cleanly when skills are removed or restored", async () => {
    const user = userEvent.setup();
    const { changeSkills, setTextFromOutside, onTextChange } = renderField({ skills: undefined });

    await user.type(readField(), "$");
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.clear(readField());
    await user.type(readField(), "/");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(readField().getAttribute("aria-expanded")).toBeNull();

    setTextFromOutside("Use $review and $implement");
    expect(readEditor().querySelector("[data-skill]")).toBeNull();
    expect(readFieldText(readEditor())).toBe("Use $review and $implement");

    // Restore skills -> chips appear and $ opens listbox.
    changeSkills({ skills: SKILLS, failure: undefined, refreshIfStale: vi.fn() });
    expect(readEditor().querySelector("[data-skill='review']")).not.toBeNull();
    act(() => readEditor().focus());
    await user.keyboard(" $");
    expect(screen.getByRole("listbox", { name: "Skills" })).toBeTruthy();

    // Remove skills -> closes listbox and dissolves chips.
    onTextChange.mockClear();
    changeSkills(undefined);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(readEditor().querySelector("[data-skill]")).toBeNull();
    expect(readFieldText(readEditor())).toBe("Use $review and $implement $");
  });
});
