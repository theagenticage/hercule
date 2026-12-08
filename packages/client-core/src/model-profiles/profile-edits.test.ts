/**
 * Tests the profile edit helpers, each of which turns one user change to a
 * Model Profile (as read) into the `ModelProfileUpdateInput` that writes it.
 * The tests check the one change, and that the rest of the profile is sent as
 * stored: the revision that was read, the stored entries (never the resolved
 * harness or the extra fields of a read), and no entries for a section that
 * is still pending.
 */
import { describe, expect, it } from "vitest";
import type { ModelProfile, ModelProfileEntry } from "@hercule/contract";
import {
  ANTHROPIC_IDENTITY,
  OPENAI_IDENTITY,
  ZAI_IDENTITY,
  buildModelProfile,
  buildProfileEntry,
  buildProfileSection,
} from "../providers.testing";
import {
  addModelProfileAccount,
  addModelProfileEntries,
  addNewModel,
  dismissNewModel,
  makeDefaultModelProfileEntry,
  moveModelProfileAccount,
  moveModelProfileEntry,
  moveModelProfileEntryToHarness,
  offerModelProfileEntryIn,
  renameModelProfile,
  setModelProfileAccountHarness,
  setModelProfileEntryIncluded,
  takeOutModelProfileEntry,
} from "./profile-edits";

const CLAUDE = ANTHROPIC_IDENTITY.id;
const CODEX = OPENAI_IDENTITY.id;
const ZAI = ZAI_IDENTITY.id;

/** Returns the stored form of an entry of `identity`, which follows its section's harness. */
const stored = (
  identity: { readonly id: string },
  model: string,
  harnessId: string | null = null,
): ModelProfileEntry => ({ providerAccountId: identity.id, model, harnessId });

const SONNET = buildProfileEntry(ANTHROPIC_IDENTITY, "sonnet", { name: "Sonnet 5" });
const OPUS = buildProfileEntry(ANTHROPIC_IDENTITY, "opus", { name: "Opus 5" });
const HAIKU = buildProfileEntry(ANTHROPIC_IDENTITY, "haiku", { name: "Haiku 5" });
const GPT = buildProfileEntry(OPENAI_IDENTITY, "gpt-6", { name: "GPT-6" });
/** The same model as Sonnet, offered in pi as well. */
const SONNET_IN_PI = buildProfileEntry(ANTHROPIC_IDENTITY, "sonnet", {
  name: "Sonnet 5",
  harnessId: "pi/pi",
  resolvedHarnessId: "pi/pi",
});

/** Claude's Sonnet, Opus, Haiku, then Codex's GPT, with Sonnet as the default, read at revision 7. */
const PROFILE: ModelProfile = buildModelProfile(
  [
    buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, OPUS, HAIKU]),
    buildProfileSection(OPENAI_IDENTITY, [GPT]),
  ],
  {
    revision: 7,
    defaultEntry: stored(ANTHROPIC_IDENTITY, "sonnet"),
    dismissedNewModels: [{ providerAccountId: CODEX, model: "gpt-5" }],
  },
);

const readModels = (input: {
  accounts: ReadonlyArray<{ entries?: readonly ModelProfileEntry[] }>;
}) => input.accounts.map((section) => section.entries?.map((entry) => entry.model));

