/**
 * Tests `parseMarkdown`, which turns the markdown in a message into the tree
 * both apps draw. Each test gives a small input and the whole tree it parses to.
 */
import { findSkillReferences } from "@hercule/contract";
import { describe, expect, it } from "vitest";
import {
  MarkdownTooDeepError,
  parseMarkdown,
  type ColumnAlignment,
  type MarkdownBlock,
  type MarkdownInline,
  type MarkdownTableCell,
} from "./markdown";

const text = (value: string): MarkdownInline => ({ type: "text", text: value });

const paragraph = (...children: MarkdownInline[]): MarkdownBlock => ({
  type: "paragraph",
  children,
});

/** A table cell of one column, as a markdown table makes it. */
const cell = (children: MarkdownInline[], align: ColumnAlignment): MarkdownTableCell => ({
  children,
  columnSpan: 1,
  align,
});

/** The tree of a document with these blocks and no footnotes. */
const blocks = (...expected: MarkdownBlock[]) => ({ blocks: expected, footnotes: [] });

describe("parseMarkdown blocks", () => {
  it("parses paragraphs, headings, blockquotes, thematic breaks, and tables", () => {
    expect(parseMarkdown("Hello there.")).toEqual(blocks(paragraph(text("Hello there."))));

    expect(
      parseMarkdown("# One\n\n## Two\n\n### Three\n\n#### Four\n\n##### Five\n\n###### Six"),
    ).toEqual(
      blocks(
        { type: "heading", depth: 1, children: [text("One")] },
        { type: "heading", depth: 2, children: [text("Two")] },
        { type: "heading", depth: 3, children: [text("Three")] },
        { type: "heading", depth: 4, children: [text("Four")] },
        { type: "heading", depth: 5, children: [text("Five")] },
        { type: "heading", depth: 6, children: [text("Six")] },
      ),
    );

    expect(parseMarkdown("> quoted\n>\n> - item")).toEqual(
      blocks({
        type: "blockquote",
        children: [
          paragraph(text("quoted")),
          {
            type: "list",
            start: undefined,
            loose: false,
            items: [{ children: [paragraph(text("item"))] }],
          },
        ],
      }),
    );

    expect(parseMarkdown("a\n\n---\n\nb")).toEqual(
      blocks(paragraph(text("a")), { type: "rule" }, paragraph(text("b"))),
    );

    expect(parseMarkdown("| a | b | c | d |\n|:--|:-:|--:|---|\n| 1 | 2 | 3 | **4** |")).toEqual(
      blocks({
        type: "table",
        header: [
          cell([text("a")], "left"),
          cell([text("b")], "center"),
          cell([text("c")], "right"),
          cell([text("d")], undefined),
        ],
        rows: [
          [
            cell([text("1")], "left"),
            cell([text("2")], "center"),
            cell([text("3")], "right"),
            cell([{ type: "strong", children: [text("4")] }], undefined),
          ],
        ],
      }),
    );
  });

  it("parses tight, numbered, loose, nested, and task lists", () => {
    expect(parseMarkdown("- a\n- b")).toEqual(
      blocks({
        type: "list",
        start: undefined,
        loose: false,
        items: [{ children: [paragraph(text("a"))] }, { children: [paragraph(text("b"))] }],
      }),
    );

    expect(parseMarkdown("3. a\n4. b")).toEqual(
      blocks({
        type: "list",
        start: 3,
        loose: false,
        items: [{ children: [paragraph(text("a"))] }, { children: [paragraph(text("b"))] }],
      }),
    );

    expect(parseMarkdown("0. a")).toEqual(
      blocks({
        type: "list",
        start: 0,
        loose: false,
        items: [{ children: [paragraph(text("a"))] }],
      }),
    );

    expect(parseMarkdown("- a\n\n- b")).toEqual(
      blocks({
        type: "list",
        start: undefined,
        loose: true,
        items: [{ children: [paragraph(text("a"))] }, { children: [paragraph(text("b"))] }],
      }),
    );

    expect(parseMarkdown("- a\n  1. b")).toEqual(
      blocks({
        type: "list",
        start: undefined,
        loose: false,
        items: [
          {
            children: [
              paragraph(text("a")),
              {
                type: "list",
                start: 1,
                loose: false,
                items: [{ children: [paragraph(text("b"))] }],
              },
            ],
          },
        ],
      }),
    );

    expect(parseMarkdown("- [x] done\n- [ ] open")).toEqual(
      blocks({
        type: "list",
        start: undefined,
        loose: false,
        items: [
          { children: [paragraph({ type: "checkbox", checked: true }, text("done"))] },
          { children: [paragraph({ type: "checkbox", checked: false }, text("open"))] },
        ],
      }),
    );

    expect(parseMarkdown("- [x] done\n\n- [ ] open\n\n  more")).toEqual(
      blocks({
        type: "list",
        start: undefined,
        loose: true,
        items: [
          { children: [paragraph({ type: "checkbox", checked: true }, text("done"))] },
          {
            children: [
              paragraph({ type: "checkbox", checked: false }, text("open")),
              paragraph(text("more")),
            ],
          },
        ],
      }),
    );

    expect(parseMarkdown("- [ ] a\n  - b")).toEqual(
      blocks({
        type: "list",
        start: undefined,
        loose: false,
        items: [
          {
            children: [
              paragraph({ type: "checkbox", checked: false }, text("a")),
              {
                type: "list",
                start: undefined,
                loose: false,
                items: [{ children: [paragraph(text("b"))] }],
              },
            ],
          },
        ],
      }),
    );

    expect(parseMarkdown("- [ ]")).toEqual(
      blocks({
        type: "list",
        start: undefined,
        loose: false,
        items: [{ children: [paragraph(text("[ ]"))] }],
      }),
    );
  });

  it("parses fenced, indented, and HTML code blocks with language and whitespace rules", () => {
    expect(parseMarkdown("```ts\nconst a = 1 &amp; 2;\n\nb();\n```")).toEqual(
      blocks({ type: "code", text: "const a = 1 &amp; 2;\n\nb();", language: "ts" }),
    );

    expect(parseMarkdown("```ts\na\n```")).toEqual(
      blocks({ type: "code", text: "a", language: "ts" }),
    );
    expect(parseMarkdown('~~~ ts  title="a.ts"\na\n~~~')).toEqual(
      blocks({ type: "code", text: "a", language: "ts" }),
    );
    expect(parseMarkdown("```c&#43;&#43; x\na\n```")).toEqual(
      blocks({ type: "code", text: "a", language: "c++" }),
    );
    // Character references are decoded before the info string is trimmed and split.
    for (const info of ["ts&#32;extra", "&#32;ts", "&#9;ts", "&nbsp;ts"]) {
      expect(parseMarkdown(`\`\`\`${info}\na\n\`\`\``)).toEqual(
        blocks({ type: "code", text: "a", language: "ts" }),
      );
    }

    for (const markdown of ["```\na\n```", "```  \na\n```", "    a", "<pre>a</pre>"]) {
      expect(parseMarkdown(markdown)).toStrictEqual(blocks({ type: "code", text: "a" }));
    }

    expect(parseMarkdown("    a &lt; b")).toEqual(blocks({ type: "code", text: "a &lt; b" }));
    expect(parseMarkdown("    a\n")).toEqual(blocks({ type: "code", text: "a" }));
    expect(parseMarkdown("    a\n\n      b\n")).toEqual(blocks({ type: "code", text: "a\n\n  b" }));
    expect(parseMarkdown("    a\n    \n")).toEqual(blocks({ type: "code", text: "a" }));
    expect(parseMarkdown("- a\n\n      code\n")).toEqual(
      blocks({
        type: "list",
        start: undefined,
        loose: true,
        items: [{ children: [paragraph(text("a")), { type: "code", text: "code" }] }],
      }),
    );

    expect(parseMarkdown("```\na\n```\n")).toEqual(blocks({ type: "code", text: "a" }));
    expect(parseMarkdown("```\na\n\n```")).toEqual(blocks({ type: "code", text: "a\n" }));
    expect(parseMarkdown("<pre>a\n\n</pre>")).toEqual(blocks({ type: "code", text: "a" }));
  });
});

