import { describe, expect, it } from "vitest";

import {
  escapeSkillReferences,
  findSkillReferences,
  isSkillReferencePrefix,
} from "./skill-reference";

/** Measures how long one scan of `text` takes, in milliseconds. */
const timeScan = (text: string): number => {
  const startedAt = performance.now();
  findSkillReferences(text);
  return performance.now() - startedAt;
};

/** Measures the time of one scan of `text` as the best of a few, in milliseconds. */
const timeBestScan = (text: string): number =>
  Math.min(...Array.from({ length: 5 }, () => timeScan(text)));

/** The largest ratio of scan times that still counts as linear growth. See `measureGrowth`. */
const maxLinearGrowth = 64;

/**
 * Measures how the scan time of a text grows when the text becomes 16 times as long. A linear
 * scan gives a ratio near 16 and a quadratic one near 256, so a bound of `maxLinearGrowth`
 * leaves a factor of four of noise on each side.
 */
const measureGrowth = (build: (size: number) => string): number => {
  const timingMs = 8;
  const minRounds = 5;
  const maxRounds = 40;
  const smallText = build(20_000);
  const largeText = build(20_000 * 16);
  const scansPerTiming = (text: string) => Math.ceil(timingMs / Math.max(timeBestScan(text), 0.01));
  const smallScans = scansPerTiming(smallText);
  const largeScans = scansPerTiming(largeText);
  const timeBatch = (text: string, scans: number) => {
    const startedAt = process.cpuUsage();
    for (let scan = 0; scan < scans; scan += 1) findSkillReferences(text);
    const used = process.cpuUsage(startedAt);
    return (used.user + used.system) / 1000 / scans;
  };

  let bestSmall = Infinity;
  let bestLarge = Infinity;
  let ratio = Infinity;
  for (let round = 1; round <= maxRounds; round += 1) {
    bestSmall = Math.min(bestSmall, timeBatch(smallText, smallScans));
    bestLarge = Math.min(bestLarge, timeBatch(largeText, largeScans));
    ratio = bestLarge / bestSmall;
    if (round >= minRounds && ratio < maxLinearGrowth) break;
  }
  return ratio;
};

const listReferenceNames = (text: string) =>
  findSkillReferences(text).map((reference) => reference.name);

const assertCases = (cases: ReadonlyArray<readonly [string, ReadonlyArray<string>]>) => {
  for (const [text, names] of cases) {
    expect(listReferenceNames(text), JSON.stringify(text)).toEqual(names);
  }
};

