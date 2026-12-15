import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import inboxBlockStyles from "../inbox/inbox-blocks.css?raw";
import { Markdown } from "./markdown";

const renderMarkdown = (text: string, breaks = false): HTMLElement => {
  const { container } = render(
    <div className="msg-body">
      <Markdown text={text} breaks={breaks} />
    </div>,
  );
  return container.firstElementChild as HTMLElement;
};

describe("Markdown", () => {
  it("renders blocks directly without wrapper, preserves code block wrap state across rerenders, respects breaks, and falls back on parse failure", () => {
    const body = renderMarkdown("The pin is now **1.3.2**.\n\n- `.bun-version`\n- `ci.yml`");
    expect([...body.children].map((child) => child.tagName)).toEqual(["P", "UL"]);
    expect(body.querySelector("strong")?.textContent).toBe("1.3.2");
    expect([...body.querySelectorAll("li code")].map((code) => code.textContent)).toEqual([
      ".bun-version",
      "ci.yml",
    ]);

    // Single newline becomes <br> only when `breaks` is enabled.
    expect(renderMarkdown("first\nsecond", true).querySelector("br")).not.toBeNull();
    expect(renderMarkdown("first\nsecond").querySelector("br")).toBeNull();

    // Code fence renders language, plain text, and keeps wrap choice across rerenders.
    const fence = "```ts\nconst a = 1;\n```";
    const { rerender, unmount } = render(
      <div className="msg-body">
        <Markdown text={fence} />
      </div>,
    );
    expect(screen.getByText("ts")).toBeTruthy();
    const pre = document.querySelector("pre")!;
    expect(pre.textContent).toBe("const a = 1;");
    fireEvent.click(screen.getByRole("button", { name: "Wrap lines" }));
    rerender(
      <div className="msg-body">
        <Markdown text={`${fence}\n\nAnd then more.`} />
      </div>,
    );
    expect(screen.getByRole("button", { name: "Wrap lines" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
    unmount();

    // Pathological nesting falls back to raw text.
    vi.spyOn(console, "error").mockImplementation(() => {});
    const deep = ">".repeat(6000);
    const failed = renderMarkdown(deep);
    expect(failed.textContent).toBe(deep);
  });

  it("sanitizes embedded HTML, renders closed <details>, and escapes all tags when embeddedHtml is false", () => {
    const body = renderMarkdown(
      '<script>alert("hi")</script>\n\nA <b>bold</b> <img src=x onerror=alert(1)> <form>go</form> word.\n\n' +
        "<details>\n<summary>stripe/stripe-node</summary>\n\nFixes **retry**.\n\n- one\n- two\n\n</details>",
    );
    expect(body.querySelector("script, form, [onerror], b")).toBeNull();
    expect(body.textContent).not.toContain("alert");
    expect(body.textContent).toContain("go");
    expect(body.querySelector("p strong")?.textContent).toBe("bold");

    const details = body.querySelector("details")!;
    expect(details.hasAttribute("open")).toBe(false);
    expect(details.firstElementChild?.tagName).toBe("SUMMARY");
    expect(details.querySelector("summary")?.textContent).toBe("stripe/stripe-node");
    expect(details.querySelector("p strong")?.textContent).toBe("retry");
    expect(details.querySelectorAll("li")).toHaveLength(2);

    // embeddedHtml={false} shows every tag as literal text.
    const html = '<script>alert("hi")</script>';
    const inline = "A <b>bold</b> <img src=x onerror=alert(1)> word.";
    const { container } = render(
      <div className="bubble">
        <Markdown text={`${html}\n\n${inline}`} embeddedHtml={false} />
      </div>,
    );
    expect(container.querySelector("script, b, img")).toBeNull();
    expect(container.textContent).toContain(html);
    expect(container.textContent).toContain(inline);
  });

  it("handles external, hash, titled, and relative links", () => {
    renderMarkdown(
      '[titled](https://example.com/a "The runbook"), [plain](https://example.com/b), ' +
        "[the notes](#notes), and [the reference](reference.md).",
    );
    const titled = screen.getByRole("link", { name: "titled" });
    expect(titled.getAttribute("href")).toBe("https://example.com/a");
    expect(titled.getAttribute("target")).toBe("_blank");
    expect(titled.getAttribute("rel")).toBe("noreferrer");
    expect(titled.getAttribute("title")).toBe("The runbook");
    expect(screen.getByRole("link", { name: "plain" }).hasAttribute("title")).toBe(false);

    const hash = screen.getByRole("link", { name: "the notes" });
    expect(hash.getAttribute("target")).toBeNull();
    expect(hash.getAttribute("rel")).toBeNull();

    expect(screen.getByRole("link", { name: "the reference" }).getAttribute("href")).toBe(
      "reference.md",
    );

    // relativeLinksAsText turns relative links/images into plain text while keeping external/hash links.
    const { container } = render(
      <div className="msg-body">
        <Markdown
          text={
            "Read [the reference](reference.md), [the script](../scripts/run.sh), " +
            "[the docs](https://example.com/docs) and [the notes](#notes). " +
            "![the chart](chart.png) ![](diagram.png)"
          }
          relativeLinksAsText
        />
      </div>,
    );
    expect(container.textContent).toBe(
      "Read the reference, the script, the docs and the notes. the chart diagram.png",
    );
    expect(
      within(container)
        .getAllByRole("link")
        .map((link) => link.getAttribute("href")),
    ).toEqual(["https://example.com/docs", "#notes"]);
  });

  it("renders images as external links by default and https images inline only when inlineImages is set", () => {
    // Default: images become external links so reading a message loads nothing remotely.
    const linked = renderMarkdown(
      "The chart: ![retries per hour](https://example.com/chart.png) and ![](https://example.com/raw.png)",
    );
    expect(linked.querySelector("img")).toBeNull();
    const named = within(linked).getByRole("link", { name: "retries per hour" });
    expect(named.getAttribute("href")).toBe("https://example.com/chart.png");
    expect(named.getAttribute("target")).toBe("_blank");
    expect(named.getAttribute("rel")).toBe("noreferrer");
    expect(within(linked).getByRole("link", { name: "https://example.com/raw.png" })).toBeTruthy();

    // inlineImages: https renders lazy no-referrer <img> with attributes; http stays a link.
    const { container } = render(
      <div className="b-words">
        <Markdown
          text={
            '![retries per hour](https://example.com/chart.png "Shown") ' +
            '![local](http://example.com/a.png "Linked") ' +
            '<img src="https://assets.example.com/failed.svg" width="10" height="10">'
          }
          inlineImages
        />
      </div>,
    );
    const images = [...container.querySelectorAll("img")];
    expect(images).toHaveLength(2);
    expect(images[0]?.getAttribute("src")).toBe("https://example.com/chart.png");
    expect(images[0]?.getAttribute("alt")).toBe("retries per hour");
    expect(images[0]?.getAttribute("title")).toBe("Shown");
    expect(images[0]?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(images[0]?.getAttribute("loading")).toBe("lazy");
    expect(images[1]?.getAttribute("width")).toBe("10");
    expect(images[1]?.getAttribute("height")).toBe("10");
    const httpLink = within(container).getByRole("link", { name: "local" });
    expect(httpLink.getAttribute("href")).toBe("http://example.com/a.png");
    expect(httpLink.getAttribute("title")).toBe("Linked");

    // Height-only inline image must not match inbox `height: auto` rule; width/unsized images do.
    const matchesAutoHeight = (html: string): boolean => {
      const style = document.createElement("style");
      style.textContent = inboxBlockStyles;
      document.head.append(style);
      try {
        const view = render(
          <section className="bk">
            <div className="bk-text b-words">
              <Markdown text={html} inlineImages />
            </div>
          </section>,
        );
        const image = view.container.querySelector("img")!;
        const matched = [...document.styleSheets].some((sheet) =>
          [...sheet.cssRules].some(
            (rule) =>
              rule instanceof CSSStyleRule &&
              rule.style.height === "auto" &&
              image.matches(rule.selectorText),
          ),
        );
        view.unmount();
        return matched;
      } finally {
        style.remove();
      }
    };
    expect(matchesAutoHeight('<img src="https://example.com/i.svg" height="10">')).toBe(false);
    expect(matchesAutoHeight('<img src="https://example.com/i.svg">')).toBe(true);
    expect(matchesAutoHeight('<img src="https://example.com/i.svg" width="10">')).toBe(true);
    expect(matchesAutoHeight('<img src="https://example.com/i.svg" width="10" height="10">')).toBe(
      true,
    );
  });

  it("renders tables with data-align (no inline styles), colspan, and optional headers", () => {
    const aligned = renderMarkdown(
      "| a | b | c | d |\n| :-- | :-: | --: | --- |\n| 1 | 2 | 3 | 4 |",
    );
    const cells = [...aligned.querySelectorAll("tbody td")];
    expect(cells.map((cell) => cell.getAttribute("data-align"))).toEqual([
      "left",
      "center",
      "right",
      null,
    ]);
    expect(aligned.querySelector("thead th:nth-child(2)")?.getAttribute("data-align")).toBe(
      "center",
    );
    expect(aligned.querySelector("[style]")).toBeNull();

    const htmlTable = renderMarkdown(
      '<table><tr><td>a</td><td>b</td></tr><tr><td colspan="2">footer</td></tr></table>',
    );
    expect(htmlTable.querySelector("thead")).toBeNull();
    expect(
      [...htmlTable.querySelectorAll("td")].map((cell) => cell.getAttribute("colspan")),
    ).toEqual([null, null, "2"]);
  });

  it("renders tight/loose lists, numbered start offsets, and disabled task checkboxes", () => {
    const tight = renderMarkdown("- one\n- two");
    expect(tight.querySelectorAll("li")).toHaveLength(2);
    expect(tight.querySelector("li p")).toBeNull();

    const loose = renderMarkdown("- one\n\n- two");
    expect([...loose.querySelectorAll("li > p")].map((p) => p.textContent)).toEqual(["one", "two"]);

    expect(renderMarkdown("3. three\n4. four").querySelector("ol")?.getAttribute("start")).toBe(
      "3",
    );
    expect(renderMarkdown("1. one\n2. two").querySelector("ol")?.hasAttribute("start")).toBe(false);

    const tasks = renderMarkdown("- [x] done\n- [ ] open");
    const boxes = [...tasks.querySelectorAll<HTMLInputElement>("li > input[type=checkbox]")];
    expect(boxes.map((box) => box.checked)).toEqual([true, false]);
    expect(boxes.every((box) => box.disabled)).toBe(true);

    const looseTasks = renderMarkdown("- [x] first\n\n  second\n\n- [ ] open");
    const paragraphs = [...looseTasks.querySelectorAll("li > p")];
    expect(paragraphs.map((p) => p.querySelectorAll("input").length)).toEqual([1, 0, 1]);
    expect(paragraphs[0]?.firstElementChild?.tagName).toBe("INPUT");
  });

  it("names each task item's box by its own line, in tight, loose, numbered and nested lists", () => {
    renderMarkdown(
      "- [x] Bump the version\n- [ ] Fix the flaky tests\n  - [x] socket test\n  - plain note\n\n" +
        "1. [ ] Watch the build\n\n- [x] Merge the PR\n\n  Squash it first.\n\n- [ ] Tag",
    );

    const boxes = screen.getAllByRole("checkbox");
    expect(boxes.map((box) => box.getAttribute("aria-label"))).toEqual([
      "Bump the version",
      "Fix the flaky tests",
      "socket test",
      "Watch the build",
      "Merge the PR",
      "Tag",
    ]);
    expect(boxes.map((box) => box.matches(":checked"))).toEqual([
      true,
      false,
      true,
      false,
      true,
      false,
    ]);
    expect(boxes.every((box) => box.matches(":disabled"))).toBe(true);
    const plain = screen.getAllByRole("listitem").find((item) => item.textContent === "plain note");
    expect(within(plain!).queryByRole("checkbox")).toBeNull();
  });

  it("links footnote references and back-links in the last paragraph with unique ids per instance", () => {
    expect(renderMarkdown("Plain.").querySelector("section")).toBeNull();

    const body = renderMarkdown("A claim.[^1]\n\n[^1]: First part.\n\n    Second part.");
    const reference = body.querySelector("sup a") as HTMLAnchorElement;
    const note = body.querySelector("section[aria-label='Footnotes'] li") as HTMLElement;
    expect(reference.getAttribute("href")).toBe(`#${note.id}`);
    expect(reference.id).not.toBe("");
    const back = within(note).getByRole("link", { name: "Back to reference 1" });
    expect(back.getAttribute("href")).toBe(`#${reference.id}`);
    expect([...body.querySelectorAll("section li p")].map((p) => p.textContent)).toEqual([
      "First part.",
      "Second part. ↩",
    ]);
    expect(body.querySelectorAll("section a")).toHaveLength(1);

    const { container } = render(
      <>
        <Markdown text={"One.[^1]\n\n[^1]: First."} />
        <Markdown text={"Two.[^1]\n\n[^1]: Second."} />
      </>,
    );
    const ids = [...container.querySelectorAll("li[id]")].map((item) => item.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id) => /^[A-Za-z0-9_-]+$/.test(id))).toBe(true);
  });
});
