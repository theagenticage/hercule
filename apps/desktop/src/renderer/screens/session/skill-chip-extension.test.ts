/**
 * Tests the skill chip ProseMirror plugin directly for edits around chips,
 * rescanning when known skill names change, and linear scaling with chip count.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import { Document } from "@tiptap/extension-document";
import { Paragraph } from "@tiptap/extension-paragraph";
import { Text } from "@tiptap/extension-text";
import { UndoRedo } from "@tiptap/extensions/undo-redo";
import { redo, undo } from "@tiptap/pm/history";
import { Fragment } from "@tiptap/pm/model";
import {
  buildSkillChipExtension,
  readDocumentText,
  RESCAN_REFERENCES,
  SkillChipNode,
} from "./skill-chip-extension";

const chip = (name: string): JSONContent => ({ type: "skill", attrs: { name } });
const text = (value: string): JSONContent => ({ type: "text", text: value });

const editors: Editor[] = [];
const defaultNames: ReadonlySet<string> = new Set(["review", "reviewer", "implement"]);

const buildEditor = (
  content: JSONContent[],
  readNames: () => ReadonlySet<string> | undefined = () => defaultNames,
): Editor => {
  const editor = new Editor({
    extensions: [
      Document,
      Paragraph,
      Text,
      UndoRedo,
      SkillChipNode,
      buildSkillChipExtension(readNames),
    ],
    content: { type: "doc", content: [{ type: "paragraph", content }] },
  });
  editors.push(editor);
  return editor;
};

const readChipNames = (editor: Editor): string[] =>
  [...editor.view.dom.querySelectorAll("[data-skill]")].map(
    (element) => element.getAttribute("data-skill") ?? "",
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  vi.useRealTimers();
});

describe("skill chip extension", () => {
  it("dissolves and restores chips on edits before, between, and after them, including undo/redo", () => {
    // Typing before a chip dissolves it; undo and deleting the char restore it.
    const before = buildEditor([chip("review"), text(" ")]);
    before.view.dispatch(before.state.tr.insertText("x", 1));
    expect(readChipNames(before)).toEqual([]);
    expect(readDocumentText(before.state.doc)).toBe("x$review ");
    undo(before.state, before.view.dispatch);
    expect(readChipNames(before)).toEqual(["review"]);
    expect(readDocumentText(before.state.doc)).toBe("$review ");
    before.view.dispatch(before.state.tr.insertText("x", 1));
    before.view.dispatch(before.state.tr.delete(1, 2));
    expect(readChipNames(before)).toEqual(["review"]);

    // Two adjacent chips keep only the first and dissolve the second.
    const adjacent = buildEditor([chip("review"), chip("implement"), text(" ")]);
    adjacent.view.dispatch(adjacent.state.tr.insertText("!", adjacent.state.doc.content.size - 1));
    expect(readChipNames(adjacent)).toEqual(["review"]);
    expect(readDocumentText(adjacent.state.doc)).toBe("$review$implement !");

    // Typing after a chip to form another known skill replaces the chip with undo/redo.
    const renamed = buildEditor([chip("review")]);
    renamed.view.dispatch(renamed.state.tr.insertText("er ", 2));
    expect(readChipNames(renamed)).toEqual(["reviewer"]);
    expect(readDocumentText(renamed.state.doc)).toBe("$reviewer ");
    undo(renamed.state, renamed.view.dispatch);
    expect(readChipNames(renamed)).toEqual(["review"]);
    expect(readDocumentText(renamed.state.doc)).toBe("$review");
    redo(renamed.state, renamed.view.dispatch);
    expect(readChipNames(renamed)).toEqual(["reviewer"]);

    // Typing after a chip to form an unknown name dissolves to plain text.
    const unknown = buildEditor([chip("review")]);
    unknown.view.dispatch(unknown.state.tr.insertText("ing ", 2));
    expect(readChipNames(unknown)).toEqual([]);
    expect(readDocumentText(unknown.state.doc)).toBe("$reviewing ");
  });

  it("rescans chips when known skill names change, preserving chips while names are unknown", () => {
    const rescan = (editor: Editor): void => {
      editor.view.dispatch(editor.state.tr.setMeta(RESCAN_REFERENCES, true));
    };

    let names: ReadonlySet<string> | undefined = new Set(["review", "implement"]);
    const editor = buildEditor(
      [chip("review"), text(" "), chip("implement"), text(" ")],
      () => names,
    );
    expect(readChipNames(editor)).toEqual(["review", "implement"]);

    // Unknown names (loading/failed) preserve existing chips.
    names = undefined;
    rescan(editor);
    expect(readChipNames(editor)).toEqual(["review", "implement"]);

    // Removing one skill dissolves only that chip.
    names = new Set(["review"]);
    rescan(editor);
    expect(readChipNames(editor)).toEqual(["review"]);
    expect(readDocumentText(editor.state.doc)).toBe("$review $implement ");

    // Empty set dissolves all; restoring brings them back.
    names = new Set();
    rescan(editor);
    expect(readChipNames(editor)).toEqual([]);
    names = new Set(["review", "implement"]);
    rescan(editor);
    expect(readChipNames(editor)).toEqual(["review", "implement"]);
  });

  it("walks linearly with the number of chips on an edit, not quadratically", () => {
    const buildChips = (count: number): JSONContent[] =>
      Array.from({ length: count }, () => [chip("review"), text(" ")]).flat();

    const countWalkedChildren = (editor: Editor): number => {
      let walked = 0;
      // oxlint-disable-next-line typescript/unbound-method
      const { forEach } = Fragment.prototype;
      try {
        Fragment.prototype.forEach = function (this: Fragment, callback) {
          walked += this.childCount;
          return forEach.call(this, callback);
        };
        editor.view.dispatch(editor.state.tr.insertText("x", editor.state.doc.content.size - 1));
      } finally {
        Fragment.prototype.forEach = forEach;
      }
      return walked;
    };

    const small = countWalkedChildren(buildEditor(buildChips(500)));
    const large = countWalkedChildren(buildEditor(buildChips(2000)));
    expect(large / small).toBeLessThan(5);
  });
});
