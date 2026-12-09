/**
 * Tests the reader of `agy`'s session files against a real temporary Harness
 * Home: the recorded files of `agy` 1.5.15 (fixtures/session-files) copied
 * into it, or files a test writes in the same layout.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, cpSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { cleanupHomes, createScratchHome } from "../testing";
import { APP_DATA_DIR } from "./harness-home";
import { openAgyFiles, readRootConversationFact } from "./agy-files";
import type { AgyStep } from "./agy-files";
import type { AgyFileObservation, AgyFiles } from "./agy-files";

afterEach(() => {
  cleanupHomes();
});

const FIXTURES = join(import.meta.dirname, "fixtures", "session-files");
const FULL_ROOT = "86a5c11a-cc0d-4231-b6a7-4df5e51875e0";
const FULL_CHILD = "e4553827-0073-42e6-bc63-8e9619a7d435";

/** Returns a home that holds the `brain` folder of the recorded scenario `scenario`. */
const createHomeFromFixture = (scenario: string): string => {
  const home = createScratchHome("session-files");
  cpSync(join(FIXTURES, scenario, "brain"), join(home, APP_DATA_DIR, "brain"), { recursive: true });
  return home;
};

const buildConversationFolder = (home: string, id: string): string =>
  join(home, APP_DATA_DIR, "brain", id, ".system_generated");
const transcriptOf = (home: string, id: string): string =>
  join(buildConversationFolder(home, id), "logs", "transcript.jsonl");

const write = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

