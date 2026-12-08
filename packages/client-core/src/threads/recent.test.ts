/**
 * Tests `pushRecent(recent, entry)`, which keeps the last 24 entries
 * (account, harness, model) the user picked, newest first; `buildRecentModel`,
 * which decides which entry a successful submission adds, from the picks the
 * submission was sent with and the thread it resolved to; and
 * `parseRecentModels`, which reads that list back from the JSON text a client
 * stored.
 */
import { describe, expect, it } from "vitest";
import {
  ANTHROPIC_IDENTITY,
  buildProviderAccount,
  HARNESSES,
  PROVIDERS,
} from "../providers.testing";
import type { ThreadCatalogs, ThreadConfig, ThreadPicks } from "./config";
import { buildRecentModel, parseRecentModels, pushRecent } from "./recent";
import { resolveThreadConfig } from "./resolve-thread";
import { applyThreadChoice } from "./thread-choice";

const WORK = "account-anthropic-work";
const PERSONAL = "account-anthropic-personal";
const CLAUDE = "claude-code/claude-code";
const PI = "pi/pi";
const SONNET = "claude-sonnet-5";
const OPUS = "claude-opus-5";
const HAIKU = "claude-haiku-5";

describe("recent", () => {
  it("builds a recent model entry only when the user explicitly picked a model on an account", () => {
    const BASE: ThreadConfig = {
      providerAccountId: WORK,
      harnessId: null,
      model: SONNET,
      accessMode: "approval-required",
      runnerId: null,
      profileId: null,
      options: {},
    };
    const CATALOGS: ThreadCatalogs = {
      accounts: [
        buildProviderAccount({ ...ANTHROPIC_IDENTITY, id: WORK }),
        buildProviderAccount({ ...ANTHROPIC_IDENTITY, id: PERSONAL }),
      ],
      runners: [],
      thisMacRunnerId: null,
      providers: PROVIDERS,
      harnesses: HARNESSES,
      modelProfiles: [],
    };
    const resolveDraftThread = (picks: ThreadPicks, config: ThreadConfig = BASE) =>
      resolveThreadConfig(CATALOGS, { kind: "draft", config }, picks);

    const picks = applyThreadChoice(
      { options: { effort: "high" } },
      { kind: "model", providerAccountId: PERSONAL, harnessId: PI, model: OPUS },
    );
    expect(
      buildRecentModel(picks, resolveDraftThread(picks, { ...BASE, providerAccountId: PERSONAL })),
    ).toEqual({
      providerAccountId: PERSONAL,
      harnessId: PI,
      model: OPUS,
    });

    const optOnly: ThreadPicks = { options: { effort: "high" } };
    expect(buildRecentModel({}, resolveDraftThread({}))).toBeNull();
    expect(buildRecentModel({ model: null }, resolveDraftThread({ model: null }))).toBeNull();
    expect(buildRecentModel(optOnly, resolveDraftThread(optOnly))).toBeNull();
    expect(
      buildRecentModel(
        { model: OPUS },
        resolveDraftThread({ model: OPUS }, { ...BASE, providerAccountId: null }),
      ),
    ).toBeNull();
  });

  it("pushes recent entries newest-first, deduplicating by account+harness+model and capping at 24", () => {
    const SONNET_ENTRY = { providerAccountId: WORK, harnessId: CLAUDE, model: SONNET };
    const OPUS_ENTRY = { providerAccountId: WORK, harnessId: CLAUDE, model: OPUS };
    const personal = { ...SONNET_ENTRY, providerAccountId: PERSONAL };
    const inPi = { ...SONNET_ENTRY, harnessId: PI };

    expect(pushRecent([], SONNET_ENTRY)).toEqual([SONNET_ENTRY]);
    expect(pushRecent([SONNET_ENTRY], OPUS_ENTRY)).toEqual([OPUS_ENTRY, SONNET_ENTRY]);
    expect(pushRecent([SONNET_ENTRY, OPUS_ENTRY], OPUS_ENTRY)).toEqual([OPUS_ENTRY, SONNET_ENTRY]);
    expect(pushRecent([SONNET_ENTRY], personal)).toEqual([personal, SONNET_ENTRY]);
    expect(pushRecent([SONNET_ENTRY], inPi)).toEqual([inPi, SONNET_ENTRY]);

    const full = Array.from({ length: 24 }, (_, index) => ({
      ...SONNET_ENTRY,
      model: `m-${index}`,
    }));
    const next = pushRecent(full, OPUS_ENTRY);
    expect(next).toHaveLength(24);
    expect(next[0]).toEqual(OPUS_ENTRY);
    expect(next[23]).toEqual({ ...SONNET_ENTRY, model: "m-22" });
  });

  it("parses stored recent models, migrates instanceId, drops invalid entries, and caps at 24", () => {
    expect(
      parseRecentModels(
        JSON.stringify([
          { providerAccountId: WORK, harnessId: CLAUDE, model: OPUS },
          { providerAccountId: PERSONAL, harnessId: PI, model: SONNET },
        ]),
      ),
    ).toEqual([
      { providerAccountId: WORK, harnessId: CLAUDE, model: OPUS },
      { providerAccountId: PERSONAL, harnessId: PI, model: SONNET },
    ]);

    expect(
      parseRecentModels(
        JSON.stringify([
          { instanceId: WORK, harnessId: CLAUDE, model: OPUS },
          { providerAccountId: PERSONAL, harnessId: CLAUDE, model: SONNET },
        ]),
      ),
    ).toEqual([
      { providerAccountId: WORK, harnessId: CLAUDE, model: OPUS },
      { providerAccountId: PERSONAL, harnessId: CLAUDE, model: SONNET },
    ]);

    expect(
      parseRecentModels(
        JSON.stringify([
          { providerAccountId: WORK, model: OPUS },
          { providerAccountId: PERSONAL, harnessId: CLAUDE, model: SONNET },
        ]),
      ),
    ).toEqual([{ providerAccountId: PERSONAL, harnessId: CLAUDE, model: SONNET }]);

    expect(parseRecentModels(null)).toEqual([]);
    expect(parseRecentModels("[{providerAccountId")).toEqual([]);
    expect(parseRecentModels(JSON.stringify({ providerAccountId: WORK, model: OPUS }))).toEqual([]);
    expect(parseRecentModels(JSON.stringify([{ providerAccountId: WORK }]))).toEqual([]);
    expect(parseRecentModels(JSON.stringify([{ harnessId: CLAUDE, model: OPUS }]))).toEqual([]);
    expect(
      parseRecentModels(JSON.stringify([{ providerAccountId: WORK, harnessId: CLAUDE, model: 3 }])),
    ).toEqual([]);

    expect(
      parseRecentModels(
        JSON.stringify([
          { providerAccountId: WORK, harnessId: CLAUDE, model: OPUS },
          { providerAccountId: WORK, harnessId: CLAUDE, model: SONNET },
          { providerAccountId: WORK, harnessId: CLAUDE, model: HAIKU },
        ]),
      ),
    ).toHaveLength(3);

    const longList = parseRecentModels(
      JSON.stringify(
        Array.from({ length: 30 }, (_, index) => ({
          providerAccountId: WORK,
          harnessId: CLAUDE,
          model: `m-${index}`,
        })),
      ),
    );
    expect(longList).toHaveLength(24);
    expect(longList[0]?.model).toBe("m-0");
    expect(longList[23]?.model).toBe("m-23");
  });
});