describe("parseMarkdown inline elements", () => {
  it("parses links, emphasis, strong, strikethrough, inline code, and images", () => {
    expect(parseMarkdown("[docs](https://example.com/a?b=1)")).toEqual(
      blocks(
        paragraph({
          type: "link",
          href: "https://example.com/a?b=1",
          title: undefined,
          children: [text("docs")],
        }),
      ),
    );
    expect(parseMarkdown("*a*")).toEqual(
      blocks(paragraph({ type: "emphasis", children: [text("a")] })),
    );
    expect(parseMarkdown("**a**")).toEqual(
      blocks(paragraph({ type: "strong", children: [text("a")] })),
    );
    expect(parseMarkdown("~~a~~")).toEqual(
      blocks(paragraph({ type: "strikethrough", children: [text("a")] })),
    );
    expect(parseMarkdown("`a &amp; b`")).toEqual(
      blocks(paragraph({ type: "inlineCode", text: "a &amp; b" })),
    );
    expect(parseMarkdown("![A *small* cat](/cat.png)")).toEqual(
      blocks(paragraph({ type: "image", src: "/cat.png", alt: "A small cat", title: undefined })),
    );
  });

  it("turns bare URLs, angle-bracket URLs, and email addresses into links", () => {
    expect(parseMarkdown("See https://example.com/a and www.example.org.")).toEqual(
      blocks(
        paragraph(
          text("See "),
          {
            type: "link",
            href: "https://example.com/a",
            title: undefined,
            children: [text("https://example.com/a")],
          },
          text(" and "),
          {
            type: "link",
            href: "http://www.example.org",
            title: undefined,
            children: [text("www.example.org")],
          },
          text("."),
        ),
      ),
    );

    expect(parseMarkdown("<https://example.com> <me@example.com>")).toEqual(
      blocks(
        paragraph(
          {
            type: "link",
            href: "https://example.com",
            title: undefined,
            children: [text("https://example.com")],
          },
          text(" "),
          {
            type: "link",
            href: "mailto:me@example.com",
            title: undefined,
            children: [text("me@example.com")],
          },
        ),
      ),
    );
  });
});

describe("parseMarkdown line breaks", () => {
  it("handles soft, hard, and breaks-option line breaks per call", () => {
    expect(parseMarkdown("one\ntwo")).toEqual(blocks(paragraph(text("one\ntwo"))));
    expect(parseMarkdown("one\ntwo", { breaks: true })).toEqual(
      blocks(paragraph(text("one"), { type: "break" }, text("two"))),
    );

    const expectedHard = blocks(paragraph(text("one"), { type: "break" }, text("two")));
    expect(parseMarkdown("one  \ntwo")).toEqual(expectedHard);
    expect(parseMarkdown("one  \ntwo", { breaks: true })).toEqual(expectedHard);

    // Uses the breaks value of each call, not of an earlier one.
    parseMarkdown("one\ntwo", { breaks: true });
    expect(parseMarkdown("one\ntwo")).toEqual(blocks(paragraph(text("one\ntwo"))));
  });
});

/** A reference to the footnote with this number. */
const reference = (number: number, isFirstReference = true): MarkdownInline => ({
  type: "footnoteReference",
  number,
  isFirstReference,
});

/** The back reference that ends the footnote with this number. */
const backReference = (number: number): MarkdownInline => ({
  type: "footnoteBackReference",
  number,
});

