/**
 * Tests the two writes that add an outside review thread to the message, and
 * the failure between them.
 */
import type { ReviewComment, ReviewCommentCreateInput } from "@hercule/contract";
import { describe, expect, it, vi } from "vitest";
import type { HerculeClient } from "../client";
import { createQuoteComment, writeQuoteStep } from "./quote-comments";

const payload = { body: "quote" } as ReviewCommentCreateInput;
const comment = (state: ReviewComment["state"]) => ({ id: "c1", state }) as ReviewComment;

/** A client whose create answers `created` and whose update answers `updated`. */
const clientWith = (created: ReviewComment, updated: () => Promise<ReviewComment>) => {
  const update = vi.fn(updated);
  const client = {
    reviewComment: { create: vi.fn(() => Promise.resolve(created)), update },
  } as unknown as HerculeClient;
  return { client, update };
};

describe("createQuoteComment", () => {
  it("includes the open comment the controller answers with", async () => {
    const { client, update } = clientWith(comment("open"), () =>
      Promise.resolve(comment("included")),
    );
    await expect(createQuoteComment(client, "s-1", payload)).resolves.toMatchObject({
      state: "included",
    });
    expect(update).toHaveBeenCalledWith({ params: { id: "c1" }, payload: { state: "included" } });
  });

  it("says the quote was saved when including it fails", async () => {
    const { client } = clientWith(comment("open"), () => Promise.reject(new Error("down")));
    await expect(createQuoteComment(client, "s-1", payload)).rejects.toThrow(
      "Quote saved. Couldn't add it to the message.",
    );
  });
});

describe("writeQuoteStep", () => {
  it("includes the open comment an include step names, by its id", async () => {
    const { client, update } = clientWith(comment("open"), () =>
      Promise.resolve(comment("included")),
    );
    await expect(writeQuoteStep(client, "s-1", { include: "c9" })).resolves.toMatchObject({
      state: "included",
    });
    expect(update).toHaveBeenCalledWith({ params: { id: "c9" }, payload: { state: "included" } });
    expect(client.reviewComment.create).not.toHaveBeenCalled();
  });

  it("creates the quote a create step holds, and includes it", async () => {
    const { client, update } = clientWith(comment("open"), () =>
      Promise.resolve(comment("included")),
    );
    await writeQuoteStep(client, "s-1", { create: payload });
    expect(client.reviewComment.create).toHaveBeenCalledWith({
      params: { id: "s-1" },
      payload,
    });
    expect(update).toHaveBeenCalledOnce();
  });
});