describe("profile edit helpers", () => {
  it("preserves the write shape: revision, stored harnesses, pending sections without entries, and emptied sections as []", () => {
    expect(moveModelProfileAccount(PROFILE, CLAUDE, 0)).toEqual({
      expectedRevision: 7,
      name: "Main",
      accounts: [
        {
          providerAccountId: CLAUDE,
          harnessId: null,
          entries: [
            stored(ANTHROPIC_IDENTITY, "sonnet"),
            stored(ANTHROPIC_IDENTITY, "opus"),
            stored(ANTHROPIC_IDENTITY, "haiku"),
          ],
        },
        { providerAccountId: CODEX, harnessId: null, entries: [stored(OPENAI_IDENTITY, "gpt-6")] },
      ],
      defaultEntry: stored(ANTHROPIC_IDENTITY, "sonnet"),
      dismissedNewModels: [{ providerAccountId: CODEX, model: "gpt-5" }],
    });

    const explicitHarness = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, SONNET_IN_PI], {
        harnessId: "claude-code/claude-code",
      }),
    ]);
    expect(moveModelProfileAccount(explicitHarness, CLAUDE, 0).accounts[0]).toEqual({
      providerAccountId: CLAUDE,
      harnessId: "claude-code/claude-code",
      entries: [
        stored(ANTHROPIC_IDENTITY, "sonnet", null),
        stored(ANTHROPIC_IDENTITY, "sonnet", "pi/pi"),
      ],
    });

    const withPending = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [SONNET]),
      buildProfileSection(OPENAI_IDENTITY, "pending"),
    ]);
    const pendingOut = makeDefaultModelProfileEntry(
      withPending,
      stored(ANTHROPIC_IDENTITY, "sonnet"),
    );
    expect(pendingOut.accounts[1]).toEqual({ providerAccountId: CODEX, harnessId: null });
    expect(pendingOut.accounts[1]).not.toHaveProperty("entries");

    const emptied = buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [])]);
    expect(moveModelProfileAccount(emptied, CLAUDE, 0).accounts[0]).toEqual({
      providerAccountId: CLAUDE,
      harnessId: null,
      entries: [],
    });
  });

  it("moveModelProfileEntry reorders within a section, clamps indices, distinguishes harnesses, and ignores missing entries", () => {
    expect(
      readModels(moveModelProfileEntry(PROFILE, stored(ANTHROPIC_IDENTITY, "haiku"), 0)),
    ).toEqual([["haiku", "sonnet", "opus"], ["gpt-6"]]);
    expect(
      readModels(moveModelProfileEntry(PROFILE, stored(ANTHROPIC_IDENTITY, "sonnet"), 2)),
    ).toEqual([["opus", "haiku", "sonnet"], ["gpt-6"]]);
    expect(
      readModels(moveModelProfileEntry(PROFILE, stored(ANTHROPIC_IDENTITY, "opus"), 99))[0],
    ).toEqual(["sonnet", "haiku", "opus"]);
    expect(
      readModels(moveModelProfileEntry(PROFILE, stored(ANTHROPIC_IDENTITY, "opus"), -3))[0],
    ).toEqual(["opus", "sonnet", "haiku"]);

    const multiHarness = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, SONNET_IN_PI, OPUS]),
    ]);
    const [section] = moveModelProfileEntry(
      multiHarness,
      stored(ANTHROPIC_IDENTITY, "sonnet", "pi/pi"),
      0,
    ).accounts;
    expect(section?.entries?.map((entry) => [entry.model, entry.harnessId])).toEqual([
      ["sonnet", "pi/pi"],
      ["sonnet", null],
      ["opus", null],
    ]);

    expect(moveModelProfileEntry(PROFILE, stored(ANTHROPIC_IDENTITY, "gone"), 0)).toEqual(
      moveModelProfileAccount(PROFILE, CLAUDE, 0),
    );
  });

  it("moveModelProfileAccount reorders populated and pending sections and ignores unknown accounts", () => {
    const moved = moveModelProfileAccount(PROFILE, CODEX, 0);
    expect(moved.accounts.map((section) => section.providerAccountId)).toEqual([CODEX, CLAUDE]);
    expect(readModels(moved)).toEqual([["gpt-6"], ["sonnet", "opus", "haiku"]]);

    const withPending = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [SONNET]),
      buildProfileSection(OPENAI_IDENTITY, "pending"),
    ]);
    expect(moveModelProfileAccount(withPending, CODEX, 0).accounts).toEqual([
      { providerAccountId: CODEX, harnessId: null },
      {
        providerAccountId: CLAUDE,
        harnessId: null,
        entries: [stored(ANTHROPIC_IDENTITY, "sonnet")],
      },
    ]);

    expect(
      moveModelProfileAccount(PROFILE, ZAI, 0).accounts.map((section) => section.providerAccountId),
    ).toEqual([CLAUDE, CODEX]);
  });

  it("makeDefaultModelProfileEntry updates default with stored fields only and ignores missing entries", () => {
    const input = makeDefaultModelProfileEntry(PROFILE, stored(OPENAI_IDENTITY, "gpt-6"));
    expect(input.defaultEntry).toEqual(stored(OPENAI_IDENTITY, "gpt-6"));
    expect(input.accounts).toEqual(moveModelProfileAccount(PROFILE, CLAUDE, 0).accounts);

    expect(makeDefaultModelProfileEntry(PROFILE, GPT).defaultEntry).toEqual({
      providerAccountId: CODEX,
      model: "gpt-6",
      harnessId: null,
    });
    expect(
      makeDefaultModelProfileEntry(PROFILE, stored(ANTHROPIC_IDENTITY, "gone")).defaultEntry,
    ).toEqual(stored(ANTHROPIC_IDENTITY, "sonnet"));
  });

  it("takeOutModelProfileEntry removes and dismisses once, advances default across sections or to null, respects harness, and ignores missing", () => {
    const removed = takeOutModelProfileEntry(PROFILE, stored(ANTHROPIC_IDENTITY, "opus"));
    expect(readModels(removed)).toEqual([["sonnet", "haiku"], ["gpt-6"]]);
    expect(removed.dismissedNewModels).toEqual([
      { providerAccountId: CODEX, model: "gpt-5" },
      { providerAccountId: CLAUDE, model: "opus" },
    ]);
    expect(removed.defaultEntry).toEqual(stored(ANTHROPIC_IDENTITY, "sonnet"));

    // Removing the default falls back within the section, then across sections, then null.
    expect(
      takeOutModelProfileEntry(PROFILE, stored(ANTHROPIC_IDENTITY, "sonnet")).defaultEntry,
    ).toEqual(stored(ANTHROPIC_IDENTITY, "opus"));

    const twoSections = buildModelProfile(
      [
        buildProfileSection(ANTHROPIC_IDENTITY, [SONNET]),
        buildProfileSection(OPENAI_IDENTITY, [GPT]),
      ],
      { defaultEntry: stored(ANTHROPIC_IDENTITY, "sonnet") },
    );
    expect(
      takeOutModelProfileEntry(twoSections, stored(ANTHROPIC_IDENTITY, "sonnet")).defaultEntry,
    ).toEqual(stored(OPENAI_IDENTITY, "gpt-6"));

    const single = buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [SONNET])], {
      defaultEntry: stored(ANTHROPIC_IDENTITY, "sonnet"),
    });
    const emptied = takeOutModelProfileEntry(single, stored(ANTHROPIC_IDENTITY, "sonnet"));
    expect(emptied.defaultEntry).toBeNull();
    expect(emptied.accounts[0]?.entries).toEqual([]);

    // Harness-specific removal keeps sibling entry and default.
    const dual = buildModelProfile(
      [buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, SONNET_IN_PI])],
      { defaultEntry: stored(ANTHROPIC_IDENTITY, "sonnet") },
    );
    const removedPi = takeOutModelProfileEntry(dual, stored(ANTHROPIC_IDENTITY, "sonnet", "pi/pi"));
    expect(removedPi.accounts[0]?.entries).toEqual([stored(ANTHROPIC_IDENTITY, "sonnet")]);
    expect(removedPi.defaultEntry).toEqual(stored(ANTHROPIC_IDENTITY, "sonnet"));

    // Deduplicates dismissedNewModels and ignores missing entries.
    const alreadyDismissed = {
      ...PROFILE,
      dismissedNewModels: [{ providerAccountId: CLAUDE, model: "opus" }],
    };
    expect(
      takeOutModelProfileEntry(alreadyDismissed, stored(ANTHROPIC_IDENTITY, "opus"))
        .dismissedNewModels,
    ).toEqual([{ providerAccountId: CLAUDE, model: "opus" }]);

    const missing = takeOutModelProfileEntry(PROFILE, stored(ANTHROPIC_IDENTITY, "gone"));
    expect(missing.dismissedNewModels).toEqual(PROFILE.dismissedNewModels);
    expect(readModels(missing)).toEqual([["sonnet", "opus", "haiku"], ["gpt-6"]]);
  });

  it("addModelProfileEntries appends deduplicated entries, respects section/explicit harnesses, and sets default only when empty", () => {
    const appended = addModelProfileEntries(PROFILE, CLAUDE, ["fable", "mythos"]);
    expect(appended.accounts[0]?.entries).toEqual([
      stored(ANTHROPIC_IDENTITY, "sonnet"),
      stored(ANTHROPIC_IDENTITY, "opus"),
      stored(ANTHROPIC_IDENTITY, "haiku"),
      stored(ANTHROPIC_IDENTITY, "fable"),
      stored(ANTHROPIC_IDENTITY, "mythos"),
    ]);
    expect(appended.accounts[1]).toEqual(moveModelProfileAccount(PROFILE, CLAUDE, 0).accounts[1]);
    expect(appended.defaultEntry).toEqual(PROFILE.defaultEntry);
    expect(appended.dismissedNewModels).toEqual(PROFILE.dismissedNewModels);

    expect(
      readModels(addModelProfileEntries(PROFILE, CLAUDE, ["opus", "fable", "fable"]))[0],
    ).toEqual(["sonnet", "opus", "haiku", "fable"]);

    const otherHarness = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [SONNET_IN_PI]),
    ]);
    expect(
      addModelProfileEntries(otherHarness, CLAUDE, ["sonnet"]).accounts[0]?.entries?.map(
        (entry) => [entry.model, entry.harnessId],
      ),
    ).toEqual([
      ["sonnet", "pi/pi"],
      ["sonnet", null],
    ]);

    const explicit = buildProfileEntry(ANTHROPIC_IDENTITY, "sonnet", {
      harnessId: ANTHROPIC_IDENTITY.harnessId,
    });
    const sameHarness = buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [explicit])]);
    expect(
      addModelProfileEntries(sameHarness, CLAUDE, ["sonnet", "opus"]).accounts[0]?.entries?.map(
        (entry) => [entry.model, entry.harnessId],
      ),
    ).toEqual([
      ["sonnet", ANTHROPIC_IDENTITY.harnessId],
      ["opus", null],
    ]);

    const emptied = buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [])], {
      defaultEntry: null,
    });
    expect(addModelProfileEntries(emptied, CLAUDE, ["opus", "haiku"]).defaultEntry).toEqual(
      stored(ANTHROPIC_IDENTITY, "opus"),
    );
    expect(addModelProfileEntries(emptied, CLAUDE, []).defaultEntry).toBeNull();
  });

  it("setModelProfileEntryIncluded toggles inclusion idempotently across harnesses and concurrent retries", () => {
    const set = (profile: ModelProfile, model: string, included: boolean) =>
      setModelProfileEntryIncluded(profile, CLAUDE, model, included);

    expect(readModels(set(PROFILE, "fable", true))[0]).toEqual([
      "sonnet",
      "opus",
      "haiku",
      "fable",
    ]);

    const removed = set(PROFILE, "opus", false);
    expect(readModels(removed)[0]).toEqual(["sonnet", "haiku"]);
    expect(removed.dismissedNewModels).toContainEqual({ providerAccountId: CLAUDE, model: "opus" });

    const explicit = buildProfileEntry(ANTHROPIC_IDENTITY, "sonnet", {
      harnessId: ANTHROPIC_IDENTITY.harnessId,
    });
    const dual = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [explicit, SONNET_IN_PI]),
    ]);
    expect(set(dual, "sonnet", false).accounts[0]?.entries).toEqual([
      stored(ANTHROPIC_IDENTITY, "sonnet", "pi/pi"),
    ]);

    const piOnly = buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [SONNET_IN_PI])]);
    expect(set(piOnly, "sonnet", true).accounts[0]?.entries).toHaveLength(2);

    const unchanged = moveModelProfileAccount(PROFILE, CLAUDE, 0);
    expect(set(PROFILE, "opus", true)).toEqual(unchanged);
    expect(set(PROFILE, "gone", false)).toEqual(unchanged);

    // Concurrent retry when another window already added the model stays idempotent without dismissing.
    const afterA: ModelProfile = {
      ...PROFILE,
      revision: 8,
      accounts: PROFILE.accounts.map((section) =>
        section.providerAccountId === CLAUDE
          ? {
              ...section,
              entries: [...section.entries, buildProfileEntry(ANTHROPIC_IDENTITY, "fable")],
            }
          : section,
      ),
    };
    const retried = set(afterA, "fable", true);
    expect(readModels(retried)[0]).toEqual(["sonnet", "opus", "haiku", "fable"]);
    expect(retried.dismissedNewModels).toEqual(PROFILE.dismissedNewModels);
  });

  it("addNewModel and dismissNewModel append/dismiss idempotently and respect empty, pending, and missing sections", () => {
    const added = addNewModel(PROFILE, CLAUDE, "opus-5.6");
    expect(added.accounts[0]!.entries).toEqual([
      stored(ANTHROPIC_IDENTITY, "sonnet"),
      stored(ANTHROPIC_IDENTITY, "opus"),
      stored(ANTHROPIC_IDENTITY, "haiku"),
      stored(ANTHROPIC_IDENTITY, "opus-5.6"),
    ]);
    expect(added.defaultEntry).toEqual(PROFILE.defaultEntry);

    const emptied = buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [])]);
    expect(addNewModel(emptied, CLAUDE, "opus-5.6").defaultEntry).toEqual(
      stored(ANTHROPIC_IDENTITY, "opus-5.6"),
    );

    const heldInPi = buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [SONNET_IN_PI])]);
    expect(addNewModel(heldInPi, CLAUDE, "sonnet").accounts[0]!.entries).toEqual([
      stored(ANTHROPIC_IDENTITY, "sonnet", "pi/pi"),
    ]);

    const pending = buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, "pending")]);
    expect(readModels(addNewModel(PROFILE, ZAI, "glm-5.3"))).toEqual([
      ["sonnet", "opus", "haiku"],
      ["gpt-6"],
    ]);
    expect(addNewModel(pending, CLAUDE, "opus-5.6").accounts).toEqual([
      { providerAccountId: CLAUDE, harnessId: null },
    ]);

    const fresher = buildModelProfile(
      [
        buildProfileSection(ANTHROPIC_IDENTITY, [
          SONNET,
          buildProfileEntry(ANTHROPIC_IDENTITY, "opus-5.6"),
        ]),
      ],
      { revision: 8 },
    );
    const retriedAdd = addNewModel(fresher, CLAUDE, "opus-5.6");
    expect(retriedAdd.expectedRevision).toBe(8);
    expect(retriedAdd.accounts[0]!.entries).toHaveLength(2);

    const dismissed = dismissNewModel(PROFILE, CLAUDE, "opus-5.6");
    expect(dismissed.dismissedNewModels).toEqual([
      { providerAccountId: CODEX, model: "gpt-5" },
      { providerAccountId: CLAUDE, model: "opus-5.6" },
    ]);
    expect(dismissed.expectedRevision).toBe(7);
    expect(dismissed.defaultEntry).toEqual(PROFILE.defaultEntry);
    expect(readModels(dismissed)).toEqual([["sonnet", "opus", "haiku"], ["gpt-6"]]);

    const fresherDismiss = buildModelProfile(PROFILE.accounts, {
      revision: 8,
      dismissedNewModels: dismissed.dismissedNewModels,
    });
    expect(dismissNewModel(fresherDismiss, CLAUDE, "opus-5.6").dismissedNewModels).toEqual(
      dismissed.dismissedNewModels,
    );
  });

  it("setModelProfileAccountHarness and moveModelProfileEntryToHarness update harnesses and default without touching unrelated sections", () => {
    const profile = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, OPUS, SONNET_IN_PI]),
      buildProfileSection(OPENAI_IDENTITY, [GPT]),
    ]);
    const setSection = setModelProfileAccountHarness(profile, CLAUDE, "pi/pi");
    expect(setSection.accounts.map((section) => section.harnessId)).toEqual(["pi/pi", null]);
    expect(setSection.accounts[0]?.entries?.map((entry) => entry.harnessId)).toEqual([
      null,
      null,
      "pi/pi",
    ]);

    const pending = buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, "pending")]);
    const [pendingSection] = setModelProfileAccountHarness(pending, CLAUDE, "pi/pi").accounts;
    expect(pendingSection).toEqual({ providerAccountId: CLAUDE, harnessId: "pi/pi" });
    expect(pendingSection).not.toHaveProperty("entries");

    expect(setModelProfileAccountHarness(PROFILE, ZAI, "pi/pi")).toEqual(
      moveModelProfileAccount(PROFILE, CLAUDE, 0),
    );

    const movedNonDefault = moveModelProfileEntryToHarness(PROFILE, OPUS, "pi/pi");
    expect(movedNonDefault.accounts[0]?.entries).toEqual([
      stored(ANTHROPIC_IDENTITY, "sonnet"),
      stored(ANTHROPIC_IDENTITY, "opus", "pi/pi"),
      stored(ANTHROPIC_IDENTITY, "haiku"),
    ]);
    expect(movedNonDefault.accounts[1]).toEqual(
      moveModelProfileAccount(PROFILE, CLAUDE, 0).accounts[1],
    );
    expect(movedNonDefault.defaultEntry).toEqual(stored(ANTHROPIC_IDENTITY, "sonnet"));

    expect(moveModelProfileEntryToHarness(PROFILE, SONNET, "pi/pi").defaultEntry).toEqual(
      stored(ANTHROPIC_IDENTITY, "sonnet", "pi/pi"),
    );

    const alreadyMoved = buildModelProfile(
      [buildProfileSection(ANTHROPIC_IDENTITY, [SONNET_IN_PI])],
      {
        revision: 8,
      },
    );
    expect(moveModelProfileEntryToHarness(alreadyMoved, SONNET, "pi/pi")).toEqual(
      moveModelProfileAccount(alreadyMoved, CLAUDE, 0),
    );
  });

  it("offerModelProfileEntryIn inserts after the source entry, deduplicates by resolved harness, and ignores missing entries", () => {
    const offered = offerModelProfileEntryIn(PROFILE, SONNET, "pi/pi");
    expect(offered.accounts[0]?.entries).toEqual([
      stored(ANTHROPIC_IDENTITY, "sonnet"),
      stored(ANTHROPIC_IDENTITY, "sonnet", "pi/pi"),
      stored(ANTHROPIC_IDENTITY, "opus"),
      stored(ANTHROPIC_IDENTITY, "haiku"),
    ]);
    expect(offered.defaultEntry).toEqual(stored(ANTHROPIC_IDENTITY, "sonnet"));

    expect(readModels(offerModelProfileEntryIn(PROFILE, HAIKU, "pi/pi"))[0]).toEqual([
      "sonnet",
      "opus",
      "haiku",
      "haiku",
    ]);

    const withSonnetInPi = buildModelProfile(
      [buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, SONNET_IN_PI, OPUS, HAIKU])],
      { revision: 8, defaultEntry: stored(ANTHROPIC_IDENTITY, "sonnet") },
    );
    expect(offerModelProfileEntryIn(PROFILE, SONNET, ANTHROPIC_IDENTITY.harnessId)).toEqual(
      moveModelProfileAccount(PROFILE, CLAUDE, 0),
    );
    expect(offerModelProfileEntryIn(withSonnetInPi, SONNET, "pi/pi")).toEqual(
      moveModelProfileAccount(withSonnetInPi, CLAUDE, 0),
    );

    const sectionPi = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [SONNET_IN_PI], { harnessId: "pi/pi" }),
    ]);
    expect(
      offerModelProfileEntryIn(sectionPi, SONNET_IN_PI, null).accounts[0]?.entries,
    ).toHaveLength(1);

    expect(
      offerModelProfileEntryIn(PROFILE, buildProfileEntry(ZAI_IDENTITY, "glm"), "pi/pi"),
    ).toEqual(moveModelProfileAccount(PROFILE, CLAUDE, 0));
    expect(
      offerModelProfileEntryIn(PROFILE, buildProfileEntry(ANTHROPIC_IDENTITY, "gone"), "pi/pi"),
    ).toEqual(moveModelProfileAccount(PROFILE, CLAUDE, 0));
  });

  it("addModelProfileAccount and renameModelProfile append pending accounts once and pass names through untrimmed", () => {
    const added = addModelProfileAccount(PROFILE, ZAI);
    expect(added.accounts.map((section) => section.providerAccountId)).toEqual([
      CLAUDE,
      CODEX,
      ZAI,
    ]);
    expect(added.accounts[2]).toEqual({ providerAccountId: ZAI, harnessId: null });
    expect(added.accounts[2]).not.toHaveProperty("entries");
    expect(addModelProfileAccount(PROFILE, CODEX).accounts).toHaveLength(2);

    const renamed = renameModelProfile(PROFILE, "Client work");
    expect(renamed).toEqual({
      ...moveModelProfileAccount(PROFILE, CLAUDE, 0),
      name: "Client work",
    });
    expect(renamed.expectedRevision).toBe(7);
    expect(renameModelProfile(PROFILE, "  ").name).toBe("  ");
  });
});
