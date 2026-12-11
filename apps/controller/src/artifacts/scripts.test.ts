/**
 * Tests which scripts the parse check reads: the scripts a browser runs, as
 * an HTML parser finds them, never what only looks like a script.
 */
import { describe, expect, it } from "vitest";
import { findScriptError } from "./scripts";

describe("findScriptError", () => {
  it("parses a script whose type is only in another attribute", () => {
    const html = ['<script data-type="application/json">', "const total = ;", "</script>"].join(
      "\n",
    );

    expect(findScriptError(html)).toBe("script 1, line 2: Unexpected ;");
  });

  it("reads an attribute holding > as part of the tag", () => {
    expect(findScriptError('<script data-label="a > b">const fine = 1;</script>')).toBeUndefined();
  });

  it("skips a script inside a comment, and counts only real scripts", () => {
    const html = [
      "<!-- <script>broken(</script> -->",
      "<script>const fine = 1;</script>",
      "<script>",
      "const total = ;",
      "</script>",
    ].join("\n");

    expect(findScriptError(html)).toBe("script 2, line 4: Unexpected ;");
  });
});
