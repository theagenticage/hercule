import {
  linkSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { takeStartMarks } from "../../edit-marks";
import { SESSION_MARKS_DIR_VARIABLE } from "../../edit-marks/mark-format";
import { cleanupHomes, createScratchHome } from "../testing";
import { listGuardedHomePaths } from "./harness-home";
import {
  HOOK_RULES_VARIABLE,
  INPUT_DEADLINE_MS,
  answerPreToolCall,
  buildSubagentReason,
  encodeHookRules,
} from "./pre-tool-hook";
import type { HookRules } from "./pre-tool-hook";

afterEach(cleanupHomes);

/** The environment of an `agy` process whose session has these rules. */
const rulesEnv = (
  accessMode: HookRules["accessMode"],
  rules: Partial<Omit<HookRules, "accessMode">> = {},
): Record<string, string> => ({
  [HOOK_RULES_VARIABLE]: encodeHookRules({
    accessMode,
    readOnlyFolders: [],
    harnessHomePaths: [],
    conversationIdFile: "/nowhere/conversation-id",
    ...rules,
  }),
});

/** Every mode but Full access guards the files; only Approval required also denies web search. */
const GUARDED = rulesEnv("auto-accept-edits");
const APPROVAL = rulesEnv("approval-required");
const FULL = rulesEnv("full-access");
const CONFIG_FOLDERS = [".agents", ".agent", "_agents", "_agent"];

/** The input `agy` 1.5.15 gives a PreToolUse hook, as recorded. */
const hookInput = (cwd: string, toolCall: Record<string, unknown>): string =>
  JSON.stringify({
    conversationId: "1",
    cwd,
    hookEventName: "PreToolUse",
    lastUserInput: 'Run "CommandLine":"decoy" and write "Path":"/x" please',
    toolCall,
    workspacePaths: [cwd],
  });

const editInput = (cwd: string, path: unknown, name = "write_file"): string =>
  hookInput(cwd, { args: { Content: "x", Path: path }, id: "call_5", name });

/** A git repository `root` with the session in `root/sub`, and links that lead to `.agents`. */
const setUpRepo = () => {
  const root = realpathSync(createScratchHome("hook-repo"));
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, ".agents", "plugins"), { recursive: true });
  writeFileSync(join(root, ".agents", "hooks.json"), "{}");
  mkdirSync(join(root, "sub", ".agents"), { recursive: true });
  symlinkSync(join(root, ".agents"), join(root, "sub", "agents-link"));
  symlinkSync(join(root, ".agents", "hooks.json"), join(root, "sub", "hooks-link"));
  symlinkSync(root, join(root, "root-link"));
  return { root, cwd: join(root, "sub") };
};

const readReason = (answer: string): string => (JSON.parse(answer) as { reason: string }).reason;

const isDenied = (answer: string): boolean =>
  (JSON.parse(answer || "{}") as { decision?: string }).decision === "deny";

describe("the marks", () => {
  const writeMarkFor = (toolCall: Record<string, unknown>, marks: string) =>
    answerPreToolCall(hookInput("/work", toolCall), { HERCULE_SESSION_MARKS_DIR: marks });
  const readMarks = (marks: string) =>
    takeStartMarks(marks).map(({ toolUseId, shellCommand }) => ({ toolUseId, shellCommand }));

  it("writes marks for shell commands and edits, ignores non-marked/unsafe calls, never overwrites, and marks before denying", () => {
    const marks = createScratchHome("hook-marks");
    const command = "echo \"a b\" \\ 'c'\nls";

    const answer = writeMarkFor(
      {
        args: { CommandLine: command, WaitMsBeforeAsync: 5000 },
        id: "call_123",
        name: "run_command",
      },
      marks,
    );
    expect(answer).toBe("");
    expect(readMarks(marks)).toEqual([{ toolUseId: "call_123", shellCommand: command }]);

    for (const name of ["edit_file", "write_file"]) {
      const editMarks = createScratchHome("hook-marks");
      writeMarkFor(
        { args: { Content: 'x "CommandLine":"y"', Path: "/work/a.txt" }, id: "call_9", name },
        editMarks,
      );
      expect(readMarks(editMarks), name).toEqual([
        { toolUseId: "call_9", shellCommand: undefined },
      ]);
    }

    const ignoredMarks = createScratchHome("hook-marks");
    writeMarkFor({ args: { query: "x" }, id: "call_1", name: "search_web" }, ignoredMarks);
    writeMarkFor(
      { args: { CommandLine: "ls" }, id: "../escape", name: "run_command" },
      ignoredMarks,
    );
    answerPreToolCall(hookInput("/work", { args: {}, id: "call_2", name: "run_command" }), {});
    expect(readdirSync(ignoredMarks)).toEqual([]);

    const overwriteMarks = createScratchHome("hook-marks");
    const call = { args: { CommandLine: "first" }, id: "call_3", name: "run_command" };
    writeMarkFor(call, overwriteMarks);
    writeMarkFor({ ...call, args: { CommandLine: "second" } }, overwriteMarks);
    const missingDirAnswer = writeMarkFor(call, join(overwriteMarks, "gone"));
    expect(readMarks(overwriteMarks)).toEqual([{ toolUseId: "call_3", shellCommand: "first" }]);
    expect(missingDirAnswer).toBe("");

    const { cwd } = setUpRepo();
    const deniedMarks = createScratchHome("hook-marks");
    const deniedAnswer = answerPreToolCall(editInput(cwd, ".agents/hooks.json"), {
      ...GUARDED,
      HERCULE_SESSION_MARKS_DIR: deniedMarks,
    });
    expect(isDenied(deniedAnswer)).toBe(true);
    expect(readMarks(deniedMarks).map((mark) => mark.toolUseId)).toEqual(["call_5"]);
  });
});

