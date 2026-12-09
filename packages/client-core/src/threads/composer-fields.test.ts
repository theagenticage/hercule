/**
 * Tests `composeDraft(catalogs, config, kind)`, which decides every
 * lock, dimmed state and blocker the composer shows, so no component holds a
 * reason string. The tests check that:
 *
 * - an active thread's fields are locked, with a sentence that says why, and
 *   the model is never locked;
 * - a draft that cannot start says why, and includes the sign-in it needs;
 * - a draft cannot join a workspace that is not ready, or run on a retired
 *   runner;
 * - the model pill names the account only when the harness has more than
 *   one account, and names the harness only when it is not the account's
 *   default.
 */
import { describe, expect, it } from "vitest";
import type {
  ModelOption,
  Project,
  ProviderAccount,
  Resource,
  Runner,
  Session,
  Workspace,
} from "@hercule/contract";
import {
  BARE,
  WITH_AGENTS,
  buildModelProfile,
  buildProfileEntry,
  buildProfileSection,
  buildProviderAccount,
  ANTHROPIC_IDENTITY,
  HARNESSES,
  PROVIDERS,
  ZAI_IDENTITY,
} from "../providers.testing";
import {
  buildComposerFields,
  buildPendingModelNote,
  describeMachineRow,
  type MachineRow,
} from "./composer-fields";
import type { ThreadCatalogs, ThreadConfig, ThreadPicks } from "./config";
import { resolveThreadConfig } from "./resolve-thread";
import { joinPhraseText } from "./workspaces";

const buildRunner = (overrides: Partial<Runner> & { id: string }): Runner => ({
  ...WITH_AGENTS,
  ...overrides,
});

const LOCAL = buildRunner({ id: "r-local", name: "moss" });
const OTHER = buildRunner({ id: "r-other", name: "cove" });

const EFFORT: ModelOption = {
  id: "effort",
  label: "Reasoning effort",
  kind: "select",
  choices: [
    { value: "low", label: "Low" },
    { value: "high", label: "High" },
  ],
  default: "low",
};

const SONNET = buildProfileEntry(ANTHROPIC_IDENTITY, "claude-sonnet-5", {
  name: "Claude Sonnet 5",
  options: [EFFORT],
  imageInput: { maxBytes: null },
});
const HAIKU = buildProfileEntry(ANTHROPIC_IDENTITY, "claude-haiku-5", {
  name: "Claude Haiku 5",
  imageInput: { maxBytes: null },
});

const CLAUDE = buildProviderAccount(ANTHROPIC_IDENTITY, [], [{ runnerId: LOCAL.id }]);

const buildNamedProviderAccount = (id: string, label: string): ProviderAccount => ({
  ...CLAUDE,
  id,
  label,
});

const WORK = buildNamedProviderAccount("account-claude-work", "work");
const PERSONAL = buildNamedProviderAccount("account-claude-personal", "personal");
const NOT_HERE = buildProviderAccount(ANTHROPIC_IDENTITY, []);
const SIGNED_OUT = buildProviderAccount(
  ANTHROPIC_IDENTITY,
  [],
  [{ runnerId: LOCAL.id, state: "not-signed-in" }],
);

const PROFILE = buildModelProfile(
  [CLAUDE, WORK, PERSONAL].map((account) => {
    const identity = { ...ANTHROPIC_IDENTITY, id: account.id };
    return buildProfileSection(identity, [
      { ...SONNET, providerAccountId: account.id },
      { ...HAIKU, providerAccountId: account.id },
    ]);
  }),
);

const buildCatalogs = (accounts: readonly ProviderAccount[]) => ({
  accounts,
  runners: [LOCAL],
  thisMacRunnerId: LOCAL.id,
  providers: PROVIDERS,
  harnesses: HARNESSES,
  modelProfiles: [PROFILE],
});

const buildConfig = (overrides: Partial<ThreadConfig> = {}): ThreadConfig => ({
  providerAccountId: CLAUDE.id,
  harnessId: null,
  model: SONNET.model,
  accessMode: "approval-required" as const,
  runnerId: LOCAL.id,
  profileId: "p-unrestricted",
  options: {},
  ...overrides,
});

const composeDraft = (catalogs: ThreadCatalogs, config: ThreadConfig, picks: ThreadPicks = {}) =>
  buildComposerFields(catalogs, resolveThreadConfig(catalogs, { kind: "draft", config }, picks));

const composeActive = (catalogs: ThreadCatalogs, session: Session, picks: ThreadPicks = {}) =>
  buildComposerFields(catalogs, resolveThreadConfig(catalogs, { kind: "active", session }, picks));