describe("parseMarkdown footnotes", () => {
  it("numbers footnotes by first reference, handles repeat/unused/missing/case-insensitive/duplicate labels, and chains", () => {
    expect(parseMarkdown("a[^b] c[^a]\n\n[^a]: Alpha.\n[^b]: Bravo.")).toEqual({
      blocks: [paragraph(text("a"), reference(1), text(" c"), reference(2))],
      footnotes: [
        { number: 1, children: [paragraph(text("Bravo."), backReference(1))] },
        { number: 2, children: [paragraph(text("Alpha."), backReference(2))] },
      ],
    });

    expect(parseMarkdown("a[^1] b[^1]\n\n> c[^1]\n\n[^1]: One.")).toEqual({
      blocks: [
        paragraph(text("a"), reference(1), text(" b"), reference(1, false)),
        { type: "blockquote", children: [paragraph(text("c"), reference(1, false))] },
      ],
      footnotes: [{ number: 1, children: [paragraph(text("One."), backReference(1))] }],
    });

    expect(parseMarkdown("a[^1]\n\n[^1]: Used.\n[^2]: Unused.")).toEqual({
      blocks: [paragraph(text("a"), reference(1))],
      footnotes: [{ number: 1, children: [paragraph(text("Used."), backReference(1))] }],
    });

    expect(parseMarkdown("text\n\n[^a]: A with [^b].\n[^b]: B.")).toEqual(
      blocks(paragraph(text("text"))),
    );

    expect(parseMarkdown("a[^nope]")).toEqual(blocks(paragraph(text("a[^nope]"))));

    expect(parseMarkdown("a[^A] b[^xY]\n\n[^a]: One.\n[^Xy]: Two.")).toEqual({
      blocks: [paragraph(text("a"), reference(1), text(" b"), reference(2))],
      footnotes: [
        { number: 1, children: [paragraph(text("One."), backReference(1))] },
        { number: 2, children: [paragraph(text("Two."), backReference(2))] },
      ],
    });

    expect(parseMarkdown("a[^1]\n\n[^1]: First.\n[^1]: Second.")).toEqual({
      blocks: [paragraph(text("a"), reference(1))],
      footnotes: [{ number: 1, children: [paragraph(text("First."), backReference(1))] }],
    });

    expect(parseMarkdown("a[^a] b[^c]\n\n[^a]: A with [^b].\n[^b]: B.\n[^c]: C.")).toEqual({
      blocks: [paragraph(text("a"), reference(1), text(" b"), reference(2))],
      footnotes: [
        {
          number: 1,
          children: [paragraph(text("A with "), reference(3), text("."), backReference(1))],
        },
        { number: 2, children: [paragraph(text("C."), backReference(2))] },
        { number: 3, children: [paragraph(text("B."), backReference(3))] },
      ],
    });

    expect(parseMarkdown("[^a]: A with [^b].\n[^b]: B.\n\nx[^a]")).toEqual({
      blocks: [paragraph(text("x"), reference(1))],
      footnotes: [
        {
          number: 1,
          children: [paragraph(text("A with "), reference(2), text("."), backReference(1))],
        },
        { number: 2, children: [paragraph(text("B."), backReference(2))] },
      ],
    });
  });

  it("places back references, resets numbering per call, and ignores references in image alt text", () => {
    expect(parseMarkdown("![a[^1]b](/i.png) c[^1]\n\n[^1]: One.")).toEqual({
      blocks: [
        paragraph(
          { type: "image", src: "/i.png", alt: "ab", title: undefined },
          text(" c"),
          reference(1),
        ),
      ],
      footnotes: [{ number: 1, children: [paragraph(text("One."), backReference(1))] }],
    });

    expect(parseMarkdown("a[^1]\n\n[^1]: First.\n\n    Second, with `code`.")).toEqual({
      blocks: [paragraph(text("a"), reference(1))],
      footnotes: [
        {
          number: 1,
          children: [
            paragraph(text("First.")),
            paragraph(
              text("Second, with "),
              { type: "inlineCode", text: "code" },
              text("."),
              backReference(1),
            ),
          ],
        },
      ],
    });

    expect(parseMarkdown("a[^1]\n\n[^1]: Intro.\n\n    ```\n    code\n    ```")).toEqual({
      blocks: [paragraph(text("a"), reference(1))],
      footnotes: [
        {
          number: 1,
          children: [
            paragraph(text("Intro.")),
            { type: "code", text: "code" },
            paragraph(backReference(1)),
          ],
        },
      ],
    });

    const first = parseMarkdown("a[^1]\n\n[^1]: One.");
    parseMarkdown("b[^x] c[^y]\n\n[^x]: X.\n[^y]: Y.");
    expect(parseMarkdown("a[^1]\n\n[^1]: One.")).toEqual(first);
  });

  it("parses footnote definition boundaries, indentation, and lazy continuations", () => {
    expect(parseMarkdown("> [^1]: One.\n\na[^1]")).toEqual(
      blocks(
        { type: "blockquote", children: [paragraph(text("[^1]: One."))] },
        paragraph(text("a[^1]")),
      ),
    );

    expect(parseMarkdown("a[^a]\n[^a]: Note")).toEqual({
      blocks: [paragraph(text("a"), reference(1))],
      footnotes: [{ number: 1, children: [paragraph(text("Note"), backReference(1))] }],
    });

    expect(parseMarkdown("a [^a]: not a definition")).toEqual(
      blocks(paragraph(text("a [^a]: not a definition"))),
    );

    const indentedExpected = {
      blocks: [paragraph(reference(1))],
      footnotes: [{ number: 1, children: [paragraph(text("Note"), backReference(1))] }],
    };
    expect(parseMarkdown("[^a]\n\n [^a]: Note")).toEqual(indentedExpected);
    expect(parseMarkdown("[^a]\n\n   [^a]: Note")).toEqual(indentedExpected);

    expect(parseMarkdown("[^a]\n\n    [^a]: Note")).toEqual(
      blocks(paragraph(text("[^a]")), { type: "code", text: "[^a]: Note" }),
    );

    expect(parseMarkdown("[^a]\n\n[^a]: first\n\tsecond\n\n\tthird")).toEqual({
      blocks: [paragraph(reference(1))],
      footnotes: [
        {
          number: 1,
          children: [paragraph(text("first\nsecond")), paragraph(text("third"), backReference(1))],
        },
      ],
    });

    expect(parseMarkdown("[^a]\n\n[^a]: first\nlazy continuation")).toEqual({
      blocks: [paragraph(reference(1))],
      footnotes: [
        {
          number: 1,
          children: [paragraph(text("first\nlazy continuation"), backReference(1))],
        },
      ],
    });

    expect(parseMarkdown("[^a]\n\n[^a]: first\n    second\nthird")).toEqual({
      blocks: [paragraph(reference(1))],
      footnotes: [
        { number: 1, children: [paragraph(text("first\nsecond\nthird"), backReference(1))] },
      ],
    });

    expect(parseMarkdown("[^a]\n\n[^a]: note\n#hashtag")).toEqual({
      blocks: [paragraph(reference(1))],
      footnotes: [{ number: 1, children: [paragraph(text("note\n#hashtag"), backReference(1))] }],
    });

    expect(parseMarkdown("[^a]\n\n[^a]: first\n\n    second,\ncontinued")).toEqual({
      blocks: [paragraph(reference(1))],
      footnotes: [
        {
          number: 1,
          children: [
            paragraph(text("first")),
            paragraph(text("second,\ncontinued"), backReference(1)),
          ],
        },
      ],
    });

    for (const [label, source] of [
      ["a code fence", "[^unused]: ```\n    example\nIMPORTANT"],
      ["HTML", "[^unused]: note\n    <div>\nIMPORTANT"],
      ["indented code after a blank line", "[^unused]: note\n\n        code\nIMPORTANT"],
      ["a heading underline", "[^unused]: note\n    ===\nIMPORTANT"],
      ["a table", "[^unused]: a | b\n    --- | ---\nIMPORTANT"],
    ] as const) {
      expect(parseMarkdown(source), label).toEqual(blocks(paragraph(text("IMPORTANT"))));
    }
  });

  it("rejects invalid footnote labels, escaped closing brackets, and overlong labels, and keeps non-footnote links", () => {
    for (const source of [
      "[^note 1]: IMPORTANT WARNING",
      "[^ ]: IMPORTANT WARNING",
      "[^a\tb]: IMPORTANT WARNING",
    ]) {
      expect(parseMarkdown(source), source).toEqual(blocks(paragraph(text(source))));
    }

    expect(parseMarkdown("[^a\\]: note\nIMPORTANT WARNING")).toEqual(
      blocks(paragraph(text("[^a]: note\nIMPORTANT WARNING"))),
    );

    expect(parseMarkdown("See [^a\\]b].\n\n[^unused]: note\n[^a\\]b]: IMPORTANT WARNING")).toEqual({
      blocks: [paragraph(text("See "), reference(1), text("."))],
      footnotes: [
        { number: 1, children: [paragraph(text("IMPORTANT WARNING"), backReference(1))] },
      ],
    });

    const overlongSource = `[^${"a".repeat(998)}\\*]: IMPORTANT WARNING`;
    expect(JSON.stringify(parseMarkdown(overlongSource).blocks)).toContain("IMPORTANT WARNING");

    expect(parseMarkdown("[use][^a b]\n\n[^a b]: https://example.com")).toEqual(
      blocks(
        paragraph({
          type: "link",
          href: "https://example.com",
          title: undefined,
          children: [text("use")],
        }),
      ),
    );

    expect(parseMarkdown("[^x](https://e.com)")).toEqual(
      blocks(
        paragraph({
          type: "link",
          href: "https://e.com",
          title: undefined,
          children: [text("^x")],
        }),
      ),
    );

    expect(parseMarkdown("[^a&amp;b]")).toEqual(blocks(paragraph(text("[^a&b]"))));
    expect(parseMarkdown("[^a\\*]")).toEqual(blocks(paragraph(text("[^a*]"))));
  });

  it("terminates footnotes at blank lines, headings, lists, and empty first lines, and resolves forward references", () => {
    expect(parseMarkdown("[^a]\n\n[^a]: first\n\nafter")).toEqual({
      blocks: [paragraph(reference(1)), paragraph(text("after"))],
      footnotes: [{ number: 1, children: [paragraph(text("first"), backReference(1))] }],
    });

    expect(parseMarkdown("[^a]\n\n[^a]: note\n# Heading")).toEqual({
      blocks: [paragraph(reference(1)), { type: "heading", depth: 1, children: [text("Heading")] }],
      footnotes: [{ number: 1, children: [paragraph(text("note"), backReference(1))] }],
    });

    expect(parseMarkdown("[^a]\n\n[^a]: note\n- item\n2) other")).toEqual({
      blocks: [
        paragraph(reference(1)),
        {
          type: "list",
          start: undefined,
          loose: false,
          items: [{ children: [paragraph(text("item"))] }],
        },
        { type: "list", start: 2, loose: false, items: [{ children: [paragraph(text("other"))] }] },
      ],
      footnotes: [{ number: 1, children: [paragraph(text("note"), backReference(1))] }],
    });

    expect(parseMarkdown("[^a]\n\n[^a]:\nbody")).toEqual({
      blocks: [paragraph(reference(1)), paragraph(text("body"))],
      footnotes: [{ number: 1, children: [paragraph(backReference(1))] }],
    });

    expect(parseMarkdown("- x[^a]\n\n[^a]: A with [^b].\n[^b]: B.")).toEqual({
      blocks: [
        {
          type: "list",
          start: undefined,
          loose: false,
          items: [{ children: [paragraph(text("x"), reference(1))] }],
        },
      ],
      footnotes: [
        {
          number: 1,
          children: [paragraph(text("A with "), reference(2), text("."), backReference(1))],
        },
        { number: 2, children: [paragraph(text("B."), backReference(2))] },
      ],
    });
  });
});

