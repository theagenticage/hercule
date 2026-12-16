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
  const markOf = (agent: { readonly mark: string }): string => agent.mark;

  it("labels only the threads that share a mark with a thread on another model", () => {
    const agents = [
      { sessionId: "review", mark: "claude", model: "claude-sonnet-5-5" },
      { sessionId: "notes", mark: "claude", model: "claude-opus-5-5" },
      { sessionId: "docs", mark: "claude", model: "claude-sonnet-5-5" },
      { sessionId: "keys", mark: "openai", model: "gpt-6" },
    ];
    expect([...labelSiblingModels(agents, markOf, nameOf)]).toEqual([
      ["review", "Sonnet"],
      ["notes", "Opus"],
      ["docs", "Sonnet"],
    ]);
  });

  it("compares the agents by the mark they draw, not by their harness", () => {
    // pi on Anthropic draws Claude's mark, beside Claude Code; pi on OpenRouter draws OpenRouter's.
    const agents = [
      { sessionId: "review", harnessId: "claude-code", mark: "claude", model: "claude-sonnet-5-5" },
      { sessionId: "notes", harnessId: "pi", mark: "claude", model: "claude-opus-5-5" },
      { sessionId: "keys", harnessId: "pi", mark: "openrouter", model: "gpt-6" },
    ];
    expect([...labelSiblingModels(agents, markOf, nameOf)]).toEqual([
      ["review", "Sonnet"],
      ["notes", "Opus"],
    ]);
  });

  it("labels nothing when every thread behind a mark runs one model", () => {
    const agents = [
      { sessionId: "review", mark: "claude", model: "claude-sonnet-5-5" },
      { sessionId: "docs", mark: "claude", model: "claude-sonnet-5-5" },
    ];
    expect(labelSiblingModels(agents, markOf, nameOf).size).toBe(0);
  });
});
