/**
 * Tests the message field: multiline typing, send shortcuts, IME handling,
 * undo/redo and replaceMessageRef, copy/cut/paste/drop, external text sync,
 * read-only/placeholder/ref/focus, and historyKey switching.
 */
import { createRef, useEffect, useState, type ComponentProps } from "react";
import { describe, expect, it, vi, type Mock } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  EMPTY_REQUEST_DRAFT,
  buildQuestionDraft,
  typeAnswerInRequestDraft,
  type ApprovalQuestion,
  type RequestDraft,
} from "@hercule/client-core";
import { readFieldPlaceholder, readFieldText, spyOnExecCommand } from "../../app/testing";
import { MessageField } from "./message-field";

type FieldProps = ComponentProps<typeof MessageField>;

const buildProps = (over: Partial<FieldProps> = {}): FieldProps => ({
  text: "",
  onTextChange: vi.fn<(text: string) => void>(),
  placeholder: "Message the thread",
  readOnly: false,
  onSend: vi.fn<() => void>(),
  ref: null,
  ...over,
});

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
  const props = buildProps(over);
  const setterRef: { current: ((text: string) => void) | null } = { current: null };
  const view = render(<Controlled fieldProps={props} setterRef={setterRef} />);
  return {
    props,
    onTextChange: props.onTextChange as Mock<(text: string) => void>,
    setTextFromOutside: (text: string): void => {
      act(() => setterRef.current!(text));
    },
    changeProps: (changed: Partial<FieldProps>): void => {
      view.rerender(<Controlled fieldProps={{ ...props, ...changed }} setterRef={setterRef} />);
    },
    unmount: view.unmount,
  };
};

function Switching({ onTextChange }: { readonly onTextChange: (text: string) => void }) {
  const [texts, setTexts] = useState({ draft: "Draft text", answer: "" });
  const [shown, setShown] = useState<"draft" | "answer">("draft");
  const [key, setKey] = useState("draft");
  return (
    <>
      <button
        type="button"
        onClick={() => {
          const next = shown === "draft" ? "answer" : "draft";
          setShown(next);
          setKey(next);
        }}
      >
        Switch
      </button>
      <button
        type="button"
        onClick={() => {
          setKey((previous) => `${previous}+`);
        }}
      >
        Same text
      </button>
      <MessageField
        {...buildProps({ onTextChange })}
        text={texts[shown]}
        historyKey={key}
        onTextChange={(next) => {
          onTextChange(next);
          setTexts((previous) => ({ ...previous, [shown]: next }));
        }}
      />
    </>
  );
}

function Owners({
  initial,
  showRef,
  textsRef,
}: {
  readonly initial: string;
  readonly showRef: { current: ((key: string) => void) | null };
  readonly textsRef: { current: Record<string, string> };
}) {
  const [texts, setTexts] = useState<Record<string, string>>({
    "answer-1": "first answer",
    message: "saved draft",
  });
  const [shown, setShown] = useState(initial);
  useEffect(() => {
    showRef.current = setShown;
  }, [showRef]);
  useEffect(() => {
    textsRef.current = texts;
  }, [textsRef, texts]);
  return (
    <MessageField
      {...buildProps()}
      text={texts[shown]!}
      historyKey={shown}
      onTextChange={(next) => {
        setTexts((previous) => ({ ...previous, [shown]: next }));
      }}
    />
  );
}

const REQUEST_QUESTIONS: readonly ApprovalQuestion[] = ["Q1", "Q2"].map((header) => ({
  header,
  question: `${header}?`,
  options: [],
  multiSelect: false,
  note: null,
  secretWarning: null,
}));

function RequestAnswers({
  showRef,
  draftRef,
}: {
  readonly showRef: { current: (() => void) | null };
  readonly draftRef: { current: RequestDraft | null };
}) {
  const [draft, setDraft] = useState<RequestDraft>({
    ...EMPTY_REQUEST_DRAFT,
    question: {
      ...buildQuestionDraft(REQUEST_QUESTIONS),
      Q1: { picks: [], text: "first answer" },
      Q2: { picks: [], text: "second answer" },
    },
  });
  const question = REQUEST_QUESTIONS[draft.shownQuestionIndex]!;
  useEffect(() => {
    showRef.current = () => {
      setDraft((current) => ({ ...current, shownQuestionIndex: 1 }));
    };
  }, [showRef]);
  useEffect(() => {
    draftRef.current = draft;
  }, [draftRef, draft]);
  return (
    <MessageField
      {...buildProps()}
      text={draft.question![question.header]!.text}
      historyKey={question.header}
      onTextChange={(text) => {
        setDraft((current) => typeAnswerInRequestDraft(current, REQUEST_QUESTIONS, question, text));
      }}
    />
  );
}