describe("parseMarkdown texts side by side", () => {
  it("joins adjacent text nodes split by escapes or brackets, but not across breaks, inline code, or footnotes", () => {
    expect(parseMarkdown("a\\*b **c\\*d [e\\*f](/g)** ~~h\\]i~~")).toEqual(
      blocks(
        paragraph(
          text("a*b "),
          {
            type: "strong",
            children: [
              text("c*d "),
              { type: "link", href: "/g", title: undefined, children: [text("e*f")] },
            ],
          },
          text(" "),
          { type: "strikethrough", children: [text("h]i")] },
        ),
      ),
    );

    expect(
      parseMarkdown(
        "| a\\*b |\n|---|\n| c\\*d |\n\n<details><summary>e<span>f</span></summary>\n\ng\n\n</details>\n\nx[^1]\n\n[^1]: h\\*i",
      ),
    ).toEqual({
      blocks: [
        {
          type: "table",
          header: [cell([text("a*b")], undefined)],
          rows: [[cell([text("c*d")], undefined)]],
        },
        { type: "details", summary: [text("ef")], children: [paragraph(text("g"))] },
        paragraph(text("x"), reference(1)),
      ],
      footnotes: [{ number: 1, children: [paragraph(text("h*i"), backReference(1))] }],
    });

    expect(parseMarkdown("a\\*  \nb`c`d[^1]e\n\n[^1]: f")).toEqual({
      blocks: [
        paragraph(
          text("a*"),
          { type: "break" },
          text("b"),
          { type: "inlineCode", text: "c" },
          text("d"),
          reference(1),
          text("e"),
        ),
      ],
      footnotes: [{ number: 1, children: [paragraph(text("f"), backReference(1))] }],
    });
  });
});

