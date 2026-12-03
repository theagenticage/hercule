import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tokenNames } from "@pierre/highlights";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SCOPES_BY_COLOR, tokenizeCode, type SyntaxRun } from "./highlighter";

/** Spies on every console method, so a test can check that nothing was logged. */
const spyOnConsole = () =>
  (["log", "info", "warn", "error", "debug"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => undefined),
  );

/** Returns the text of runs joined, as the code block draws it. */
const joinRuns = (runs: ReadonlyArray<SyntaxRun>) => runs.map((run) => run.text).join("");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("tokenizeCode", () => {
  it("colours TypeScript with the --syn-* tokens and keeps the text exactly", () => {
    const text =
      'import { a } from "./a";\n// Doubles it.\nexport function twice(n: number) {\n  return n * 2;\n}\n';

    const runs = tokenizeCode(text, "ts")!;

    expect(joinRuns(runs)).toBe(text);
    const colorOf = (part: string) => runs.find((run) => run.text.includes(part))?.color;
    expect(colorOf("import")).toBe("var(--syn-keyword)");
    expect(colorOf('"./a"')).toBe("var(--syn-string)");
    expect(colorOf("// Doubles it.")).toBe("var(--syn-comment)");
    expect(colorOf("twice")).toBe("var(--syn-function)");
    expect(colorOf("2")).toBe("var(--syn-constant)");
  });

  it("takes the language as the fence writes it, in any case", () => {
    expect(tokenizeCode("const a = 1;", "TypeScript")).not.toBeNull();
  });

  it("leaves plain text uncoloured and merges neighbours of one colour into one run", () => {
    const runs = tokenizeCode("a + b\nc + d", "ts")!;

    expect(runs.every((run, index) => index === 0 || run.color !== runs[index - 1]!.color)).toBe(
      true,
    );
    expect(runs.some((run) => run.color === undefined)).toBe(true);
    expect(runs.some((run) => run.color === "var(--syn-foreground)")).toBe(false);
  });

  it("maps every scope the highlighter names to one --syn-* token, so none draws with an undeclared one", () => {
    expect(Object.values(SCOPES_BY_COLOR).flat().sort()).toEqual([...tokenNames].sort());
  });

  it.each([
    ["no language", "const a = 1;", undefined],
    ["an unknown language", "const a = 1;", "not-a-language"],
    ["ansi, whose escape codes the highlighter would strip", "\u001b[31mred\u001b[0m", "ansi"],
    ["nothing to colour", "just words", "text"],
    ["more than 2,000 lines", "let a = 1;\n".repeat(2_001), "ts"],
    ["more than 200 KiB", `const a = "${"é".repeat(102_400)}";`, "ts"],
    ["a carriage return, which would not join back", "const a = 1;\r\nconst b = 2;\r\n", "ts"],
  ])("returns null for %s, and logs nothing", (_, text, language) => {
    const spies = spyOnConsole();

    expect(tokenizeCode(text, language)).toBeNull();

    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("returns null, and logs nothing, for a block of more than 20,000 runs, and colours one just under", () => {
    // Each `1` is a constant and each comma punctuation, so a line of 15 is 30 runs.
    const line = `${"1,".repeat(15)}\n`;
    const spies = spyOnConsole();

    expect(tokenizeCode(line.repeat(700), "json")).toBeNull();
    expect(tokenizeCode(line.repeat(600), "json")).not.toBeNull();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("colours a block of exactly 2,000 lines", () => {
    expect(tokenizeCode("let a = 1;\n".repeat(1_999) + "let a = 1;", "ts")).not.toBeNull();
  });

  it("tokenizes the controller's 4,600-line session service in under 20 ms, warm", () => {
    // A block over 2,000 lines stays plain, so the file is tokenized in blocks of 1,500 lines. The
    // fastest of five runs is kept, so a busy machine does not fail the test.
    const lines = readFileSync(
      join(import.meta.dirname, "../../../../apps/controller/src/sessions/service.ts"),
      "utf8",
    ).split("\n");
    expect(lines.length).toBeGreaterThan(4_000);
    const blocks = [0, 1_500, 3_000, 4_500].map((start) =>
      lines.slice(start, start + 1_500).join("\n"),
    );
    const tokenizeFile = () => blocks.map((block) => tokenizeCode(block, "typescript"));
    tokenizeFile();

    const times = Array.from({ length: 5 }, () => {
      const start = performance.now();
      const results = tokenizeFile();
      const elapsed = performance.now() - start;
      expect(results.every((runs) => runs !== null)).toBe(true);
      return elapsed;
    });

    expect(Math.min(...times)).toBeLessThan(20);
  });
});

describe("tokenizeCode, when the highlighter fails", () => {
  it("returns null, so the block shows plain, and logs nothing", async () => {
    vi.resetModules();
    vi.doMock("@pierre/highlights", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@pierre/highlights")>()),
      codeToTokens: () => {
        throw new Error("The tokenizer failed.");
      },
    }));
    const { tokenizeCode: tokenizeWithFailure } = await import("./highlighter");
    const spies = spyOnConsole();

    expect(tokenizeWithFailure("const a = 1;", "ts")).toBeNull();

    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    vi.doUnmock("@pierre/highlights");
  });
});