const readField = (): HTMLElement => screen.getByRole("textbox", { name: "Message" });

const focusFieldAtItsText = async (): Promise<void> => {
  readField().focus();
  await waitFor(() => {
    expect(window.getSelection()?.anchorNode).not.toBe(readField());
  });
};

const buildClipboard = (text: string, html = ""): object => ({
  files: [],
  types: html === "" ? ["text/plain"] : ["text/plain", "text/html"],
  getData: (type: string) => (type === "text/plain" ? text : type === "text/html" ? html : ""),
});

describe("MessageField", () => {
  it("handles multiline typing, Enter/Meta+Enter send, IME Enter guard, placeholder, blur, and composing callbacks", async () => {
    const user = userEvent.setup();
    const ref = createRef<HTMLElement>();
    const onBlur = vi.fn<() => void>();
    const onComposingChange = vi.fn<(composing: boolean) => void>();
    const { props, onTextChange, changeProps } = renderField({
      id: "draft-message",
      ref,
      autoFocus: true,
      onBlur,
      onComposingChange,
    });
    const field = readField();
    expect(field.id).toBe("draft-message");
    expect(ref.current).toBe(field);
    expect(document.activeElement).toBe(field);
    expect(field.getAttribute("aria-multiline")).toBe("true");
    expect(field.hasAttribute("aria-disabled")).toBe(false);
    expect(readFieldPlaceholder(field)).toBe("Message the thread");
    expect(field.getAttribute("aria-placeholder")).toBe("Message the thread");

    changeProps({ placeholder: "Queued until the turn finishes" });
    expect(readFieldPlaceholder(field)).toBe("Queued until the turn finishes");
    expect(field.getAttribute("aria-placeholder")).toBe("Queued until the turn finishes");

    // Shift+Enter inserts newlines without sending; placeholder disappears.
    await user.type(field, "First{Shift>}{Enter}{/Shift}{Shift>}{Enter}{/Shift}third");
    expect(onTextChange).toHaveBeenLastCalledWith("First\n\nthird");
    expect(readFieldText(field)).toBe("First\n\nthird");
    expect(readFieldPlaceholder(field)).toBeNull();
    expect(props.onSend).not.toHaveBeenCalled();

    // Plain Enter and Meta+Enter send without inserting a newline; IME composing Enter does not send.
    await user.keyboard("{Enter}");
    expect(props.onSend).toHaveBeenCalledTimes(1);
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    expect(props.onSend).toHaveBeenCalledTimes(2);
    expect(readFieldText(field)).toBe("First\n\nthird");

    fireEvent.keyDown(field, { key: "Enter", isComposing: true });
    fireEvent.keyDown(field, { key: "Enter", keyCode: 229 });
    expect(props.onSend).toHaveBeenCalledTimes(2);

    fireEvent.compositionStart(field);
    expect(onComposingChange).toHaveBeenLastCalledWith(true);
    fireEvent.compositionEnd(field);
    expect(onComposingChange).toHaveBeenLastCalledWith(false);
    expect(onComposingChange).toHaveBeenCalledTimes(2);

    field.blur();
    expect(onBlur).toHaveBeenCalledOnce();
  });

  it("blocks typing, sending, and pasting while readOnly, and resumes editing once enabled", async () => {
    const user = userEvent.setup();
    const onPasteFiles = vi.fn<(files: readonly File[]) => void>();
    const { props, onTextChange, changeProps } = renderField({ readOnly: true, onPasteFiles });
    const field = readField();
    expect(field.getAttribute("aria-disabled")).toBe("true");
    expect(readFieldPlaceholder(field)).toBe("Message the thread");

    await user.click(field);
    expect(document.activeElement).toBe(field);
    await user.keyboard("typed{Enter}");
    fireEvent.paste(field, { clipboardData: buildClipboard("text") });
    const image = new File(["png"], "shot.png", { type: "image/png" });
    fireEvent.paste(field, {
      clipboardData: { ...buildClipboard("shot.png"), files: [image], types: ["Files"] },
    });
    expect(readFieldText(field)).toBe("");
    expect(onTextChange).not.toHaveBeenCalled();
    expect(onPasteFiles).not.toHaveBeenCalled();
    expect(props.onSend).not.toHaveBeenCalled();

    changeProps({ readOnly: false });
    expect(field.hasAttribute("aria-disabled")).toBe(false);
    await user.type(field, "now");
    expect(readFieldText(field)).toBe("now");
  });

  it("supports keyboard and beforeinput undo/redo and undoable replaceMessageRef (including focusing)", async () => {
    const user = userEvent.setup();
    const replaceMessageRef: { current: ((text: string) => void) | null } = { current: null };
    const { onTextChange } = renderField({ replaceMessageRef });

    await user.type(readField(), "abc");
    await user.keyboard("{Meta>}z{/Meta}");
    expect(readFieldText(readField())).toBe("");
    await user.keyboard("{Meta>}{Shift>}z{/Shift}{/Meta}");
    expect(readFieldText(readField())).toBe("abc");

    // beforeinput historyUndo / historyRedo.
    fireEvent(
      readField(),
      new InputEvent("beforeinput", { inputType: "historyUndo", cancelable: true }),
    );
    expect(readFieldText(readField())).toBe("");
    fireEvent(
      readField(),
      new InputEvent("beforeinput", { inputType: "historyRedo", cancelable: true }),
    );
    expect(readFieldText(readField())).toBe("abc");

    // replaceMessageRef focuses unfocused field and pushes undoable steps.
    readField().blur();
    expect(document.activeElement).not.toBe(readField());
    onTextChange.mockClear();
    act(() => replaceMessageRef.current!("First\nstarter"));
    expect(document.activeElement).toBe(readField());
    expect(readFieldText(readField())).toBe("First\nstarter");
    expect(onTextChange).toHaveBeenLastCalledWith("First\nstarter");

    act(() => replaceMessageRef.current!("Second starter"));
    expect(readFieldText(readField())).toBe("Second starter");
    await user.keyboard("{Meta>}z{/Meta}");
    expect(readFieldText(readField())).toBe("First\nstarter");
    await user.keyboard("{Meta>}z{/Meta}");
    expect(readFieldText(readField())).toBe("abc");
  });

  it("handles copy/cut single-newline join, plain-text paste, file paste, IME paste, and file drop bubbling", async () => {
    const user = userEvent.setup();
    const first = renderField();
    await user.type(readField(), "one{Shift>}{Enter}{/Shift}two");
    await user.keyboard("{Meta>}a{/Meta}");
    const setData = vi.fn<(type: string, data: string) => void>();
    fireEvent.copy(readField(), { clipboardData: { setData, clearData: () => {} } });
    expect(setData).toHaveBeenCalledWith("text/plain", "one\ntwo");
    setData.mockClear();
    fireEvent.cut(readField(), { clipboardData: { setData, clearData: () => {} } });
    expect(setData).toHaveBeenCalledWith("text/plain", "one\ntwo");
    expect(readFieldText(readField())).toBe("");

    // Strips HTML on paste and normalizes CRLF.
    await user.type(readField(), "ab");
    fireEvent.paste(readField(), {
      clipboardData: buildClipboard("one\ntwo\r\nthree", "<p><b>bold</b> <a href='x'>link</a></p>"),
    });
    expect(readFieldText(readField())).toBe("abone\ntwo\nthree");
    expect(readField().querySelector("b, a, strong")).toBeNull();
    first.unmount();

    // Without onPasteFiles, pastes the accompanying text name.
    const image = new File(["png"], "shot.png", { type: "image/png" });
    const noFiles = renderField();
    fireEvent.paste(readField(), {
      clipboardData: {
        ...buildClipboard("shot.png"),
        files: [image],
        types: ["Files", "text/plain"],
      },
    });
    expect(readFieldText(readField())).toBe("shot.png");
    noFiles.unmount();

    // With onPasteFiles, hands files on (both normal and during IME composition) without inserting names.
    const onPasteFiles = vi.fn<(files: readonly File[]) => void>();
    const withFiles = renderField({ onPasteFiles });
    expect(
      fireEvent.paste(readField(), {
        clipboardData: {
          ...buildClipboard("shot.png"),
          files: [image],
          types: ["Files", "text/plain"],
        },
      }),
    ).toBe(false);
    expect(onPasteFiles).toHaveBeenCalledWith([image]);
    expect(readFieldText(readField())).toBe("");

    onPasteFiles.mockClear();
    fireEvent.compositionStart(readField());
    expect(
      fireEvent.paste(readField(), {
        clipboardData: {
          ...buildClipboard("shot.png", "<img src='https://example.test/shot.png'>"),
          files: [image],
          types: ["Files", "text/plain", "text/html"],
        },
      }),
    ).toBe(false);
    expect(onPasteFiles).toHaveBeenCalledWith([image]);
    expect(readFieldText(readField())).toBe("");

    // Text paste during IME uses execCommand("insertText").
    const execCommand = spyOnExecCommand();
    expect(fireEvent.paste(readField(), { clipboardData: buildClipboard("pasted") })).toBe(false);
    expect(execCommand).toHaveBeenCalledWith("insertText", false, "pasted");
    withFiles.unmount();

    // Dropped file bubbles to parent without inserting text.
    const onDrop = vi.fn();
    render(
      <div onDrop={onDrop}>
        <MessageField {...buildProps()} />
      </div>,
    );
    const drop = new MouseEvent("drop", {
      bubbles: true,
      cancelable: true,
      clientX: 0,
      clientY: 0,
    });
    Object.defineProperty(drop, "dataTransfer", {
      value: {
        types: ["Files", "text/plain", "text/html"],
        files: [image],
        getData: (type: string) => (type === "text/html" ? "<p>shot.png</p>" : "shot.png"),
      },
    });
    fireEvent(readField(), drop);
    expect(onDrop).toHaveBeenCalledOnce();
    expect(readFieldText(readField())).toBe("");
  });

  it("syncs external text without reporting or adding to undo, and places caret at end", async () => {
    const user = userEvent.setup();
    const initial = renderField({ text: "Draft\n\nend" });
    expect(readFieldText(readField())).toBe("Draft\n\nend");
    await focusFieldAtItsText();
    await user.keyboard("!");
    expect(readFieldText(readField())).toBe("Draft\n\nend!");
    initial.unmount();

    const { onTextChange, setTextFromOutside } = renderField();
    await user.type(readField(), "typed");
    onTextChange.mockClear();

    setTextFromOutside("");
    expect(readFieldText(readField())).toBe("");
    setTextFromOutside("Restored draft\nsecond line");
    expect(readFieldText(readField())).toBe("Restored draft\nsecond line");
    expect(onTextChange).not.toHaveBeenCalled();

    await user.keyboard("{Meta>}z{/Meta}");
    expect(readFieldText(readField())).toBe("Restored draft\nsecond line");

    readField().focus();
    await user.keyboard("!");
    expect(readFieldText(readField())).toBe("Restored draft\nsecond line!");
  });

  it("clears undo history on historyKey change while keeping field element, focus, and caret at end", async () => {
    const user = userEvent.setup();
    const undo = (): void => {
      fireEvent(
        readField(),
        new InputEvent("beforeinput", { inputType: "historyUndo", cancelable: true }),
      );
    };
    const redo = (): void => {
      fireEvent(
        readField(),
        new InputEvent("beforeinput", { inputType: "historyRedo", cancelable: true }),
      );
    };

    const onTextChange = vi.fn<(text: string) => void>();
    const first = render(<Switching onTextChange={onTextChange} />);
    const field = readField();
    await focusFieldAtItsText();
    await user.keyboard("{Backspace>10/}");
    expect(readFieldText(field)).toBe("");
    onTextChange.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Switch" }));
    expect(readField()).toBe(field);
    expect(document.activeElement).toBe(field);
    expect(onTextChange).not.toHaveBeenCalled();
    undo();
    expect(readFieldText(field)).toBe("");

    await user.keyboard("Use blue");
    undo();
    expect(readFieldText(field)).toBe("");
    undo();
    expect(readFieldText(field)).toBe("");
    redo();
    expect(readFieldText(field)).toBe("Use blue");
    first.unmount();

    // Same text with a new historyKey also drops undo history.
    render(<Switching onTextChange={vi.fn()} />);
    await focusFieldAtItsText();
    await user.keyboard("!");
    fireEvent.click(screen.getByRole("button", { name: "Same text" }));
    undo();
    expect(readFieldText(readField())).toBe("Draft text!");
  });

  it("flushes unread IME DOM edits to the previous owner when historyKey changes", async () => {
    const showRef: { current: ((key: string) => void) | null } = { current: null };
    const textsRef: { current: Record<string, string> } = { current: {} };
    const first = render(<Owners initial="answer-1" showRef={showRef} textsRef={textsRef} />);
    readField().focus();
    fireEvent.compositionStart(readField());
    readField().querySelector("p")!.textContent = `${textsRef.current["answer-1"]!} 候補`;
    act(() => showRef.current!("message"));
    await waitFor(() => {
      expect(textsRef.current["answer-1"]).toBe("first answer 候補");
    });
    expect(textsRef.current.message).toBe("saved draft");
    first.unmount();

    // Same when paging between questions in a single RequestDraft.
    const nextQuestionRef: { current: (() => void) | null } = { current: null };
    const draftRef: { current: RequestDraft | null } = { current: null };
    render(<RequestAnswers showRef={nextQuestionRef} draftRef={draftRef} />);
    readField().focus();
    fireEvent.compositionStart(readField());
    readField().querySelector("p")!.textContent = "first answer 候補";
    act(() => nextQuestionRef.current!());
    await waitFor(() => {
      expect(draftRef.current!.question!.Q1!.text).toBe("first answer 候補");
    });
    expect(draftRef.current!.shownQuestionIndex).toBe(1);
    expect(draftRef.current!.question!.Q2!.text).toBe("second answer");
  });
});