/** Returns one transcript line, with the newline. */
const line = (index: number, extra: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ step_index: index, type: "GENERIC", status: "DONE", ...extra })}\n`;

/** Returns a transcript line of a step that calls the launch tool `count` times. */
const launchLine = (index: number, count = 1): string =>
  line(index, {
    tool_calls: Array.from({ length: count }, () => ({ name: "invoke_subagent", args: {} })),
  });

/**
 * Reads four times on a `TestClock`, moving it by `advances[i]` milliseconds
 * before read `i`. Returns the second read as `early`, the third as `late`
 * and the fourth as `after`; the first read finds the child's first step.
 */
const readOnTestClock = (files: AgyFiles, advances: ReadonlyArray<number>) =>
  Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const results: Array<ReadonlyArray<AgyFileObservation>> = [];
        for (const advance of advances) {
          yield* TestClock.adjust(Duration.millis(advance));
          results.push((yield* files.read).observations);
        }
        return { early: results[1]!, late: results[2]!, after: results[3]! };
      }),
      TestClock.layer(),
    ),
  );

const open = (home: string, conversationId: string, skipExisting = false): Promise<AgyFiles> =>
  Effect.runPromise(openAgyFiles({ home, conversationId, skipExisting }));
const read = async (files: AgyFiles) => (await Effect.runPromise(files.read)).observations;

/** Describes each observation as one short string, to compare whole reads. */
const describeAll = (observations: ReadonlyArray<AgyFileObservation>): ReadonlyArray<string> =>
  observations.map((o) => {
    if (o.kind === "step") return `step ${o.conversationId.slice(0, 4)} ${String(o.step.index)}`;
    if (o.kind === "subagent") return `subagent ${o.link.conversationId.slice(0, 4)}`;
    if (o.kind === "unreadable") return `unreadable ${o.conversationId.slice(0, 4)}`;
    return o.kind;
  });

/** Registers a child in the `subagents/` folder of `parent`, the way `agy` does. */
const registerChild = (home: string, parent: string, child: string): void => {
  write(
    join(buildConversationFolder(home, parent), "subagents", `${child}.json`),
    JSON.stringify({
      conversationId: child,
      subagentDescriptor: { typeName: "self", role: "Helper" },
      state: "SUBAGENT_STATE_ALIVE",
    }),
  );
};

/** Writes the message in which `parent` started `child`. */
const writeLaunchMessage = (home: string, parent: string, child: string, callId: string): void => {
  write(
    join(buildConversationFolder(home, child), "messages", `${randomUUID()}.json`),
    JSON.stringify({
      sender: parent,
      sourceMetadata: {
        tool: {
          toolCall: {
            id: callId,
            name: "invoke_subagent",
            argumentsJson: JSON.stringify({ Prompt: "do it", Role: "Helper", TypeName: "self" }),
          },
        },
      },
    }),
  );
};

describe("a recorded conversation with a subagent", () => {
  it("decodes steps, subagent links, models, usage, and strips thinkingSignature; flags invalid planner usage", async () => {
    const files = await open(createHomeFromFixture("subagent-full"), FULL_ROOT);
    const observations = await read(files);

    expect(describeAll(observations)).toEqual([
      ...[0, 1, 2, 3, 4, 5].map((i) => `step 86a5 ${String(i)}`),
      "subagent e455",
      ...[0, 1, 2, 3, 4, 5, 6].map((i) => `step e455 ${String(i)}`),
    ]);
    expect(observations.find((o) => o.kind === "subagent")).toEqual({
      kind: "subagent",
      link: {
        conversationId: FULL_CHILD,
        launchToolCallId: "call_11946467374736309831",
        role: "File Writer",
        typeName: "self",
        brief:
          "Run the shell command `echo SUBMARK > sub.txt` in the workspace `/var/tmp/hercule-1283-work/subagent-full`, and then report back to me once it has completed.",
      },
    });
    expect(JSON.stringify(observations)).not.toContain("thinkingSignature");
    expect(await read(files)).toEqual([]);

    const steps = observations.flatMap((o) => (o.kind === "step" ? [o.step] : []));
    expect(steps[1]).toMatchObject({
      index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      model: "gemini-4-neon-high",
      usage: { inputTokens: 2229, cacheReadTokens: 6626, outputTokens: 424 },
      toolCalls: [{ name: "invoke_subagent", args: { Role: "File Writer", TypeName: "self" } }],
    });
    expect(steps[0]?.usage).toBeUndefined();

    const partialHome = createScratchHome("session-files");
    const partialId = randomUUID();
    write(
      transcriptOf(partialHome, partialId),
      line(0, { input_tokens: 5, output_tokens: 7 }) +
        line(1, {
          type: "PLANNER_RESPONSE",
          input_tokens: 0,
          cache_read_tokens: 0,
          output_tokens: 3,
        }) +
        line(2),
    );
    const partialSteps = (await read(await open(partialHome, partialId))).flatMap((o) =>
      o.kind === "step" ? [o.step] : [],
    );
    expect(partialSteps[0]).not.toHaveProperty("usage");
    expect(partialSteps[1]).toMatchObject({
      usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 3 },
    });
    expect(partialSteps[1]).not.toHaveProperty("hasInvalidUsage");
    expect(partialSteps[2]).not.toHaveProperty("hasInvalidUsage");

    for (const [label, counts] of [
      ["missing", {}],
      ["negative", { input_tokens: -1, cache_read_tokens: 0, output_tokens: 1 }],
      ["fractional", { input_tokens: 1.5, cache_read_tokens: 0, output_tokens: 1 }],
      ["text", { input_tokens: "5", cache_read_tokens: 0, output_tokens: 1 }],
      ["null", { input_tokens: null, cache_read_tokens: 0, output_tokens: 1 }],
    ] as const) {
      const home = createScratchHome("session-files");
      const id = randomUUID();
      write(transcriptOf(home, id), line(0, { type: "PLANNER_RESPONSE", ...counts }));
      const [observation] = await read(await open(home, id));
      expect(observation, label).toMatchObject({ kind: "step", step: { hasInvalidUsage: true } });
      expect(observation, label).not.toHaveProperty("step.usage");
    }
  });
});

describe("readRootConversationFact", () => {
  const build = (fields: Partial<AgyStep>): AgyStep => ({
    index: 0,
    type: "GENERIC",
    toolCalls: [],
    ...fields,
  });

  it("extracts input and provider-error facts and ignores empty or unrelated steps", () => {
    for (const [label, fields, expected] of [
      ["an input for a USER_INPUT step", { type: "USER_INPUT", content: "go" }, { kind: "input" }],
      [
        "a provider error with the error text for an ERROR_MESSAGE step",
        { type: "ERROR_MESSAGE", error: "503 no capacity" },
        { kind: "provider-error", words: "503 no capacity" },
      ],
      [
        "a provider error with the content when the error is empty",
        { type: "ERROR_MESSAGE", error: "", content: "503 in the content" },
        { kind: "provider-error", words: "503 in the content" },
      ],
      [
        "nothing for an ERROR_MESSAGE step with empty text",
        { type: "ERROR_MESSAGE", error: "", content: "" },
        undefined,
      ],
      ["nothing for an ERROR_MESSAGE step without text", { type: "ERROR_MESSAGE" }, undefined],
      ["nothing for any other step", { type: "GENERIC", content: "x" }, undefined],
    ] as const) {
      expect(readRootConversationFact(build(fields)), label).toEqual(expected);
    }
  });
});

describe("a conversation that grows", () => {
  it("returns only the new steps at each call, and holds a line until it is complete", async () => {
    const home = createScratchHome("session-files");
    const id = randomUUID();
    write(transcriptOf(home, id), line(0) + line(1));
    const files = await open(home, id);

    expect(describeAll(await read(files))).toEqual([
      `step ${id.slice(0, 4)} 0`,
      `step ${id.slice(0, 4)} 1`,
    ]);
    expect(await read(files)).toEqual([]);

    const torn = Buffer.from(line(2, { content: "héllo" }));
    const cut = torn.length - 6;
    appendFileSync(transcriptOf(home, id), torn.subarray(0, cut));
    expect(await read(files)).toEqual([]);

    appendFileSync(transcriptOf(home, id), torn.subarray(cut));
    appendFileSync(transcriptOf(home, id), line(3));
    expect(await read(files)).toMatchObject([
      { kind: "step", step: { index: 2, content: "héllo" } },
      { kind: "step", step: { index: 3 } },
    ]);
  });

  it("is not an error when the files are not there yet", async () => {
    const home = createScratchHome("session-files");
    const id = randomUUID();
    const files = await open(home, id);

    expect(await read(files)).toEqual([]);

    write(transcriptOf(home, id), line(0));
    expect(describeAll(await read(files))).toEqual([`step ${id.slice(0, 4)} 0`]);
  });

  it("returns a transcript bigger than one call may read over several calls, in order", async () => {
    const home = createScratchHome("session-files");
    const id = randomUUID();
    const total = 100;
    // 100 steps of 100 KiB are about 10 MiB, above what one call reads.
    write(transcriptOf(home, id), "");
    for (let i = 0; i < total; i += 1) {
      appendFileSync(transcriptOf(home, id), line(i, { content: "x".repeat(100 * 1024) }));
    }
    const files = await open(home, id);

    const first = await read(files);
    const indexes = first.map((o) => (o.kind === "step" ? o.step.index : -1));
    let calls = 1;
    while (indexes.length < total && calls < 10) {
      for (const o of await read(files)) indexes.push(o.kind === "step" ? o.step.index : -1);
      calls += 1;
    }

    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThan(total);
    expect(indexes).toEqual(Array.from({ length: total }, (_, i) => i));
  });
});

describe("skipExisting", () => {
  it("starts every transcript at its end, and announces an existing child only when it has a new step", async () => {
    const home = createHomeFromFixture("subagent-full");
    const files = await open(home, FULL_ROOT, true);

    expect(await read(files)).toEqual([]);

    appendFileSync(transcriptOf(home, FULL_ROOT), line(6, { content: "next turn" }));
    expect(describeAll(await read(files))).toEqual(["step 86a5 6"]);

    appendFileSync(transcriptOf(home, FULL_CHILD), line(7, { content: "more" }));
    const observations = await read(files);
    expect(describeAll(observations)).toEqual(["subagent e455", "step e455 7"]);
    expect(observations[0]).toMatchObject({
      link: { launchToolCallId: "call_11946467374736309831", role: "File Writer" },
    });
  });

  it("reads a transcript that did not exist yet from its start", async () => {
    const home = createScratchHome("session-files");
    const id = randomUUID();
    const files = await open(home, id, true);

    write(transcriptOf(home, id), line(0));

    expect(describeAll(await read(files))).toEqual([`step ${id.slice(0, 4)} 0`]);
  });
});

describe("a file that is not as agy writes it", () => {
  const createRootAndChild = (): { home: string; root: string; child: string } => {
    const home = createScratchHome("session-files");
    const root = randomUUID();
    const child = randomUUID();
    write(transcriptOf(home, root), launchLine(0));
    registerChild(home, root, child);
    write(transcriptOf(home, child), launchLine(0));
    writeLaunchMessage(home, root, child, "call_1");
    return { home, root, child };
  };

  it("reports malformed lines once while keeping prior lines and other conversations, and rejects replaced, truncated, oversized, or symlinked transcripts", async () => {
    for (const [label, bad] of [
      ["a line that is not JSON", "this is not json\n"],
      ["a line that is not an object", "[1,2]\n"],
      ["a step without a step_index", `${JSON.stringify({ type: "GENERIC" })}\n`],
      ["a step without a type", `${JSON.stringify({ step_index: 1 })}\n`],
    ] as const) {
      const { home, root, child } = createRootAndChild();
      const files = await open(home, root);
      await read(files);

      appendFileSync(transcriptOf(home, root), line(1) + bad + line(2));
      appendFileSync(transcriptOf(home, child), line(1));
      expect(await read(files), label).toMatchObject([
        { kind: "step", conversationId: root, step: { index: 1 } },
        { kind: "unreadable", conversationId: root },
        { kind: "step", conversationId: child, step: { index: 1 } },
      ]);

      appendFileSync(transcriptOf(home, root), line(3));
      appendFileSync(transcriptOf(home, child), line(2));
      expect(describeAll(await read(files)), label).toEqual([`step ${child.slice(0, 4)} 2`]);
    }

    const replaced = createRootAndChild();
    const replacedFiles = await open(replaced.home, replaced.root);
    await read(replacedFiles);
    const replacement = `${transcriptOf(replaced.home, replaced.root)}.new`;
    write(replacement, line(0) + line(1) + line(2));
    renameSync(replacement, transcriptOf(replaced.home, replaced.root));
    expect(describeAll(await read(replacedFiles)), "replaced").toEqual([
      `unreadable ${replaced.root.slice(0, 4)}`,
    ]);
    expect(await read(replacedFiles)).toEqual([]);

    const truncated = createRootAndChild();
    const truncatedFiles = await open(truncated.home, truncated.root);
    appendFileSync(transcriptOf(truncated.home, truncated.root), line(1));
    await read(truncatedFiles);
    writeFileSync(transcriptOf(truncated.home, truncated.root), line(0));
    expect(describeAll(await read(truncatedFiles)), "truncated").toEqual([
      `unreadable ${truncated.root.slice(0, 4)}`,
    ]);

    const huge = createRootAndChild();
    write(transcriptOf(huge.home, huge.root), line(0, { content: "x".repeat(5 * 1024 * 1024) }));
    expect(describeAll(await read(await open(huge.home, huge.root))), "oversized").toEqual([
      `unreadable ${huge.root.slice(0, 4)}`,
    ]);

    const linkFileHome = createScratchHome("session-files");
    const linkFileId = randomUUID();
    const elsewhereFile = join(createScratchHome("session-files-elsewhere"), "t.jsonl");
    write(elsewhereFile, line(0));
    mkdirSync(dirname(transcriptOf(linkFileHome, linkFileId)), { recursive: true });
    symlinkSync(elsewhereFile, transcriptOf(linkFileHome, linkFileId));
    expect(describeAll(await read(await open(linkFileHome, linkFileId))), "file-symlink").toEqual([
      `unreadable ${linkFileId.slice(0, 4)}`,
    ]);

    const linkLogsHome = createScratchHome("session-files");
    const linkLogsId = randomUUID();
    const elsewhereLogs = createScratchHome("session-files-elsewhere");
    write(join(elsewhereLogs, "transcript.jsonl"), line(0));
    mkdirSync(buildConversationFolder(linkLogsHome, linkLogsId), { recursive: true });
    symlinkSync(elsewhereLogs, join(buildConversationFolder(linkLogsHome, linkLogsId), "logs"));
    expect(describeAll(await read(await open(linkLogsHome, linkLogsId))), "logs-symlink").toEqual([
      `unreadable ${linkLogsId.slice(0, 4)}`,
    ]);

    const linkAppHome = createScratchHome("session-files");
    const linkAppId = randomUUID();
    const elsewhereApp = createScratchHome("session-files-elsewhere");
    write(transcriptOf(elsewhereApp, linkAppId), line(0));
    symlinkSync(join(elsewhereApp, APP_DATA_DIR), join(linkAppHome, APP_DATA_DIR));
    expect(describeAll(await read(await open(linkAppHome, linkAppId))), "app-symlink").toEqual([
      `unreadable ${linkAppId.slice(0, 4)}`,
    ]);
  });
});

describe("subagents", () => {
  it("holds the steps of a child whose launch message is late, and links it fully when the message comes", async () => {
    const home = createScratchHome("session-files");
    const root = randomUUID();
    const child = randomUUID();
    write(transcriptOf(home, root), launchLine(0));
    registerChild(home, root, child);
    write(transcriptOf(home, child), launchLine(0));
    const files = await open(home, root);

    expect(describeAll(await read(files))).toEqual([`step ${root.slice(0, 4)} 0`]);

    writeLaunchMessage(home, root, child, "call_late");
    const observations = await read(files);
    expect(describeAll(observations)).toEqual([
      `subagent ${child.slice(0, 4)}`,
      `step ${child.slice(0, 4)} 0`,
    ]);
    expect(observations[0]).toMatchObject({
      link: { launchToolCallId: "call_late" },
    });
  });

  it("reports a child that has had steps for 2 seconds without a launch message once, and never links it", async () => {
    const home = createScratchHome("session-files");
    const root = randomUUID();
    const child = randomUUID();
    write(transcriptOf(home, root), launchLine(0));
    registerChild(home, root, child);
    write(transcriptOf(home, child), launchLine(0));
    // Not a launch: the file that lists read messages, and a message from a task.
    write(join(buildConversationFolder(home, child), "messages", "read.json"), "{}");
    write(
      join(buildConversationFolder(home, child), "messages", `${randomUUID()}.json`),
      JSON.stringify({ sender: `${root}/task-2`, content: "finished" }),
    );
    const files = await open(home, root);

    const { early, late, after } = await readOnTestClock(files, [0, 1900, 200, 0]);

    expect(early).toEqual([]);
    expect(late).toEqual([
      {
        kind: "unreadable",
        conversationId: child,
        reason: "agy wrote no launch message for this subagent",
      },
    ]);
    expect(after).toEqual([]);
  });

  it("does not link a child from a launch message sent by another conversation or for another tool", async () => {
    const home = createScratchHome("session-files");
    const root = randomUUID();
    const child = randomUUID();
    write(transcriptOf(home, root), launchLine(0));
    registerChild(home, root, child);
    write(transcriptOf(home, child), launchLine(0));
    const toolMessage = (sender: string, name: string): string =>
      JSON.stringify({
        sender,
        sourceMetadata: { tool: { toolCall: { id: "call_x", name } } },
      });
    write(
      join(buildConversationFolder(home, child), "messages", `${randomUUID()}.json`),
      toolMessage(randomUUID(), "invoke_subagent"),
    );
    write(
      join(buildConversationFolder(home, child), "messages", `${randomUUID()}.json`),
      toolMessage(root, "swarm"),
    );
    const files = await open(home, root);

    const { late } = await readOnTestClock(files, [0, 0, 2100, 0]);

    expect(describeAll(late)).toEqual([`unreadable ${child.slice(0, 4)}`]);
  });

  it("retries a child whose folder is not there yet, and announces it before its first step", async () => {
    const home = createScratchHome("session-files");
    const root = randomUUID();
    const child = randomUUID();
    write(transcriptOf(home, root), launchLine(0));
    registerChild(home, root, child);
    const files = await open(home, root);

    expect(describeAll(await read(files))).toEqual([`step ${root.slice(0, 4)} 0`]);

    writeLaunchMessage(home, root, child, "call_1");
    expect(describeAll(await read(files))).toEqual([`subagent ${child.slice(0, 4)}`]);

    write(transcriptOf(home, child), launchLine(0));
    expect(describeAll(await read(files))).toEqual([`step ${child.slice(0, 4)} 0`]);
  });

  it("reports the subagents past the bound once in all, however many there are, and keeps reading the others", async () => {
    const home = createScratchHome("session-files");
    const root = randomUUID();
    write(transcriptOf(home, root), launchLine(0, 100));
    const children = Array.from({ length: 100 }, () => randomUUID()).sort();
    for (const child of children) {
      registerChild(home, root, child);
      write(transcriptOf(home, child), line(0));
      writeLaunchMessage(home, root, child, `call_${child}`);
    }
    const files = await open(home, root);

    const first = await read(files);

    expect(first.filter((o) => o.kind === "too-many-subagents")).toHaveLength(1);
    expect(first.filter((o) => o.kind === "unreadable")).toEqual([]);
    expect(first.filter((o) => o.kind === "subagent")).toHaveLength(64);
    expect(first.filter((o) => o.kind === "step")).toHaveLength(65);
    expect(await read(files)).toEqual([]);
  });

  it("looks at no more registration files than the bound, and says so once", async () => {
    const home = createScratchHome("session-files");
    const root = randomUUID();
    write(transcriptOf(home, root), line(0));
    for (let i = 0; i < 300; i += 1) registerChild(home, root, randomUUID());
    const files = await open(home, root);

    expect(describeAll(await read(files))).toEqual([
      `step ${root.slice(0, 4)} 0`,
      "too-many-subagents",
    ]);
    expect(await read(files)).toEqual([]);
  });

  it("does not count subagents known at a resume that have not grown toward the bound", async () => {
    const home = createScratchHome("session-files");
    const root = randomUUID();
    write(transcriptOf(home, root), launchLine(0, 64));
    for (let i = 0; i < 64; i += 1) {
      const old = randomUUID();
      registerChild(home, root, old);
      write(transcriptOf(home, old), line(0));
      writeLaunchMessage(home, root, old, `call_${old}`);
    }
    const files = await open(home, root, true);
    expect(await read(files)).toEqual([]);

    const fresh = randomUUID();
    appendFileSync(transcriptOf(home, root), launchLine(1));
    registerChild(home, root, fresh);
    write(transcriptOf(home, fresh), line(0));
    writeLaunchMessage(home, root, fresh, "call_fresh");

    expect(describeAll(await read(files))).toEqual([
      `step ${root.slice(0, 4)} 1`,
      `subagent ${fresh.slice(0, 4)}`,
      `step ${fresh.slice(0, 4)} 0`,
    ]);
  });
});

describe("listing the subagents folder", () => {
  it("lists the session's own folder on every call, so a child registered without a launch call is found", async () => {
    const home = createScratchHome("session-files");
    const root = randomUUID();
    const child = randomUUID();
    write(transcriptOf(home, root), line(0));
    const files = await open(home, root);
    expect(describeAll(await read(files))).toEqual([`step ${root.slice(0, 4)} 0`]);

    // No step of the root called the launch tool, as when `agy` registers a child for `/swarm`.
    registerChild(home, root, child);
    write(transcriptOf(home, child), line(0));
    writeLaunchMessage(home, root, child, "call_1");

    expect(describeAll(await read(files))).toEqual([
      `subagent ${child.slice(0, 4)}`,
      `step ${child.slice(0, 4)} 0`,
    ]);
  });

  it("reports a child registered without a launch call that never gets a launch message", async () => {
    const home = createScratchHome("session-files");
    const root = randomUUID();
    const child = randomUUID();
    write(transcriptOf(home, root), line(0));
    registerChild(home, root, child);
    write(transcriptOf(home, child), line(0));
    const files = await open(home, root);

    const { late } = await readOnTestClock(files, [0, 0, 2100, 0]);

    expect(describeAll(late)).toEqual([`unreadable ${child.slice(0, 4)}`]);
  });
});

describe("waiting for a link", () => {
  it("says it awaits a link while a child's steps wait for its launch message, and not after the child is announced or reported", async () => {
    const home = createScratchHome("session-files");
    const root = randomUUID();
    const child = randomUUID();
    write(transcriptOf(home, root), launchLine(0));
    registerChild(home, root, child);
    write(transcriptOf(home, child), line(0));
    const files = await open(home, root);

    expect((await Effect.runPromise(files.read)).isAwaitingLink).toBe(true);

    writeLaunchMessage(home, root, child, "call_1");
    expect((await Effect.runPromise(files.read)).isAwaitingLink).toBe(false);
  });

  it("stops awaiting once the wait ran out and the child was reported unreadable", async () => {
    const home = createScratchHome("session-files");
    const root = randomUUID();
    const child = randomUUID();
    write(transcriptOf(home, root), launchLine(0));
    registerChild(home, root, child);
    write(transcriptOf(home, child), line(0));
    const files = await open(home, root);

    const flags = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const results: Array<boolean> = [];
          for (const advance of [0, 1900, 200]) {
            yield* TestClock.adjust(Duration.millis(advance));
            results.push((yield* files.read).isAwaitingLink);
          }
          return results;
        }),
        TestClock.layer(),
      ),
    );

    expect(flags).toEqual([true, true, false]);
  });

  it("does not await anything for a conversation with no children", async () => {
    const home = createScratchHome("session-files");
    const root = randomUUID();
    write(transcriptOf(home, root), line(0));

    expect((await Effect.runPromise((await open(home, root)).read)).isAwaitingLink).toBe(false);
  });
});

describe("an id of the session's conversation that is not a UUID", () => {
  it("reports the conversation unreadable once and reads nothing, so that the id never becomes a path", async () => {
    const home = createScratchHome("session-files");
    write(
      join(home, APP_DATA_DIR, "outside", ".system_generated", "logs", "transcript.jsonl"),
      line(0),
    );
    const files = await open(home, "../outside");

    expect(await read(files)).toEqual([
      {
        kind: "unreadable",
        conversationId: "../outside",
        reason: "the conversation id is not a UUID",
      },
    ]);
    expect(await read(files)).toEqual([]);
  });
});

describe("a step with forged token counts", () => {
  const readSteps = async (home: string, id: string) =>
    (await read(await open(home, id))).flatMap((o) => (o.kind === "step" ? [o.step] : []));
  const counts = (input: number) => ({
    type: "PLANNER_RESPONSE",
    input_tokens: input,
    cache_read_tokens: 0,
    output_tokens: 1,
  });

  it("has no usage and is marked as having invalid usage, so two such steps cannot add up past the safe range", async () => {
    const home = createScratchHome("session-files");
    const id = randomUUID();
    write(
      transcriptOf(home, id),
      line(0, counts(Number.MAX_SAFE_INTEGER)) + line(1, counts(Number.MAX_SAFE_INTEGER)),
    );

    const steps = await readSteps(home, id);

    expect(steps).toHaveLength(2);
    for (const step of steps) {
      expect(step).not.toHaveProperty("usage");
      expect(step.hasInvalidUsage).toBe(true);
    }
  });

  it("keeps a count at the bound, and refuses one past it", async () => {
    const home = createScratchHome("session-files");
    const id = randomUUID();
    write(transcriptOf(home, id), line(0, counts(1e9)) + line(1, counts(1e9 + 1)));

    const steps = await readSteps(home, id);

    expect(steps[0]?.usage).toEqual({ inputTokens: 1e9, cacheReadTokens: 0, outputTokens: 1 });
    expect(steps[1]?.hasInvalidUsage).toBe(true);
  });
});

describe("a transcript with a null optional field", () => {
  it("reads a field whose value is null as absent", async () => {
    const home = createScratchHome("session-files");
    const id = randomUUID();
    write(
      transcriptOf(home, id),
      line(0, { content: null, thinking: null, model: null, tool_calls: null, status: null }),
    );

    const [observation] = await read(await open(home, id));

    expect(observation).toEqual({
      kind: "step",
      conversationId: id,
      step: { index: 0, type: "GENERIC", toolCalls: [] },
    });
  });
});

describe("the media of a step", () => {
  const readSteps = async (home: string, id: string) =>
    (await read(await open(home, id))).flatMap((o) => (o.kind === "step" ? [o.step] : []));

  it("keeps each media's type and address, and reads media of another shape as none, without losing the step", async () => {
    const home = createScratchHome("session-files");
    const id = randomUUID();
    const uri = "file:///home/someone/agy/media/step_0_media_0.png";
    write(
      transcriptOf(home, id),
      line(0, { media: [{ mime_type: "image/png", uri }] }) +
        line(1, { media: [{ uri }] }) +
        line(2, { media: [{ mime_type: "image/png", uri: 7 }] }) +
        line(3, { media: "step_0_media_0.png" }) +
        line(4, { media: null }),
    );

    const steps = await readSteps(home, id);

    expect(steps.map((step) => step.media)).toEqual([
      [{ mimeType: "image/png", uri }],
      [{ uri }],
      [],
      [],
      undefined,
    ]);
  });
});

describe("a line that is too long", () => {
  it("returns the complete lines before a too-long unfinished tail, then reports the transcript", async () => {
    const home = createScratchHome("session-files");
    const id = randomUUID();
    write(transcriptOf(home, id), line(0) + line(1) + "x".repeat(5 * 1024 * 1024));

    expect(describeAll(await read(await open(home, id)))).toEqual([
      `step ${id.slice(0, 4)} 0`,
      `step ${id.slice(0, 4)} 1`,
      `unreadable ${id.slice(0, 4)}`,
    ]);
  });
});
