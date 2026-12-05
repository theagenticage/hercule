/**
 * Tests the open Request a session record carries: the request as the harness
 * opened it, and the subagent that asked it, by id and by name. Also tests
 * that every session prompt and input takes text, images, or both, never
 * neither, that an input refuses a field it does not name, and that the live
 * session statuses are every status but `exited`.
 */
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { InputUpdatePayload } from "./input";
import {
  LIVE_SESSION_STATUSES,
  MAX_ROLE_LENGTH,
  SESSION_STATUSES,
  SessionContinueInput,
  SessionInputCall,
  SessionInputPayload,
  SessionRequest,
  SessionSpawnInput,
  WORKING_SESSION_STATUSES,
} from "./session";

const request = {
  requestId: "r-1",
  itemId: "item-1",
  kind: "command_approval",
  decisions: ["allow", "deny"],
  detail: { command: "git push" },
} as const;

const decode = Schema.decodeUnknownSync(SessionRequest);

describe("SessionRequest", () => {
  it("accepts a Request of the session's own agent, which names no subagent", () => {
    expect(decode(request)).toEqual(request);
  });

  it("carries the id and the name of the subagent that asked", () => {
    const asked = { ...request, subagentId: "agent-a1", subagentName: "Read the docs" };
    expect(decode(asked)).toEqual(asked);
  });

  it("accepts a subagent's Request whose subagent has no name yet", () => {
    const asked = { ...request, subagentId: "agent-a1" };
    expect(decode(asked)).toEqual(asked);
  });
});

describe("starting revisions in session.spawn", () => {
  const resourceId = "0199e0e7-1111-7000-8000-000000000002";
  const spawn = (checkout: object) => ({
    prompt: "Continue work",
    workspace: { kind: "ephemeral", checkouts: [{ resourceId, ...checkout }] },
  });

  it("preserves current, named local, named remote and remote-default choices", () => {
    for (const startingRevision of [
      { kind: "current" },
      { kind: "local", branch: "feature/local-only" },
      { kind: "remote", branch: "release/2.1" },
      { kind: "remote" },
    ]) {
      const input = spawn({ startingRevision });
      expect(Schema.decodeUnknownSync(SessionSpawnInput)(input)).toEqual(input);
    }
  });

  it("keeps omitted and deprecated revision inputs valid", () => {
    for (const checkout of [{}, { baseBranch: "release/2.1" }]) {
      const input = spawn(checkout);
      expect(Schema.decodeUnknownSync(SessionSpawnInput)(input)).toEqual(input);
    }
  });

  it("refuses branch options, control characters and invalid Git ref syntax before work starts", () => {
    for (const kind of ["local", "remote"]) {
      for (const branch of [
        "",
        "--upload-pack=id",
        "feature..other",
        "feature\nother",
        "feature\u0000other",
        "feature@{1}",
        "feature.lock",
      ]) {
        expect(
          Schema.decodeUnknownExit(SessionSpawnInput)(spawn({ startingRevision: { kind, branch } }))
            ._tag,
          `${kind}: ${JSON.stringify(branch)}`,
        ).toBe("Failure");
      }
    }
  });

  it("refuses simultaneous deprecated and explicit revision choices", () => {
    for (const startingRevision of [
      { kind: "current" },
      { kind: "local", branch: "main" },
      { kind: "remote", branch: "main" },
      { kind: "remote" },
    ]) {
      expect(
        Schema.decodeUnknownExit(SessionSpawnInput)(spawn({ baseBranch: "main", startingRevision }))
          ._tag,
      ).toBe("Failure");
    }
  });
});

