/**
 * Tests the words of Settings > Triage: what a triage runs on and reads,
 * what holds it back, what setting it up again makes, its schedule and its
 * last run.
 */
import { describe, expect, it } from "vitest";
import type { Triage, TriageLastRun } from "@hercule/contract";
import { buildConnection, buildPlugin } from "./mcp-servers/testing";
import {
  ANTHROPIC_IDENTITY,
  buildModelProfile,
  buildProfileEntry,
  buildProfileSection,
  buildProviderAccount,
  HARNESSES,
  OPENAI_IDENTITY,
  PROVIDERS,
} from "./providers.testing";
import {
  chooseTriageAgent,
  describeTriageGrants,
  describeTriageRef,
  describeTriageRepair,
  describeTriageRun,
  describeTriageSchedule,
  describeTriageTools,
  describeTriageUses,
} from "./triage";

const CLAUDE = buildProviderAccount({ ...ANTHROPIC_IDENTITY, label: "work" });
const CODEX = buildProviderAccount(OPENAI_IDENTITY);
const PLUGINS = [
  buildPlugin("github", "GitHub"),
  buildPlugin("sentry", "Sentry"),
  buildPlugin("linear", "Linear"),
];
const connection = (id: string, label: string) => buildConnection(label, `${id}/${id}`, label);

/** Codex as a harness that does not enforce the tools an Agent goes without. */
const HARNESSES_CODEX_IGNORES = HARNESSES.map((harness) =>
  harness.id === "codex/codex"
    ? { ...harness, declared: { ...harness.declared, disallowedTools: "unsupported" as const } }
    : harness,
);

describe("chooseTriageAgent", () => {
  const MAIN = buildModelProfile(
    [buildProfileSection(ANTHROPIC_IDENTITY, [buildProfileEntry(ANTHROPIC_IDENTITY, "sonnet")])],
    { defaultEntry: { providerAccountId: CLAUDE.id, model: "sonnet", harnessId: null } },
  );

  it("takes what a new Thread starts on, on a fresh install that stored no thread setting", () => {
    expect(
      chooseTriageAgent(
        { state: "not-set-up" },
        { settingsUser: {}, accounts: [CODEX, CLAUDE], modelProfiles: [MAIN] },
      ),
    ).toEqual({
      providerAccountId: CLAUDE.id,
      harnessId: ANTHROPIC_IDENTITY.harnessId,
      model: "sonnet",
    });
  });

  it("takes the Agent's own once one exists, whatever new Threads start on", () => {
    const kept = { providerAccountId: CODEX.id, harnessId: null, model: "gpt-6" };
    const changed: Triage = { state: "changed", rebuilds: ["schedule", "step"], agent: kept };
    const records = { settingsUser: {}, accounts: [CLAUDE, CODEX], modelProfiles: [MAIN] };

    expect(chooseTriageAgent(changed, records)).toEqual(kept);
    expect(
      chooseTriageAgent({ state: "changed", rebuilds: ["agent"] }, records).providerAccountId,
    ).toBe(CLAUDE.id);
  });
});

describe("describeTriageUses", () => {
  it("names the account and model, every account it reads, and that later ones are read too", () => {
    expect(
      describeTriageUses(
        { providerAccountId: CLAUDE.id, harnessId: null, model: "claude-opus-5-5" },
        {
          accounts: [CLAUDE],
          providers: PROVIDERS,
          connections: [
            connection("github", "northwind"),
            connection("sentry", "webshop"),
            connection("tidewatch", "support"),
          ],
          plugins: PLUGINS,
        },
      ),
    ).toEqual({
      account: "Anthropic · work",
      model: "claude-opus-5-5",
      reads:
        // A Connection whose plugin is gone is named by its raw type.
        "Everything in your Inbox from GitHub · northwind, Sentry · webshop and tidewatch/tidewatch · support, and from any account you connect later. It may link things across them.",
    });
  });

  it("says when there is no account to run on, the model is the default, and nothing is connected", () => {
    expect(
      describeTriageUses(
        { providerAccountId: null, harnessId: null, model: null },
        { accounts: [CLAUDE], providers: PROVIDERS, connections: [], plugins: PLUGINS },
      ),
    ).toEqual({
      account: "No account to run on",
      model: "The account's default model",
      reads: "Everything in your Inbox, from every account you connect. None is connected yet.",
    });
  });
});

