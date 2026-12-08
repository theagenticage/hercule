import { Schema } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { readSkillTrigger } from "./skill-trigger";

const schema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: { content: "inline*", group: "block" },
    text: { group: "inline" },
    skill: { group: "inline", inline: true, atom: true, attrs: { name: { default: "" } } },
  },
});

/** Builds editor state where `|` marks the caret, `\n` splits paragraphs, and `{name}` is a chip. */
const buildState = (marked: string): EditorState => {
  const paragraphs = marked.replace("|", "\u0000").split("\n");
  let position = 0;
  let caretPosition = 0;
  const content = paragraphs.map((paragraph) => {
    const children = paragraph.split(/(\{[^}]*\})/).flatMap((part) => {
      if (part === "") return [];
      if (part.startsWith("{")) {
        position += 1;
        return [schema.nodes.skill.create({ name: part.slice(1, -1) })];
      }
      const text = part.replace("\u0000", "");
      const markerAt = part.indexOf("\u0000");
      if (markerAt !== -1) caretPosition = position + 1 + markerAt;
      position += text.length;
      return text === "" ? [] : [schema.text(text)];
    });
    position += 2;
    return schema.nodes.paragraph.create(null, children);
  });
  const doc = schema.nodes.doc.create(null, content);
  return EditorState.create({ doc, selection: TextSelection.create(doc, caretPosition) });
};

const readTriggerAt = (marked: string) => readSkillTrigger(buildState(marked));

describe("readSkillTrigger", () => {
  it("recognizes $ skills and / commands triggers and rejects paths, numbers, and non-empty selections", () => {
    expect(readTriggerAt("$|")).toEqual({ kind: "skills", query: "", from: 1, to: 2 });
    expect(readTriggerAt("run $re|")).toEqual({ kind: "skills", query: "re", from: 5, to: 8 });
    expect(readTriggerAt("first\n$webshop:rel|")).toEqual({
      kind: "skills",
      query: "webshop:rel",
      from: 8,
      to: 20,
    });
    expect(readTriggerAt("$webshop:3d|")).toMatchObject({ kind: "skills", query: "webshop:3d" });
    expect(readTriggerAt("/skill:re|")).toMatchObject({ kind: "commands", query: "re" });
    expect(readTriggerAt("/tmp/x|")).toBeNull();

    for (const numeric of ["$2|", "$20|", "$3d|", "$1.5|", "x $3d-mod|"]) {
      expect(readTriggerAt(numeric)).toBeNull();
    }

    const state = buildState("$re|");
    const selected = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, 1, state.selection.head)),
    );
    expect(readSkillTrigger(selected)).toBeNull();
  });

  it("ignores triggers inside inline, fenced, or indented code and opens them outside code (including after chips)", () => {
    for (const inCode of [
      "`$|",
      "`example $re|`",
      "``a ` $re|`` b",
      "`a\n$re|`",
      "```\n$re|",
      "```\n$re|\n```",
      "> ```\n> $re|",
      "- ```\n  $re|\n  ```",
      "    $re|",
      "{review} `x $re|`",
    ]) {
      expect(readTriggerAt(inCode), inCode).toBeNull();
    }

    for (const outsideCode of [
      "`a` $re|",
      "`example $re|",
      "```\n$a\n```\n$re|",
      "a ` b\n\n$re| `",
      "> ```\n> $a\n> ```\n> $re|",
      "text\n    $re|",
      "{review} $re|",
    ]) {
      expect(readTriggerAt(outsideCode), outsideCode).toMatchObject({
        kind: "skills",
        query: "re",
      });
    }
  });
});
