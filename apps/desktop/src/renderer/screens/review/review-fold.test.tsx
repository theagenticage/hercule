/**
 * Tests the fold of a sent message's Review Comments: folded at first, it
 * opens in place to each comment as the review block quoted it.
 */
import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { composePrompt, formatReviewContext, splitPromptContext } from "@hercule/contract";
import { ReviewFold } from "./review-fold";

const COMMENTS = [
  {
    id: "01a23c00-0000-7000-8000-0000000000b1",
    path: "src/checkout/payment.ts",
    side: "new",
    startLine: 22,
    endLine: 23,
    excerpt: "if (needsThreeDSecure(result)) {\n  const confirmed = await confirm();",
    body: "Log the challenge before it opens.",
    author: "user",
  },
  {
    id: "01a23c00-0000-7000-8000-0000000000b2",
    path: "src/checkout/three-ds.ts",
    side: "new",
    startLine: 4,
    endLine: 4,
    excerpt: "const SCA_COUNTRIES = new Set();",
    body: "Read them from the account.",
    author: "session:01a06d02-7400-7000-8000-000000000001",
  },
] as const;

/** The review block a message carried, read back out of the message as the transcript reads it. */
const REVIEW = splitPromptContext(
  composePrompt(
    "Two more.",
    formatReviewContext("Two more.", COMMENTS, () => "0a1b2c3d"),
  ),
).review!;

describe("ReviewFold", () => {
  it("folds the comments under one button, and opens to each as it was sent", async () => {
    const user = userEvent.setup();
    render(<ReviewFold review={REVIEW} />);

    const fold = screen.getByRole("button", { name: "Review · 2 comments" });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("listitem")).toBeNull();

    await user.click(fold);

    expect(fold.getAttribute("aria-expanded")).toBe("true");
    const [first, second] = screen.getAllByRole("listitem");
    // The full path is the place's title; the folders may be cut short, never the name and lines.
    expect(within(first!).getByTitle("src/checkout/payment.ts").textContent).toBe(
      "src/checkout/payment.ts:22–23",
    );
    // The line numbers are one column, then the code.
    expect(first!.querySelector(".review-excerpt")?.textContent).toBe(
      "22\n23if (needsThreeDSecure(result)) {\n  const confirmed = await confirm();",
    );
    expect(within(first!).getByText("Log the challenge before it opens.")).not.toBeNull();
    // The user's own comment names no author; a session's says it is a finding.
    expect(within(first!).queryByText("Finding")).toBeNull();
    expect(within(second!).getByText("Finding")).not.toBeNull();
  });
});
