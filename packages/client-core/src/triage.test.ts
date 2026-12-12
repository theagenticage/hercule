/** Tests the words of Settings > Triage: what a triage uses and reads, its schedule and its last run. */
import { describe, expect, it } from "vitest";
import type { TriageLastRun } from "@hercule/contract";
import { buildConnection, buildPlugin } from "./mcp-servers/testing";
import { ANTHROPIC_IDENTITY, buildProviderAccount, PROVIDERS } from "./providers.testing";
import { describeTriageRun, describeTriageSchedule, describeTriageUses } from "./triage";

const ACCOUNT = buildProviderAccount({ ...ANTHROPIC_IDENTITY, label: "work" });
const PLUGINS = [buildPlugin("github", "GitHub"), buildPlugin("sentry", "Sentry")];
const connection = (id: string, label: string) => buildConnection(label, `${id}/${id}`, label);

describe("describeTriageUses", () => {
  it("names the account and model, and every account it reads and may link across", () => {
    expect(
      describeTriageUses(
        { providerAccountId: ACCOUNT.id, model: "claude-opus-5-5" },
        {
          accounts: [ACCOUNT],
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
        "Everything in your Inbox from GitHub · northwind, Sentry · webshop and tidewatch/tidewatch · support. It may link things across them.",
    });
  });

  it("says when no account is chosen, the model is the default, and nothing is connected", () => {
    expect(
      describeTriageUses(
        { providerAccountId: undefined, model: null },
        { accounts: [ACCOUNT], providers: PROVIDERS, connections: [], plugins: PLUGINS },
      ),
    ).toEqual({
      account: "No account chosen for new Threads",
      model: "The account's default model",
      reads: "Nothing yet: no account is connected to your Inbox.",
    });
    expect(
      describeTriageUses(
        { providerAccountId: ACCOUNT.id, model: null },
        {
          accounts: [ACCOUNT],
          providers: PROVIDERS,
          connections: [connection("github", "northwind")],
          plugins: PLUGINS,
        },
      ).reads,
    ).toBe("Everything in your Inbox from GitHub · northwind. It may link things across it.");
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

  it("lists a completed run's decisions with their reasons", () => {
    expect(
      describeTriageRun(
        run({
          record: {
            summary: "Read 12 things and linked one pair.",
            judgedUpTo: "2026-12-12T07:55:00.000Z",
            decisions: [
              {
                refs: ["tidewatch:ticket:shop-142", "sentry:issue:1z9"],
                move: "linked",
                reason: "SHOP-142 names 1Z9.",
              },
              {
                refs: ["github:pull-request:a#1"],
                move: "noted",
                reason: "Same title, no shared id.",
              },
            ],
          },
        }),
        NOW,
      ),
    ).toEqual({
      status: "Ran 2 hours ago",
      summary: "Read 12 things and linked one pair.",
      decisions: [
        {
          move: "Linked",
          refs: "tidewatch:ticket:shop-142 · sentry:issue:1z9",
          reason: "SHOP-142 names 1Z9.",
        },
        { move: "Not sure", refs: "github:pull-request:a#1", reason: "Same title, no shared id." },
      ],
    });
  });

  it("says a failed run's links stay, and that a running run has no record yet", () => {
    expect(describeTriageRun(run({ status: "failed" }), NOW)).toEqual({
      status: "Failed, started 2 hours ago. Links it made before it failed stay.",
      summary: undefined,
      decisions: [],
    });
    expect(describeTriageRun(run({ status: "running" }), NOW).status).toBe("Running now");
    expect(describeTriageRun(run({}), NOW).status).toBe("Ran 2 hours ago, and left no record");
  });
});