describe("parseMarkdown with embeddedHtml off", () => {
  it("renders block and inline HTML as plain text without decoding", () => {
    expect(
      parseMarkdown("<form><input type=password></form>\n\nafter", { embeddedHtml: false }),
    ).toEqual(
      blocks(paragraph(text("<form><input type=password></form>")), paragraph(text("after"))),
    );

    expect(parseMarkdown('a <b title="&amp;">bold</b> c', { embeddedHtml: false })).toEqual(
      blocks(paragraph(text('a <b title="&amp;">bold</b> c'))),
    );
  });
});

describe("parseMarkdown addresses", () => {
  it("strips unsafe link and image schemes while keeping safe fallback text", () => {
    expect(parseMarkdown("[x](javascript:alert(1))")).toEqual(blocks(paragraph(text("x"))));
    expect(parseMarkdown("[x](JAVASCRIPT:alert(1))")).toEqual(blocks(paragraph(text("x"))));
    expect(parseMarkdown("[x](javascript&#58;alert(1))")).toEqual(blocks(paragraph(text("x"))));
    expect(parseMarkdown("[x](&#x6A;avascript:alert(1))")).toEqual(blocks(paragraph(text("x"))));
    expect(parseMarkdown("[x](java&#9;script:alert(1))")).toEqual(blocks(paragraph(text("x"))));
    expect(parseMarkdown("[**x**](data:text/html,hi)")).toEqual(
      blocks(paragraph({ type: "strong", children: [text("x")] })),
    );
    expect(parseMarkdown("![a cat](javascript:alert(1))")).toEqual(
      blocks(paragraph(text("a cat"))),
    );
    expect(parseMarkdown("a![](javascript:alert(1))b")).toEqual(blocks(paragraph(text("ab"))));
  });

  it("keeps relative, hash, query, and allowed-scheme addresses with decoded titles and raw autolink ampersands", () => {
    expect(
      parseMarkdown(
        "[a](/docs/a:b) [b](#top) [c](?q=a:b) [d](mailto:me@example.com) [e](HTTP://example.com)",
      ),
    ).toEqual(
      blocks(
        paragraph(
          { type: "link", href: "/docs/a:b", title: undefined, children: [text("a")] },
          text(" "),
          { type: "link", href: "#top", title: undefined, children: [text("b")] },
          text(" "),
          { type: "link", href: "?q=a:b", title: undefined, children: [text("c")] },
          text(" "),
          { type: "link", href: "mailto:me@example.com", title: undefined, children: [text("d")] },
          text(" "),
          { type: "link", href: "HTTP://example.com", title: undefined, children: [text("e")] },
        ),
      ),
    );

    expect(parseMarkdown('[a](/a "T &amp; \\" x") ![b](/b.png \'tt\')')).toEqual(
      blocks(
        paragraph(
          { type: "link", href: "/a", title: 'T & " x', children: [text("a")] },
          text(" "),
          { type: "image", src: "/b.png", alt: "b", title: "tt" },
        ),
      ),
    );

    expect(parseMarkdown('[a][r]\n\n[r]: /a "Title"')).toEqual(
      blocks(paragraph({ type: "link", href: "/a", title: "Title", children: [text("a")] })),
    );

    expect(parseMarkdown("<https://e.com/?a=1&amp;b=2> https://e.com/?c=1&amp;d")).toEqual(
      blocks(
        paragraph(
          {
            type: "link",
            href: "https://e.com/?a=1&amp;b=2",
            title: undefined,
            children: [text("https://e.com/?a=1&amp;b=2")],
          },
          text(" "),
          {
            type: "link",
            href: "https://e.com/?c=1&amp;d",
            title: undefined,
            children: [text("https://e.com/?c=1&amp;d")],
          },
        ),
      ),
    );
  });

  it("percent-encodes addresses in links, images, autolinks, and lone surrogates", () => {
    for (const [markdown, href] of [
      ["[x](<https://example.com/a\\b>)", "https://example.com/a%5Cb"],
      ["[x](https://e.com/a&#10;b)", "https://e.com/a%0Ab"],
      ["[x](https://e.com/caf%C3%A9)", "https://e.com/caf%C3%A9"],
      ["[x](https://e.com/café)", "https://e.com/caf%C3%A9"],
      ["[x](<https://e.com/a b>)", "https://e.com/a%20b"],
      ["[x](https://e.com/100%)", "https://e.com/100%25"],
      ["[x](https://e.com/%zz%4)", "https://e.com/%zz%254"],
      ["[x](https://e.com/&#x1F600;)", "https://e.com/%F0%9F%98%80"],
      ["[x](https://e.com/a&#xD800;b)", "https://e.com/a%EF%BF%BDb"],
      ["[x](https://e.com/?q=a:b&r=(c)#d)", "https://e.com/?q=a:b&r=(c)#d"],
    ] as const) {
      expect(parseMarkdown(markdown), markdown).toEqual(
        blocks(paragraph({ type: "link", href, title: undefined, children: [text("x")] })),
      );
    }

    expect(parseMarkdown("![a](</a b.png>) <https://e.com/\\x>")).toEqual(
      blocks(
        paragraph({ type: "image", src: "/a%20b.png", alt: "a", title: undefined }, text(" "), {
          type: "link",
          href: "https://e.com/%5Cx",
          title: undefined,
          children: [text("https://e.com/\\x")],
        }),
      ),
    );

    expect(parseMarkdown("[x](/a\uD800b)")).toEqual(
      blocks(
        paragraph({ type: "link", href: "/a%EF%BF%BDb", title: undefined, children: [text("x")] }),
      ),
    );
  });
});

