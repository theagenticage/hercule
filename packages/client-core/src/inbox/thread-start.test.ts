/** Tests the start-thread dialog's words: starters, the reason behind the project and the draft key. */
import type { Profile, ProjectMatch } from "@hercule/contract";
import { describe, expect, it } from "vitest";
import { buildInboxAsk, buildInboxThing } from "./cards.testing";
import { ApiError, ConnectionError } from "../errors";
import {
  ANTHROPIC_IDENTITY,
  HARNESSES,
  PROVIDERS,
  WITH_AGENTS,
  buildModelProfile,
  buildProfileEntry,
  buildProfileSection,
  buildProviderAccount,
} from "../providers.testing";
import type { DraftReads } from "../threads/draft-view";
import {
  COVE,
  INFRA,
  MOSS,
  OPS_PROJECT,
  RUNBOOKS,
  WEBSHOP,
  WEBSHOP_PROJECT,
} from "../threads/workspaces.testing";
import {
  buildPicksForProjectChoice,
  buildThingsDraftKey,
  buildThreadStartView,
  describeThreadStartError,
  writeStarterMessage,
  type ProjectLookup,
  type ReasonPhrase,
  type ThreadStartDraftState,
} from "./thread-start";

const one = buildInboxThing("1", { identifier: "#6244", title: "Checkout fails" });
const two = buildInboxThing("2", { asks: [buildInboxAsk("a", "Mei")] });

const UNRESTRICTED: Profile = {
  id: "p-unrestricted",
  name: "unrestricted",
  grants: [],
  shipped: true,
  createdAt: "2026-09-05T09:00:00.000Z",
  updatedAt: "2026-09-05T09:00:00.000Z",
};
const CLAUDE = buildProviderAccount(ANTHROPIC_IDENTITY, [], [{ runnerId: MOSS.id }]);
const MAIN = buildModelProfile(
  [
    buildProfileSection(ANTHROPIC_IDENTITY, [
      buildProfileEntry(ANTHROPIC_IDENTITY, "claude-sonnet-5", { name: "Claude Sonnet 5" }),
    ]),
  ],
  {
    defaultEntry: {
      providerAccountId: ANTHROPIC_IDENTITY.id,
      model: "claude-sonnet-5",
      harnessId: null,
    },
  },
);
const READS: DraftReads = {
  settings: { controller: {}, user: {} },
  profiles: [UNRESTRICTED],
  accounts: [CLAUDE],
  runners: [{ ...MOSS, facts: WITH_AGENTS.facts }, COVE],
  thisMacRunnerId: MOSS.id,
  providers: PROVIDERS,
  harnesses: HARNESSES,
  modelProfiles: [MAIN],
  projects: [WEBSHOP_PROJECT, OPS_PROJECT],
  resources: [WEBSHOP, INFRA, RUNBOOKS],
  workspaces: [],
  sessions: [],
  recent: [],
};

const matchOf = (extra: object = {}): ProjectMatch => ({
  kind: "matched",
  projectId: WEBSHOP_PROJECT.id,
  resourceId: WEBSHOP.id,
  thing: { id: "1", identifier: "#6244" },
  ...extra,
});
const answered = (match: ProjectMatch): ProjectLookup => ({ kind: "answered", match });
const writing: ThreadStartDraftState = {
  chosenProject: undefined,
  picks: {},
  text: "Look into this.",
  attachments: [],
};
/** Builds the start view of `draft` (changed from a draft with words and no choice) under `lookup`. */
const startView = (
  lookup: ProjectLookup,
  draft: Partial<ThreadStartDraftState> = {},
  reads: DraftReads = READS,
) => buildThreadStartView({ reads, draft: { ...writing, ...draft }, lookup });
const reasonText = (parts: readonly ReasonPhrase[]): string =>
  parts.map((part) => part.text).join("");