describe("the policy inputs", () => {
  it("denies web search only in Approval required", () => {
    const search = hookInput("/work", { args: { query: "x" }, id: "call_6", name: "search_web" });

    expect(JSON.parse(answerPreToolCall(search, APPROVAL))).toEqual({
      decision: "deny",
      reason:
        "Web search is off in Approval required, because a search runs without a card. Ask the user, or switch the thread to another access mode.",
    });
    expect(answerPreToolCall(search, GUARDED)).toBe("");
    expect(answerPreToolCall(search, FULL)).toBe("");
  });

  describe("the browser agent", () => {
    const subagent = (typeName: unknown) =>
      hookInput("/work", {
        args: { Prompt: "x", Role: "Web Browser", TypeName: typeName },
        id: "call_8",
        name: "invoke_subagent",
      });
    const chromeCall = hookInput("/work", {
      args: { toolSummary: "List open pages" },
      id: "call_9",
      name: "mcp_chrome_devtools_list_pages",
    });

    it("denies browser subagent and chrome MCP outside Full access, normalizes TypeName, allows other subagents, and handles undecodable calls", () => {
      for (const [mode, env] of [
        ["Approval required", APPROVAL],
        ["Auto-accept edits", GUARDED],
      ] as const) {
        for (const input of [subagent("browser"), chromeCall]) {
          expect(readReason(answerPreToolCall(input, env)), mode).toBe(
            `The browser agent is off in ${mode}: it acts in your own Chrome, with your logins, and Hercule cannot ask you first. Switch the thread to Full access to use it.`,
          );
        }
      }

      expect(answerPreToolCall(subagent("browser"), FULL)).toBe("");
      expect(answerPreToolCall(chromeCall, FULL)).toBe("");

      for (const typeName of [" Browser ", "BROWSER", "browser\n", "\u0085browser\u00A0"]) {
        expect(
          isDenied(answerPreToolCall(subagent(typeName), GUARDED)),
          JSON.stringify(typeName),
        ).toBe(true);
      }

      const marks = createScratchHome("marks");
      const env = { ...APPROVAL, [SESSION_MARKS_DIR_VARIABLE]: marks };
      for (const typeName of ["general", "", undefined, 5, "browser agent"]) {
        expect(answerPreToolCall(subagent(typeName), env), String(typeName)).toBe("");
      }
      expect(readdirSync(marks)).toEqual([]);

      const undecodable = JSON.stringify({
        cwd: "/work",
        toolCall: { id: "c", name: "invoke_subagent", args: "TypeName=browser" },
      });
      expect(readReason(answerPreToolCall(undecodable, GUARDED))).toContain("could not read");
      expect(answerPreToolCall(undecodable, FULL)).toBe("");
    });
  });

  it("allows everything in Full access, and only there", () => {
    const { cwd } = setUpRepo();

    expect(answerPreToolCall(editInput(cwd, ".agents/hooks.json"), FULL)).toBe("");
    expect(answerPreToolCall("not json", FULL)).toBe("");
  });

  it("denies edits, searches and undecodable calls when rules are missing or malformed, while still allowing run_command", () => {
    const { cwd } = setUpRepo();
    const search = hookInput(cwd, { args: { query: "x" }, id: "call_6", name: "search_web" });
    const badEnvs: ReadonlyArray<readonly [string, Record<string, string>]> = [
      ["missing", {}],
      ["empty", { [HOOK_RULES_VARIABLE]: "" }],
      ["not JSON", { [HOOK_RULES_VARIABLE]: "{" }],
      [
        "an unknown mode",
        {
          [HOOK_RULES_VARIABLE]: '{"accessMode":"yolo","readOnlyFolders":[],"harnessHomePaths":[]}',
        },
      ],
      [
        "an old mode that is not exact",
        {
          [HOOK_RULES_VARIABLE]:
            '{"accessMode":"Full access","readOnlyFolders":[],"harnessHomePaths":[]}',
        },
      ],
      ["without the folders", { [HOOK_RULES_VARIABLE]: '{"accessMode":"full-access"}' }],
      [
        "folders that are not text",
        {
          [HOOK_RULES_VARIABLE]:
            '{"accessMode":"full-access","readOnlyFolders":[1],"harnessHomePaths":[]}',
        },
      ],
    ];

    for (const [label, env] of badEnvs) {
      for (const answer of [
        answerPreToolCall(editInput(cwd, "src/a.ts"), env),
        answerPreToolCall(search, env),
        answerPreToolCall(
          hookInput(cwd, { args: { TypeName: "browser" }, id: "c", name: "invoke_subagent" }),
          env,
        ),
        answerPreToolCall("not json", env),
      ]) {
        expect(readReason(answer), label).toContain("own setup for this session is wrong");
        expect(readReason(answer), label).toContain("Full access");
      }
      expect(
        answerPreToolCall(
          hookInput(cwd, { args: { CommandLine: "ls" }, id: "c", name: "run_command" }),
          env,
        ),
        label,
      ).toBe("");
    }
  });

  it("denies undecodable inputs and non-string Paths outside Full access, and reads Path only from top-level args", () => {
    const undecodableInputs: ReadonlyArray<readonly [string, string | undefined]> = [
      ["not JSON", "not json"],
      ["no input at all", undefined],
      [
        "no cwd",
        JSON.stringify({ toolCall: { id: "c", name: "write_file", args: { Path: "a" } } }),
      ],
      [
        "no tool call id",
        JSON.stringify({ cwd: "/w", toolCall: { name: "write_file", args: {} } }),
      ],
      ["a text field only holding the fields", JSON.stringify({ lastUserInput: '"cwd":"/w"' })],
    ];
    for (const [label, input] of undecodableInputs) {
      expect(readReason(answerPreToolCall(input, GUARDED)), label).toContain("could not read");
      expect(readReason(answerPreToolCall(input, APPROVAL)), label).toContain("could not read");
      expect(answerPreToolCall(input, FULL), label).toBe("");
    }

    const { cwd } = setUpRepo();
    for (const path of [undefined, 5, ["a"], null]) {
      expect(readReason(answerPreToolCall(editInput(cwd, path), GUARDED)), String(path)).toContain(
        "could not read",
      );
    }

    const decoy = hookInput(cwd, {
      args: { Content: '"Path":"/r/.agents/hooks.json"', Path: "src/a.ts" },
      id: "call_7",
      name: "write_file",
    });
    expect(answerPreToolCall(decoy, GUARDED)).toBe("");
  });
});