describe("describeTriageTools", () => {
  const records = { accounts: [CLAUDE, CODEX], harnesses: HARNESSES_CODEX_IGNORES };
  const onClaude = { providerAccountId: CLAUDE.id, harnessId: null, model: null };
  const onCodex = { providerAccountId: CODEX.id, harnessId: null, model: null };

  it("reads the harness's declaration before an Agent is made", () => {
    expect(describeTriageTools(undefined, [], onClaude, records)).toEqual({
      value: "Enforced",
      words: "No file edits or writes and no web tools. Claude Code enforces this.",
    });
    expect(describeTriageTools(undefined, [], onCodex, records)).toEqual({
      value: "Not enforced",
      words:
        "It is told to go without file edits, writes and web tools, but Codex does not enforce that: only its instructions hold it back.",
    });
  });

  it("reads the made Agent's own unenforced fields", () => {
    expect(
      describeTriageTools({ unenforced: ["disallowedTools"] }, [], onClaude, records).value,
    ).toBe("Not enforced");
  });

  it("names the limits someone removed from the Agent, and whether the rest are enforced", () => {
    expect(describeTriageTools({ unenforced: [] }, ["edit"], onClaude, records)).toEqual({
      value: "Changed",
      words: "The Agent can now edit files. Claude Code still enforces the remaining limits.",
    });
    expect(
      describeTriageTools({ unenforced: ["disallowedTools"] }, ["edit", "write"], onCodex, records),
    ).toEqual({
      value: "Changed",
      words:
        "The Agent can now edit files and write files. Codex does not enforce the remaining limits: only its instructions hold it back.",
    });
  });

  it("says every limit is gone when the Agent's list is empty, on a harness that ignores it too", () => {
    // An Agent with no disallowed tools has nothing its harness could leave unenforced.
    expect(
      describeTriageTools(
        { unenforced: [] },
        ["edit", "write", "web-search", "web-fetch"],
        onCodex,
        records,
      ),
    ).toEqual({
      value: "Changed",
      words: "The Agent can now edit files, write files, search the web and fetch web pages.",
    });
  });
});

describe("describeTriageTools for a removed Agent", () => {
  const records = { accounts: [CLAUDE, CODEX], harnesses: HARNESSES_CODEX_IGNORES };

  it("describes the Agent setting up again makes, by the harness it would run in", () => {
    expect(
      describeTriageTools(
        "removed",
        [],
        { providerAccountId: CLAUDE.id, harnessId: null, model: null },
        records,
      ),
    ).toEqual({
      value: "Missing",
      words:
        "Its Agent was removed. Setting up again makes a new one without file edits, writes and web tools, and Claude Code enforces that.",
    });
    expect(
      describeTriageTools(
        "removed",
        [],
        { providerAccountId: CODEX.id, harnessId: null, model: null },
        records,
      ).words,
    ).toBe(
      "Its Agent was removed. Setting up again makes a new one without file edits, writes and web tools, but Codex does not enforce that: only its instructions hold it back.",
    );
  });
});

describe("describeTriageGrants", () => {
  it("describes the profile setting up again makes when someone removed it", () => {
    expect(describeTriageGrants("removed")).toEqual({
      value: "Missing",
      words:
        "Its permission profile was removed. Setting up again makes a new one, with Link things off. It can read all your Tasks, Signals, workflows, runs and Connections, though its instructions tell it to read only your Inbox and its own runs. It links things only while Link things is on. Hercule enforces these grants.",
    });
  });

  it("names a grant someone added to the profile beyond triage's own", () => {
    expect(describeTriageGrants([])).toEqual({
      value: "Enforced",
      words:
        "It can read all your Tasks, Signals, workflows, runs and Connections, though its instructions tell it to read only your Inbox and its own runs. It links things only while Link things is on. Hercule enforces these grants.",
    });
    expect(describeTriageGrants(["task.create", "signal.write"])).toEqual({
      value: "Changed",
      words:
        "It can read all your Tasks, Signals, workflows, runs and Connections, though its instructions tell it to read only your Inbox and its own runs. It links things only while Link things is on. Its profile also allows task.create and signal.write.",
    });
  });
});

