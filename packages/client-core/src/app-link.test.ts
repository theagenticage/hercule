import { describe, expect, it } from "vitest";
import { findSkillReferences } from "@hercule/contract";
import {
  describeAppLinkFallback,
  findAppLinks,
  formatAppLink,
  formatAppLinkUri,
  parseAppLinkUri,
} from "./app-link";
import { parseMarkdown } from "./markdown";

const SESSION_ID = "0193c4a2-7b1e-7000-8000-000000000001";
const WORKFLOW_ID = "0193c4a2-7b1e-7000-8000-000000000002";

describe("parseAppLinkUri", () => {
  it("parses all UUIDv7 kinds and rejects malformed ids or unknown kinds", () => {
    for (const kind of [
      "session",
      "workflow",
      "run",
      "task",
      "assistant",
      "discussion",
      "wiki",
      "project",
      "machine",
    ] as const) {
      expect(parseAppLinkUri(`hercule://${kind}/${SESSION_ID}`)).toEqual({
        kind,
        target: SESSION_ID,
      });
    }
    expect(parseAppLinkUri(`HERCULE://SESSION/${SESSION_ID}`)).toEqual({
      kind: "session",
      target: SESSION_ID,
    });
    expect(parseAppLinkUri(`hercule://unknown/${SESSION_ID}`)).toBeUndefined();
    expect(parseAppLinkUri(`hercule://session/${SESSION_ID}x`)).toBeUndefined();
    expect(parseAppLinkUri("hercule://session/not-a-uuid")).toBeUndefined();
    expect(parseAppLinkUri("https://example.com")).toBeUndefined();
  });

  it("parses inbox External Refs including #, ?, / and percent-encoded characters", () => {
    expect(parseAppLinkUri("hercule://inbox/github:pr:owner/repo#42")).toEqual({
      kind: "inbox",
      target: "github:pr:owner/repo#42",
    });
    expect(parseAppLinkUri("hercule://inbox/x:y:foo%29bar%26copy%3B%2520")).toEqual({
      kind: "inbox",
      target: "x:y:foo)bar&copy;%20",
    });
    expect(parseAppLinkUri("hercule://inbox/not-an-external-ref")).toBeUndefined();
    expect(parseAppLinkUri("hercule://inbox/x:y:%E0%A4%A")).toBeUndefined();
  });
});

describe("formatAppLink", () => {
  it("round-trips titles with Markdown punctuation, newlines, HTML tags, and $skills safely", () => {
    const formatted = formatAppLink(
      "session",
      SESSION_ID,
      "Fix [auth] & <details> with $review\nnow",
    );
    // Must never trigger Skill Reference scanning when pasted into a thread.
    expect(findSkillReferences(formatted)).toEqual([]);
    expect(formatted).not.toContain("$review");

    const doc = parseMarkdown(formatted, { embeddedHtml: true });
    expect(doc.blocks).toEqual([
      {
        type: "paragraph",
        children: [
          {
            type: "appLink",
            kind: "session",
            target: SESSION_ID,
            label: "Fix [auth] & <details> with $review now",
          },
        ],
      },
    ]);
  });

  it("round-trips inbox External Refs containing ), &, %, and non-ASCII", () => {
    const ref = "linear:issue:ENG-42)100%&copy;é";
    const formatted = formatAppLink("inbox", ref, "PR #42");
    expect(formatAppLinkUri("inbox", "github:pr:owner/repo#42")).toBe(
      "hercule://inbox/github:pr:owner/repo#42",
    );
    const doc = parseMarkdown(formatted);
    expect(doc.blocks).toEqual([
      {
        type: "paragraph",
        children: [{ type: "appLink", kind: "inbox", target: ref, label: "PR #42" }],
      },
    ]);
  });

  it("falls back to a readable label when given a blank title", () => {
    expect(describeAppLinkFallback("session", SESSION_ID)).toBe("Thread · 00000001");
    expect(describeAppLinkFallback("inbox", "github:pr:o/r#1")).toBe("github:pr:o/r#1");
    expect(formatAppLink("workflow", WORKFLOW_ID, "   ")).toBe(
      `[Workflow · 00000002](hercule://workflow/${WORKFLOW_ID})`,
    );
  });
});