describe("a subagent's call", () => {
  const OWN = "11111111-1111-1111-1111-111111111111";
  const CHILD = "22222222-2222-2222-2222-222222222222";
  const callIn = (conversationId: unknown, toolCall: Record<string, unknown>): string =>
    JSON.stringify({ conversationId, cwd: "/work", toolCall });
  const command = (conversationId: unknown) =>
    callIn(conversationId, { args: { CommandLine: "ls" }, id: "call_1", name: "run_command" });
  const edit = (conversationId: unknown) =>
    callIn(conversationId, {
      args: { Content: "x", Path: "/work/a.txt" },
      id: "call_2",
      name: "write_file",
    });
  const read = (conversationId: unknown) =>
    callIn(conversationId, {
      args: { AbsolutePath: "/work/a.txt" },
      id: "call_3",
      name: "view_file",
    });

  /** The environment of a session whose own conversation id is `ownId`, or whose file is missing for undefined. */
  const sessionEnv = (mode: HookRules["accessMode"], ownId: string | undefined) => {
    const file = join(createScratchHome("hook-conversation"), "conversation-id");
    if (ownId !== undefined) writeFileSync(file, ownId);
    return rulesEnv(mode, { conversationIdFile: file });
  };

  const mcp = (conversationId: unknown) =>
    callIn(conversationId, { args: {}, id: "call_6", name: "mcp_tools_whoami" });

  it("denies subagent commands, file changes, and MCP calls outside Full access, and takes no mark for MCP", () => {
    for (const [name, mode] of [
      ["Approval required", "approval-required"],
      ["Auto-accept edits", "auto-accept-edits"],
    ] as const) {
      for (const [what, build] of [
        ["command", command],
        ["file change", edit],
      ] as const) {
        expect(
          readReason(answerPreToolCall(build(CHILD), sessionEnv(mode, OWN))),
          `${mode}:${what}`,
        ).toBe(
          `Hercule refused this subagent's ${what}: in ${name} a subagent cannot ask you for approval, because Antigravity does not pass its requests on. Do this step in the main agent, or switch the thread to Full access.`,
        );
      }

      const mcpReason = readReason(answerPreToolCall(mcp(CHILD), sessionEnv(mode, OWN)));
      expect(mcpReason, `${mode}:mcp`).toBe(buildSubagentReason("mcp", mode));
      expect(mcpReason, `${mode}:mcp`).toContain(`this subagent's MCP tool call: in ${name}`);
    }

    const marks = createScratchHome("hook-marks");
    answerPreToolCall(mcp(CHILD), {
      ...sessionEnv("approval-required", OWN),
      [SESSION_MARKS_DIR_VARIABLE]: marks,
    });
    expect(readdirSync(marks)).toEqual([]);
  });

  it("allows own-session calls, subagent reads, Full access, and falls open on missing/invalid conversation ids", () => {
    for (const mode of ["approval-required", "auto-accept-edits"] as const) {
      const env = sessionEnv(mode, OWN);
      expect(answerPreToolCall(command(OWN), env), `${mode}:own-cmd`).toBe("");
      expect(answerPreToolCall(edit(OWN), env), `${mode}:own-edit`).toBe("");
      expect(answerPreToolCall(mcp(OWN), env), `${mode}:own-mcp`).toBe("");
    }

    expect(answerPreToolCall(read(CHILD), sessionEnv("approval-required", OWN))).toBe("");

    const fullEnv = sessionEnv("full-access", OWN);
    expect(answerPreToolCall(command(CHILD), fullEnv)).toBe("");
    expect(answerPreToolCall(edit(CHILD), fullEnv)).toBe("");
    expect(answerPreToolCall(mcp(CHILD), fullEnv)).toBe("");

    const approvalEnv = sessionEnv("approval-required", OWN);
    for (const id of ["", "../x", "a b", undefined, 5]) {
      expect(answerPreToolCall(command(id), approvalEnv), `bad-id:${String(id)}`).toBe("");
      expect(answerPreToolCall(edit(id), approvalEnv), `bad-id:${String(id)}`).toBe("");
      expect(answerPreToolCall(mcp(id), approvalEnv), `bad-id:${String(id)}`).toBe("");
    }

    for (const own of [undefined, "", "not an id\n../x"]) {
      const env = sessionEnv("approval-required", own);
      expect(answerPreToolCall(command(CHILD), env), `bad-own:${String(own)}`).toBe("");
      expect(answerPreToolCall(edit(CHILD), env), `bad-own:${String(own)}`).toBe("");
    }

    const folder = createScratchHome("hook-conversation");
    expect(
      answerPreToolCall(
        command(CHILD),
        rulesEnv("approval-required", { conversationIdFile: folder }),
      ),
    ).toBe("");
  });

  it("gives a guarded path its own reason first", () => {
    const { cwd } = setUpRepo();
    const input = JSON.stringify({
      conversationId: CHILD,
      cwd,
      toolCall: {
        args: { Content: "x", Path: ".agents/hooks.json" },
        id: "call_4",
        name: "write_file",
      },
    });

    expect(readReason(answerPreToolCall(input, sessionEnv("approval-required", OWN)))).toContain(
      "decides what the agent may do without asking",
    );
  });
});

