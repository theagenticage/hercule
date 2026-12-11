/**
 * Tests the two rules of the Artifact contract that are Hercule's own, not
 * Effect's: a listing names exactly one scope, and a message an artifact's
 * page sent carries that artifact alone as its context.
 */
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { ArtifactQuery } from "./artifact";
import { SessionInputPayload } from "./session";

const SESSION_ID = "0199e0e7-1111-7000-8000-000000000011";
const ARTIFACT_ID = "0199e0e7-1111-7000-8000-000000000012";
const COMMENT_ID = "0199e0e7-1111-7000-8000-000000000013";

const isQuery = Schema.is(ArtifactQuery);
const isInput = Schema.is(SessionInputPayload);

describe("ArtifactQuery", () => {
  it("takes a session or a workspace, never both or neither", () => {
    expect(isQuery({ sessionId: SESSION_ID })).toBe(true);
    expect(isQuery({ workspaceId: SESSION_ID })).toBe(true);
    expect(isQuery({ sessionId: SESSION_ID, workspaceId: SESSION_ID })).toBe(false);
    expect(isQuery({})).toBe(false);
  });
});

describe("session.input's context", () => {
  const artifact = { kind: "artifact", artifactId: ARTIFACT_ID, revision: 1 } as const;
  const comment = { kind: "reviewComment", commentId: COMMENT_ID } as const;

  it("takes one artifact reference alone", () => {
    expect(isInput({ text: "Go with B", context: [artifact] })).toBe(true);
    expect(isInput({ text: "Go with B", context: [artifact, comment] })).toBe(false);
    expect(isInput({ text: "Go with B", context: [comment] })).toBe(true);
  });
});