describe("describeTriageRepair", () => {
  it("names what setting up again makes anew, and that it turns the schedule off", () => {
    expect(describeTriageRepair(["schedule", "agent"])).toBe(
      "Part of it was changed or removed. Setting up again makes the default schedule and a new Agent with the starting Playbook, and keeps the rest. It also turns the schedule off, so turn it on again when you want it to run. A run that is already going keeps the permission profile it started on.",
    );
    expect(describeTriageRepair([])).toBe(
      "Its workflow, Agent and profile no longer point at each other. Setting up again joins them, and keeps your Playbook and Link things. It also turns the schedule off, so turn it on again when you want it to run. A run that is already going keeps the permission profile it started on.",
    );
  });
});

describe("describeTriageRef", () => {
  it("names a ref by its source and identity, and keeps one it cannot read as written", () => {
    expect(describeTriageRef("github:pull-request:acme/storefront-web#6244", PLUGINS)).toBe(
      "GitHub acme/storefront-web#6244",
    );
    expect(describeTriageRef("linear:issue:ACME-412", PLUGINS)).toBe("Linear ACME-412");
    expect(describeTriageRef("tidewatch:ticket:shop-142", PLUGINS)).toBe(
      "tidewatch:ticket:shop-142",
    );
    expect(describeTriageRef("github", PLUGINS)).toBe("github");
  });
});

describe("describeTriageSchedule", () => {
  it("says the default schedule in words, and any other as written", () => {
    expect(describeTriageSchedule("0 8-18/2 * * 1-5")).toBe(
      "Every 2 hours from 08:00 to 18:00, weekdays",
    );
    expect(describeTriageSchedule("0 9 * * 1,3")).toBe("0 9 * * 1,3");
  });
});

describe("describeTriageRun", () => {
  const NOW = new Date("2026-12-12T10:00:00.000Z");
  const run = (fields: Partial<TriageLastRun>): TriageLastRun => ({
    runId: "run-1",
    status: "completed",
    createdAt: "2026-12-12T08:00:00.000Z",
    ...fields,
  });

  it("lists a completed run's decisions with their refs as a person reads them", () => {
    expect(
      describeTriageRun(
        run({
          record: {
            summary: "Read 12 things and linked one pair.",
            judgedThrough: "513:sentry:issue:storefront-1z9",
            decisions: [
              {
                refs: ["linear:issue:ACME-412", "sentry:issue:storefront-1z9"],
                move: "linked",
                reason: "ACME-412 names STOREFRONT-1Z9.",
              },
              {
                refs: ["github:pull-request:acme/web#1"],
                move: "noted",
                reason: "Same title, no shared id.",
              },
            ],
          },
        }),
        NOW,
        PLUGINS,
      ),
    ).toEqual({
      status: "Ran 2 hours ago",
      summary: "Read 12 things and linked one pair.",
      decisions: [
        {
          move: "Linked",
          refs: "Linear ACME-412 · Sentry storefront-1z9",
          reason: "ACME-412 names STOREFRONT-1Z9.",
        },
        { move: "Not sure", refs: "GitHub acme/web#1", reason: "Same title, no shared id." },
      ],
    });
  });

  it("says why a run failed, that its links stay, and where the next run starts", () => {
    expect(
      describeTriageRun(
        run({
          status: "failed",
          failure: { reason: "schema-failure", message: "judgedThrough: Expected string" },
        }),
        NOW,
        PLUGINS,
      ),
    ).toEqual({
      status: "Failed, started 2 hours ago",
      summary:
        "judgedThrough: Expected string. Links it made before it failed stay. The next run starts where the last finished run stopped.",
      decisions: [],
    });
    expect(describeTriageRun(run({ status: "running" }), NOW, PLUGINS).status).toBe("Running now");
  });

  it("says when Hercule could not read a completed run's record, and why", () => {
    expect(
      describeTriageRun(run({ rejected: "decisions: Expected at most 200 items" }), NOW, PLUGINS),
    ).toEqual({
      status: "Ran 2 hours ago",
      summary:
        "Hercule could not read its record: decisions: Expected at most 200 items. The next run starts where it stopped, or where the run before stopped when that cannot be read.",
      decisions: [],
    });
  });
});
