import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ALL_THEMES } from "../src/renderer/specimens/sheet-themes.ts";
import { parseScreenList, parseThemeList, UI_SCREENS } from "./ui-screens.ts";

describe("parseThemeList and parseScreenList", () => {
  it("parses ordered theme lists and rejects empty, unknown, or duplicate entries", () => {
    expect(parseThemeList("nile,end-house")).toEqual(["nile", "end-house"]);
    expect(() => parseThemeList("nile,paris")).toThrow(
      `Unknown theme "paris" in --themes. The themes are ${ALL_THEMES.join(", ")}.`,
    );
    expect(() => parseThemeList("")).toThrow(/Unknown theme ""/);
    expect(() => parseThemeList("nile,nile")).toThrow(/"nile" appears twice/);
  });

  it("parses ordered screen lists and rejects empty, unknown, or duplicate entries", () => {
    expect(parseScreenList("inbox, thread")).toEqual(["inbox", "thread"]);
    const valid = UI_SCREENS.map((screen) => screen.name).join(", ");
    expect(() => parseScreenList("inbox,paris")).toThrow(
      `Unknown screen "paris" in --screens. The screens are ${valid}.`,
    );
    expect(() => parseScreenList("")).toThrow(/Unknown screen ""/);
    expect(() => parseScreenList("inbox,inbox")).toThrow(/"inbox" appears twice/);
  });
});

describe("the shards of the CI ui-metrics job", () => {
  it("hold every theme exactly once", () => {
    const workflow = readFileSync(
      new URL("../../../.github/workflows/ci.yml", import.meta.url),
      "utf8",
    );
    const matrix = workflow.match(/^ {6}matrix:\n {8}themes:\n((?: {10}- .+\n)+)/m);
    expect(matrix, "the ui-metrics job's matrix of themes").not.toBeNull();
    const themesOfShards = matrix![1]!
      .split("\n")
      .filter((line) => line !== "")
      .flatMap((line) => parseThemeList(line.replace(/^ +- /, "")));

    expect([...themesOfShards].sort()).toEqual([...ALL_THEMES].sort());
  });
});