describe("role in session.spawn", () => {
  const decode = Schema.decodeUnknownExit(SessionSpawnInput);
  const spawn = (role: string) => ({ prompt: "Review the diff", role });

  it("accepts a short role, one of the longest length, and an emoji sequence", () => {
    for (const role of [
      "review",
      "refunds review",
      "a".repeat(MAX_ROLE_LENGTH),
      "\u{1F9D1}\u200D\u{1F4BB} review",
    ])
      expect(Schema.decodeUnknownSync(SessionSpawnInput)(spawn(role))).toEqual(spawn(role));
  });

  it("counts characters, not UTF-16 units, so 24 emoji fit and 25 do not", () => {
    expect(Schema.decodeUnknownSync(SessionSpawnInput)(spawn("😀".repeat(24)))).toEqual(
      spawn("😀".repeat(24)),
    );
    expect(decode(spawn("😀".repeat(25)))._tag).toBe("Failure");
  });

  it("takes a spawn with no role", () => {
    const input = { prompt: "Review the diff" };
    expect(Schema.decodeUnknownSync(SessionSpawnInput)(input)).toEqual(input);
  });

  it.each([
    ["empty", ""],
    ["blank", "   "],
    ["over the longest length", "a".repeat(MAX_ROLE_LENGTH + 1)],
    ["with a line break", "code\nreview"],
    ["with a leading space", " review"],
    ["with a trailing space", "review "],
    ["with an escape character", "re\u001Bview"],
    ["with a tab", "code\treview"],
    ["with a right-to-left override", "re\u202Eview"],
    ["with a zero-width space", "re\u200Bview"],
    ["with a tag character", "re\u{E0041}view"],
  ])("refuses a role that is %s, at the role field", (_name, role) => {
    const exit = decode(spawn(role));
    expect(exit._tag).toBe("Failure");
    expect(String(exit)).toContain(`["role"]`);
  });

  it("tells the caller why a role with surrounding whitespace is refused", () => {
    expect(String(decode(spawn(" review")))).toContain("must not start or end with whitespace");
  });

  it("tells the caller why a role with an invisible character is refused", () => {
    expect(String(decode(spawn("re\u200Bview")))).toContain(
      "must not hold control or invisible formatting characters",
    );
  });
});

describe("text and images in a session prompt or input", () => {
  const sessionId = "0199e0e7-1111-7000-8000-000000000001";
  const image = "0199e0e7-1111-7000-8000-000000000003";
  const payloads = [
    { name: "session.spawn", schema: SessionSpawnInput, base: {}, field: "prompt" },
    { name: "session.input", schema: SessionInputPayload, base: {}, field: "text" },
    { name: "a bound answer", schema: SessionInputCall, base: { sessionId }, field: "text" },
    {
      name: "session.continue",
      schema: SessionContinueInput,
      base: { mode: "fork" },
      field: "prompt",
    },
  ] as const;

  it.each(payloads)("$name takes text alone, images alone, or both", ({ schema, base, field }) => {
    const decode = Schema.decodeUnknownSync(schema);
    for (const payload of [
      { ...base, [field]: "Look at this" },
      { ...base, [field]: "", attachments: [image] },
      { ...base, [field]: "Look at this", attachments: [image] },
    ])
      expect(decode(payload)).toEqual(payload);
  });

  it.each(payloads)(
    "$name refuses empty text with no images, at the text field",
    ({ name, schema, base, field }) => {
      const decode = Schema.decodeUnknownExit(schema);
      for (const payload of [
        { ...base, [field]: "" },
        { ...base, [field]: "", attachments: [] },
      ]) {
        const exit = decode(payload);
        expect(exit._tag).toBe("Failure");
        expect(String(exit)).toContain(
          name === "session.spawn"
            ? "A prompt needs text, an image, or context."
            : name === "session.input"
              ? "A prompt needs text, an image, or Review Comments."
              : "A prompt needs text or at least one image.",
        );
        expect(String(exit)).toContain(`["${field}"]`);
      }
    },
  );

  it("input.update takes empty text, which the service checks against the stored input", () => {
    const decode = Schema.decodeUnknownSync(InputUpdatePayload);
    for (const payload of [
      { text: "" },
      { text: "Look at this" },
      { text: "", attachments: [image] },
      { text: "", attachments: [] },
      { text: "Look at this", attachments: [] },
    ])
      expect(decode(payload)).toEqual(payload);
  });

  it("refuses more than ten images on one input", () => {
    const eleven = Array.from({ length: 11 }, () => image);
    expect(
      Schema.decodeUnknownExit(SessionInputPayload)({ text: "", attachments: eleven })._tag,
    ).toBe("Failure");
  });
});