describe("parseMarkdown artifact references", () => {
  const id = "019b0a4e-7c3d-7a11-8f00-3c2b1a000001";

  it("makes an image of an artifact revision an artifact node, titled by its alt text", () => {
    expect(parseMarkdown(`Here it is:\n\n![Commits per week](artifact:${id}@3)`)).toEqual(
      blocks(
        paragraph(text("Here it is:")),
        paragraph({
          type: "artifact",
          artifactId: id,
          revision: 3,
          title: "Commits per week",
        }),
      ),
    );
    expect(parseMarkdown(`![](artifact:${id}@12)`)).toEqual(
      blocks(paragraph({ type: "artifact", artifactId: id, revision: 12, title: "" })),
    );
  });

  it("keeps only the alt text of a malformed reference, as of any unsafe image", () => {
    for (const address of [
      `artifact:${id}`,
      `artifact:${id}@0`,
      `artifact:${id}@1.5`,
      `artifact:${id}@-1`,
      `artifact:${id}@99999999999999999999`,
      "artifact:not-an-id@1",
      `artifact:${id.toUpperCase()}@1`,
      `ARTIFACT:${id}@1`,
    ]) {
      expect(parseMarkdown(`![Chart](${address})`)).toEqual(blocks(paragraph(text("Chart"))));
    }
  });

  it("refuses the artifact scheme in a link and in an HTML image", () => {
    expect(parseMarkdown(`[Chart](artifact:${id}@1)`)).toEqual(blocks(paragraph(text("Chart"))));
    expect(parseMarkdown(`<img src="artifact:${id}@1" alt="Chart">`)).toEqual(
      blocks(paragraph(text("Chart"))),
    );
  });
});

describe("parseMarkdown character references", () => {
  it("decodes valid named and numeric references once and replaces invalid or control code points", () => {
    expect(parseMarkdown("AT&amp;T &copy; &#35; &#x23; &#X41;")).toEqual(
      blocks(paragraph(text("AT&T © # # A"))),
    );
    expect(parseMarkdown("&foo; &amp &#; &#xZZ;")).toEqual(
      blocks(paragraph(text("&foo; &amp &#; &#xZZ;"))),
    );
    expect(parseMarkdown("&#0; &#xD800; &#1114112;")).toEqual(
      blocks(paragraph(text("\uFFFD \uFFFD \uFFFD"))),
    );
    expect(parseMarkdown("&#128; &#x9f; &#8; &#127; &#xFDD0; &#xFFFE; &#x1FFFF; &#9;")).toEqual(
      blocks(paragraph(text("\uFFFD \uFFFD \uFFFD \uFFFD \uFFFD \uFFFD \uFFFD \t"))),
    );
    expect(parseMarkdown("&#38;#35; &amp;amp;")).toEqual(blocks(paragraph(text("&#35; &amp;"))));
  });

  it("decodes references in headings, tables, links, and images, and preserves escaped or malformed references", () => {
    expect(
      parseMarkdown("&<img src=x onerror=alert(1)>; and &a<b;", { embeddedHtml: false }),
    ).toEqual(blocks(paragraph(text("&<img src=x onerror=alert(1)>; and &a<b;"))));

    expect(parseMarkdown("# a &lt; b\n\n| x |\n|---|\n| &gt; |\n\n[&amp;](/a)")).toEqual(
      blocks(
        { type: "heading", depth: 1, children: [text("a < b")] },
        {
          type: "table",
          header: [cell([text("x")], undefined)],
          rows: [[cell([text(">")], undefined)]],
        },
        paragraph({ type: "link", href: "/a", title: undefined, children: [text("&")] }),
      ),
    );

    expect(parseMarkdown("[a](/?x=1&amp;y=2) ![&lt;b&gt;](/i.png?x=1&amp;y=2)")).toEqual(
      blocks(
        paragraph(
          { type: "link", href: "/?x=1&y=2", title: undefined, children: [text("a")] },
          text(" "),
          {
            type: "image",
            src: "/i.png?x=1&y=2",
            alt: "<b>",
            title: undefined,
          },
        ),
      ),
    );

    expect(parseMarkdown("\\&amp;")).toEqual(blocks(paragraph(text("&amp;"))));
  });
});

