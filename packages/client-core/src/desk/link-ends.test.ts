/** Tests how the ends of a link are found and named. */
import { describe, expect, it } from "vitest";
import { isLinkBetween, nameLinkedThing, readOtherRef } from "./link-ends";

const LINK = { fromRef: "acme:review:1", toRef: "acme:ticket:2" };

describe("link-ends", () => {
  it("resolves the other end, checks membership in either direction, and names linked things", () => {
    expect(readOtherRef(LINK, "acme:review:1")).toBe("acme:ticket:2");
    expect(readOtherRef(LINK, "acme:ticket:2")).toBe("acme:review:1");

    expect(isLinkBetween(LINK, "acme:review:1", "acme:ticket:2")).toBe(true);
    expect(isLinkBetween(LINK, "acme:ticket:2", "acme:review:1")).toBe(true);
    expect(isLinkBetween(LINK, "acme:review:1", "acme:ticket:3")).toBe(false);
    expect(isLinkBetween(LINK, "acme:ticket:3", "acme:ticket:4")).toBe(false);

    expect(nameLinkedThing({ identifier: "OPS-47", title: "Fix it", noun: "Ticket" })).toBe(
      "OPS-47",
    );
    expect(nameLinkedThing({ title: "Fix it", noun: "Ticket" })).toBe("Fix it");
    expect(nameLinkedThing({ noun: "Pull request" })).toBe("Pull request");
  });
});