const at = "2026-09-10T09:00:00.000Z";

const WEBSHOP_PROJECT: Project = {
  id: "p-webshop",
  name: "webshop",
  mcpServerIds: [],
  createdAt: at,
  updatedAt: at,
};
const OPS_PROJECT: Project = {
  id: "p-ops",
  name: "ops",
  mcpServerIds: [],
  createdAt: at,
  updatedAt: at,
};
const EMPTY_PROJECT: Project = {
  id: "p-empty",
  name: "sandbox",
  mcpServerIds: [],
  createdAt: at,
  updatedAt: at,
};

const buildRepo = (
  id: string,
  remote: string,
  canonicalRemote: string,
  projectIds: readonly string[],
): Resource => ({
  id,
  kind: "repo",
  remote,
  canonicalRemote,
  label: null,
  connectionId: "conn-github",
  setupCommand: null,
  workspaceInclude: true,
  projectIds,
  createdAt: at,
  updatedAt: at,
});

const WEBSHOP = buildRepo(
  "res-webshop",
  "git@github.com:acme/webshop.git",
  "github.com/acme/webshop",
  [WEBSHOP_PROJECT.id],
);
const INFRA = buildRepo(
  "res-infra",
  "git@github.com:acme/ops-infra.git",
  "github.com/acme/ops-infra",
  [OPS_PROJECT.id],
);
const RUNBOOKS = buildRepo(
  "res-runbooks",
  "git@github.com:acme/ops-runbooks.git",
  "github.com/acme/ops-runbooks",
  [OPS_PROJECT.id],
);

const PRIMARY: Workspace = {
  id: "ws-primary",
  runnerId: LOCAL.id,
  kind: "primary",
  status: "ready",
  ownership: "managed",
  retentionPolicy: "manual",
  path: null,
  observedAt: null,
  warnings: [],
  checkouts: [
    {
      checkoutId: "co-primary",
      resourceId: WEBSHOP.id,
      form: "clone",
      subdirectory: null,
      branch: "main",
      defaultBranch: "main",
      headCommit: null,
      baseCommit: null,
      startingRevision: null,
      baseBranch: null,
      changeTotals: null,
    },
  ],
  designatedConnectionId: "conn-github",
  message: null,
  sessionIds: [],
  keptUntil: null,
  diskUsage: null,
  diskUsageError: null,
  createdAt: at,
  provisionedAt: at,
  lastUsedAt: at,
  disposedAt: null,
};

const THREAD_3F1: Workspace = {
  ...PRIMARY,
  id: "ws-thread-3f1",
  kind: "ephemeral",
  checkouts: [
    {
      checkoutId: "co-thread-3f1",
      resourceId: WEBSHOP.id,
      form: "worktree",
      subdirectory: null,
      branch: "hercule/thread-3f1",
      defaultBranch: "main",
      headCommit: null,
      baseCommit: null,
      startingRevision: null,
      baseBranch: null,
      changeTotals: null,
    },
  ],
  sessionIds: ["s-flaky", "s-runbook"],
};

const buildThread = (id: string, title: string): Session => ({
  id,
  title,
  kind: "thread",
  role: null,
  status: "idle",
  resumable: false,
  resumeHeld: false,
  toolCalls: 0,
  permissionProfileId: "profile-unrestricted",
  agentId: null,
  conversationId: null,
  runId: null,
  stepId: null,
  providerAccountId: CLAUDE.id,
  harnessId: CLAUDE.defaultHarnessId,
  runnerId: LOCAL.id,
  workspaceId: "ws-thread-3f1",
  projectId: WEBSHOP_PROJECT.id,
  requestedAccessMode: "approval-required",
  accessMode: "approval-required",
  nativeSessionId: null,
  modelSelection: { model: "claude-sonnet-5", options: {} },
  parentSessionId: null,
  openRequests: [],
  openPermissionRequests: [],
  createdAt: at,
  startedAt: at,
  exitedAt: null,
  lastActivityAt: at,
  unenforced: [],
  subagentCounts: { total: 0, running: 0 },
  mcpServers: [],
});

const SESSIONS = [
  buildThread("s-flaky", "Fix flaky webhook tests"),
  buildThread("s-runbook", "Write the retry runbook"),
  buildThread("s-third", "Bump the Bun pin"),
];

const withRepos = (
  projects: readonly Project[],
  resources: readonly Resource[],
  workspaces: readonly Workspace[] = [PRIMARY, THREAD_3F1],
) => ({
  accounts: [CLAUDE],
  runners: [LOCAL, OTHER],
  thisMacRunnerId: LOCAL.id,
  providers: PROVIDERS,
  harnesses: HARNESSES,
  modelProfiles: [PROFILE],
  projects,
  resources,
  workspaces,
  sessions: SESSIONS,
});

