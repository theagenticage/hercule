/** Tests that "Hide whitespace" draws a change of whitespace alone as unchanged lines, and keeps every other change. */
import { describe, expect, it } from "vitest";
import { hideWhitespaceChanges } from "./whitespace";

const PATCH = [
  "diff --git a/src/cart.ts b/src/cart.ts",
  "--- a/src/cart.ts",
  "+++ b/src/cart.ts",
  "@@ -1,6 +1,6 @@",
  " export const total = (items) => {",
  "-const sum = items.reduce(add, 0);",
  "-return sum;",
  "+  const sum = items.reduce(add, 0);",
  "+  return  sum;",
  "-  // old",
  "+  // new",
  " };",
].join("\n");

describe("hideWhitespaceChanges", () => {
  it("draws re-indented lines as unchanged, keeping the new text, and keeps a real change", () => {
    expect(hideWhitespaceChanges(PATCH).split("\n").slice(3)).toEqual([
      "@@ -1,6 +1,6 @@",
      " export const total = (items) => {",
      "   const sum = items.reduce(add, 0);",
      "   return  sum;",
      "-  // old",
      "+  // new",
      " };",
    ]);
  });

  it("keeps a run whole when one of its pairs changes more than whitespace, and leaves the header alone", () => {
    const patch = [
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,2 +1,2 @@",
      "-a = 1",
      "-b = 2",
      "+a  = 1",
      "+b = 3",
    ].join("\n");
    expect(hideWhitespaceChanges(patch)).toBe(patch);
  });
});