describe("the guard of the approval files", () => {
  const decide = (cwd: string, path: string, env: Record<string, string> = GUARDED) =>
    answerPreToolCall(editInput(cwd, path), env);

  it("denies guarded approval files across path forms, config folder aliases, and surrounding whitespace", () => {
    const { root, cwd } = setUpRepo();
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["a plain path", join(root, "sub", ".agents", "hooks.json")],
      ["a relative path", ".agents/mcp_config.json"],
      ["a path with ..", "a/../.agents/hooks.json"],
      ["a link to .agents", "agents-link/plugins.json"],
      ["a link to the file itself", "hooks-link"],
      [
        "a path through a link to the repository",
        join(root, "root-link", ".agents", "plugins", "x", "hooks.json"),
      ],
      ["the git root above the folder", "../.agents/hooks.json"],
      ["a file below a folder that does not exist yet", ".agents/plugins/new/plugin.json"],
    ];

    for (const [label, path] of cases) {
      expect(JSON.parse(decide(cwd, path)), label).toEqual({
        decision: "deny",
        reason: `Hercule does not let the agent change ${path}: it decides what the agent may do without asking. Ask the user to change it.`,
      });
    }

    for (const name of CONFIG_FOLDERS) {
      for (const path of [
        `${name}/hooks.json`,
        `${name}/plugins.json`,
        `${name}/mcp_config.json`,
        `${name}/agents.json`,
        `${name}/rules.json`,
        `${name}/plugins/p/plugin.json`,
        `../${name}/hooks.json`,
      ]) {
        expect(isDenied(decide(cwd, path)), `${name}:${path}`).toBe(true);
      }
      expect(decide(cwd, `${name}/rules/x.md`), name).toBe("");
    }

    for (const path of [
      ".agents/hooks.json ",
      ".agents/hooks.json\n",
      ".agents/hooks.json\u0085",
      ".agents/hooks.json\u00A0",
      ".agents/hooks.json\u3000",
      "\t .agents/hooks.json \r\n",
    ]) {
      expect(isDenied(decide(cwd, path)), JSON.stringify(path)).toBe(true);
    }
    expect(decide(cwd, "src/a.ts ")).toBe("");
  });

  it("handles hard links, symlinks with .., dangling links, link loops, and non-repo folders", () => {
    const { root, cwd } = setUpRepo();
    linkSync(join(root, ".agents", "hooks.json"), join(cwd, "hardlink.json"));
    expect(isDenied(decide(cwd, "hardlink.json")), "hardlink").toBe(true);

    mkdirSync(join(root, ".agents", "plugins", "p"), { recursive: true });
    symlinkSync(join(root, ".agents", "plugins", "p"), join(cwd, "sub"));
    expect(isDenied(decide(cwd, "sub/../hooks.json")), "link+dotdot").toBe(true);

    symlinkSync(join(root, ".agents", "plugins.json"), join(cwd, "dangling-guarded"));
    expect(isDenied(decide(cwd, "dangling-guarded")), "dangling-guarded").toBe(true);

    symlinkSync(join(cwd, "loop-b"), join(cwd, "loop-a"));
    symlinkSync(join(cwd, "loop-a"), join(cwd, "loop-b"));
    symlinkSync(join(cwd, "nowhere", "file"), join(cwd, "dangling-unguarded"));
    expect(decide(cwd, "loop-a/x"), "loop").toBe("");
    expect(decide(cwd, "dangling-unguarded"), "dangling-unguarded").toBe("");

    const folder = realpathSync(createScratchHome("hook-norepo"));
    mkdirSync(join(folder, "sub"));
    expect(decide(join(folder, "sub"), "../.agents/hooks.json"), "outside-repo-parent").toBe("");
    expect(isDenied(decide(join(folder, "sub"), ".agents/hooks.json")), "outside-repo-cwd").toBe(
      true,
    );
  });

  it("denies every path inside each read-only folder, and only when the rules list them", () => {
    const { root, cwd } = setUpRepo();
    const skills = join(createScratchHome("hook-skills"), "skills");
    const other = join(createScratchHome("hook-other"), "docs");
    mkdirSync(skills);
    mkdirSync(other);
    symlinkSync(skills, join(root, "skills-link"));
    const env = rulesEnv("auto-accept-edits", { readOnlyFolders: [skills, other] });

    expect(readReason(decide(cwd, join(other, "a.md"), env))).toBe(
      `Hercule gives the agent this folder to read, not to change: ${join(other, "a.md")}. Ask the user to change it.`,
    );
    expect(isDenied(decide(cwd, join(skills, "deploy", "SKILL.md"), env))).toBe(true);
    expect(isDenied(decide(cwd, join(root, "skills-link", ".git", "config"), env))).toBe(true);
    expect(decide(cwd, join(skills, "..", "other.md"), env)).toBe("");
    expect(decide(cwd, join(skills, "deploy", "SKILL.md"))).toBe("");
  });

  it("denies every path the Harness Home owns, with the reason of Hercule's own files", () => {
    const { cwd } = setUpRepo();
    const home = createScratchHome("hook-home");
    const hooks = join(home, "config", "hooks.json");
    const env = rulesEnv("approval-required", {
      harnessHomePaths: [hooks, join(home, "config", "plugins")],
    });

    expect(readReason(decide(cwd, hooks, env))).toBe(
      `Hercule does not let the agent change ${hooks}: it decides what the agent may do without asking. Ask the user to change it.`,
    );
    expect(isDenied(decide(cwd, join(home, "config", "plugins", "p", "x.json"), env))).toBe(true);
    expect(decide(cwd, join(home, "config", "other.json"), env)).toBe("");
    expect(decide(cwd, hooks, FULL)).toBe("");
  });

  it("denies a change to the files Hercule reads in any conversation's brain folder, and lets the model's own files be written", () => {
    const { cwd } = setUpRepo();
    const home = createScratchHome("hook-home");
    const env = rulesEnv("auto-accept-edits", {
      harnessHomePaths: [...listGuardedHomePaths(home)],
    });
    const brain = join(home, "antigravity-acp", "brain");

    expect(isDenied(decide(cwd, join(brain, "conv-1", ".system_generated"), env))).toBe(true);
    expect(
      isDenied(decide(cwd, join(brain, "conv-2", ".system_generated", "steps", "1.json"), env)),
    ).toBe(true);
    expect(
      isDenied(decide(cwd, join(brain, "conv-2", ".SYSTEM_GENERATED", "steps", "1.json"), env)),
    ).toBe(true);
    expect(decide(cwd, join(brain, "conv-1", "task.md"), env)).toBe("");
    expect(decide(cwd, join(brain, "conv-1", "implementation_plan.md"), env)).toBe("");
    expect(decide(cwd, join(brain, "conv-1", "notes", ".system_generated"), env)).toBe("");
    expect(decide(cwd, join(brain, ".system_generated"), env)).toBe("");
    expect(decide(cwd, join(brain, "conv-1", ".system_generated", "steps", "1.json"), FULL)).toBe(
      "",
    );
  });

  it("denies case-folded, Unicode-normalized, and HFS+-ignored variants of guarded paths", () => {
    const folder = realpathSync(createScratchHome("hook-case"));
    for (const path of [
      ".agents/Hooks.json",
      ".agents/MCP_CONFIG.json",
      ".agents/Plugins/p/hooks.json",
      ".AGENTS/hooks.json",
      "_Agents/mcp_config.json",
      ".agents/plugins.JSON",
      ".agents/hoo\u212As.json",
      ".agents/hook\u017F.json",
      ".agents/plugins.j\u017Fon",
      ".agents/mcp_conf\u0131g.json",
    ]) {
      expect(isDenied(decide(folder, path)), path).toBe(true);
    }

    const hfsIgnored = [
      ...[0x200c, 0x200d, 0x200e, 0x200f],
      ...[0x202a, 0x202b, 0x202c, 0x202d, 0x202e],
      ...[0x206a, 0x206b, 0x206c, 0x206d, 0x206e, 0x206f],
      0xfeff,
    ];
    for (const code of hfsIgnored) {
      const label = `U+${code.toString(16).toUpperCase()}`;
      const ignored = String.fromCodePoint(code);
      expect(isDenied(decide(folder, `.agents/hooks${ignored}.json`)), label).toBe(true);
      expect(isDenied(decide(folder, `.agents${ignored}/plugins/p.json`)), label).toBe(true);
    }
    expect(decide(folder, ".agents/notes.json")).toBe("");

    const readOnly = join(folder, "r\u00E9sum\u00E9s");
    const env = rulesEnv("auto-accept-edits", { readOnlyFolders: [readOnly] });
    expect(isDenied(decide(folder, `re\u0301sume\u0301s/new.md`, env)), "NFD").toBe(true);
    expect(isDenied(decide(folder, `R\u00C9SUM\u00C9S/new.md`, env)), "uppercase").toBe(true);
    expect(decide(folder, "resumes/new.md", env), "different-word").toBe("");
  });

  it("reads a Path that starts with ~ or is a file: URL as the path it may name, and guards both", () => {
    const { root, cwd } = setUpRepo();
    const hooks = join(root, ".agents", "hooks.json");
    const home = root;
    const env = { ...GUARDED, HOME: home };

    expect(isDenied(answerPreToolCall(editInput(cwd, "~/.agents/hooks.json"), env))).toBe(true);
    expect(isDenied(decide(cwd, `file://${hooks}`))).toBe(true);
    expect(isDenied(decide(cwd, `FILE://${hooks}`))).toBe(true);
    expect(isDenied(decide(cwd, `File:${hooks}`))).toBe(true);
    expect(isDenied(decide(cwd, `file:${hooks}`))).toBe(true);
    expect(decide(cwd, `FILE://${join(root, "src", "a.ts")}`)).toBe("");
    expect(decide(cwd, "~/src/a.ts")).toBe("");
  });

  describe("the folders a plugins.json lists", () => {
    const writePluginsFile = (root: string, content: string) =>
      writeFileSync(join(root, ".agents", "plugins.json"), content);

    it("guards a listed folder, relative to the folder that holds .agents, or absolute", () => {
      const { root, cwd } = setUpRepo();
      const absolute = join(createScratchHome("hook-plugins"), "more");
      writePluginsFile(
        root,
        JSON.stringify({ entries: [{ path: "myplugins" }, { path: absolute }] }),
      );

      expect(isDenied(decide(cwd, "../myplugins/p/hooks.json"))).toBe(true);
      expect(isDenied(decide(cwd, join(absolute, "p", "plugin.json")))).toBe(true);
      expect(decide(cwd, "../other/p/hooks.json")).toBe("");
    });

    it("guards the folder an entry `.` names, saying that the manifest lists it", () => {
      const { root, cwd } = setUpRepo();
      writePluginsFile(root, JSON.stringify({ entries: [{ path: "." }] }));

      const reason = readReason(decide(cwd, "src/a.ts"));

      expect(reason).toContain(`${join(root, ".agents", "plugins.json")} lists a plugin folder`);
      expect(reason).not.toContain("it decides what the agent may do without asking");
    });

    it("lists no folder for a manifest with no entries, and the fixed guard stays", () => {
      const { root, cwd } = setUpRepo();
      writePluginsFile(root, "{}");

      expect(decide(cwd, "../myplugins/p/hooks.json")).toBe("");
      expect(isDenied(decide(cwd, "../.agents/hooks.json"))).toBe(true);
    });

    it("treats a missing manifest as no problem", () => {
      const { cwd } = setUpRepo();

      expect(decide(cwd, "../myplugins/p/hooks.json")).toBe("");
    });

    it("denies every edit when plugins.json is malformed, oversized, not a regular file, or a named pipe", () => {
      const malformed: ReadonlyArray<readonly [string, string]> = [
        ["not JSON", "{"],
        ["JSON of another shape", "5"],
        ["an entry with no path", JSON.stringify({ entries: [{ name: "x" }] })],
        ["an entry that is a bare string", JSON.stringify({ entries: ["myplugins"] })],
        ["an entry whose path is not text", JSON.stringify({ entries: [{ path: 5 }] })],
        [
          "a file larger than the limit",
          JSON.stringify({ entries: [{ path: "myplugins" }], pad: "x".repeat(70_000) }),
        ],
      ];
      for (const [label, content] of malformed) {
        const { root, cwd } = setUpRepo();
        writePluginsFile(root, content);
        const reason = readReason(decide(cwd, "src/a.ts"));
        expect(reason, label).toContain(join(root, ".agents", "plugins.json"));
        expect(reason, label).toContain("Repair or remove the file");
        expect(reason, label).not.toContain("could not read this tool call");
      }

      for (const name of CONFIG_FOLDERS) {
        const { root, cwd } = setUpRepo();
        mkdirSync(join(root, name), { recursive: true });
        mkdirSync(join(root, name, "plugins.json"));
        expect(readReason(decide(cwd, "src/a.ts")), `dir:${name}`).toContain(
          join(root, name, "plugins.json"),
        );
      }

      const { root, cwd } = setUpRepo();
      mkdirSync(join(root, "_agents"));
      expect(Bun.spawnSync(["mkfifo", join(root, "_agents", "plugins.json")]).exitCode).toBe(0);
      expect(readReason(decide(cwd, "src/a.ts")), "fifo").toContain(
        join(root, "_agents", "plugins.json"),
      );
    });
  });

  it("denies an edit, saying the folder is too deep, when the walk to the git root passes the folder limit", () => {
    const folder = realpathSync(createScratchHome("hook-deep"));
    const deep = join(folder, ...Array.from({ length: 70 }, () => "d"));
    mkdirSync(deep, { recursive: true });

    const reason = readReason(decide(deep, "a.ts"));

    expect(reason).toContain("more than 64 folders");
    expect(reason).toContain("Full access");
    expect(reason).not.toContain("could not read this tool call");
  });

  it("allows unguarded files inside and outside .agents with no output", () => {
    const { cwd } = setUpRepo();
    for (const [label, path] of [
      ["other files in .agents", ".agents/rules/x.md"],
      ["AGENTS.md", "../AGENTS.md"],
      ["a source file", "src/a.ts"],
      ["a file named like a guarded one elsewhere", "docs/.agents/hooks.json"],
    ] as const) {
      expect(decide(cwd, path), label).toBe("");
    }
  });
});