const FULL = withRepos([WEBSHOP_PROJECT, OPS_PROJECT, EMPTY_PROJECT], [WEBSHOP, INFRA, RUNBOOKS]);

const buildDraftConfig = (overrides: Record<string, unknown> = {}) =>
  buildConfig({ projectId: null, workspace: null, preferredWorkspace: null, ...overrides });

describe("buildComposerFields", () => {
  it("blocks drafts on account/harness/credential/entry problems with the right reason and sign-in target", () => {
    const WITH_PI = buildRunner({
      id: "r-pi",
      name: "pi-box",
      facts: {
        ...BARE.facts!,
        harnesses: [{ name: "pi", present: true, path: "/usr/local/bin/pi" }],
        adapters: ["pi/pi"],
      },
    });
    const draftOn = (runner: Runner, account: ProviderAccount) =>
      composeDraft(
        { ...buildCatalogs([account]), runners: [runner], thisMacRunnerId: runner.id },
        buildConfig({ providerAccountId: account.id, runnerId: runner.id, model: null }),
      );

    // Ready on runner
    const ready = buildProviderAccount(ZAI_IDENTITY, [], [{ runnerId: WITH_PI.id }]);
    expect(draftOn(WITH_PI, ready)).toMatchObject({ blocked: null, machine: { label: "pi-box" } });

    // Harness missing / too old / credential missing / key expired
    const withAdapter = { ...LOCAL, facts: { ...LOCAL.facts!, adapters: ["pi/pi"] } };
    const missing = draftOn(
      withAdapter,
      buildProviderAccount(ZAI_IDENTITY, [], [{ runnerId: LOCAL.id, state: "harness-missing" }]),
    );
    expect(missing.blocked).toEqual({
      reason: "Z.ai is not on moss",
      signIn: null,
      addAccount: false,
    });
    expect(missing.machine.label).toBe("moss · not installed");

    expect(
      draftOn(
        LOCAL,
        buildProviderAccount(ZAI_IDENTITY, [], [{ runnerId: LOCAL.id, state: "harness-too-old" }]),
      ).blocked,
    ).toEqual({
      reason: "The harness on moss is older than Hercule supports; update it",
      signIn: null,
      addAccount: false,
    });

    const noKey = draftOn(
      LOCAL,
      buildProviderAccount(ZAI_IDENTITY, [], [{ runnerId: LOCAL.id, state: "credential-missing" }]),
    );
    expect(noKey.blocked).toEqual({
      reason: "Z.ai has no key; add one",
      signIn: null,
      addAccount: false,
    });
    expect(noKey.machine.problem).toEqual({ reason: "no key or token", signIn: null });

    expect(
      draftOn(
        LOCAL,
        buildProviderAccount(ZAI_IDENTITY, [], [{ runnerId: LOCAL.id, state: "token-expired" }]),
      ).blocked,
    ).toEqual({
      reason: "Z.ai's key expired; add a new one",
      signIn: null,
      addAccount: false,
    });

    // Token expired with create-token login (with and without harness installed)
    const expired = buildProviderAccount(
      ANTHROPIC_IDENTITY,
      [],
      [{ runnerId: LOCAL.id, state: "token-expired" }],
    );
    const tokenProviders = PROVIDERS.map((provider) => ({
      ...provider,
      kinds: provider.kinds.map((kind) =>
        provider.id === ANTHROPIC_IDENTITY.providerId
          ? {
              ...kind,
              setup: [{ kind: "harness-login" as const, method: "create-token" as const }],
            }
          : kind,
      ),
    }));
    const tokenFields = composeDraft(
      { ...buildCatalogs([expired]), providers: tokenProviders },
      buildConfig({ providerAccountId: expired.id, runnerId: LOCAL.id, model: null }),
    );
    expect(tokenFields.blocked).toEqual({
      reason: "Anthropic's token expired; make a new one",
      signIn: { providerAccountId: expired.id, runnerId: LOCAL.id, subject: "Anthropic on moss" },
      addAccount: false,
    });
    expect(tokenFields.machine.problem?.signIn).toEqual(tokenFields.blocked?.signIn);

    const withoutClaude = { ...LOCAL, facts: { ...LOCAL.facts!, harnesses: [] } };
    expect(
      composeDraft(
        { ...buildCatalogs([expired]), runners: [withoutClaude], providers: tokenProviders },
        buildConfig({ providerAccountId: expired.id, runnerId: LOCAL.id, model: null }),
      ).blocked,
    ).toEqual({
      reason: "Anthropic's token expired; make a new one",
      signIn: null,
      addAccount: false,
    });

    // Entry-level problems (harness-not-allowed, model-left-catalog, stale no-runner)
    const refused = {
      ...SONNET,
      problem: {
        reason: "harness-not-allowed" as const,
        message: "Anthropic subscriptions cannot run in pi",
      },
    };
    expect(
      composeDraft(
        {
          ...buildCatalogs([buildProviderAccount(ANTHROPIC_IDENTITY, [], [])]),
          modelProfiles: [buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [refused])])],
        },
        buildConfig(),
      ).blocked,
    ).toEqual({
      reason: "Anthropic subscriptions cannot run in pi",
      signIn: null,
      addAccount: false,
    });

    const gone = {
      ...SONNET,
      problem: {
        reason: "model-left-catalog" as const,
        message: "Anthropic no longer lists Claude Sonnet 5",
      },
    };
    expect(
      composeDraft(
        {
          ...buildCatalogs([CLAUDE]),
          modelProfiles: [buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [gone])])],
        },
        buildConfig(),
      ).blocked,
    ).toEqual({
      reason: "Anthropic no longer lists Claude Sonnet 5",
      signIn: null,
      addAccount: false,
    });

    const stale = {
      ...SONNET,
      problem: { reason: "no-runner" as const, message: "No machine is connected" },
    };
    expect(
      composeDraft(
        {
          ...buildCatalogs([CLAUDE]),
          modelProfiles: [buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [stale])])],
        },
        buildConfig(),
      ).blocked,
    ).toBeNull();
  });

  it("handles locks, missing account/runner blockers, signed-out sign-in targets, and access mode rows", () => {
    const active = composeActive(buildCatalogs([CLAUDE]), {
      ...buildThread("s1", "A thread"),
      workspaceId: null,
    });
    expect(active.accessMode.locked).toBe("Create a new thread to change the access mode");
    expect(active.workspace.locked).toBe("Create a new thread to change the workspace");
    expect(active.machine.locked).toBe("Create a new thread to change the machine");
    expect(active.lead).toBeNull();

    const draft = composeDraft(buildCatalogs([CLAUDE]), buildConfig());
    expect(draft.blocked).toBeNull();
    expect(draft.accessMode.locked).toBeNull();
    expect(draft.machine.locked).toBeNull();
    expect(draft.workspace.locked).toBe("Pick a project to work in a repository");
    expect(draft.accessMode.value).toBe("approval-required");
    expect(draft.accessMode.rows.map((row) => row.mode)).toEqual([
      "approval-required",
      "auto-accept-edits",
      "auto",
      "full-access",
    ]);
    expect(joinPhraseText(draft.lead ?? [])).toBe("It works without a checkout.");

    expect(
      composeDraft(FULL, buildDraftConfig({ projectId: EMPTY_PROJECT.id })).workspace.locked,
    ).toBe("Add a repository to the project to work in one");

    const noAccount = composeDraft(
      buildCatalogs([]),
      buildConfig({ providerAccountId: null, model: null, runnerId: null }),
    );
    expect(noAccount.blocked).toEqual({
      reason: "No account is set up",
      signIn: null,
      addAccount: true,
    });
    expect(noAccount.accessMode.rows).toEqual([]);

    const noRunner = composeDraft(
      { ...buildCatalogs([CLAUDE]), runners: [], thisMacRunnerId: null },
      buildConfig({ runnerId: null }),
    );
    expect(noRunner.blocked).toEqual({
      reason: "No machine is connected",
      signIn: null,
      addAccount: false,
    });
    expect(noRunner.machine.label).toBe("no machine");

    const retired = buildRunner({ id: "r-gone", name: "atlas", lifecycle: "retired" });
    const onlyRetired = composeDraft(
      { ...buildCatalogs([CLAUDE]), runners: [retired], thisMacRunnerId: null },
      buildConfig({ runnerId: null }),
    );
    expect(onlyRetired.blocked).toEqual({
      reason: "No machine is connected",
      signIn: null,
      addAccount: false,
    });
    expect(onlyRetired.machine.label).toBe("no machine");

    expect(
      composeDraft(
        buildCatalogs([NOT_HERE]),
        buildConfig({ providerAccountId: NOT_HERE.id, model: null, runnerId: null }),
      ).blocked,
    ).toEqual({ reason: "Anthropic is not on moss", signIn: null, addAccount: false });

    const oldBuild = { ...LOCAL, facts: { ...LOCAL.facts!, adapters: [] } };
    expect(
      composeDraft(
        { ...buildCatalogs([NOT_HERE]), runners: [oldBuild] },
        buildConfig({ providerAccountId: NOT_HERE.id, model: null, runnerId: null }),
      ).blocked,
    ).toEqual({
      reason: "Hercule on moss cannot run the harness; update Hercule there",
      signIn: null,
      addAccount: false,
    });

    const signedOut = composeDraft(
      buildCatalogs([SIGNED_OUT]),
      buildConfig({ providerAccountId: SIGNED_OUT.id, model: null, runnerId: null }),
    );
    expect(signedOut.blocked).toEqual({
      reason: "Anthropic is not signed in on moss",
      signIn: {
        providerAccountId: SIGNED_OUT.id,
        runnerId: LOCAL.id,
        subject: "Anthropic on moss",
      },
      addAccount: false,
    });
  });

  it("populates model options, image input, model pill account/harness labels, profile entry, and pending model note", () => {
    expect(
      composeDraft(buildCatalogs([CLAUDE]), buildConfig({ model: HAIKU.model })).options,
    ).toBeNull();
    expect(composeDraft(buildCatalogs([CLAUDE]), buildConfig()).options).not.toBeNull();

    const textOnly = buildProfileEntry(ANTHROPIC_IDENTITY, "glm-5.3", {
      name: "GLM 5.3",
      imageInput: null,
    });
    const imgCatalogs = {
      ...buildCatalogs([CLAUDE]),
      modelProfiles: [
        buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, textOnly])]),
      ],
    };
    const readModel = (model: string) => composeDraft(imgCatalogs, buildConfig({ model })).model;
    expect(readModel(SONNET.model)).toMatchObject({
      imageInput: { maxBytes: null },
      modelName: "Claude Sonnet 5",
    });
    expect(readModel("glm-5.3")).toMatchObject({ imageInput: null, modelName: "GLM 5.3" });
    expect(readModel("gone-model")).toMatchObject({ imageInput: null, modelName: "gone-model" });

    expect(composeDraft(buildCatalogs([CLAUDE]), buildConfig()).model.pill).toEqual({
      harnessId: "claude-code/claude-code",
      account: null,
      name: "Claude Sonnet 5",
      inHarness: null,
    });
    expect(
      composeDraft(buildCatalogs([WORK, PERSONAL]), buildConfig({ providerAccountId: PERSONAL.id }))
        .model.pill,
    ).toEqual({
      harnessId: "claude-code/claude-code",
      account: "Anthropic · personal",
      name: "Claude Sonnet 5",
      inHarness: null,
    });
    expect(
      composeDraft(buildCatalogs([CLAUDE]), buildConfig({ harnessId: "pi/pi" })).model.pill,
    ).toMatchObject({ harnessId: "pi/pi", inHarness: "pi" });
    expect(
      composeDraft(buildCatalogs([CLAUDE]), buildConfig({ harnessId: CLAUDE.defaultHarnessId }))
        .model.pill.inHarness,
    ).toBeNull();
    expect(
      composeDraft(buildCatalogs([]), buildConfig({ harnessId: "pi/pi" })).model.pill.inHarness,
    ).toBeNull();

    // Profile entry works regardless of runner
    const WITH_PI = buildRunner({
      id: "r-pi",
      name: "pi-box",
      facts: {
        ...BARE.facts!,
        harnesses: [{ name: "pi", present: true, path: "/usr/local/bin/pi" }],
        adapters: ["pi/pi"],
      },
    });
    const zai = buildProviderAccount(ZAI_IDENTITY, [], [{ runnerId: WITH_PI.id }]);
    const entry = buildProfileEntry(ZAI_IDENTITY, SONNET.model, {
      name: SONNET.name,
      options: [EFFORT],
    });
    const piFields = composeDraft(
      {
        ...buildCatalogs([zai]),
        runners: [WITH_PI],
        thisMacRunnerId: WITH_PI.id,
        modelProfiles: [buildModelProfile([buildProfileSection(ZAI_IDENTITY, [entry])])],
      },
      buildConfig({ providerAccountId: zai.id, runnerId: WITH_PI.id, model: SONNET.model }),
    );
    expect(piFields.blocked).toBeNull();
    expect(piFields.options?.map((option) => option.id)).toEqual(["effort"]);
    expect(piFields.model.modelName).toBe("Claude Sonnet 5");

    // buildPendingModelNote
    const catalogs = buildCatalogs([CLAUDE]);
    const session = { ...buildThread("s1", "A thread"), workspaceId: null };
    const resolveActive = (picks: ThreadPicks) =>
      resolveThreadConfig(catalogs, { kind: "active", session }, picks);
    expect(buildPendingModelNote(resolveActive({ model: HAIKU.model }))).toBe(
      "model change applies on send",
    );
    expect(buildPendingModelNote(resolveActive({ model: SONNET.model }))).toBeNull();
    expect(buildPendingModelNote(resolveActive({ options: { effort: "high" } }))).toBeNull();
    expect(
      buildPendingModelNote(
        resolveThreadConfig(
          catalogs,
          { kind: "draft", config: buildConfig() },
          { model: HAIKU.model },
        ),
      ),
    ).toBeNull();
  });

  it("builds machine labels, problems, picked-runner states, and describeMachineRow", () => {
    const ready = composeDraft(buildCatalogs([CLAUDE]), buildConfig());
    expect(ready.machine.label).toBe("moss");
    expect(ready.machine.problem).toBeNull();
    expect(ready.machine.rows.map((row) => row.runnerId)).toEqual([LOCAL.id]);
    expect(ready.machine.rows.filter((row) => row.current).map((row) => row.runnerId)).toEqual([
      LOCAL.id,
    ]);

    const signedOut = composeDraft(
      buildCatalogs([SIGNED_OUT]),
      buildConfig({ providerAccountId: SIGNED_OUT.id }),
    );
    expect(signedOut.machine.label).toBe("moss · not signed in");
    expect(signedOut.machine.name).toBe("moss");
    expect(signedOut.machine.problem).toEqual({
      reason: "not signed in",
      signIn: {
        providerAccountId: SIGNED_OUT.id,
        runnerId: LOCAL.id,
        subject: "Anthropic on moss",
      },
    });

    const withoutClaude = { ...LOCAL, facts: { ...LOCAL.facts!, harnesses: [] } };
    const noHarnessSignIn = composeDraft(
      { ...buildCatalogs([SIGNED_OUT]), runners: [withoutClaude] },
      buildConfig({ providerAccountId: SIGNED_OUT.id }),
    );
    expect(noHarnessSignIn.machine.problem).toEqual({ reason: "not signed in", signIn: null });
    expect(noHarnessSignIn.blocked).toEqual({
      reason: "Anthropic is not signed in on moss",
      signIn: null,
      addAccount: false,
    });

    const retired = { ...LOCAL, lifecycle: "retired" as const, connectivity: "offline" as const };
    const retiredFields = composeDraft(
      { ...buildCatalogs([CLAUDE]), runners: [retired], thisMacRunnerId: null },
      buildConfig({ runnerId: retired.id }),
    );
    expect(retiredFields.blocked).toEqual({
      reason: "moss is retired",
      signIn: null,
      addAccount: false,
    });
    expect(retiredFields.machine.label).toBe("moss · retired");

    // Picked runner: offline/unreachable/draining, signed out, and harness-missing fallback
    const COVE = buildRunner({ id: "r-cove", name: "cove" });
    const both = (account: ProviderAccount, cove: Runner = COVE) => ({
      ...buildCatalogs([account]),
      runners: [LOCAL, cove],
    });
    const onCove: ThreadPicks = { runnerId: COVE.id };
    const INSTALLED = buildProviderAccount(
      ANTHROPIC_IDENTITY,
      [],
      [{ runnerId: LOCAL.id }, { runnerId: COVE.id }],
    );
    const unavailableStates = [
      ["offline", { connectivity: "offline" as const }],
      ["unreachable", { connectivity: "unreachable" as const }],
      ["draining", { lifecycle: "draining" as const }],
    ] as const;
    for (const [state, overrides] of unavailableStates) {
      const fields = composeDraft(
        both(INSTALLED, { ...COVE, ...overrides }),
        buildConfig(),
        onCove,
      );
      expect(fields.machine.runnerId, state).toBe(COVE.id);
      expect(fields.machine.label, state).toBe(`cove · ${state}`);
      expect(fields.machine.problem, state).toEqual({ reason: state, signIn: null });
      expect(fields.blocked, state).toEqual({
        reason: `cove is ${state}`,
        signIn: null,
        addAccount: false,
      });
    }

    const signedOutOnCove = buildProviderAccount(
      ANTHROPIC_IDENTITY,
      [],
      [{ runnerId: LOCAL.id }, { runnerId: COVE.id, state: "not-signed-in" }],
    );
    const coveSignIn = composeDraft(both(signedOutOnCove), buildConfig(), {
      ...onCove,
      providerAccountId: signedOutOnCove.id,
    });
    expect(coveSignIn.machine.runnerId).toBe(COVE.id);
    expect(coveSignIn.blocked).toEqual({
      reason: "Anthropic is not signed in on cove",
      signIn: {
        providerAccountId: signedOutOnCove.id,
        runnerId: COVE.id,
        subject: "Anthropic on cove",
      },
      addAccount: false,
    });

    const onLocalOnly = buildProviderAccount(
      ANTHROPIC_IDENTITY,
      [],
      [{ runnerId: LOCAL.id }, { runnerId: COVE.id, state: "harness-missing" }],
    );
    const fallback = composeDraft(both(onLocalOnly), buildConfig(), onCove);
    expect(fallback.machine.runnerId).toBe(LOCAL.id);
    expect(fallback.blocked).toBeNull();

    // describeMachineRow
    const ROW: MachineRow = {
      runnerId: "r-local",
      name: "moss",
      state: "online",
      isLocal: false,
      reserved: false,
      identity: null,
      planLabel: null,
      dimmed: null,
      current: false,
      isDefault: false,
      capacity: "0/4",
      notCloned: null,
    };
    expect(
      describeMachineRow({
        ...ROW,
        isLocal: true,
        isDefault: true,
        reserved: true,
        dimmed: "not signed in",
        notCloned: "webshop is not cloned there · clones on first use",
      }),
    ).toBe(
      "this machine · default · reserved · not signed in · webshop is not cloned there · clones on first use",
    );
    expect(describeMachineRow(ROW)).toBe("");
  });

  it("resolves default and picked workspaces, joined workspace runners/blockers, and lead sentences", () => {
    // Workspace defaults
    expect(
      composeDraft(FULL, buildDraftConfig({ projectId: WEBSHOP_PROJECT.id })).workspace.value,
    ).toEqual({ kind: "ephemeral", checkouts: [{ resourceId: WEBSHOP.id }] });
    expect(
      composeDraft(FULL, buildDraftConfig({ projectId: OPS_PROJECT.id })).workspace.value,
    ).toEqual({
      kind: "ephemeral",
      checkouts: [{ resourceId: INFRA.id }, { resourceId: RUNBOOKS.id }],
    });
    expect(
      composeDraft(
        FULL,
        buildDraftConfig({ projectId: WEBSHOP_PROJECT.id, preferredWorkspace: "ephemeral" }),
      ).workspace.value,
    ).toEqual({ kind: "ephemeral", checkouts: [{ resourceId: WEBSHOP.id }] });
    expect(
      composeDraft(
        FULL,
        buildDraftConfig({ projectId: WEBSHOP_PROJECT.id, preferredWorkspace: "none" }),
      ).workspace.value,
    ).toEqual({ kind: "ephemeral", checkouts: [{ resourceId: WEBSHOP.id }] });
    expect(
      composeDraft(
        FULL,
        buildDraftConfig({ projectId: EMPTY_PROJECT.id, preferredWorkspace: "none" }),
      ).workspace.value,
    ).toEqual({ kind: "none" });
    expect(
      composeDraft(
        FULL,
        buildDraftConfig({ projectId: EMPTY_PROJECT.id, preferredWorkspace: "primary" }),
      ).workspace.value,
    ).toEqual({ kind: "none" });
    expect(
      composeDraft(FULL, buildDraftConfig({ preferredWorkspace: "primary" })).workspace.value,
    ).toEqual({ kind: "none" });
    expect(
      composeDraft(
        FULL,
        buildDraftConfig({
          projectId: WEBSHOP_PROJECT.id,
          workspace: { kind: "existing", workspaceId: THREAD_3F1.id },
        }),
      ).workspace.value,
    ).toEqual({ kind: "existing", workspaceId: THREAD_3F1.id });

    // Every field uses the same runner even when none is selectable
    const signedOutFields = composeDraft(
      { ...FULL, accounts: [SIGNED_OUT], workspaces: [PRIMARY] },
      buildDraftConfig({
        providerAccountId: SIGNED_OUT.id,
        runnerId: null,
        projectId: WEBSHOP_PROJECT.id,
      }),
    );
    expect(signedOutFields.machine.runnerId).toBe(LOCAL.id);
    expect(signedOutFields.machine.label).toBe("moss · not signed in");
    expect(joinPhraseText(signedOutFields.lead ?? [])).toBe(
      "It gets its own worktree of webshop, on a new branch from remote default.",
    );

    // Joined workspace runner lock, non-ready blockers, and active thread runner
    const joined = composeDraft(
      FULL,
      buildDraftConfig({
        projectId: WEBSHOP_PROJECT.id,
        workspace: { kind: "existing", workspaceId: THREAD_3F1.id },
      }),
    );
    expect(joined.machine.label).toBe("set by the workspace hercule/thread-3f1");
    expect(joined.machine.locked).toBe("The workspace it joins decides the machine");
    expect(joinPhraseText(joined.lead ?? [])).toBe(
      "It joins “Fix flaky webhook tests” and “Write the retry runbook” there: the agents see each other's edits, on one branch.",
    );

    const workspaceStatuses = [
      ["provisioning", "The workspace it joins is still being set up"],
      ["failed", "The workspace it joins could not be set up"],
      ["deleted", "The workspace it joins was deleted"],
      ["lost", "The workspace it joins was lost when its machine was retired"],
    ] as const;
    for (const [status, reason] of workspaceStatuses) {
      const fields = composeDraft(
        withRepos(FULL.projects, FULL.resources, [PRIMARY, { ...THREAD_3F1, status }]),
        buildDraftConfig({
          projectId: WEBSHOP_PROJECT.id,
          workspace: { kind: "existing", workspaceId: THREAD_3F1.id },
        }),
      );
      expect(fields.blocked, status).toEqual({ reason, signIn: null, addAccount: false });
    }

    const activeOnWorkspace = composeActive(
      FULL,
      buildThread("s-flaky", "Fix flaky webhook tests"),
    );
    expect(activeOnWorkspace.machine.label).toBe("moss");
    expect(activeOnWorkspace.machine.locked).toBe("Create a new thread to change the machine");

    // Lead sentences for primary, ephemeral, joined (3 threads / empty), and none
    expect(
      joinPhraseText(
        composeDraft(
          FULL,
          buildDraftConfig({
            projectId: WEBSHOP_PROJECT.id,
            workspace: { kind: "primary", resourceId: WEBSHOP.id, branch: "release/2.4" },
          }),
        ).lead ?? [],
      ),
    ).toBe(
      "It works in the main workspace of webshop on moss, on main. You and the agent share the files.",
    );
    expect(
      joinPhraseText(
        composeDraft(
          FULL,
          buildDraftConfig({
            projectId: WEBSHOP_PROJECT.id,
            workspace: { kind: "primary", resourceId: WEBSHOP.id },
          }),
        ).lead ?? [],
      ),
    ).toBe(
      "It works in the main workspace of webshop on moss, on main. You and the agent share the files.",
    );
    expect(
      joinPhraseText(
        composeDraft(
          FULL,
          buildDraftConfig({
            projectId: WEBSHOP_PROJECT.id,
            workspace: {
              kind: "ephemeral",
              checkouts: [{ resourceId: WEBSHOP.id, baseBranch: "release/2.4" }],
            },
          }),
        ).lead ?? [],
      ),
    ).toBe("It gets its own worktree of webshop, on a new branch from remote branch release/2.4.");
    expect(
      joinPhraseText(
        composeDraft(
          FULL,
          buildDraftConfig({
            projectId: WEBSHOP_PROJECT.id,
            workspace: { kind: "ephemeral", checkouts: [{ resourceId: WEBSHOP.id }] },
          }),
        ).lead ?? [],
      ),
    ).toBe("It gets its own worktree of webshop, on a new branch from remote default.");

    const three = { ...THREAD_3F1, sessionIds: ["s-flaky", "s-runbook", "s-third"] };
    expect(
      joinPhraseText(
        composeDraft(
          withRepos([WEBSHOP_PROJECT], [WEBSHOP], [PRIMARY, three]),
          buildDraftConfig({
            projectId: WEBSHOP_PROJECT.id,
            workspace: { kind: "existing", workspaceId: three.id },
          }),
        ).lead ?? [],
      ),
    ).toBe(
      "It joins “Fix flaky webhook tests”, “Write the retry runbook” and 1 more there: the agents see each other's edits, on one branch.",
    );

    const emptyWs = { ...THREAD_3F1, sessionIds: [] };
    expect(
      joinPhraseText(
        composeDraft(
          withRepos([WEBSHOP_PROJECT], [WEBSHOP], [PRIMARY, emptyWs]),
          buildDraftConfig({
            projectId: WEBSHOP_PROJECT.id,
            workspace: { kind: "existing", workspaceId: emptyWs.id },
          }),
        ).lead ?? [],
      ),
    ).toBe(
      "It joins “hercule/thread-3f1” there: the agents see each other's edits, on one branch.",
    );

    expect(
      joinPhraseText(
        composeDraft(
          FULL,
          buildDraftConfig({ projectId: EMPTY_PROJECT.id, preferredWorkspace: "none" }),
        ).lead ?? [],
      ),
    ).toBe("It works without a checkout.");
  });
});
