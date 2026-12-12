/** Tests how Slack's message text is made readable. */
import { describe, expect, it } from "vitest";
import { listMentionedUsers, renderSlackText, slackTsToIso, stripFormatting } from "./text";

const NAMES: Record<string, string> = { U0MARTA: "Marta Kovacs" };
const nameOf = (id: string): string | undefined => NAMES[id];

describe("renderSlackText", () => {
  it("writes a mention as the person's name, else the label Slack gave it, else someone", () => {
    expect(renderSlackText("<@U0MARTA> and <@U0JUN|jun> and <@U0NOBODY>", nameOf)).toBe(
      "@Marta Kovacs and @jun and @someone",
    );
  });

  it("writes channels, links, group mentions and Slack's escapes as a person reads them", () => {
    expect(
      renderSlackText(
        "<!here> see <#C0DESIGN|design>, <https://acme.example/doc|the doc>, <https://acme.example> &amp; <!subteam^S01|@platform> &lt;3",
        nameOf,
      ),
    ).toBe("@here see #design, the doc, https://acme.example & @platform <3");
  });
});

describe("listMentionedUsers", () => {
  it("lists each mentioned user once, in order", () => {
    expect(listMentionedUsers("<@U0B> <@U0A|a> <@U0B>")).toEqual(["U0B", "U0A"]);
  });
});

describe("stripFormatting", () => {
  it("drops code's backticks and the marks around bold, italic and struck text, not marks inside a word", () => {
    expect(
      stripFormatting("Ship `checkout_v2` *today*, _not_ ~Friday~: 2*3 and snake_case_name stay"),
    ).toBe("Ship checkout_v2 today, not Friday: 2*3 and snake_case_name stay");
  });
});

describe("slackTsToIso", () => {
  it("reads Slack's seconds-and-micros timestamp to the millisecond", () => {
    expect(slackTsToIso("1797066180.123456")).toBe("2026-12-12T09:03:00.123Z");
  });
});
