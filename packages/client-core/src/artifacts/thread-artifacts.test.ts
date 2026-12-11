/**
 * Tests which artifacts a thread's surface counts as its own and as its
 * workspace's other threads', and which one it shows.
 */
import { describe, expect, it } from "vitest";
import type { ArtifactSummary } from "@hercule/contract";
import { selectThreadArtifacts } from "./thread-artifacts";

const THREAD = "019b0a4e-7c3d-7a11-8f00-3c2b1a000001";
const SIBLING = "019b0a4e-7c3d-7a11-8f00-3c2b1a000002";

const summarize = (id: string, sessionId: string): ArtifactSummary => ({
  id,
  sessionId,
  kind: "html",
  createdAt: "2026-12-11T09:00:00.000Z",
  createdBy: `session:${sessionId}`,
  newest: {
    revision: 1,
    title: id,
    takesInput: false,
    hasData: false,
    at: "2026-12-11T09:00:00.000Z",
    actor: `session:${sessionId}`,
  },
});

const mine = summarize("019b0a4e-7c3d-7a11-8f00-3c2b1a0000a1", THREAD);
const theirs = summarize("019b0a4e-7c3d-7a11-8f00-3c2b1a0000b1", SIBLING);

describe("selectThreadArtifacts", () => {
  it("leaves the thread's own artifacts out of the other threads'", () => {
    const selected = selectThreadArtifacts({
      sessionId: THREAD,
      own: [mine],
      workspace: [theirs, mine],
      openedId: undefined,
    });
    expect(selected.others).toEqual([theirs]);
  });

  it("shows the opened artifact, else the thread's newest, else the workspace's newest", () => {
    const select = (own: ArtifactSummary[], openedId?: string) =>
      selectThreadArtifacts({ sessionId: THREAD, own, workspace: [theirs, ...own], openedId })
        .shownId;
    expect(select([mine], theirs.id)).toBe(theirs.id);
    expect(select([mine])).toBe(mine.id);
    expect(select([])).toBe(theirs.id);
    expect(
      selectThreadArtifacts({
        sessionId: THREAD,
        own: [],
        workspace: undefined,
        openedId: undefined,
      }).shownId,
    ).toBeUndefined();
  });
});