describe("parseMarkdown deep nesting", () => {
  it("enforces MAX_MARKDOWN_NESTING, throws RangeError on extreme depth, and recovers for later footnote calls", () => {
    // 98 quotes, a paragraph and its text are 100 levels; one quote more is 101.
    expect(parseMarkdown(`${">".repeat(98)} x`).blocks).toHaveLength(1);
    expect(() => parseMarkdown(`${">".repeat(99)} x`)).toThrow(MarkdownTooDeepError);
    const lists = (depth: number) =>
      Array.from({ length: depth }, (_, level) => `${"  ".repeat(level)}- x`).join("\n");
    // A list and its item are two levels each.
    expect(parseMarkdown(lists(49)).blocks).toHaveLength(1);
    expect(() => parseMarkdown(lists(50))).toThrow(MarkdownTooDeepError);

    expect(() => parseMarkdown(`${">".repeat(50_000)} x`)).toThrow(RangeError);
    expect(parseMarkdown("a[^1]\n\n[^1]: One.")).toEqual({
      blocks: [paragraph(text("a"), reference(1))],
      footnotes: [{ number: 1, children: [paragraph(text("One."), backReference(1))] }],
    });
  });
});

describe("parseMarkdown skill references", () => {
  const skill = (name: string): MarkdownInline => ({ type: "skill", name });
  const NAMES: ReadonlySet<string> = new Set(["review", "webshop:release"]);
  const parse = (source: string, options: { breaks?: boolean } = {}) =>
    parseMarkdown(source, { embeddedHtml: false, skillNames: NAMES, ...options });

  it("turns listed skill names into skill nodes across block, inline, and footnote contexts and leaves unlisted or code references as text", () => {
    expect(parse("please $review this")).toEqual(
      blocks(paragraph(text("please "), skill("review"), text(" this"))),
    );
    expect(parse("$review then $webshop:release, then $review")).toEqual(
      blocks(
        paragraph(
          skill("review"),
          text(" then "),
          skill("webshop:release"),
          text(", then "),
          skill("review"),
        ),
      ),
    );
    expect(parse("$review: now")).toEqual(blocks(paragraph(skill("review"), text(": now"))));
    expect(parse("$reveiw this")).toEqual(blocks(paragraph(text("$reveiw this"))));
    expect(parseMarkdown("$review", { embeddedHtml: false })).toEqual(
      blocks(paragraph(text("$review"))),
    );
    expect(parseMarkdown("$review", { skillNames: new Set() })).toEqual(
      blocks(paragraph(text("$review"))),
    );
    expect(parse("run `$review` now")).toEqual(
      blocks(paragraph(text("run "), { type: "inlineCode", text: "$review" }, text(" now"))),
    );
    expect(parse("```\n$review\n```")).toEqual(blocks({ type: "code", text: "$review" }));
    expect(parse("    $review")).toEqual(blocks({ type: "code", text: "$review" }));

    expect(parse("first\n$review", { breaks: true })).toEqual(
      blocks(paragraph(text("first"), { type: "break" }, skill("review"))),
    );
    expect(parse("first\n$review")).toEqual(blocks(paragraph(text("first\n"), skill("review"))));

    expect(parse("# $review\n\n- $review\n\n> $review\n\n| a |\n| - |\n| $review |")).toEqual(
      blocks(
        { type: "heading", depth: 1, children: [skill("review")] },
        {
          type: "list",
          start: undefined,
          loose: false,
          items: [{ children: [paragraph(skill("review"))] }],
        },
        { type: "blockquote", children: [paragraph(skill("review"))] },
        {
          type: "table",
          header: [cell([text("a")], undefined)],
          rows: [[cell([skill("review")], undefined)]],
        },
      ),
    );

    expect(parse("*use $review*")).toEqual(
      blocks(paragraph({ type: "emphasis", children: [text("use "), skill("review")] })),
    );
    expect(parse("**use $review** and ~~use $review~~")).toEqual(
      blocks(
        paragraph({ type: "strong", children: [text("use "), skill("review")] }, text(" and "), {
          type: "strikethrough",
          children: [text("use "), skill("review")],
        }),
      ),
    );
    expect(parse("**a** $review")).toEqual(
      blocks(paragraph({ type: "strong", children: [text("a")] }, text(" "), skill("review"))),
    );

    expect(parse("a[^1]\n\n[^1]: use $review")).toEqual({
      blocks: [
        paragraph(text("a"), { type: "footnoteReference", number: 1, isFirstReference: true }),
      ],
      footnotes: [
        {
          number: 1,
          children: [
            paragraph(text("use "), skill("review"), { type: "footnoteBackReference", number: 1 }),
          ],
        },
      ],
    });
  });

  it("ignores skill references preceded by marks, escapes, entities, or inside links and unsafe image alt text", () => {
    const parseHtml = (source: string) => parseMarkdown(source, { skillNames: NAMES }).blocks[0];

    // The runner reads the source, where `*` or a closing mark is not whitespace.
    expect(parse("*$review*")).toEqual(
      blocks(paragraph({ type: "emphasis", children: [text("$review")] })),
    );
    expect(parse("**a**$review")).toEqual(
      blocks(paragraph({ type: "strong", children: [text("a")] }, text("$review"))),
    );
    expect(parse("`a`$review")).toEqual(
      blocks(paragraph({ type: "inlineCode", text: "a" }, text("$review"))),
    );

    // The runner reads the source, where `&#36;review` and `\\$review` hold no `$`.
    expect(parse("&#36;review and $review")).toEqual(
      blocks(paragraph(text("$review and "), skill("review"))),
    );
    expect(parse("&dollar;review")).toEqual(blocks(paragraph(text("$review"))));
    expect(parse("\\$review and $review")).toEqual(
      blocks(paragraph(text("$review and "), skill("review"))),
    );
    expect(parse("$re&#118;iew and a&#32;$review")).toEqual(
      blocks(paragraph(text("$review and a $review"))),
    );

    expect(parse("Tom &amp; Jerry: $review")).toEqual(
      blocks(paragraph(text("Tom & Jerry: "), skill("review"))),
    );
    expect(parse("$review&#33; $review\\!")).toEqual(
      blocks(paragraph(skill("review"), text("! "), skill("review"), text("!"))),
    );

    expect(parseHtml("<b>&#36;review</b> and $review")).toEqual(
      paragraph({ type: "strong", children: [text("$review")] }, text(" and "), skill("review")),
    );
    expect(parseHtml("<span>&#36;review</span> $review")).toEqual(
      paragraph(text("$review "), skill("review")),
    );
    expect(parseHtml("<span>&dollar;review</span> $review")).toEqual(
      paragraph(text("$review "), skill("review")),
    );
    expect(parseHtml("<span>$re&#118;iew</span> a&#32;$review <i>x</i>")).toEqual(
      paragraph(text("$review a $review "), { type: "emphasis", children: [text("x")] }),
    );
    expect(parseHtml("<p>&#36;review $review</p>")).toEqual(
      paragraph(text("$review "), skill("review")),
    );
    expect(parseHtml("<div>  &#36;review</div>")).toEqual(paragraph(text("$review")));
    expect(parseHtml("<b>x </b>&#32;&#36;review $review")).toEqual(
      paragraph({ type: "strong", children: [text("x ")] }, text(" $review "), skill("review")),
    );
    expect(parseHtml("<span>\\$review</span> $review")).toEqual(
      paragraph(text("$review "), skill("review")),
    );

    expect(parseHtml('<img src="javascript:x" alt="&#36;review">')).toEqual(
      paragraph(text("$review")),
    );
    expect(parseHtml('<img src="javascript:x" alt="$review">')).toEqual(paragraph(text("$review")));
    expect(parse("![$review](javascript:x)")).toEqual(blocks(paragraph(text("$review"))));

    expect(parse("[use $review](https://example.com)")).toEqual(
      blocks(
        paragraph({
          type: "link",
          href: "https://example.com",
          title: undefined,
          children: [text("use $review")],
        }),
      ),
    );
  });

  it("matches raw-scan chip positions across markdown and embedded HTML boundaries", () => {
    // The runner scans the raw message and accepts a `$name` only after whitespace or at the
    // start. The parser removes and rewrites characters (`>`, tags, entities), so the tree is
    // not where to look for the reference. A chip must appear exactly where the raw scan found one.
    const names: ReadonlySet<string> = new Set(["review"]);
    for (const { source, chips } of [
      { source: "$review\n\n>$review", chips: 1 },
      { source: "> $review", chips: 1 },
      { source: "> $review\n>$review", chips: 1 },
      { source: "> a\n>$review", chips: 0 },
      { source: "|$review|", chips: 0 },
      { source: "| a |\n| - |\n|$review|", chips: 0 },
      { source: "| a |\n| - |\n| $review |", chips: 1 },
      { source: "<p>$review</p>", chips: 0 },
      { source: "<p> $review</p>", chips: 1 },
      { source: "a<br>$review", chips: 0 },
      { source: "a<br> $review", chips: 1 },
      { source: "a <b>x</b>$review", chips: 0 },
      { source: "<details><summary>$review</summary>x</details>", chips: 0 },
      { source: "<table><tr><td>$review</td></tr></table>", chips: 0 },
      { source: "<div>\n\n$review\n\n</div>", chips: 1 },
      { source: "x[^a]\n\n[^a]:$review", chips: 0 },
      { source: "x[^a]\n\n[^a]: $review", chips: 1 },
      { source: "&#36;review", chips: 0 },
      { source: "a &#36;review $review", chips: 1 },
      { source: "\\$review", chips: 0 },
      { source: "`$review`", chips: 0 },
      { source: "$other", chips: 0 },
      { source: "$review $other", chips: 1 },
    ]) {
      const scanned = findSkillReferences(source).filter(({ name }) => names.has(name)).length;
      const drawn =
        JSON.stringify(parseMarkdown(source, { skillNames: names })).split('"type":"skill"')
          .length - 1;
      expect(scanned, source).toBe(chips);
      expect(drawn, source).toBe(scanned);
    }
  });

  it("keeps skill-like text in addresses, entity/escape boundaries, and private-use mark inputs safe", () => {
    // The raw scan finds these references, but an address is never a chip: it must come out as it
    // does when no skill exists. `$` is kept and the space becomes `%20`.
    for (const { source, address } of [
      { source: "[x]( $review)", address: "$review" },
      { source: '<a href="x $review">y</a>', address: "x%20$review" },
      { source: "![i]( $review)", address: "$review" },
    ]) {
      const tree = JSON.stringify(parseMarkdown(source, { skillNames: NAMES }));
      expect(tree, source).toBe(JSON.stringify(parseMarkdown(source, { skillNames: new Set() })));
      expect(tree, source).toContain(`"${address}"`);
    }

    // A name followed by an entity or an escape that stands for a name character is longer in the
    // tree than in the raw message, so the reference stays text instead of a chip for the wrong skill.
    const overlappingNames: ReadonlySet<string> = new Set(["rev", "review", "rev-ew"]);
    for (const { source, chips } of [
      { source: "$rev&#105;ew", chips: 0 },
      { source: "$rev\\-ew", chips: 0 },
      { source: "$rev ew", chips: 1 },
      { source: "$review&#33;", chips: 1 },
      { source: "$rev\\!ew", chips: 1 },
    ]) {
      const tree = JSON.stringify(parseMarkdown(source, { skillNames: overlappingNames }));
      expect(tree.split('"type":"skill"').length - 1, source).toBe(chips);
      expect(tree, source).not.toContain("\uE000");
    }

    const tree = JSON.stringify(
      parseMarkdown(
        "![ $review](https://e.com/a.png) [ $review](https://e.com/ $review) `$review` $nope\n\n    $review",
        { skillNames: NAMES },
      ),
    );
    expect(tree).not.toContain("\uE000");
    expect(tree).toContain("$nope");

    expect(parseMarkdown("\uE000review $review", { skillNames: NAMES })).toEqual(
      blocks(paragraph(text("\uE000review $review"))),
    );
  });
});