describe("parseMarkdown with appLink", () => {
  it("parses labeled links, angle autolinks, bare UUID links, and HTML <a>", () => {
    const doc = parseMarkdown(
      `See [Auth](hercule://session/${SESSION_ID}), <hercule://workflow/${WORKFLOW_ID}>, hercule://task/${SESSION_ID}. and <a href="hercule://machine/${SESSION_ID}">Mac</a>`,
    );
    expect(doc.blocks).toEqual([
      {
        type: "paragraph",
        children: [
          { type: "text", text: "See " },
          { type: "appLink", kind: "session", target: SESSION_ID, label: "Auth" },
          { type: "text", text: ", " },
          { type: "appLink", kind: "workflow", target: WORKFLOW_ID, label: undefined },
          { type: "text", text: ", " },
          { type: "appLink", kind: "task", target: SESSION_ID, label: undefined },
          { type: "text", text: ". and " },
          { type: "appLink", kind: "machine", target: SESSION_ID, label: "Mac" },
        ],
      },
    ]);
  });

  it("ignores bare inbox URIs, invalid hercule URIs, images, code, and nested links", () => {
    // Bare inbox URI stays text (ambiguous trailing punctuation)
    const bareInbox = parseMarkdown("Check hercule://inbox/github:pr:o/r#42.");
    expect(bareInbox.blocks).toEqual([
      {
        type: "paragraph",
        children: [{ type: "text", text: "Check hercule://inbox/github:pr:o/r#42." }],
      },
    ]);

    // Invalid hercule: URI stays text, never a link
    const invalid = parseMarkdown("[bad](hercule://session/not-a-uuid)");
    expect(invalid.blocks).toEqual([
      { type: "paragraph", children: [{ type: "text", text: "bad" }] },
    ]);

    // Image with hercule:// src is still blocked by isSafeAddress
    const img = parseMarkdown(`![pic](hercule://session/${SESSION_ID})`);
    expect(img.blocks).toEqual([{ type: "paragraph", children: [{ type: "text", text: "pic" }] }]);

    // Bare link inside an ordinary link label stays text (no nested interactive UI)
    const nested = parseMarkdown(`[hercule://session/${SESSION_ID}](https://example.com)`);
    expect(nested.blocks).toEqual([
      {
        type: "paragraph",
        children: [
          {
            type: "link",
            href: "https://example.com",
            title: undefined,
            children: [{ type: "text", text: `hercule://session/${SESSION_ID}` }],
          },
        ],
      },
    ]);

    // Inside inline code stays code
    const code = parseMarkdown(`\`hercule://session/${SESSION_ID}\``);
    expect(code.blocks).toEqual([
      {
        type: "paragraph",
        children: [{ type: "inlineCode", text: `hercule://session/${SESSION_ID}` }],
      },
    ]);
  });
});

describe("findAppLinks", () => {
  it("finds labeled, autolink, and bare UUID links while skipping code spans and fences", () => {
    const text = [
      `Open [Auth](hercule://session/${SESSION_ID}) and hercule://run/${WORKFLOW_ID}.`,
      `Skip \`hercule://task/${SESSION_ID}\` and:`,
      "```",
      `[Nope](hercule://session/${SESSION_ID})`,
      "```",
      `Inbox: <hercule://inbox/github:pr:o/r#42>`,
    ].join("\n");

    const found = findAppLinks(text);
    expect(found.map(({ kind, target, label, raw }) => ({ kind, target, label, raw }))).toEqual([
      {
        kind: "session",
        target: SESSION_ID,
        label: "Auth",
        raw: `[Auth](hercule://session/${SESSION_ID})`,
      },
      {
        kind: "run",
        target: WORKFLOW_ID,
        label: undefined,
        raw: `hercule://run/${WORKFLOW_ID}`,
      },
      {
        kind: "inbox",
        target: "github:pr:o/r#42",
        label: undefined,
        raw: "<hercule://inbox/github:pr:o/r#42>",
      },
    ]);
  });
});