describe("thread-start", () => {
  it("writes starter messages for single/multiple things, reply askers, and own words", () => {
    expect(writeStarterMessage("investigate", [one])).toMatch(/^Look into this and tell me/);
    expect(writeStarterMessage("investigate", [one, two])).toMatch(
      /^Look into these 2 and tell me/,
    );
    expect(writeStarterMessage("fix", [one, two])).toMatch(/^Fix these 2 and open a pull request/);
    expect(writeStarterMessage("summarise", [one])).toMatch(/^Summarise where this stands:/);
    expect(writeStarterMessage("summarise", [one, two])).toMatch(/^Summarise where these 2 stand:/);
    expect(writeStarterMessage("reply", [one, two])).toMatch(/^Draft a reply to Mei\. /);
    expect(writeStarterMessage("reply", [one])).toMatch(/^Draft a reply\. /);
    expect(writeStarterMessage("own", [one])).toBe("");
  });

  it("explains project and pick reasons across matched, linked, chosen, no-project, loading, and failed lookups", () => {
    const matched = startView(answered(matchOf()));
    expect(matched.reason[0]).toEqual({ text: "webshop", strong: true });
    expect(reasonText(matched.reason)).toBe(
      "webshop because #6244 is in webshop, one of webshop’s repositories.",
    );
    expect(matched.pickReason).toBe(
      "Picked because #6244 is in webshop, one of webshop’s repositories.",
    );
    expect(matched.pickReasons.accessMode).toContain("is the access this thread starts with.");
    expect(matched.pickReasons.accessMode).toContain("A project does not set it.");
    expect(matched.pickReasons.model).toContain("is the model this thread starts with");
    expect(matched.pickReasons.model).toContain("webshop’s profile");

    const viaLink = answered(
      matchOf({
        thing: { id: "1", identifier: "SHOP-142" },
        via: { id: "9", identifier: "#6244" },
      }),
    );
    expect(reasonText(startView(viaLink).reason)).toBe(
      "webshop because SHOP-142 is linked to #6244, in webshop, one of webshop’s repositories.",
    );

    const titled = answered(matchOf({ thing: { id: "1", title: "Checkout fails" } }));
    expect(reasonText(startView(titled).reason)).toContain("because “Checkout fails” is in");
    expect(reasonText(startView(answered(matchOf({ thing: { id: "1" } }))).reason)).toContain(
      "because It is in",
    );

    expect(
      reasonText(
        startView(answered({ kind: "none" }), { chosenProject: WEBSHOP_PROJECT.id }).reason,
      ),
    ).toBe("webshop, which you chose.");
    expect(startView({ kind: "loading" }, { chosenProject: WEBSHOP_PROJECT.id }).pickReason).toBe(
      "You chose it.",
    );

    const noProject = startView({ kind: "loading" }, { chosenProject: null });
    expect(reasonText(noProject.reason)).toBe(
      "No project: the agent works without code or a checkout, with your own profile, and with Approval required.",
    );
    expect(noProject.pickReason).toBe("You chose to start it without code.");
    expect(noProject.pickReasons.accessMode).toContain(
      "With no project there is no checkout to edit.",
    );
    expect(noProject.pickReasons.model).toContain("no project profile applies");

    const noProjectFull = startView(
      { kind: "loading" },
      { chosenProject: null, picks: { accessMode: "full-access" } },
    );
    expect(reasonText(noProjectFull.reason)).toBe(
      "No project: the agent works without code or a checkout, with your own profile.",
    );
    expect(noProjectFull.pickReasons.accessMode).toContain("Full access");

    expect(reasonText(startView(answered({ kind: "none" })).reason)).toBe(
      "Nothing here points at a repository, so no project is picked. Choose one, or start it without code.",
    );
    expect(startView(answered({ kind: "none" })).pickReason).toBe(
      "Nothing here points at a repository.",
    );
    expect(reasonText(startView(answered({ kind: "ambiguous" })).reason)).toBe(
      "These point at more than one project, so none is picked. Choose one, or start it without code.",
    );
    expect(startView(answered({ kind: "ambiguous" })).pickReason).toBe(
      "These point at more than one project.",
    );
    expect(reasonText(startView({ kind: "loading" }).reason)).toBe(
      "Looking for the project these belong to.",
    );
    expect(startView({ kind: "loading" }).pickReasons.accessMode).toBe(
      "Comes from the project you choose.",
    );

    const failed = startView({ kind: "failed", reason: "cannot reach the controller" });
    expect(reasonText(failed.reason)).toBe(
      "Could not look up the project: cannot reach the controller. Choose one, or try again.",
    );
    expect(failed.pickReason).toBe(reasonText(failed.reason));
    expect(failed.lookupFailed).toBe(true);
  });

  it("resolves project picks, lookupFailed, and sendBlock across lookup states and user choices", () => {
    const matched = startView(answered(matchOf()));
    expect(matched.projectPick).toEqual({ kind: "project", projectId: WEBSHOP_PROJECT.id });
    expect(matched.projectName).toBe("webshop");
    expect(matched.isProjectPicked).toBe(true);
    expect(matched.lookupFailed).toBe(false);
    expect(matched.sendBlock).toBeNull();

    const chosen = startView(answered(matchOf()), { chosenProject: OPS_PROJECT.id });
    expect(chosen.projectPick).toEqual({ kind: "project", projectId: OPS_PROJECT.id });
    expect(chosen.projectName).toBe("ops");
    expect(reasonText(chosen.reason)).toContain("which you chose");

    const noProj = startView(answered(matchOf()), { chosenProject: null });
    expect(noProj.projectPick).toEqual({ kind: "none" });
    expect(noProj.projectName).toBeUndefined();
    expect(noProj.isProjectPicked).toBe(true);

    for (const lookup of [
      { kind: "loading" },
      { kind: "refetching" },
      { kind: "failed", reason: "down" },
      answered({ kind: "none" }),
      answered({ kind: "ambiguous" }),
    ] as const) {
      const view = startView(lookup);
      expect(view.projectPick).toEqual({ kind: "unpicked" });
      expect(view.isProjectPicked).toBe(false);
    }

    expect(startView({ kind: "failed", reason: "down" }).lookupFailed).toBe(true);
    const refetching = startView({ kind: "refetching" });
    expect(refetching.lookupFailed).toBe(false);
    expect(reasonText(refetching.reason)).toBe("Looking for the project these belong to.");

    const chosenOverFailure = startView(
      { kind: "failed", reason: "down" },
      { chosenProject: null },
    );
    expect(chosenOverFailure.lookupFailed).toBe(false);
    expect(chosenOverFailure.isProjectPicked).toBe(true);
    expect(chosenOverFailure.sendBlock).toBeNull();

    expect(startView({ kind: "loading" }).sendBlock).toBe("matching");
    expect(startView({ kind: "refetching" }).sendBlock).toBe("matching");
    expect(startView({ kind: "failed", reason: "down" }).sendBlock).toBe("no-project");
    expect(startView(answered({ kind: "none" })).sendBlock).toBe("no-project");
    expect(startView(answered({ kind: "ambiguous" })).sendBlock).toBe("no-project");
    expect(startView(answered(matchOf()), { text: "  " }).sendBlock).toBe("no-message");
    expect(
      startView(answered(matchOf()), { text: "", attachments: [{ id: "i" }] as never }).sendBlock,
    ).toBeNull();
  });

  it("resolves workspace and access mode from settings, evidence, and explicit picks", () => {
    const opsMatch = (resourceId: string) =>
      answered(matchOf({ projectId: OPS_PROJECT.id, resourceId }));
    const primarySetting: DraftReads = {
      ...READS,
      settings: { controller: {}, user: { "thread.workspace": "primary" } },
    };

    expect(
      startView(opsMatch(RUNBOOKS.id), {}, primarySetting).view.resolved.config.workspace,
    ).toEqual({
      kind: "primary",
      resourceId: RUNBOOKS.id,
    });
    expect(startView(opsMatch(RUNBOOKS.id)).view.resolved.config.workspace).toEqual({
      kind: "ephemeral",
      checkouts: [{ resourceId: INFRA.id }, { resourceId: RUNBOOKS.id }],
    });

    const picked = { kind: "primary", resourceId: INFRA.id } as const;
    expect(
      startView(opsMatch(RUNBOOKS.id), { picks: { workspace: picked } }, primarySetting).view
        .resolved.config.workspace,
    ).toEqual(picked);

    expect(
      startView({ kind: "loading" }, { chosenProject: null }).view.fields.accessMode.value,
    ).toBe("approval-required");
    expect(
      startView({ kind: "loading" }, { chosenProject: null, picks: { accessMode: "full-access" } })
        .view.fields.accessMode.value,
    ).toBe("full-access");
  });

  it("builds order-independent draft keys, resets picks on project change, and formats start errors", () => {
    expect(buildThingsDraftKey(["b", "a"])).toBe(buildThingsDraftKey(["a", "b"]));
    expect(buildThingsDraftKey(["a"])).not.toBe(buildThingsDraftKey(["a", "b"]));

    const picked = {
      accessMode: "full-access",
      workspace: { kind: "primary", resourceId: "r" },
    } as const;
    expect(buildPicksForProjectChoice(picked, "p")).toEqual({ accessMode: "full-access" });
    expect(buildPicksForProjectChoice(picked, null)).toEqual({});

    const refusal = new ApiError("invalid_state", "moss is at its limit. Try again later.");
    expect(describeThreadStartError("Fix it", refusal)).toBe(
      "“Fix it” was not started as a thread: moss is at its limit. Try again later.",
    );
    expect(
      describeThreadStartError(
        "Fix it",
        new ConnectionError({
          operation: "session.spawn",
          url: "http://c",
          reason: "cannot connect to http://c",
          cause: "down",
        }),
      ),
    ).toBe(
      "“Fix it” was not started as a thread: session.spawn: cannot connect to http://c. Try again.",
    );
    expect(describeThreadStartError("Fix it", new ApiError("internal", "boom"))).toMatch(
      /boom\. Try again\.$/,
    );
  });
});