describe("context in session.spawn", () => {
  const first = "0199e0e7-1111-7000-8000-000000000011";
  const second = "0199e0e7-1111-7000-8000-000000000012";
  const thing = (entityId: string) => ({ kind: "entity", entityId });
  const decode = Schema.decodeUnknownExit(SessionSpawnInput);

  it("accepts things with words, and things with no words at all", () => {
    for (const payload of [
      { prompt: "Compare these", context: [thing(first), thing(second)] },
      { prompt: "", context: [thing(first)] },
    ])
      expect(Schema.decodeUnknownSync(SessionSpawnInput)(payload)).toEqual(payload);
  });

  it("refuses an empty prompt whose context is left out", () => {
    expect(decode({ prompt: "" })._tag).toBe("Failure");
  });

  it.each([
    ["an empty list", [], "at least 1"],
    ["a repeated thing", [thing(first), thing(first)], "remove the repeated entity id"],
    ["a kind it does not know", [{ kind: "wiki", entityId: first }], "kind"],
    [
      "more than fifty things",
      Array.from({ length: 51 }, (_, index) =>
        thing(`0199e0e7-1111-7000-8000-${String(index).padStart(12, "0")}`),
      ),
      "50",
    ],
  ])("refuses context with %s, at the context field", (_name, context, reason) => {
    const exit = decode({ prompt: "Compare these", context });
    expect(exit._tag).toBe("Failure");
    expect(String(exit)).toContain(`["context"]`);
    expect(String(exit)).toContain(reason);
  });
});

describe("SessionInputPayload", () => {
  // An input picks a model with `model` and `options`. A caller that sends a
  // whole `modelSelection` instead must be told so, not have it dropped.
  it("refuses a field it does not name, such as modelSelection", () => {
    const exit = Schema.decodeUnknownExit(SessionInputPayload)({
      text: "hello",
      modelSelection: { model: "fast" },
    });
    expect(exit._tag).toBe("Failure");
    expect(String(exit)).toContain("modelSelection");
  });
});

describe("WORKING_SESSION_STATUSES", () => {
  it("holds the live statuses in which a turn runs or is about to", () => {
    expect([...WORKING_SESSION_STATUSES]).toEqual(["queued", "starting", "busy"]);
    for (const status of WORKING_SESSION_STATUSES) {
      expect(LIVE_SESSION_STATUSES).toContain(status);
    }
  });
});

describe("LIVE_SESSION_STATUSES", () => {
  it("holds every session status but exited", () => {
    expect([...LIVE_SESSION_STATUSES]).toEqual(
      SESSION_STATUSES.filter((status) => status !== "exited"),
    );
  });
});

describe("Review Comments on session.input", () => {
  const comment = (commentId: string) => ({ kind: "reviewComment", commentId }) as const;
  const first = "0199e0e7-1111-7000-8000-000000000011";
  const second = "0199e0e7-1111-7000-8000-000000000012";

  it("takes blank words when the message carries Review Comments", () => {
    const payload = { text: "", context: [comment(first), comment(second)] };
    expect(Schema.decodeUnknownSync(SessionInputPayload)(payload)).toEqual(payload);
  });

  it("refuses a comment listed twice", () => {
    const exit = Schema.decodeUnknownExit(SessionInputPayload)({
      text: "",
      context: [comment(first), comment(first)],
    });
    expect(String(exit)).toContain("Each Review Comment can be listed once in context");
  });

  it("refuses an empty list and more than 50 comments", () => {
    const decode = Schema.decodeUnknownExit(SessionInputPayload);
    expect(decode({ text: "words", context: [] })._tag).toBe("Failure");
    const many = Array.from({ length: 51 }, (_, index) =>
      comment(`0199e0e7-1111-7000-8000-${String(index).padStart(12, "0")}`),
    );
    expect(decode({ text: "words", context: many })._tag).toBe("Failure");
  });

  it("refuses an entity reference, which only session.spawn takes", () => {
    const exit = Schema.decodeUnknownExit(SessionInputPayload)({
      text: "words",
      context: [{ kind: "entity", entityId: first }],
    });
    expect(exit._tag).toBe("Failure");
  });

  it("is refused on a bound answer, which carries no Review Comments", () => {
    const exit = Schema.decodeUnknownExit(SessionInputCall)({
      sessionId: first,
      text: "words",
      context: [comment(second)],
    });
    expect(exit._tag).toBe("Failure");
  });

  it("is refused on session.spawn, whose context takes entity references only", () => {
    const exit = Schema.decodeUnknownExit(SessionSpawnInput)({
      prompt: "words",
      context: [comment(first)],
    });
    expect(exit._tag).toBe("Failure");
  });
});
