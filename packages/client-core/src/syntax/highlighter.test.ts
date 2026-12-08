import { tokenNames } from "@pierre/highlights";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SCOPES_BY_COLOR, tokenizeCode, type SyntaxRun } from "./highlighter";

const spyOnConsole = () =>
  (["log", "info", "warn", "error", "debug"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => undefined),
  );

const joinRuns = (runs: ReadonlyArray<SyntaxRun>) => runs.map((run) => run.text).join("");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("tokenizeCode", () => {
  it("colours TypeScript with --syn-* tokens, merges adjacent runs, handles case-insensitive languages, and covers all highlighter scopes", () => {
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

    expect(tokenizeCode("const a = 1;", "TypeScript")).not.toBeNull();

    const merged = tokenizeCode("a + b\nc + d", "ts")!;
    expect(
      merged.every((run, index) => index === 0 || run.color !== merged[index - 1]!.color),
    ).toBe(true);
    expect(merged.some((run) => run.color === undefined)).toBe(true);
    expect(merged.some((run) => run.color === "var(--syn-foreground)")).toBe(false);

    expect(Object.values(SCOPES_BY_COLOR).flat().sort()).toEqual([...tokenNames].sort());
  });

  it("returns null silently for unsupported/oversized/CRLF inputs and enforces line and run limits", () => {
    const spies = spyOnConsole();
    const skipped: ReadonlyArray<readonly [string, string, string | undefined]> = [
      ["no language", "const a = 1;", undefined],
      ["unknown language", "const a = 1;", "not-a-language"],
      ["ansi", "\u001b[31mred\u001b[0m", "ansi"],
      ["plain text", "just words", "text"],
      ["over 2,000 lines", "let a = 1;\n".repeat(2_001), "ts"],
      ["over 200 KiB", `const a = "${"é".repeat(102_400)}";`, "ts"],
      ["CRLF", "const a = 1;\r\nconst b = 2;\r\n", "ts"],
    ];
    for (const [label, text, language] of skipped) {
      expect(tokenizeCode(text, language), label).toBeNull();
    }

    const line = `${"1,".repeat(15)}\n`;
    expect(tokenizeCode(line.repeat(700), "json")).toBeNull();
    expect(tokenizeCode(line.repeat(600), "json")).not.toBeNull();
    expect(tokenizeCode("let a = 1;\n".repeat(1_999) + "let a = 1;", "ts")).not.toBeNull();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("returns null and logs nothing when the highlighter throws", async () => {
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