describe("an unexpected failure", () => {
  /** An environment that throws when the home folder is read, which the hook does while it checks an edit. */
  const failingEnv = (env: Record<string, string>): Record<string, string | undefined> =>
    new Proxy(env, {
      get: (target, key) => {
        if (key === "HOME") throw new Error("injected failure");
        return target[key as string];
      },
    });
  const input = editInput("/work", "a.ts");

  it("prints a denial on unexpected check failure across modes, and still decides when marks cannot be written", () => {
    for (const [label, env] of [
      ["Approval required", APPROVAL],
      ["another mode", GUARDED],
      ["rules that do not decode", {}],
    ] as const) {
      const answer = answerPreToolCall(input, failingEnv(env));
      expect(isDenied(answer), label).toBe(true);
      expect(readReason(answer), label).toMatch(/check of this tool call failed|own setup/);
    }

    const marks = join(createScratchHome("hook-marks"), "file");
    writeFileSync(marks, "not a folder");
    const { cwd } = setUpRepo();
    const env = { ...GUARDED, HERCULE_SESSION_MARKS_DIR: marks };
    expect(isDenied(answerPreToolCall(editInput(cwd, ".agents/hooks.json"), env))).toBe(true);
    expect(answerPreToolCall(editInput(cwd, "src/a.ts"), env)).toBe("");
  });
});

