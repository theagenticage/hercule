import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { HarnessReleaseSource, type WorkflowActionContribution } from "./contributions";

const FIELDS = {
  id: "issue.comment",
  displayName: "Comment on an issue",
  description: "Adds a comment to an issue.",
  input: Schema.Struct({ body: Schema.String }),
  output: Schema.Struct({}),
  execute: () => Effect.succeed({}),
};

describe("WorkflowActionContribution", () => {
  it("lets a step-only action leave out usableIn and describe", () => {
    const action: WorkflowActionContribution = FIELDS;
    expect(action.usableIn).toBeUndefined();
  });

  it("lets an action that lists an answer place declare describe and outcome", () => {
    const action: WorkflowActionContribution = {
      ...FIELDS,
      usableIn: ["workflow.step", "signal.answer"],
      describe: () => [{ kind: "text", text: "Comments on the issue" }],
      outcome: () => "Commented",
    };
    expect(action.usableIn).toEqual(["workflow.step", "signal.answer"]);
  });

  it("refuses, at compile time, an action that lists an answer place without describe", () => {
    // @ts-expect-error An action bound as an answer must write its own describe line.
    const action: WorkflowActionContribution = { ...FIELDS, usableIn: ["signal.answer"] };
    expect(action.id).toBe("issue.comment");
  });
});

describe("HarnessReleaseSource", () => {
  const decode = Schema.decodeUnknownOption(HarnessReleaseSource);

  it("accepts valid npm package names and refuses invalid ones", () => {
    for (const name of ["@openai/codex", "plain-tool", "a.b_c~d", "@scope/a"]) {
      expect(decode({ kind: "npm", package: name })._tag, `accept ${name}`).toBe("Some");
    }
    for (const name of [
      "..",
      ".hidden",
      "_private",
      "Upper",
      "@Scope/name",
      "@scope/",
      "a/b",
      "a b",
      "",
      "a".repeat(215),
    ]) {
      expect(decode({ kind: "npm", package: name })._tag, `refuse ${JSON.stringify(name)}`).toBe(
        "None",
      );
    }
  });

  it("accepts valid GitHub repositories and refuses invalid ones", () => {
    for (const repository of ["owner/name", "a.b/c_d-e"]) {
      expect(decode({ kind: "github-releases", repository })._tag, `accept ${repository}`).toBe(
        "Some",
      );
    }
    for (const repository of [
      "owner",
      "owner/",
      "/name",
      "a/b/c",
      "../x",
      "./x",
      "owner/..",
      "owner/.",
      "owner/na me",
      "https://github.com/a/b",
      `${"a".repeat(39)}/${"b".repeat(101)}`,
    ]) {
      expect(
        decode({ kind: "github-releases", repository })._tag,
        `refuse ${JSON.stringify(repository)}`,
      ).toBe("None");
    }
  });
});
