import { describe, expect, it } from "vitest";
import { labelModels, labelSiblingModels, shortenModelName } from "./agent-model-label";

describe("shortenModelName", () => {
  it("keeps a catalog name, without a leading Claude or a bracketed qualifier", () => {
    expect(shortenModelName("Opus 5.5")).toBe("Opus 5.5");
    expect(shortenModelName("Claude Sonnet 4")).toBe("Sonnet 4");
    expect(shortenModelName("Claude Opus 4.6 (Thinking)")).toBe("Opus 4.6");
    expect(shortenModelName("GPT-6 Luna")).toBe("GPT-6 Luna");
    expect(shortenModelName("Gemini 3 Pro")).toBe("Gemini 3 Pro");
  });

  it("reads a raw id the catalog does not name as words", () => {
    expect(shortenModelName("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(shortenModelName("anthropic/claude-opus-4")).toBe("Opus 4");
    expect(shortenModelName("gpt-6-luna")).toBe("GPT-6 Luna");
    expect(shortenModelName("gpt-oss-120b")).toBe("GPT Oss 120b");
    expect(shortenModelName("opus")).toBe("Opus");
  });
});

describe("labelModels", () => {
  const names: Record<string, string> = {
    "claude-opus-5-5": "Opus 5.5",
    "claude-opus-4-8": "Opus 4.8",
    "claude-sonnet-5-5": "Sonnet 5.5",
  };
  const nameOf = (model: string): string => names[model] ?? model;

  it("names no model when every agent runs the same one", () => {
    expect(labelModels(["claude-opus-5-5", "claude-opus-5-5"], nameOf).size).toBe(0);
  });

  it("names the family alone when that tells the models apart, else the short name", () => {
    expect([...labelModels(["claude-opus-5-5", "claude-sonnet-5-5"], nameOf)]).toEqual([
      ["claude-opus-5-5", "Opus"],
      ["claude-sonnet-5-5", "Sonnet"],
    ]);
    expect([
      ...labelModels(["claude-opus-5-5", "claude-opus-4-8", "claude-sonnet-5-5"], nameOf),
    ]).toEqual([
      ["claude-opus-5-5", "Opus 5.5"],
      ["claude-opus-4-8", "Opus 4.8"],
      ["claude-sonnet-5-5", "Sonnet 5.5"],
    ]);
  });
});

describe("labelSiblingModels", () => {
  const names: Record<string, string> = {
    "claude-sonnet-5-5": "Sonnet 5.5",
    "claude-opus-5-5": "Opus 5.5",
  };
  const nameOf = (agent: { readonly model: string }): string => names[agent.model] ?? agent.model;

  it("labels only the threads that share a mark with a thread on another model", () => {
    const agents = [
      { sessionId: "review", harnessId: "claude-code", model: "claude-sonnet-5-5" },
      { sessionId: "notes", harnessId: "claude-code", model: "claude-opus-5-5" },
      { sessionId: "docs", harnessId: "claude-code", model: "claude-sonnet-5-5" },
      { sessionId: "keys", harnessId: "codex", model: "gpt-6" },
    ];
    expect([...labelSiblingModels(agents, nameOf)]).toEqual([
      ["review", "Sonnet"],
      ["notes", "Opus"],
      ["docs", "Sonnet"],
    ]);
  });

  it("labels nothing when every thread behind a mark runs one model", () => {
    const agents = [
      { sessionId: "review", harnessId: "claude-code", model: "claude-sonnet-5-5" },
      { sessionId: "docs", harnessId: "claude-code", model: "claude-sonnet-5-5" },
    ];
    expect(labelSiblingModels(agents, nameOf).size).toBe(0);
  });
});