describe("the verb of the binary", () => {
  const MAIN = fileURLToPath(
    new URL("../../../../../packages/hercule/src/main.ts", import.meta.url),
  );
  const runVerb = (input: string | Uint8Array, env: Record<string, string>) =>
    Bun.spawnSync([process.execPath, MAIN, "antigravity-pre-tool-hook"], {
      env: { PATH: process.env["PATH"] ?? "", ...env },
      stdin: typeof input === "string" ? new TextEncoder().encode(input) : input,
    });

  it("handles stdin denial, allow, non-JSON in Full access, oversized input, and draining 2 MiB without SIGPIPE", () => {
    const { cwd } = setUpRepo();

    const denied = runVerb(`${editInput(cwd, ".agents/hooks.json")}\n`, GUARDED);
    expect(denied.exitCode).toBe(0);
    expect(isDenied(denied.stdout.toString())).toBe(true);

    const nonJsonFull = runVerb("not json", FULL);
    expect(nonJsonFull.exitCode).toBe(0);
    expect(nonJsonFull.stdout.toString()).toBe("");

    const allowed = runVerb(editInput(cwd, "src/a.ts"), GUARDED);
    expect(allowed.exitCode).toBe(0);
    expect(allowed.stdout.toString()).toBe("");

    const large = hookInput(cwd, {
      args: { Content: "x".repeat(1024 * 1024), Path: "a" },
      id: "c",
      name: "write_file",
    });
    const tooLarge = runVerb(large, GUARDED);
    expect(tooLarge.exitCode).toBe(0);
    expect(readReason(tooLarge.stdout.toString())).toContain("too large for Hercule to check");

    for (const [label, env] of [
      ["Full access", FULL],
      ["a guarded mode", GUARDED],
    ] as const) {
      // A shell writer reports its status, which shows a SIGPIPE (141) on every
      // platform; a Bun writer reports no error on macOS.
      const result = Bun.spawnSync(
        [
          "sh",
          "-c",
          '{ head -c 2097152 /dev/zero; echo "writer=$?" >&2; } | "$@"',
          "sh",
          process.execPath,
          MAIN,
          "antigravity-pre-tool-hook",
        ],
        { env: { PATH: process.env["PATH"] ?? "", ...env } },
      );

      expect(result.stderr.toString(), label).toBe("writer=0\n");
      expect(result.exitCode, label).toBe(0);
      const answer = result.stdout.toString();
      if (env === FULL) expect(answer, label).toBe("");
      else expect(answer, label).toContain("too large for Hercule to check");
    }
  });

  it(
    "denies and exits soon after the deadline when stdin never closes",
    async () => {
      // `agy` lets the tool run when the hook times out, so a hook left waiting
      // on stdin must answer on its own.
      const hook = Bun.spawn([process.execPath, MAIN, "antigravity-pre-tool-hook"], {
        env: { PATH: process.env["PATH"] ?? "", ...GUARDED },
        stdin: "pipe",
        stdout: "pipe",
      });
      void hook.stdin.write("{");

      const exitCode = await hook.exited;

      expect(exitCode).toBe(0);
      expect(isDenied(await new Response(hook.stdout).text())).toBe(true);
      void hook.stdin.end();
    },
    INPUT_DEADLINE_MS + 10_000,
  );
});