describe("findSkillReferences", () => {
  it("recognizes where a token may start", () => {
    assertCases([
      ["$review", ["review"]],
      ["run $review", ["review"]],
      ["first\n$review", ["review"]],
      ["first\r\n$review", ["review"]],
      ["a\t$review", ["review"]],
      ["a\u00a0$review", ["review"]],
      ["x$foo", []],
      ["a`$foo", []],
      ["($foo)", []],
    ]);
  });

  it("enforces what a name is made of", () => {
    assertCases([
      ["$", []],
      ["$ review", []],
      // A name may start with a digit when each of its parts holds a letter.
      ["$20", []],
      ["$1.50", []],
      ["$2024", []],
      ["$20:foo", []],
      ["$foo:20", []],
      ["$foo::bar", []],
      ["$3d-modeling", ["3d-modeling"]],
      ["$3d:release", ["3d:release"]],
      ["$webshop:3d-modeling", ["webshop:3d-modeling"]],
      ["$5k", ["5k"]],
      ["$-a", []],
      ["$:a", []],
      ["$_a", []],
      ["$é", []],
      ["$Review", ["Review"]],
      ["$a", ["a"]],
      ["$code-review", ["code-review"]],
      ["$review2", ["review2"]],
      ["$webshop:release-checklist", ["webshop:release-checklist"]],
      ["$a-b:c-d", ["a-b:c-d"]],
    ]);
  });

  it("stops a name at trailing punctuation or delimiters", () => {
    assertCases([
      ["run $review: now", ["review"]],
      ["$review:", ["review"]],
      ["$review-", ["review"]],
      ["$review:-:", ["review"]],
      ["$webshop:", ["webshop"]],
      ["$review.", ["review"]],
      ["$review,", ["review"]],
      ["($review) and $other!", ["other"]],
      ["$foo$bar", ["foo"]],
      ["$foo/bar", ["foo"]],
    ]);
  });

  it("reports exact start and end offsets for single, multiple, and empty inputs", () => {
    expect(findSkillReferences("run $review: now")).toEqual([
      { name: "review", start: 4, end: 11 },
    ]);

    const text = "use $a then\n$webshop:release-checklist and $b-c.";
    expect(findSkillReferences(text)).toEqual([
      { name: "a", start: 4, end: 6 },
      { name: "webshop:release-checklist", start: 12, end: 38 },
      { name: "b-c", start: 43, end: 47 },
    ]);
    for (const { name, start, end } of findSkillReferences(text)) {
      expect(text.slice(start, end)).toBe(`$${name}`);
    }

    expect(findSkillReferences("")).toEqual([]);
  });

  it("ignores references inside inline code spans and respects paragraph breaks", () => {
    assertCases([
      ["`$foo`", []],
      ["run `$foo` now", []],
      ["run ``$foo`` now", []],
      ["run ``a ` $foo`` now", []],
      ["`$a` $b `$c`", ["b"]],
      ["$a `$b` $c", ["a", "c"]],
      ["`a\n$foo`", []],
      // An unmatched backtick run is plain text.
      ["` $foo", ["foo"]],
      ["run ` $foo", ["foo"]],
      // Runs of different lengths do not close each other.
      ["`` $foo `", ["foo"]],
      ["`` $foo ```", ["foo"]],
      // The first run pairs with the next run of the same length.
      ["`a` $foo `b`", ["foo"]],
      ["`a $foo ``b`` $bar `", []],
      // A span never reaches across a blank line.
      ["a ` b\n\n$foo ` c", ["foo"]],
      ["a ` b\n \t \n$foo ` c", ["foo"]],
      ["a ` b\r\n\r\n$foo ` c", ["foo"]],
      ["`a\n\n$foo\n\nb`", ["foo"]],
      ["`a\n$foo\nb`", []],
    ]);
  });

  it("ignores references inside fenced code blocks", () => {
    assertCases([
      ["```\n$foo\n```", []],
      ["~~~\n$foo\n~~~", []],
      ["```ts\n$foo\n```", []],
      ["   ```\n$foo\n   ```", []],
      ["````\n$foo\n```\n$bar\n`````", []],
      ["~~~~\n$foo\n~~~\n$bar\n~~~~~~", []],
      ["$a\n```\n$b\n```\n$c", ["a", "c"]],
      // The token on the line right after the closing fence is text again.
      ["```\n$foo\n```\n$bar", ["bar"]],
      ["```\n$foo\n```  \n$bar", ["bar"]],
      // An unclosed fence runs to the end of the text.
      ["$a\n```\n$b\n$c", ["a"]],
      ["$a\n~~~\n$b", ["a"]],
      // A fence of the other character, or a shorter one, does not close.
      ["```\n$foo\n~~~\n$bar", []],
      ["````\n$foo\n```\n$bar", []],
      // A closing fence has nothing after it.
      ["```\n$foo\n``` x\n$bar", []],
      // Four spaces of indent is not a fence.
      ["    ```\n$foo", ["foo"]],
      ["```\n$foo\n    ```\n$bar", []],
      // A fence needs three characters: two backticks are an unmatched run here.
      ["``\n$foo", ["foo"]],
      // A backtick fence has no backtick in its info string: this is an inline span.
      ["```x``` $foo", ["foo"]],
      ["```$foo``` $bar", ["bar"]],
      ["~~~ `x`\n$foo\n~~~", []],
      // A fence line inside text is not a fence.
      ["a ```\n$foo", ["foo"]],
      // An inline span cannot reach across a fence.
      ["a ` b\n```\nx\n```\n$foo ` c", ["foo"]],
      // CRLF line endings.
      ["```\r\n$foo\r\n```\r\n$bar", ["bar"]],
      ["```\r\n$foo\r\n```", []],
    ]);
  });

  it("handles fenced code blocks inside block quotes and list items", () => {
    assertCases([
      // A fence in a block quote.
      ["> ```js\n> $review\n> ````", []],
      [">```\n>$review\n>```", []],
      ["> ```\n> $a\n> ```\n> $b", ["b"]],
      ["> ```\n> $a\n> ```\n$b", ["b"]],
      ["$a\n> ```\n> $b\n> ```\n$c", ["a", "c"]],
      // The quote ends at a line without `>`, and the fence with it.
      ["> ```\n> $a\n$b", ["b"]],
      ["> ```\n> $a\n\n$b", ["b"]],
      // A fence in a list item.
      ["- ```js\n  $review\n  ```", []],
      ["- ```\n  $a\n  ```\n  $b", ["b"]],
      ["- item\n  ```\n  $a\n  ```\n- $b", ["b"]],
      ["1. item\n   ```\n   $a\n\n   $b\n   ```\n$c", ["c"]],
      // The item ends at a line that is not indented, and the fence with it.
      ["- ```\n  $a\n$b", ["b"]],
      // The closing fence follows the opening one's rules inside a container too.
      ["- ```\n  $a\n  ``\n  $b\n  ```\n$c", ["c"]],
      ["> ```\n> $a\n> ~~~\n> $b", []],
      ["> ```\n> $a\n> ``` x\n> $b", []],
      // Containers nest.
      ["> - ```\n>   $a\n>   ```\n>   $b", ["b"]],
      ["- > ```\n  > $a\n  > ```\n  > $b", ["b"]],
      // A fence that starts a list item with no content line before it.
      ["-\n  ```\n  $a\n  ```", []],
    ]);
  });

  it("handles indented code blocks", () => {
    assertCases([
      ["    $deploy", []],
      ["\t$deploy", []],
      ["text\n\n    $deploy", []],
      ["text\n\n    a\n\n    $deploy", []],
      ["    a\n    $deploy\nafter $b", ["b"]],
      ["    a\n$deploy", ["deploy"]],
      ["# Title\n    $deploy", []],
      // An indented line cannot interrupt a paragraph.
      ["text\n    $deploy", ["deploy"]],
      ["text $a\n    $deploy", ["a", "deploy"]],
      // Three spaces are not enough.
      ["   $deploy", ["deploy"]],
      // Inside a block quote and a list item the indent counts from the container.
      ["> text\n>\n>     $deploy", []],
      ["> $deploy", ["deploy"]],
      ["- item\n\n      $deploy", []],
      ["- item\n    $deploy", ["deploy"]],
      ["-     $deploy", []],
      // An indented fence marker is code, so what follows it is text again.
      ["    ```\n$foo", ["foo"]],
      // Code ends where a block that is not code starts.
      ["    a\n\n$foo\n\n    $bar", ["foo"]],
    ]);
  });

  it("stops inline code spans at block boundaries", () => {
    assertCases([
      // A heading is a block of its own: the backticks around it do not pair.
      ["` $review\n# heading `", ["review"]],
      ["` a\n# heading `b` $review", ["review"]],
      // A heading can hold a span of its own.
      ["# `$review`", []],
      // Each list item and each block quote is a block of its own.
      ["- ` $review\n- end `", ["review"]],
      ["> ` $review\n\n> end `", ["review"]],
      ["` $review\n> end `", ["review"]],
      ["- ` $review\n  > end `", ["review"]],
      // A thematic break and a setext underline end the paragraph too.
      ["` $review\n***\nend `", ["review"]],
      ["` $review\n- - -\nend `", ["review"]],
      ["` $review\n===\nend `", ["review"]],
      // A line that continues the paragraph does not end it.
      ["`a\n$review\nb`", []],
      ["- `a\nb $review\n  c`", []],
    ]);
  });

  it("handles lazy continuation lines", () => {
    assertCases([
      // The `a` line continues the paragraph, so the quote or list item stays open around it.
      ["> ` $review\na\n> `", []],
      ["- ` $review\na\n- `", ["review"]],
      ["- ` $review\na\n  `", []],
      ["1. ` $review\na\n   `", []],
      ["> - ` $review\n> a\n>   `", []],
      ["> - ` $review\n> a\n> `", []],
      ["> ` $review\na\nb\n> `", []],
      ["> a\n` $review\n> `", []],
      // The item stays open: after the blank line 4 spaces are 2 more than its content, not code.
      ["- a\nb\n\n    $review", ["review"]],
      ["- a\nb\n\n      $review", []],
      // A quote that stays open keeps its code too: the line after the paragraph needs `>` again.
      ["> ` $a\nb\n>\n> ` $review", ["a", "review"]],
      // A line that starts another block is not a continuation, so the quote or item ends.
      ["> ` $review\n- a\n> `", ["review"]],
      ["> ` $review\n# a\n> `", ["review"]],
      ["> ` $review\n***\n> `", ["review"]],
      ["> ` $review\n```\n> `", ["review"]],
      ["> ` $review\n> a\n\n> `", ["review"]],
      ["> ` $review\n\na\n> `", ["review"]],
      // After a fence or indented code there is no paragraph to continue.
      ["> ```\n> x\n> ```\n` $review\n> `", ["review"]],
      ["> ```\n> x\n` $review\n> `", ["review"]],
      [">     code\n` $review\n> `", ["review"]],
      ["- ```\n  x\n` $review\n- `", ["review"]],
      // An indented line cannot start a code block inside a paragraph, so it continues it lazily.
      ["> ` $review\n    a\n> `", []],
    ]);
  });

  it("handles empty list items and list items that cannot interrupt a paragraph", () => {
    assertCases([
      // An item can start with one blank line at most: `-` and a blank line leave the item.
      ["- a\nb\n-\n\n    $review", []],
      ["- a\nb\n-\t\n\n\t$review", []],
      ["- a\r\nb\r\n-\r\n\r\n    $review", []],
      ["-\n\n    $review", []],
      ["1.\n\n    $review", []],
      // An item that has content survives a blank line, so 4 spaces are 2 beyond its content.
      ["-\n  a\n\n    $review", ["review"]],
      ["- a\n\n    $review", ["review"]],
      // The first line after the empty item can still be its content.
      ["-\n  ```\n  $review\n  ```", []],
      // An empty item, or a number other than 1, continues the paragraph.
      ["` $review\n2. `", []],
      ["` $review\n*\n`", []],
      ["` $review\n-\n`", ["review"]],
      ["`\n2. $review`", []],
      ["a\n2.     $review", ["review"]],
      // A number 1 and an item with content start a new block.
      ["` $review\n1. `", ["review"]],
      ["` $review\n- a`", ["review"]],
      // A quote or an item opened first makes the item start inside a fresh block.
      ["` $review\n> 2. `", ["review"]],
      // A line that is not in the paragraph's quote starts a new block, whatever its number.
      ["> ` $review\n2. `", ["review"]],
      ["- ` $review\n2. `", ["review"]],
    ]);
  });

  it("ends paragraphs at headings, thematic breaks, and setext underlines", () => {
    assertCases([
      ["---\n    $review", []],
      ["***\n    $review", []],
      ["- - -\n    $review", []],
      ["text\n===\n    $review", []],
      ["text\n---\n    $review", []],
      ["text\n-\n    $review", []],
      ["text\n  ===  \n    $review", []],
      ["# heading\n    $review", []],
      ["###### heading\n    $review", []],
      ["> text\n> ===\n>     $review", []],
      // Without the end of a paragraph the indented line continues the text.
      ["text\n    $review", ["review"]],
      ["text\n====x\n    $review", ["review"]],
      ["text\n#hashtag\n    $review", ["review"]],
      // Four spaces make an underline into text.
      ["text\n    ===\n$review", ["review"]],
      // A lazy line is not an underline of the paragraph in the quote.
      ["> text\n===\n    $review", ["review"]],
    ]);
  });

  it("handles tabs, escaped backticks, and mixed line endings", () => {
    assertCases([
      // Tabs
      [">\t```\n> $review\n>\t```", []],
      [">\t```\n> $review\n>\t```\n> $after", ["after"]],
      ["-\t```\n    $review\n    ```", []],
      ["- \t```\n    $review\n    ```", []],
      [">\t\t$review", []],
      ["a\t\t$review", ["review"]],
      ["ab\t    $review", ["review"]],
      // Escaped backticks
      ["\\` $review \\`", ["review"]],
      ["\\\\\\` $review \\`", ["review"]],
      ["\\\\` $review `", []],
      ["\\`` $review `", []],
      ["\\`` $review ``", ["review"]],
      ["`\\` $review", ["review"]],
      ["`$a \\` $review `", ["review"]],
      ["\\$review `$b`", []],
      // Line endings
      ["```\r$review\r```\r$after", ["after"]],
      ["```\r\n$review\r\n```\r\n$after", ["after"]],
      ["```\r\n$review\n```\r$after", ["after"]],
      ["a ` b\r\r$review ` c", ["review"]],
      ["text\r\r    $review", []],
      ["---\r    $review", []],
      ["`a\r$review\rb`", []],
      ["```\r\n$review\r\n```\r\n    $after", []],
    ]);
  });

  it("scans adversarial inputs in time that grows less than quadratically", () => {
    const shapes: ReadonlyArray<readonly [string, (size: number) => string]> = [
      ["a name with a dash inside", (size) => `$a${"-".repeat(size)}b`],
      ["a name with a colon inside", (size) => `$a${":".repeat(size)}b`],
      ["a fence line of backticks and a CR", (size) => `${"`".repeat(size)}\r $review`],
      ["a fence line of tildes and a CR", (size) => `${"~".repeat(size)}\r $review`],
      ["a closing fence line of backticks", (size) => `\`\`\`\n${"`".repeat(size)} x`],
      ["lines that end in a lone CR", (size) => "$a\r".repeat(size / 3)],
      ["a line of tabs", (size) => `${"\t".repeat(size)}$review`],
      ["a line of spaces and a letter", (size) => `${" ".repeat(size)}x`],
      ["a line of dashes and spaces", (size) => `${"- ".repeat(size / 2)}x`],
      ["escaped backticks", (size) => "\\` ".repeat(size / 3)],
      ["backslashes before a backtick", (size) => `${"\\".repeat(size)}\``],
      ["many headings", (size) => `${"#\n".repeat(size / 2)} $review`],
      ["many paragraphs split by blank lines", (size) => `${"a\n\n".repeat(size / 3)} $review`],
      ["many list items", (size) => `${"- a\n".repeat(size / 4)} $review`],
      ["many lazy continuation lines", (size) => `> a\n${"b\n".repeat(size / 2)}> $review`],
      ["runs of rising length", (size) => "`a ".repeat(size / 3) + "``".repeat(size / 4)],
    ];
    for (const [label, build] of shapes) {
      expect(measureGrowth(build), label).toBeLessThan(maxLinearGrowth);
    }
  });
});

describe("isSkillReferencePrefix", () => {
  it("accepts valid prefixes and rejects invalid ones", () => {
    const cases: ReadonlyArray<readonly [string, boolean]> = [
      ["", true],
      ["r", true],
      ["re", true],
      ["Re", true],
      ["code-review", true],
      ["webshop:", true],
      ["webshop:release-", true],
      ["a1", true],
      ["2", true],
      ["3d-modeling", true],
      ["20", true],
      ["-", false],
      [":", false],
      ["re view", false],
      ["re.", false],
      ["re\n", false],
      ["é", false],
      ["$", false],
    ];
    for (const [typed, expected] of cases) {
      expect(isSkillReferencePrefix(typed), JSON.stringify(typed)).toBe(expected);
    }
  });
});

describe("escapeSkillReferences", () => {
  it("escapes references, leaves non-references and code untouched, and respects filters", () => {
    const escapedCases: ReadonlyArray<readonly [string, string]> = [
      ["$review", "\\$review"],
      ["run $review now", "run \\$review now"],
      ["$webshop:release-checklist", "\\$webshop:release-checklist"],
      ["first\n$review\r\n$other", "first\n\\$review\r\n\\$other"],
      ["$review $review", "\\$review \\$review"],
      ["$review: now", "\\$review: now"],
      ["- $review\n> $other", "- \\$review\n> \\$other"],
      ["$foo$bar", "\\$foo$bar"],
      ["`$a` $b\n\n```\n$c\n```\n$d", "`$a` \\$b\n\n```\n$c\n```\n\\$d"],
    ];
    for (const [text, escaped] of escapedCases) {
      expect(escapeSkillReferences(text), JSON.stringify(text)).toBe(escaped);
    }

    const unchanged = [
      "",
      "plain text",
      "costs $20 or $1.50",
      "x$review",
      "($review)",
      "a `$review` b",
      "```\n$review\n```",
      "    $review",
      "already \\$review",
      "$ review",
      "$-a",
    ];
    for (const text of unchanged) {
      expect(escapeSkillReferences(text), JSON.stringify(text)).toBe(text);
    }

    expect(escapeSkillReferences("$a $b $c", ({ name }) => name !== "b")).toBe("\\$a $b \\$c");
    expect(escapeSkillReferences("$a $b", () => false)).toBe("$a $b");
  });

  it("leaves no unescaped references and changes nothing else", () => {
    const samples = [
      "$a $b $c",
      "$a\n$b",
      "> $a\n> $b\n>\n>     $c",
      "- $a\n  - $b\n\n      $c",
      "1. $a\n   ```\n   $b\n   ```\n   $c",
      "`` $a ` $b `` $c",
      "```\n$a\n``` $b\n$c\n```\n$d",
      "~~~\n$a\n```\n$b\n~~~\n$c",
      "para\n    $a\n\n    $b\n\n$c",
      "\t$a\n\n\t$b",
      "$a:$b $c-$d $e::f $3d:release $20 $x",
      "\\$a \\\\$b $c\\ $d",
      "$ $a $\n$b",
      "`$a\n\n$b`\n$c",
    ];
    for (const text of samples) {
      const escaped = escapeSkillReferences(text);
      expect(findSkillReferences(escaped), JSON.stringify(text)).toEqual([]);
      const backslashes = findSkillReferences(text).map(({ start }, index) => start + index);
      expect(
        [...escaped].filter((_, index) => !backslashes.includes(index)).join(""),
        JSON.stringify(text),
      ).toBe(text);
    }
  });
});
