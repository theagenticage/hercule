/**
 * Tests placing a session: the user's settings or the Agent decide what it
 * runs, placement decides which runner, and the requested workspace is
 * provisioned before the session can start.
 *
 * The tests use the real API and the real runner socket, because some checks
 * are only visible there: the frames sent to the runner.
 */
import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { Session, TranscriptRow } from "@hercule/contract";
import type { Plugin, HarnessDefinition } from "@hercule/plugin-host";
import {
  MAX_OUTPUT_SCHEMA_LENGTH,
  buildForkCapability,
  type ModelDescriptor,
  type RunnerFacts,
  type SessionStart,
  type TextGenerationOutcome,
  type TextGenerationRequest,
} from "@hercule/protocol";
import { nowIso, uuidFromString, withTransaction } from "../../db";
import { del, get, post, send } from "../../http/testing";
import {
  buildHarnessDefinition,
  buildPluginWithProviderPerHarness,
  createPluginFixture,
} from "../../plugins/testing";
import { modelProfileRepository } from "../../model-profiles";
import { providerAccountRepository } from "../../provider-accounts";
import {
  spawnThreadUnder,
  findProviderAccountId,
  listFrames,
  listInputs,
  readProfileNamed,
  createProfile,
  readSession,
  readSessionToken,
  reportEvent,
  spawnSession,
  spawnSessionOrFail,
  waitForRunnerGone,
  waitForSession,
  waitForStartFrames,
  waitUntil,
  at,
  WAIT_DEADLINE_MS,
  withFleet as sharedWithFleet,
  CURRENT_CAPABILITIES,
  type Arranged,
} from "../../sessions/testing";
import {
  createGithubConnection,
  createRepo,
  githubPlugin,
  GITHUB_PAT,
  listFramesTagged,
  provisionWorkspaceOrFail,
  readWorkspace,
  reportWorkspaceReady,
  type Frame,
} from "../../workspaces/testing";

/** A harness that supports everything natively, and is not the thread default. */
const ALPHA: HarnessDefinition = buildHarnessDefinition("alpha");

/** The harness the tests set as the thread default. */
const BETA: HarnessDefinition = buildHarnessDefinition("beta");

/** A harness that stores a tool restriction but does not enforce it, like Codex. */
const GAMMA: HarnessDefinition = buildHarnessDefinition("gamma", [], {
  disallowedTools: "unsupported",
});

/** A harness that cannot fork a thread. */
const UNFORKABLE: HarnessDefinition = buildHarnessDefinition("unforkable", [], {
  fork: "unsupported",
});

/** A harness that cannot give a structured result, like Antigravity. */
const UNSTRUCTURED: HarnessDefinition = buildHarnessDefinition("unstructured", [], {
  structuredOutput: "unsupported",
});

/** A harness that has no Auto mode, so a session that asks for Auto runs in Auto-accept edits. */
const WITHOUT_AUTO: HarnessDefinition = buildHarnessDefinition("without-auto", [], {
  accessModes: {
    "approval-required": "native",
    "auto-accept-edits": "native",
    auto: "unsupported",
    "full-access": "native",
  },
});

/** A harness that compacts at its own threshold whatever the spec says, like Antigravity. */
const OWN_COMPACTION: HarnessDefinition = buildHarnessDefinition("own-compaction", [], {
  autoCompactTokenLimit: "unsupported",
});

/** What both multi-harness harnesses run: one provider's subscription, signed in on each machine. */
const MULTI_RUN = {
  providerId: "multi/multi",
  kinds: [{ kind: "subscription", modelArgument: "{model}" }],
  models: "all",
} as const;

/** The harness an account of the `multi` provider starts in. */
const DELTA = buildHarnessDefinition("delta", [MULTI_RUN]);

/** The harness an account of the `multi` provider runs in only when a call, an agent or a default names it. */
const EPSILON = buildHarnessDefinition("epsilon", [MULTI_RUN]);

const buildPlugins = (): ReadonlyArray<Plugin> => [
  buildPluginWithProviderPerHarness("harnesses", [
    ALPHA,
    BETA,
    GAMMA,
    UNFORKABLE,
    UNSTRUCTURED,
    WITHOUT_AUTO,
    OWN_COMPACTION,
  ]),
  // One provider that two harnesses run, so one account can be placed in either.
  createPluginFixture({
    id: "multi",
    capabilities: ["harnesses", "providers"],
    definitions: [DELTA, EPSILON],
    providers: [
      {
        id: "multi",
        displayName: "Multi",
        kinds: [
          {
            id: "subscription",
            title: "Subscription",
            description: "A plan signed in on each machine.",
            setup: [{ kind: "harness-login", method: "sign-in" }],
            harnesses: ["multi/delta", "multi/epsilon"],
          },
        ],
        defaultHarnessId: "multi/delta",
        catalogSource: { kind: "harness-probe", harnessId: "multi/delta" },
        defaultSelection: "current-models",
      },
    ],
  }).plugin,
];

const FACTS: RunnerFacts = {
  os: "darwin",
  arch: "arm64",
  totalMemoryBytes: 68719476736,
  docker: false,
  toolchains: [{ name: "git", version: "2.50.1", path: "/usr/bin/git" }],
  harnesses: [{ name: "harness", present: true, path: "/usr/local/bin/harness" }],
  adapters: [
    "harnesses/alpha",
    "harnesses/beta",
    "harnesses/gamma",
    "harnesses/unforkable",
    "harnesses/unstructured",
    "harnesses/without-auto",
    "harnesses/own-compaction",
    "multi/delta",
    "multi/epsilon",
  ],
  identityPort: 4939,
};

/**
 * `clever` is the runner's default model. So in these tests `fast` can only
 * come from a setting or an Agent, and `swift` only from the spawn call.
 */
const MODELS: ReadonlyArray<ModelDescriptor> = [
  { slug: "clever", name: "Clever", imageInput: { maxBytes: null }, isDefault: true, options: [] },
  // The only model with an option, so tests can check that options stay with
  // their model when a call picks another model.
  {
    slug: "fast",
    name: "Fast",
    imageInput: { maxBytes: null },
    options: [
      {
        id: "effort",
        label: "Effort",
        kind: "select",
        choices: [
          { value: "high", label: "High" },
          { value: "low", label: "Low" },
        ],
        default: "low",
      },
    ],
  },
  { slug: "swift", aliases: ["quick"], name: "Swift", imageInput: { maxBytes: null }, options: [] },
];

vi.setConfig({ testTimeout: WAIT_DEADLINE_MS * 2 + 10_000 });

const withFleet = (body: (arranged: Arranged) => Promise<void>): Promise<void> =>
  sharedWithFleet(body, { plugins: buildPlugins(), facts: FACTS, models: MODELS });

/** Sets the user's thread defaults through the settings API, as the settings screen does. */
const setThreadDefaults = async (
  arranged: Arranged,
  values: Record<string, unknown>,
): Promise<void> => {
  const response = await send("PATCH", arranged.harness.base, "/api/v1/settings", {
    body: { user: values },
    token: arranged.token,
  });
  expect(response.status, await response.clone().text()).toBe(200);
};

/** Reads the spec stored on the session's row. */
const readStoredSpec = async (arranged: Arranged, id: string): Promise<Record<string, unknown>> => {
  const [row] = await Effect.runPromise(
    Effect.orDie(
      arranged.harness.sql<{ readonly spec: string }>`
        SELECT spec FROM sessions WHERE id = unhex(replace(${id}, '-', ''))`,
    ),
  );
  expect(row, "the session was stored with no row").toBeDefined();
  return JSON.parse(row!.spec) as Record<string, unknown>;
};

/** Waits for the first workspace provision frame sent to the runner, and returns it. */
const waitForProvisionFrame = (arranged: Arranged): Promise<Record<string, unknown>> =>
  waitUntil(
    "told the runner to provision the workspace",
    () => listFramesTagged(arranged.wire, "workspaceProvision")[0],
  );

const buildEphemeralWorkspace = (resourceId: string) => ({
  kind: "ephemeral" as const,
  checkouts: [{ resourceId }],
});

describe("placeSession", () => {
  it("applies thread defaults, reports access-mode fallback, and provisions workspace with audit", async () => {
    await withFleet(async (arranged) => {
      // 1. Places session in a new workspace with prompt as first input and audits it.
      const web = await createRepo(arranged, "https://github.com/acme/web");
      const placed = await spawnSessionOrFail(arranged, {
        prompt: "take a look",
        workspace: buildEphemeralWorkspace(web),
      });
      expect(placed.runnerId).toBe(arranged.runnerId);
      expect(placed.workspaceId).not.toBeNull();
      const workspace = await readWorkspace(arranged, String(placed.workspaceId));
      expect(workspace.runnerId).toBe(arranged.runnerId);
      const inputs = await listInputs(arranged, placed.id);
      expect(inputs.map((one) => one.text)).toEqual(["take a look"]);
      expect(inputs[0]?.source).toBe("user");
      expect((await waitForProvisionFrame(arranged))["workspaceId"]).toBe(placed.workspaceId);
      const entries = await arranged.harness.audit("session.spawned");
      expect(entries).toHaveLength(1);
      expect(entries[0]?.actor).toBe("user");
      expect(entries[0]?.payload).toMatchObject({
        sessionId: placed.id,
        providerAccountId: placed.providerAccountId,
        runnerId: arranged.runnerId,
      });

      // 2. Carries the user's thread defaults into the stored spec.
      const beta = findProviderAccountId(arranged, "harnesses/beta");
      const worker = await readProfileNamed(arranged, "worker");
      await setThreadDefaults(arranged, {
        "thread.providerAccountId": beta,
        "thread.model": "fast",
        "thread.accessMode": "auto",
        "thread.profileId": worker.id,
      });
      const withDefaults = await spawnSessionOrFail(arranged, { prompt: "hello" });
      expect(withDefaults.providerAccountId).toBe(beta);
      expect(withDefaults.permissionProfileId).toBe(worker.id);
      expect(withDefaults.accessMode).toBe("auto");
      expect(withDefaults.modelSelection).toEqual({ model: "fast", options: {} });
      expect(await readStoredSpec(arranged, withDefaults.id)).toMatchObject({
        providerAccountId: beta,
        modelSelection: { model: "fast", options: {} },
        accessMode: "auto",
      });

      // 3. Reports access-mode fallback in the transcript when the harness lacks the default mode.
      await setThreadDefaults(arranged, {
        "thread.providerAccountId": findProviderAccountId(arranged, "harnesses/without-auto"),
        "thread.accessMode": "auto",
      });
      const fallback = await spawnSessionOrFail(arranged, { prompt: "hello" });
      expect(fallback.requestedAccessMode).toBe("auto");
      expect(fallback.accessMode).toBe("auto-accept-edits");
      const transcript = await send(
        "GET",
        arranged.harness.base,
        `/api/v1/sessions/${fallback.id}/transcript`,
        { token: arranged.token },
      );
      expect(transcript.status).toBe(200);
      const rows = ((await transcript.json()) as { readonly items: ReadonlyArray<TranscriptRow> })
        .items;
      expect(rows[0]?.event).toMatchObject({
        _tag: "runtime.notice",
        message: "Runs in Auto-accept edits, because this harness does not support Auto.",
      });
    });
  });
});

/** Parses an error response into its code and its full body text. */
const parseRefusal = async (
  response: Response,
): Promise<{ readonly code: string; readonly text: string }> => {
  const text = await response.clone().text();
  const body = (await response.json()) as { readonly error: { readonly code: string } };
  return { code: body.error.code, text };
};

/** Creates an agent through the API. */
const createAgent = async (
  arranged: Arranged,
  fields: Record<string, unknown>,
): Promise<{ readonly id: string }> => {
  const response = await post(arranged.harness.base, "/api/v1/agents", fields, arranged.token);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as { readonly id: string };
};

/** Creates a project as the user and returns its id. */
const createProject = async (arranged: Arranged, name: string): Promise<string> => {
  const response = await post(arranged.harness.base, "/api/v1/projects", { name }, arranged.token);
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { readonly id: string }).id;
};

/** Waits for the session's start frame and returns the spec it carries. */
const readStartedSpec = async (
  arranged: Arranged,
  sessionId: string,
): Promise<Record<string, unknown>> => {
  const [frame] = await waitForStartFrames(arranged, sessionId, 1);
  return { ...frame!.spec };
};

/** A schema inside the supported subset, which the lint accepts. */
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict"],
  properties: { verdict: { type: "string", enum: ["accept", "dismiss"] } },
};

describe("placeSession with an auto-compaction token limit", () => {
  const setTokenLimit = async (arranged: Arranged, limit: number | null): Promise<void> => {
    const response = await send("PATCH", arranged.harness.base, "/api/v1/settings", {
      body: { controller: { "session.autoCompactTokenLimit": limit } },
      token: arranged.token,
    });
    expect(response.status, await response.clone().text()).toBe(200);
  };

  it("applies the token limit to Threads and Agents on native harnesses, and omits it when unset, null, or unsupported", async () => {
    await withFleet(async (arranged) => {
      // Unset or null leaves the harness's default.
      const unset = await spawnSessionOrFail(arranged, { prompt: "hello" });
      await setTokenLimit(arranged, null);
      const cleared = await spawnSessionOrFail(arranged, { prompt: "hello" });
      for (const session of [unset, cleared]) {
        expect(await readStoredSpec(arranged, session.id)).not.toHaveProperty("autoCompaction");
      }

      // Configured limit applies to a Thread and appears on the start frame.
      await setTokenLimit(arranged, 200_000);
      const thread = await spawnSessionOrFail(arranged, { prompt: "hello" });
      expect((await readStoredSpec(arranged, thread.id))["autoCompaction"]).toEqual({
        tokenLimit: 200_000,
      });
      const [threadFrame] = await waitForStartFrames(arranged, thread.id, 1);
      expect(threadFrame!.spec.autoCompaction).toEqual({ tokenLimit: 200_000 });

      // Unsupported harness omits autoCompaction even when configured.
      const ownCompaction = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        providerAccountId: findProviderAccountId(arranged, "harnesses/own-compaction"),
      });
      expect(await readStoredSpec(arranged, ownCompaction.id)).not.toHaveProperty("autoCompaction");
      const [ownFrame] = await waitForStartFrames(arranged, ownCompaction.id, 1);
      expect(ownFrame!.spec).not.toHaveProperty("autoCompaction");

      // Agent sessions also receive the configured limit.
      await setTokenLimit(arranged, 500_000);
      const agent = await createAgent(arranged, {
        name: "compacter",
        systemPrompt: "You work.",
        providerAccountId: findProviderAccountId(arranged, "harnesses/alpha"),
        permissionProfileId: (await readProfileNamed(arranged, "worker")).id,
        accessMode: "auto",
      });
      const agentSession = await spawnSessionOrFail(arranged, { agentId: agent.id, prompt: "go" });
      expect((await readStoredSpec(arranged, agentSession.id))["autoCompaction"]).toEqual({
        tokenLimit: 500_000,
      });
    });
  });
});

describe("placeSession from an Agent", () => {
  /** Creates the agent the tests start from, with every field that has to be copied to the session. */
  const createAssessor = async (
    arranged: Arranged,
    fields: Record<string, unknown> = {},
  ): Promise<{
    readonly id: string;
    readonly profileId: string;
    readonly providerAccountId: string;
  }> => {
    const profile = await readProfileNamed(arranged, "worker");
    const providerAccountId = findProviderAccountId(arranged, "harnesses/alpha");
    const agent = await createAgent(arranged, {
      name: `assessor-${crypto.randomUUID()}`,
      systemPrompt: "You assess tasks.",
      providerAccountId,
      permissionProfileId: profile.id,
      accessMode: "auto-accept-edits",
      model: "fast",
      disallowedTools: ["edit", "shell"],
      ...fields,
    });
    return { id: agent.id, profileId: profile.id, providerAccountId };
  };

  it("copies agent fields, handles overrides, fallbacks, unenforced fields, schema validation, and immutability", async () => {
    await withFleet(async (arranged) => {
      const agent = await createAssessor(arranged);

      // Refusals before any session is created: conflicting fields, missing agent, bad schemas.
      for (const field of ["providerAccountId", "harnessId", "permissionProfileId"] as const) {
        const value =
          field === "providerAccountId"
            ? agent.providerAccountId
            : field === "harnessId"
              ? "harnesses/alpha"
              : (await readProfileNamed(arranged, "worker")).id;
        const refused = await parseRefusal(
          await spawnSession(arranged, {
            agentId: agent.id,
            prompt: "assess this",
            [field]: value,
          }),
        );
        expect(refused.code, field).toBe("validation");
        expect(refused.text, field).toContain(field);
      }

      const missingRes = await spawnSession(arranged, {
        agentId: "0199e0e7-9999-7000-8000-000000000000",
        prompt: "assess this",
      });
      expect(missingRes.status).toBe(404);
      expect((await parseRefusal(missingRes)).code).toBe("not_found");

      const badSchema = await parseRefusal(
        await spawnSession(arranged, {
          agentId: agent.id,
          prompt: "assess this",
          outputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["verdict"],
            properties: { verdict: { type: "string", oneOf: [{ type: "string" }] } },
          },
        }),
      );
      expect(badSchema.code).toBe("validation");
      expect(badSchema.text).toContain("oneOf");
      expect(badSchema.text).toContain("/properties/verdict");

      const keys = Array.from({ length: 2_000 }, (_, index) => `field-${String(index)}`);
      const properties = Object.fromEntries(keys.map((key) => [key, { type: "string" }]));
      const hugeSchema = await parseRefusal(
        await spawnSession(arranged, {
          agentId: agent.id,
          prompt: "assess this",
          outputSchema: {
            type: "object",
            additionalProperties: false,
            required: keys,
            properties,
          },
        }),
      );
      expect(hugeSchema.code).toBe("validation");
      expect(hugeSchema.text).toContain(String(MAX_OUTPUT_SCHEMA_LENGTH));

      const emptyListing = await get(arranged.harness.base, "/api/v1/sessions", arranged.token);
      expect(((await emptyListing.json()) as { items: ReadonlyArray<unknown> }).items).toEqual([]);

      // Copies every value of the agent onto the session and start frame.
      const copied = await spawnSessionOrFail(arranged, {
        agentId: agent.id,
        prompt: "assess this",
      });
      expect(copied.agentId).toBe(agent.id);
      expect(copied.permissionProfileId).toBe(agent.profileId);
      expect(copied.providerAccountId).toBe(agent.providerAccountId);
      expect(copied.requestedAccessMode).toBe("auto-accept-edits");
      expect(copied.modelSelection.model).toBe("fast");
      expect(copied.unenforced).toEqual([]);
      const copiedSpec = await readStartedSpec(arranged, copied.id);
      expect(copiedSpec["systemPrompt"]).toBe("You assess tasks.");
      expect(copiedSpec["disallowedTools"]).toEqual(["edit", "shell"]);
      expect(copiedSpec["accessMode"]).toBe("auto-accept-edits");
      expect(copiedSpec["outputSchema"]).toBeUndefined();

      // Editing the agent afterwards leaves the running session and its start spec unchanged.
      const beforeEdit = await waitForSession(arranged, copied.id, (one) => one.status === "busy");
      const patched = await send("PATCH", arranged.harness.base, `/api/v1/agents/${agent.id}`, {
        body: {
          name: "somebody-else",
          systemPrompt: "You do something else entirely.",
          providerAccountId: findProviderAccountId(arranged, "harnesses/beta"),
          permissionProfileId: (await readProfileNamed(arranged, "unrestricted")).id,
          accessMode: "approval-required",
          model: "clever",
          disallowedTools: [],
        },
        token: arranged.token,
      });
      expect(patched.status, await patched.clone().text()).toBe(200);
      expect(await readSession(arranged, copied.id)).toEqual(beforeEdit);
      expect(await readStartedSpec(arranged, copied.id)).toEqual(copiedSpec);

      // Call's model and access mode override agent's without carrying over agent's options.
      const withOpts = await createAssessor(arranged, {
        model: "fast",
        options: { effort: "high" },
      });
      const overridden = await spawnSessionOrFail(arranged, {
        agentId: withOpts.id,
        prompt: "assess this",
        model: "swift",
        accessMode: "full-access",
      });
      expect(overridden.requestedAccessMode).toBe("full-access");
      expect(overridden.modelSelection).toEqual({ model: "swift", options: {} });

      // An agent may name an alias. Its session stores and starts on the exact model.
      const withAlias = await createAssessor(arranged, { model: "quick" });
      const aliased = await spawnSessionOrFail(arranged, {
        agentId: withAlias.id,
        prompt: "assess this",
      });
      expect(aliased.modelSelection).toEqual({ model: "swift", options: {} });
      expect((await readStartedSpec(arranged, aliased.id))["modelSelection"]).toEqual({
        model: "swift",
        options: {},
      });

      // Valid outputSchema is sent on the start frame unchanged.
      const withSchema = await spawnSessionOrFail(arranged, {
        agentId: withOpts.id,
        prompt: "assess this",
        outputSchema: SCHEMA,
      });
      expect((await readStartedSpec(arranged, withSchema.id))["outputSchema"]).toEqual(SCHEMA);

      // Bare agent falls back to account default model and full-access, ignoring thread defaults.
      await setThreadDefaults(arranged, { "thread.model": "fast" });
      const bare = await createAgent(arranged, {
        name: `bare-${crypto.randomUUID()}`,
        systemPrompt: "You assess tasks.",
        providerAccountId: findProviderAccountId(arranged, "harnesses/alpha"),
        permissionProfileId: (await readProfileNamed(arranged, "worker")).id,
      });
      const bareSession = await spawnSessionOrFail(arranged, {
        agentId: bare.id,
        prompt: "assess this",
      });
      expect(bareSession.modelSelection.model).toBe("clever");
      expect(bareSession.requestedAccessMode).toBe("full-access");

      // Lists unenforced spec fields for a harness that does not enforce them.
      const gammaAgent = await createAssessor(arranged, {
        providerAccountId: findProviderAccountId(arranged, "harnesses/gamma"),
        disallowedTools: ["edit"],
      });
      const gammaSession = await spawnSessionOrFail(arranged, {
        agentId: gammaAgent.id,
        prompt: "assess this",
      });
      expect(gammaSession.unenforced).toEqual(["disallowedTools"]);
      expect((await readSession(arranged, gammaSession.id)).unenforced).toEqual([
        "disallowedTools",
      ]);
    });
  });

  it("enforces profile-widening and access-mode-widening bounds when a session spawns from an Agent", async () => {
    await withFleet(async (arranged) => {
      const narrowAgent = await createAssessor(arranged, {
        permissionProfileId: (await createProfile(arranged, "narrow", ["session.read"])).id,
      });
      const wideAgent = await createAssessor(arranged, {
        permissionProfileId: (await readProfileNamed(arranged, "unrestricted")).id,
      });
      const { token } = await spawnThreadUnder(
        arranged,
        await createProfile(arranged, "spawner", ["session.spawn", "session.read"]),
      );

      // Allowed: agent profile is no wider than spawner's.
      const okRes = await post(
        arranged.harness.base,
        "/api/v1/sessions",
        { agentId: narrowAgent.id, prompt: "assess this" },
        token,
      );
      expect(okRes.status, await okRes.clone().text()).toBe(200);
      expect(((await okRes.json()) as { agentId: string }).agentId).toBe(narrowAgent.id);

      // Forbidden: agent profile grants more than spawner's.
      const wideRes = await post(
        arranged.harness.base,
        "/api/v1/sessions",
        { agentId: wideAgent.id, prompt: "assess this" },
        token,
      );
      expect(wideRes.status, await wideRes.clone().text()).toBe(403);
      const wideRefused = (await wideRes.json()) as {
        readonly error: { readonly code: string; readonly details?: { readonly grant?: string } };
      };
      expect(wideRefused.error.code).toBe("forbidden");
      expect(wideRefused.error.details?.grant).toBe("session.spawn");

      // Forbidden: requesting more permissive accessMode than the agent's.
      const morePermissive = await post(
        arranged.harness.base,
        "/api/v1/sessions",
        { agentId: narrowAgent.id, prompt: "assess this", accessMode: "full-access" },
        token,
      );
      expect(morePermissive.status, await morePermissive.clone().text()).toBe(403);
      const modeRefused = await parseRefusal(morePermissive);
      expect(modeRefused.code).toBe("forbidden");
      expect(modeRefused.text).toContain("access mode");

      // Allowed: requesting less permissive accessMode than the agent's.
      const lessPermissive = await post(
        arranged.harness.base,
        "/api/v1/sessions",
        { agentId: narrowAgent.id, prompt: "assess this", accessMode: "approval-required" },
        token,
      );
      expect(lessPermissive.status, await lessPermissive.clone().text()).toBe(200);
      expect(
        ((await lessPermissive.json()) as { requestedAccessMode: string }).requestedAccessMode,
      ).toBe("approval-required");
    });
  });
});

describe("the harness a session is placed in", () => {
  const DELTA_ID = "multi/delta";
  const EPSILON_ID = "multi/epsilon";

  /** Asks the controller to probe an account in a harness on the fleet's runner, which the fake runner answers as signed in. */
  const probeProviderAccount = async (
    arranged: Arranged,
    providerAccountId: string,
    harnessId?: string,
  ): Promise<void> => {
    const response = await post(
      arranged.harness.base,
      `/api/v1/runners/${arranged.runnerId}/probe`,
      { providerAccountId, ...(harnessId === undefined ? {} : { harnessId }) },
      arranged.token,
    );
    expect(response.status, await response.clone().text()).toBe(200);
  };

  /**
   * Runs `body` with three accounts of the `multi` provider: `first` starts
   * in delta, `epsilonAccount` in epsilon, and `second` (labelled) in delta.
   * Every account is signed in on the runner in its default harness, and
   * `first` also in epsilon.
   */
  const withMulti = (
    body: (
      arranged: Arranged,
      accounts: { first: string; epsilonAccount: string; second: string },
    ) => Promise<void>,
  ): Promise<void> =>
    withFleet(async (arranged) => {
      const first = findProviderAccountId(arranged, DELTA_ID);
      const epsilonAccount = findProviderAccountId(arranged, EPSILON_ID);
      const inserted = await arranged.harness.runWithLiveSessions(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const accounts = yield* providerAccountRepository;
          return yield* withTransaction(
            sql,
            accounts.insert({
              providerId: "multi/multi",
              kind: "subscription",
              label: "second",
              defaultHarnessId: DELTA_ID,
              at: yield* nowIso,
            }),
          );
        }),
      );
      if (inserted._tag !== "Success") throw new Error("the second account was not inserted");
      const second = inserted.value.id;
      await probeProviderAccount(arranged, second);
      await probeProviderAccount(arranged, first, EPSILON_ID);
      await body(arranged, { first, epsilonAccount, second });
    });

  /** Spawns a Thread as the user, failing the test if it is refused. */
  const spawnThread = (arranged: Arranged, fields: Record<string, unknown>) =>
    spawnSessionOrFail(arranged, { prompt: "hello", ...fields });

  it("selects harness and model by precedence across defaults, calls, callers, and agents", async () => {
    await withMulti(async (arranged, { first, epsilonAccount, second }) => {
      // 1. Account's default harness when nothing names one.
      const delta = await spawnThread(arranged, { providerAccountId: first });
      const epsilon = await spawnThread(arranged, { providerAccountId: epsilonAccount });
      expect(delta.harnessId).toBe(DELTA_ID);
      expect(epsilon.harnessId).toBe(EPSILON_ID);
      const [start] = await waitForStartFrames(arranged, epsilon.id, 1);
      expect(start!.harnessId).toBe(EPSILON_ID);

      // 2. Saved thread.model applies even when thread.providerAccountId was never saved.
      await setThreadDefaults(arranged, { "thread.model": "fast" });
      expect((await spawnThread(arranged, {})).modelSelection.model).toBe("fast");

      // 3. Thread default's model applies only on its own account and harness.
      await setThreadDefaults(arranged, {
        "thread.providerAccountId": first,
        "thread.model": "fast",
      });
      expect((await spawnThread(arranged, {})).modelSelection.model).toBe("fast");
      expect((await spawnThread(arranged, { harnessId: DELTA_ID })).modelSelection.model).toBe(
        "fast",
      );
      expect(
        (await spawnThread(arranged, { providerAccountId: second })).modelSelection.model,
      ).toBe("clever");
      expect((await spawnThread(arranged, { harnessId: EPSILON_ID })).modelSelection.model).toBe(
        "clever",
      );

      // 4. Call's harness wins over thread defaults.
      await setThreadDefaults(arranged, {
        "thread.providerAccountId": first,
        "thread.harnessId": DELTA_ID,
      });
      const overridden = await spawnThread(arranged, { harnessId: EPSILON_ID });
      expect(overridden).toMatchObject({ providerAccountId: first, harnessId: EPSILON_ID });

      // 5. thread.harnessId applies on thread default's account, account default on another.
      await setThreadDefaults(arranged, {
        "thread.providerAccountId": first,
        "thread.harnessId": EPSILON_ID,
      });
      expect(await spawnThread(arranged, {})).toMatchObject({
        providerAccountId: first,
        harnessId: EPSILON_ID,
      });
      expect(await spawnThread(arranged, { providerAccountId: second })).toMatchObject({
        providerAccountId: second,
        harnessId: DELTA_ID,
      });

      // 6. Session caller's harness applies on caller's account, account default on another.
      const caller = await spawnThreadUnder(
        arranged,
        await createProfile(arranged, "thread-starter", ["session.spawn", "thread.start"]),
        { providerAccountId: first, harnessId: EPSILON_ID },
      );
      const spawnAs = async (fields: Record<string, unknown>): Promise<Session> => {
        const response = await post(
          arranged.harness.base,
          "/api/v1/sessions",
          { prompt: "a job for you", ...fields },
          caller.token,
        );
        expect(response.status, await response.clone().text()).toBe(200);
        return (await response.json()) as Session;
      };
      expect(await spawnAs({})).toMatchObject({ providerAccountId: first, harnessId: EPSILON_ID });
      expect(await spawnAs({ providerAccountId: second })).toMatchObject({
        providerAccountId: second,
        harnessId: DELTA_ID,
      });
      expect(await spawnAs({ harnessId: DELTA_ID })).toMatchObject({
        providerAccountId: first,
        harnessId: DELTA_ID,
      });

      // 7. Agent's harness, or account's default when agent names none.
      const profile = await readProfileNamed(arranged, "worker");
      const inEpsilon = await createAgent(arranged, {
        name: "in-epsilon",
        systemPrompt: "You assess tasks.",
        providerAccountId: first,
        harnessId: EPSILON_ID,
        permissionProfileId: profile.id,
      });
      const inDefault = await createAgent(arranged, {
        name: "in-default",
        systemPrompt: "You assess tasks.",
        providerAccountId: first,
        permissionProfileId: profile.id,
      });
      expect((await spawnThread(arranged, { agentId: inEpsilon.id })).harnessId).toBe(EPSILON_ID);
      expect((await spawnThread(arranged, { agentId: inDefault.id })).harnessId).toBe(DELTA_ID);
    });
  });

  it("refuses disallowed harnesses, unauthenticated harnesses, invalid options, and ignores deleted default accounts", async () => {
    await withMulti(async (arranged, { first, epsilonAccount, second }) => {
      // Disallowed harness for provider.
      const disallowed = await spawnSession(arranged, {
        prompt: "hello",
        providerAccountId: first,
        harnessId: "harnesses/alpha",
      });
      expect(disallowed.status, await disallowed.clone().text()).toBe(400);
      const disallowedRefusal = await parseRefusal(disallowed);
      expect(disallowedRefusal.code).toBe("validation");
      expect(disallowedRefusal.text).toContain("harnessId");

      // Options validated against chosen harness snapshot.
      const badOpts = await spawnSession(arranged, {
        prompt: "hello",
        providerAccountId: first,
        harnessId: EPSILON_ID,
        model: "fast",
        options: { effort: "medium" },
      });
      expect(badOpts.status, await badOpts.clone().text()).toBe(400);
      expect((await parseRefusal(badOpts)).code).toBe("validation");

      // Unauthenticated harness on runner.
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            arranged.harness.sql,
            arranged.harness.sql`
              UPDATE capability_snapshots SET auth_status = 'unauthenticated'
              WHERE provider_account_id = ${uuidFromString(epsilonAccount)}
                AND harness_id = ${DELTA_ID}`,
          ),
        ),
      );
      const unauthed = await spawnSession(arranged, {
        prompt: "hello",
        providerAccountId: epsilonAccount,
        harnessId: DELTA_ID,
      });
      expect(unauthed.status, await unauthed.clone().text()).toBe(409);
      expect(await unauthed.text()).toContain("signed in");

      // Deleted thread default account is ignored and falls back to next rule.
      await setThreadDefaults(arranged, {
        "thread.providerAccountId": second,
        "thread.harnessId": DELTA_ID,
        "thread.model": "fast",
      });
      await Effect.runPromise(
        withTransaction(
          arranged.harness.sql,
          arranged.harness.sql`DELETE FROM provider_accounts WHERE id = ${uuidFromString(second)}`,
        ).pipe(Effect.orDie),
      );
      const fallback = await spawnSession(arranged, { prompt: "hello" });
      expect(fallback.status, await fallback.clone().text()).toBe(200);
      const thread = (await fallback.json()) as Session;
      expect(thread.providerAccountId).not.toBe(second);
      expect(thread.modelSelection.model).toBe("clever");
    });
  });
});

describe("placeSession for a session that starts a Thread", () => {
  /** Spawns as the session holding `token`, with `fields` beside a prompt. */
  const spawnAs = (arranged: Arranged, token: string, fields: Record<string, unknown> = {}) =>
    post(arranged.harness.base, "/api/v1/sessions", { prompt: "a job for you", ...fields }, token);

  /** Spawns as the session and returns the new Thread, failing the test if the spawn fails. */
  const spawnThreadAs = async (
    arranged: Arranged,
    token: string,
    fields: Record<string, unknown> = {},
  ): Promise<Session> => {
    const response = await spawnAs(arranged, token, fields);
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as Session;
  };

  /**
   * Starts the session that will call `session.spawn`: a Thread on a profile
   * that may start Threads, running with `fields`. The values are none of
   * the defaults, so a copy of them cannot be mistaken for a default.
   */
  const startCaller = async (arranged: Arranged, fields: Record<string, unknown> = {}) =>
    spawnThreadUnder(
      arranged,
      await createProfile(arranged, "thread-starter", ["session.spawn", "thread.start"]),
      {
        providerAccountId: findProviderAccountId(arranged, "harnesses/alpha"),
        model: "fast",
        options: { effort: "high" },
        accessMode: "auto-accept-edits",
        ...fields,
      },
    );

  it("inherits caller model/options/project, ignores user thread defaults, and strips Agent-only spec fields", async () => {
    await withFleet(async (arranged) => {
      const alpha = findProviderAccountId(arranged, "harnesses/alpha");
      const beta = findProviderAccountId(arranged, "harnesses/beta");
      const inherited = await createProject(arranged, "Bun upgrade");
      const named = await createProject(arranged, "Docs");
      const caller = await startCaller(arranged, { projectId: inherited });

      // Ignores user thread defaults set after caller started.
      await setThreadDefaults(arranged, {
        "thread.providerAccountId": beta,
        "thread.model": "swift",
        "thread.accessMode": "full-access",
        "thread.profileId": (await readProfileNamed(arranged, "worker")).id,
      });

      // Copies caller's model, options, profile, accessMode, and project.
      const implicit = await spawnThreadAs(arranged, caller.token);
      const explicit = await spawnThreadAs(arranged, caller.token, { providerAccountId: alpha });
      for (const thread of [implicit, explicit]) {
        expect(thread).toMatchObject({
          providerAccountId: alpha,
          permissionProfileId: caller.session.permissionProfileId,
          requestedAccessMode: "auto-accept-edits",
          modelSelection: { model: "fast", options: { effort: "high" } },
          projectId: inherited,
        });
      }

      // Named project overrides caller's project.
      expect((await spawnThreadAs(arranged, caller.token, { projectId: named })).projectId).toBe(
        named,
      );

      // Other account takes that account's default model without caller's options.
      const otherAccount = await spawnThreadAs(arranged, caller.token, { providerAccountId: beta });
      expect(otherAccount.providerAccountId).toBe(beta);
      expect(otherAccount.modelSelection).toEqual({ model: "clever", options: {} });

      // Explicit model and options win; explicit model drops caller's options.
      const both = await spawnThreadAs(arranged, caller.token, {
        model: "fast",
        options: { effort: "low" },
      });
      const modelOnly = await spawnThreadAs(arranged, caller.token, { model: "swift" });
      expect(both.modelSelection).toEqual({ model: "fast", options: { effort: "low" } });
      expect(modelOnly.modelSelection).toEqual({ model: "swift", options: {} });

      // Deleted caller project results in null projectId.
      const gone = await createProject(arranged, "Old project");
      const callerWithGone = await spawnThreadUnder(
        arranged,
        await createProfile(arranged, "thread-starter-gone", ["session.spawn", "thread.start"]),
        { projectId: gone },
      );
      const deleted = await del(arranged.harness.base, `/api/v1/projects/${gone}`, arranged.token);
      expect(deleted.status, await deleted.clone().text()).toBe(200);
      expect((await spawnThreadAs(arranged, callerWithGone.token)).projectId).toBeNull();

      // Agent caller's systemPrompt, disallowedTools, and outputSchema are not copied to a Thread.
      const agent = await createAgent(arranged, {
        name: `starter-${crypto.randomUUID()}`,
        systemPrompt: "You start Threads.",
        providerAccountId: alpha,
        permissionProfileId: (
          await createProfile(arranged, "agent-thread-starter", ["session.spawn", "thread.start"])
        ).id,
        disallowedTools: ["edit"],
      });
      const agentCaller = await spawnSessionOrFail(arranged, {
        agentId: agent.id,
        prompt: "go",
        outputSchema: SCHEMA,
      });
      const [callerStart] = await waitForStartFrames(arranged, agentCaller.id, 1);
      expect(callerStart!.spec.systemPrompt).toBe("You start Threads.");
      expect(callerStart!.spec.disallowedTools).toEqual(["edit"]);
      expect(callerStart!.spec.outputSchema).toEqual(SCHEMA);
      const threadFromAgent = await spawnThreadAs(arranged, readSessionToken(callerStart!));
      expect(threadFromAgent.agentId).toBeNull();
      const spec = await readStartedSpec(arranged, threadFromAgent.id);
      expect(spec["systemPrompt"]).toBeUndefined();
      expect(spec["disallowedTools"]).toBeUndefined();
      expect(spec["outputSchema"]).toBeUndefined();
    });
  });

  it("pushes as the caller's GitHub Connection, not the user's default", async () => {
    await sharedWithFleet(
      async (arranged) => {
        const callers = await createGithubConnection(arranged, { pat: GITHUB_PAT });
        const usersDefault = await createGithubConnection(arranged, { pat: "ghp_another-token" });
        await setThreadDefaults(arranged, { "github.defaultConnectionId": callers });
        const caller = await startCaller(arranged);
        await setThreadDefaults(arranged, { "github.defaultConnectionId": usersDefault });

        const thread = await spawnThreadAs(arranged, caller.token);

        const [start] = await waitForStartFrames(arranged, thread.id, 1);
        expect((start as unknown as Frame)["ghToken"]).toBe(GITHUB_PAT);
      },
      { plugins: [...buildPlugins(), githubPlugin], facts: FACTS, models: MODELS },
    );
  });
});

describe("placeSession in a project with a Model Profile", () => {
  /** One entry of a Model Profile, as the test files it. `harnessId` null follows the section or the account. */
  interface TestEntry {
    readonly providerAccountId: string;
    readonly model: string;
    readonly harnessId: string | null;
  }

  /**
   * Creates a Model Profile with one section holding `defaultEntry` as its only
   * entry (or an empty profile when `defaultEntry` is null), then a project that
   * names the profile. Returns the project's id. The profile row is written
   * directly, because only the profile's contents matter to these tests, not
   * the catalog read that would otherwise fill it.
   */
  const createProjectWithProfile = async (
    arranged: Arranged,
    name: string,
    defaultEntry: TestEntry | null,
    sectionHarnessId: string | null = null,
  ): Promise<string> => {
    const written = await arranged.harness.runWithLiveSessions(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const profiles = yield* modelProfileRepository;
        return yield* withTransaction(
          sql,
          profiles.insert({
            name: `${name} profile`,
            body: {
              accounts:
                defaultEntry === null
                  ? []
                  : [
                      {
                        providerAccountId: defaultEntry.providerAccountId,
                        harnessId: sectionHarnessId,
                        entries: [defaultEntry],
                      },
                    ],
              defaultEntry,
              dismissedNewModels: [],
            },
            at: yield* nowIso,
          }),
        );
      }),
    );
    if (written._tag !== "Success") throw new Error("the profile was not inserted");
    const response = await post(
      arranged.harness.base,
      "/api/v1/projects",
      { name, modelProfileId: written.value },
      arranged.token,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    return ((await response.json()) as { readonly id: string }).id;
  };

  /**
   * Sets the user's thread default to beta's `fast`, then returns the ids of
   * beta and alpha. The project's entry is on alpha, so the thread default
   * and the project's entry can never be mistaken for each other.
   */
  const setUp = async (arranged: Arranged) => {
    const alpha = findProviderAccountId(arranged, "harnesses/alpha");
    const beta = findProviderAccountId(arranged, "harnesses/beta");
    await setThreadDefaults(arranged, {
      "thread.providerAccountId": beta,
      "thread.harnessId": "harnesses/beta",
      "thread.model": "fast",
    });
    return { alpha, beta };
  };

  const spawnThread = (arranged: Arranged, fields: Record<string, unknown>) =>
    spawnSessionOrFail(arranged, { prompt: "hello", ...fields });

  it("applies Model Profile default entry, harness fallback, overrides, fallbacks, refusal, and Agent precedence", async () => {
    await withFleet(async (arranged) => {
      const { alpha, beta } = await setUp(arranged);
      const docs = await createProjectWithProfile(arranged, "Docs", {
        providerAccountId: alpha,
        model: "swift",
        harnessId: null,
      });

      // Default entry wins over user thread defaults, with empty options.
      expect(await spawnThread(arranged, { projectId: docs })).toMatchObject({
        projectId: docs,
        providerAccountId: alpha,
        harnessId: "harnesses/alpha",
        modelSelection: { model: "swift", options: {} },
      });

      // Entry harness and section harness precedence.
      const own = await createProjectWithProfile(
        arranged,
        "Own harness",
        { providerAccountId: alpha, model: "swift", harnessId: "harnesses/alpha" },
        null,
      );
      expect((await spawnThread(arranged, { projectId: own })).harnessId).toBe("harnesses/alpha");

      const first = findProviderAccountId(arranged, "multi/delta");
      const sectionProject = await createProjectWithProfile(
        arranged,
        "Section harness",
        { providerAccountId: first, model: "swift", harnessId: null },
        "multi/epsilon",
      );
      await post(
        arranged.harness.base,
        `/api/v1/runners/${arranged.runnerId}/probe`,
        { providerAccountId: first, harnessId: "multi/epsilon" },
        arranged.token,
      );
      expect(await spawnThread(arranged, { projectId: sectionProject })).toMatchObject({
        providerAccountId: first,
        harnessId: "multi/epsilon",
        modelSelection: { model: "swift", options: {} },
      });

      // Explicit model wins over profile (falls back to thread default's account).
      expect(await spawnThread(arranged, { projectId: docs, model: "clever" })).toMatchObject({
        providerAccountId: beta,
        modelSelection: { model: "clever", options: {} },
      });

      // Explicit other account does not take profile's model.
      const otherAcct = await spawnThread(arranged, { projectId: docs, providerAccountId: beta });
      expect(otherAcct.providerAccountId).toBe(beta);
      expect(otherAcct.modelSelection.model).toBe("clever");

      // Empty profile and no profile fall back to user's thread default.
      const empty = await createProjectWithProfile(arranged, "Empty", null);
      const none = await createProject(arranged, "Plain");
      for (const projectId of [empty, none]) {
        expect(await spawnThread(arranged, { projectId })).toMatchObject({
          providerAccountId: beta,
          modelSelection: { model: "fast", options: {} },
        });
      }

      // Unrunnable default entry is refused instead of falling back.
      const broken = await createProjectWithProfile(arranged, "Broken", {
        providerAccountId: alpha,
        model: "swift",
        harnessId: "harnesses/beta",
      });
      const refused = await spawnSession(arranged, { prompt: "hello", projectId: broken });
      expect(refused.status, await refused.clone().text()).toBe(400);

      // Agent spawn stays on the Agent's own entry, ignoring project profile.
      const betaProject = await createProjectWithProfile(arranged, "Beta Docs", {
        providerAccountId: beta,
        model: "swift",
        harnessId: null,
      });
      const agent = await createAgent(arranged, {
        name: `assessor-${crypto.randomUUID()}`,
        systemPrompt: "You assess tasks.",
        providerAccountId: alpha,
        permissionProfileId: (await readProfileNamed(arranged, "worker")).id,
        accessMode: "auto-accept-edits",
        model: "fast",
      });
      expect(
        await spawnSessionOrFail(arranged, {
          prompt: "assess",
          agentId: agent.id,
          projectId: betaProject,
        }),
      ).toMatchObject({
        providerAccountId: alpha,
        modelSelection: { model: "fast", options: {} },
      });
    });
  });

  it("applies the project's Model Profile for a Thread a session starts, and copies caller without one", async () => {
    await withFleet(async (arranged) => {
      const alpha = findProviderAccountId(arranged, "harnesses/alpha");
      const beta = findProviderAccountId(arranged, "harnesses/beta");
      const startCaller = async (fields: Record<string, unknown> = {}) =>
        spawnThreadUnder(
          arranged,
          await createProfile(arranged, `thread-starter-${crypto.randomUUID()}`, [
            "session.spawn",
            "thread.start",
          ]),
          {
            providerAccountId: alpha,
            model: "fast",
            options: { effort: "high" },
            ...fields,
          },
        );
      const spawnThreadAs = async (token: string, fields: Record<string, unknown>) => {
        const response = await post(
          arranged.harness.base,
          "/api/v1/sessions",
          { prompt: "a job for you", ...fields },
          token,
        );
        expect(response.status, await response.clone().text()).toBe(200);
        return (await response.json()) as Session;
      };

      const profiled = await createProjectWithProfile(arranged, "Docs", {
        providerAccountId: beta,
        model: "swift",
        harnessId: null,
      });
      const plain = await createProject(arranged, "Plain");

      // Named project with profile wins over caller's model/options.
      const caller1 = await startCaller();
      expect(await spawnThreadAs(caller1.token, { projectId: profiled })).toMatchObject({
        providerAccountId: beta,
        modelSelection: { model: "swift", options: {} },
      });

      // Caller's own project with profile wins when call names none.
      const caller2 = await startCaller({ projectId: profiled });
      expect(await spawnThreadAs(caller2.token, {})).toMatchObject({
        projectId: profiled,
        providerAccountId: beta,
        modelSelection: { model: "swift", options: {} },
      });

      // Project without a profile copies the caller.
      const caller3 = await startCaller({ projectId: plain });
      expect(await spawnThreadAs(caller3.token, {})).toMatchObject({
        projectId: plain,
        providerAccountId: alpha,
        modelSelection: { model: "fast", options: { effort: "high" } },
      });
    });
  });
});

describe("placeSession for a session's spawn: where it runs", () => {
  /**
   * Starts the calling session on the fleet's first runner: a Thread on a
   * profile that may start Threads and spawn, with `fields` beside it.
   */
  const startCaller = async (arranged: Arranged, fields: Record<string, unknown> = {}) =>
    spawnThreadUnder(
      arranged,
      await createProfile(arranged, `caller-${crypto.randomUUID()}`, [
        "session.spawn",
        "thread.start",
      ]),
      { runnerId: arranged.runnerId, ...fields },
    );

  /** Spawns as the session holding `token` and returns the response. */
  const spawnAs = (arranged: Arranged, token: string, fields: Record<string, unknown> = {}) =>
    post(arranged.harness.base, "/api/v1/sessions", { prompt: "review this", ...fields }, token);

  /** Spawns as the session and returns the new session, failing the test if the spawn fails. */
  const spawnAsOrFail = async (
    arranged: Arranged,
    token: string,
    fields: Record<string, unknown> = {},
  ): Promise<Session> => {
    const response = await spawnAs(arranged, token, fields);
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as Session;
  };

  /** Creates an Agent on a profile with no grants, which any session may spawn from. */
  const createReviewer = async (arranged: Arranged): Promise<string> =>
    (
      await createAgent(arranged, {
        name: `reviewer-${crypto.randomUUID()}`,
        systemPrompt: "You review changes.",
        providerAccountId: findProviderAccountId(arranged, "harnesses/alpha"),
        permissionProfileId: (await createProfile(arranged, `reviewer-${crypto.randomUUID()}`, []))
          .id,
      })
    ).id;

  /** Provisions a workspace of a new repo on the fleet's first runner and reports it ready. */
  const provisionReadyWorkspace = async (arranged: Arranged): Promise<string> => {
    const web = await createRepo(arranged, `https://github.com/acme/web-${crypto.randomUUID()}`);
    const workspace = await provisionWorkspaceOrFail(arranged, {
      resourceId: web,
      runnerId: arranged.runnerId,
    });
    return (await reportWorkspaceReady(arranged, workspace.id)).id;
  };

  it("follows caller's workspace and runner (even reserved), leaves on override, and refuses draining runner", async () => {
    await withFleet(async (arranged) => {
      const second = await arranged.enlist();
      const workspaceId = await provisionReadyWorkspace(arranged);
      const wsCaller = await startCaller(arranged, {
        workspace: { kind: "existing", workspaceId },
      });
      const reviewerId = await createReviewer(arranged);

      // 1. Joins caller's workspace implicitly, on same runner, and from Agent without provisioning again.
      const implicit = await spawnAsOrFail(arranged, wsCaller.token);
      const sameRunner = await spawnAsOrFail(arranged, wsCaller.token, {
        runnerId: arranged.runnerId,
      });
      const fromAgent = await spawnAsOrFail(arranged, wsCaller.token, { agentId: reviewerId });
      for (const spawned of [implicit, sameRunner, fromAgent]) {
        expect(spawned.runnerId).toBe(arranged.runnerId);
        expect(spawned.workspaceId).toBe(workspaceId);
      }
      expect(listFramesTagged(arranged.wire, "workspaceProvision")).toHaveLength(1);

      // 2. Leaves caller's workspace when naming another workspace or another runner.
      const docs = await createRepo(arranged, "https://github.com/acme/docs");
      const ownWorkspace = await spawnAsOrFail(arranged, wsCaller.token, {
        workspace: buildEphemeralWorkspace(docs),
      });
      const otherRunner = await spawnAsOrFail(arranged, wsCaller.token, {
        runnerId: second.runnerId,
      });
      expect(ownWorkspace.runnerId).toBe(arranged.runnerId);
      expect(ownWorkspace.workspaceId).not.toBeNull();
      expect(ownWorkspace.workspaceId).not.toBe(workspaceId);
      expect(otherRunner.runnerId).toBe(second.runnerId);
      expect(otherRunner.workspaceId).toBeNull();

      // 3. Runs on caller's runner even when reserved (while user's spawn skips reserved runner).
      const plainCaller = await startCaller(arranged);
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            arranged.harness.sql,
            arranged.harness.sql`
            UPDATE runners SET reserved = 1
            WHERE id = unhex(replace(${arranged.runnerId}, '-', ''))`,
          ),
        ),
      );
      expect((await spawnSessionOrFail(arranged, { prompt: "hello" })).runnerId).toBe(
        second.runnerId,
      );
      const threadOnReserved = await spawnAsOrFail(arranged, plainCaller.token);
      const agentOnReserved = await spawnAsOrFail(arranged, plainCaller.token, {
        agentId: reviewerId,
      });
      for (const spawned of [threadOnReserved, agentOnReserved]) {
        expect(spawned.runnerId).toBe(arranged.runnerId);
        expect(spawned.workspaceId).toBeNull();
      }

      // 4. Refuses when caller's runner is draining and suggests runnerId; explicit other runner works.
      const drained = await post(
        arranged.harness.base,
        `/api/v1/runners/${arranged.runnerId}/drain`,
        {},
        arranged.token,
      );
      expect(drained.status, await drained.clone().text()).toBe(200);
      const refused = await spawnAs(arranged, plainCaller.token);
      expect(refused.status).toBe(409);
      const { code, text } = await parseRefusal(refused);
      expect(code).toBe("invalid_state");
      expect(text).toContain("draining");
      expect(text).toContain("send runnerId");
      expect(
        (await spawnAsOrFail(arranged, plainCaller.token, { runnerId: second.runnerId })).runnerId,
      ).toBe(second.runnerId);
    });
  });
});

/** Spawns a session, lets it start, then ends it with a native id, so it can be forked. */
const spawnAndEnd = async (arranged: Arranged, body: unknown): Promise<Session> => {
  const session = await spawnSessionOrFail(arranged, body);
  await waitForStartFrames(arranged, session.id, 1);
  reportEvent(arranged.wire, 1, {
    eventId: crypto.randomUUID(),
    sessionId: session.id,
    at,
    _tag: "session.started",
  });
  await waitForSession(arranged, session.id, (one) => one.status === "busy");
  arranged.wire.send({
    _tag: "sessionsReport",
    sessions: [
      {
        sessionId: session.id,
        nativeSessionId: "native-1",
        providerAccountId: session.providerAccountId,
      },
    ],
  });
  await waitForSession(arranged, session.id, (one) => one.nativeSessionId !== null);
  reportEvent(arranged.wire, 2, {
    eventId: crypto.randomUUID(),
    sessionId: session.id,
    at,
    _tag: "session.exited",
    reason: "stopped",
  });
  return await waitForSession(arranged, session.id, (one) => one.status === "exited");
};

/** Forks a session, with a `dedupKey` when given. */
const fork = (
  arranged: Arranged,
  parentId: string,
  prompt: string,
  dedupKey?: string,
): Promise<Response> =>
  post(
    arranged.harness.base,
    `/api/v1/sessions/${parentId}/continue`,
    { mode: "fork", prompt, ...(dedupKey === undefined ? {} : { dedupKey }) },
    arranged.token,
  );

/** Reads the stored `needs_refinement` of a session: null when no title was generated. */
const readNeedsRefinement = async (
  arranged: Arranged,
  id: string,
): Promise<number | null | undefined> => {
  const [row] = await Effect.runPromise(
    Effect.orDie(
      arranged.harness.sql<{ readonly needs_refinement: number | null }>`
        SELECT needs_refinement FROM sessions WHERE id = unhex(replace(${id}, '-', ''))`,
    ),
  );
  return row?.needs_refinement;
};

describe("a Thread that stored a model alias", () => {
  it("runs on the exact model, with its options, when it is forked and when it is resumed", async () => {
    await withFleet(async (arranged) => {
      const parent = await spawnAndEnd(arranged, { prompt: "hello", model: "swift" });
      const stored = JSON.stringify({ model: "quick", options: { kept: "yes" } });
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            arranged.harness.sql,
            arranged.harness.sql`
              UPDATE sessions SET model_selection = ${stored} WHERE id = ${uuidFromString(parent.id)}`,
          ),
        ),
      );
      const exact = { model: "swift", options: { kept: "yes" } };

      const forked = await fork(arranged, parent.id, "go on");
      expect(forked.status, await forked.clone().text()).toBe(200);
      expect(((await forked.json()) as Session).modelSelection).toEqual(exact);

      const resumed = await post(
        arranged.harness.base,
        `/api/v1/sessions/${parent.id}/input`,
        { text: "carry on", steer: false },
        arranged.token,
      );
      expect(resumed.status, await resumed.clone().text()).toBe(200);
      expect((await readSession(arranged, parent.id)).modelSelection).toEqual(exact);
    });
  });
});

describe("placeSession generates a Thread title", () => {
  /** Runs `body` with the fake runner answering every text generation with `answer`, or never answering when it is undefined. */
  const withTitles = (
    answer: TextGenerationOutcome | undefined,
    body: (
      arranged: Arranged,
      requests: () => ReadonlyArray<TextGenerationRequest>,
    ) => Promise<void>,
  ): Promise<void> =>
    sharedWithFleet(
      async (arranged) => {
        arranged.wire.setTextGenerationAnswer(() => answer);
        // None of the fixture harnesses is one `automatic` tries, so the
        // Thread title runs on the account the test chooses.
        const chosen = await send("PATCH", arranged.harness.base, "/api/v1/settings", {
          body: {
            controller: {
              "textGeneration.model": {
                providerAccountId: findProviderAccountId(arranged, "harnesses/alpha"),
                model: "clever",
              },
            },
          },
          token: arranged.token,
        });
        expect(chosen.status, await chosen.clone().text()).toBe(200);
        await body(arranged, () =>
          listFrames<TextGenerationRequest>(arranged.wire, "textGenerationRequest"),
        );
      },
      { plugins: buildPlugins(), facts: FACTS, models: MODELS },
    );

  const answers: TextGenerationOutcome = {
    outcome: "ok",
    value: { title: "Fix the login redirect", needsRefinement: true, role: "fix" },
    usage: null,
  };

  it("generates title and role for Threads and Thread forks, respects explicit/invalid roles, truncates input, and skips Agents and blank prompts", async () => {
    await withTitles(answers, async (arranged, requests) => {
      // 1. Replaces cut-short title with generated title and role, asking once.
      const session = await spawnSessionOrFail(arranged, { prompt: "login redirect is broken" });
      expect(session.title).toBe("login redirect is broken");
      expect(session.role).toBeNull();
      const generated = await waitForSession(
        arranged,
        session.id,
        (one) => one.title === "Fix the login redirect" && one.role !== null,
      );
      expect(generated.role).toBe("fix");
      expect(await readNeedsRefinement(arranged, session.id)).toBe(1);
      expect(requests()).toHaveLength(1);
      const schema = requests()[0]?.spec.outputSchema as {
        readonly required: ReadonlyArray<string>;
        readonly properties: Record<string, Record<string, unknown>>;
      };
      expect(schema.required).toContain("role");
      expect(schema.properties.role).toEqual({ type: "string" });

      // 2. Keeps explicit role while still generating title.
      const withRole = await spawnSessionOrFail(arranged, {
        prompt: "keep my role",
        role: "review",
      });
      expect(withRole.role).toBe("review");
      const renamed = await waitForSession(
        arranged,
        withRole.id,
        (one) => one.title === "Fix the login redirect",
      );
      expect(renamed.role).toBe("review");
      expect((await readSession(arranged, withRole.id)).role).toBe("review");

      // 3. Rejects invalid role with validation error.
      const refused = await parseRefusal(
        await spawnSession(arranged, { prompt: "hello", role: " " }),
      );
      expect(refused.code).toBe("validation");
      expect(refused.text).toContain("role");

      // 4. Truncates first message to 4000 characters.
      const beforeLong = requests().length;
      const longPrompt = `${"a".repeat(3990)}\nsecond line ${"b".repeat(2000)}`;
      await spawnSessionOrFail(arranged, { prompt: longPrompt });
      await waitUntil("asked for long title", () =>
        requests().length > beforeLong ? true : undefined,
      );
      expect(requests()[beforeLong]?.spec.input).toBe(longPrompt.slice(0, 4000));
      expect(requests()[beforeLong]?.spec.instructions).not.toContain("a".repeat(20));

      // 5. Generates title and role for a fork of a Thread without copying parent's role.
      const beforeFork = requests().length;
      const threadParent = await spawnAndEnd(arranged, {
        prompt: "start the work",
        role: "review",
      });
      await waitUntil("asked for parent title", () =>
        requests().length > beforeFork ? true : undefined,
      );
      const forkRes = await fork(arranged, threadParent.id, "now do the tests");
      expect(forkRes.status, await forkRes.clone().text()).toBe(200);
      const child = (await forkRes.json()) as Session;
      expect(child.role).toBeNull();
      const generatedChild = await waitForSession(arranged, child.id, (one) => one.role !== null);
      expect(generatedChild.role).toBe("fix");
      expect(generatedChild.title).toBe("Fix the login redirect");
      expect(
        requests()
          .slice(beforeFork)
          .map((r) => r.spec.input),
      ).toEqual(["start the work", "now do the tests"]);
      expect((await readSession(arranged, threadParent.id)).role).toBe("review");

      // 6. Asks for no title for an Agent session, an Agent fork, or a blank prompt.
      const beforeSkipped = requests().length;
      const profile = await readProfileNamed(arranged, "worker");
      const agent = await createAgent(arranged, {
        name: "titleless",
        systemPrompt: "You assess tasks.",
        providerAccountId: findProviderAccountId(arranged, "harnesses/alpha"),
        permissionProfileId: profile.id,
        accessMode: "auto-accept-edits",
        model: "fast",
      });
      const agentParent = await spawnAndEnd(arranged, { agentId: agent.id, prompt: "assess this" });
      const agentFork = await fork(arranged, agentParent.id, "assess it again");
      expect(agentFork.status, await agentFork.clone().text()).toBe(200);
      await spawnSessionOrFail(arranged, { prompt: " \n " });
      await spawnSessionOrFail(arranged, { prompt: "a real message" });
      await waitUntil("asked for sentinel title", () =>
        requests().length > beforeSkipped ? true : undefined,
      );
      expect(
        requests()
          .slice(beforeSkipped)
          .map((r) => r.spec.input),
      ).toEqual(["a real message"]);
    });
  });

  it("starts the turn at once while title generation is slow or fails", async () => {
    await withTitles(undefined, async (arranged, requests) => {
      const slow = await spawnSessionOrFail(arranged, { prompt: "slow title" });
      await waitForStartFrames(arranged, slow.id, 1);
      await waitUntil("asked for slow title", () => (requests().length > 0 ? true : undefined));
      expect((await readSession(arranged, slow.id)).title).toBe("slow title");
      expect(await listInputs(arranged, slow.id)).toHaveLength(1);

      // Failed title generation leaves cut-short title and null needs_refinement.
      arranged.wire.setTextGenerationAnswer((req) =>
        req.spec.input === "title will fail"
          ? { outcome: "failed", message: "the harness could not start" }
          : answers,
      );
      const failing = await spawnSessionOrFail(arranged, { prompt: "title will fail" });
      await waitForStartFrames(arranged, failing.id, 1);
      // Causal barrier: a later Thread's title completes through the same single-file runner queue.
      const sentinel = await spawnSessionOrFail(arranged, { prompt: "sentinel after failure" });
      await waitForSession(arranged, sentinel.id, (one) => one.title === "Fix the login redirect");
      expect((await readSession(arranged, failing.id)).title).toBe("title will fail");
      expect(await readNeedsRefinement(arranged, failing.id)).toBeNull();
    });
  });
});

describe("placeSession and continueSession with a dedupKey", () => {
  /** Counts the rows of a table, to prove a repeat wrote nothing. */
  const countRows = async (arranged: Arranged, table: "sessions" | "workspaces") => {
    const [row] = await Effect.runPromise(
      Effect.orDie(
        arranged.harness.sql<{
          readonly n: number;
        }>`SELECT COUNT(*) AS n FROM ${arranged.harness.sql(table)}`,
      ),
    );
    return row!.n;
  };

  /**
   * Starts a workspace-less session with no key and waits for its start
   * frame. The controller sends frames to a runner in order, so once this
   * one has arrived, a frame an earlier repeat wrongly sent would have too.
   */
  const waitForOrderedFrames = async (arranged: Arranged): Promise<void> => {
    const sentinel = await spawnSessionOrFail(arranged, { prompt: "sentinel" });
    await waitForStartFrames(arranged, sentinel.id, 1);
  };

  /** The ids of the sessions the runner was told to start, in order. */
  const listStartedSessionIds = (arranged: Arranged): ReadonlyArray<string> =>
    listFrames<SessionStart>(arranged.wire, "sessionStart").map((frame) => frame.sessionId);

  it("deduplicates spawn and continue per actor, without resuming exited sessions or re-validating placement", async () => {
    await withFleet(async (arranged) => {
      // 1. Repeated spawn returns first session without creating a new session, workspace, or start frame.
      const web = await createRepo(arranged, "https://github.com/acme/web");
      const first = await spawnSessionOrFail(arranged, {
        prompt: "build it",
        workspace: buildEphemeralWorkspace(web),
        dedupKey: "build-1",
      });
      await waitForProvisionFrame(arranged);
      const sessionsBefore = await countRows(arranged, "sessions");
      const workspacesBefore = await countRows(arranged, "workspaces");
      const auditBefore = (await arranged.harness.audit("session.spawned")).length;

      const repeat = await spawnSessionOrFail(arranged, {
        prompt: "something else",
        dedupKey: "build-1",
      });
      await waitForOrderedFrames(arranged);
      expect(repeat.id).toBe(first.id);
      expect(await countRows(arranged, "sessions")).toBe(sessionsBefore + 1);
      expect(await countRows(arranged, "workspaces")).toBe(workspacesBefore);
      expect(listFramesTagged(arranged.wire, "workspaceProvision")).toHaveLength(1);
      expect(listStartedSessionIds(arranged)).not.toContain(repeat.id);
      expect((await arranged.harness.audit("session.spawned")).length).toBe(auditBefore + 1);

      // 2. Same key from another actor does real work and keeps each actor's repeat apart.
      const caller = await spawnThreadUnder(
        arranged,
        await createProfile(arranged, "thread-starter", ["session.spawn", "thread.start"]),
      );
      const fromUser = await spawnSessionOrFail(arranged, { prompt: "a", dedupKey: "k" });
      const fromSession = await post(
        arranged.harness.base,
        "/api/v1/sessions",
        { prompt: "a", dedupKey: "k" },
        caller.token,
      );
      expect(fromSession.status, await fromSession.clone().text()).toBe(200);
      const second = (await fromSession.json()) as Session;
      const repeated = await post(
        arranged.harness.base,
        "/api/v1/sessions",
        { prompt: "a", dedupKey: "k" },
        caller.token,
      );
      expect(((await repeated.json()) as Session).id).toBe(second.id);
      expect(second.id).not.toBe(fromUser.id);
      expect(second.id).not.toBe(caller.session.id);
      expect((await spawnSessionOrFail(arranged, { prompt: "a", dedupKey: "k" })).id).toBe(
        fromUser.id,
      );

      // 3. Exited session repeat returns exited session without resuming it.
      const exited = await spawnAndEnd(arranged, { prompt: "work", dedupKey: "once" });
      const exitedRepeat = await spawnSessionOrFail(arranged, { prompt: "work", dedupKey: "once" });
      await waitForOrderedFrames(arranged);
      expect(exitedRepeat.id).toBe(exited.id);
      expect(exitedRepeat.status).toBe("exited");
      expect(listStartedSessionIds(arranged).filter((id) => id === exited.id)).toHaveLength(1);
      expect((await readSession(arranged, exited.id)).status).toBe("exited");

      // 4. Repeat succeeds even after the Agent was deleted and placement would 404.
      const profile = await readProfileNamed(arranged, "worker");
      const agent = await createAgent(arranged, {
        name: "short-lived",
        systemPrompt: "You assess tasks.",
        providerAccountId: findProviderAccountId(arranged, "harnesses/alpha"),
        permissionProfileId: profile.id,
      });
      const agentSession = await spawnAndEnd(arranged, {
        agentId: agent.id,
        prompt: "assess",
        dedupKey: "assess-1",
      });
      const deleted = await del(
        arranged.harness.base,
        `/api/v1/agents/${agent.id}`,
        arranged.token,
      );
      expect(deleted.status, await deleted.clone().text()).toBe(200);
      expect((await spawnSession(arranged, { agentId: agent.id, prompt: "assess" })).status).toBe(
        404,
      );
      expect(
        (
          await spawnSessionOrFail(arranged, {
            agentId: agent.id,
            prompt: "assess",
            dedupKey: "assess-1",
          })
        ).id,
      ).toBe(agentSession.id);

      // 5. Continue deduplicates and keeps spawn and continue keys apart.
      const parent = await spawnAndEnd(arranged, { prompt: "start", dedupKey: "shared" });
      const forkRes = await fork(arranged, parent.id, "go on", "shared");
      expect(forkRes.status, await forkRes.clone().text()).toBe(200);
      const child = (await forkRes.json()) as Session;
      const beforeForkRepeat = await countRows(arranged, "sessions");
      const forkRepeat = await fork(arranged, parent.id, "go on differently", "shared");
      expect(((await forkRepeat.json()) as Session).id).toBe(child.id);
      await waitForOrderedFrames(arranged);
      expect(child.id).not.toBe(parent.id);
      expect(child.parentSessionId).toBe(parent.id);
      expect(await countRows(arranged, "sessions")).toBe(beforeForkRepeat + 1);
      expect(listStartedSessionIds(arranged).filter((id) => id === child.id)).toHaveLength(1);
    });
  });
});

describe("placing a session on a harness that lacks a capability", () => {
  const SCHEMA_REFUSAL =
    "Harness unstructured cannot give a structured result. Leave out the output schema, or run on another harness.";

  /** Lists the ids of every session the controller holds. */
  const listSessionIds = async (arranged: Arranged): Promise<ReadonlyArray<string>> => {
    const listing = await get(arranged.harness.base, "/api/v1/sessions", arranged.token);
    expect(listing.status, await listing.clone().text()).toBe(200);
    return ((await listing.json()) as { items: ReadonlyArray<{ id: string }> }).items.map(
      (one) => one.id,
    );
  };

  it("refuses fork on unforkable harness (while allowing resume) and refuses outputSchema on unstructured harness (while allowing no schema)", async () => {
    await withFleet(async (arranged) => {
      // Unforkable harness refuses fork even while live, and writes no session.
      const liveParent = await spawnSessionOrFail(arranged, {
        prompt: "start the work",
        providerAccountId: findProviderAccountId(arranged, "harnesses/unforkable"),
      });
      const forkRes = await fork(arranged, liveParent.id, "now do the tests");
      expect(forkRes.status).toBe(409);
      const refused = await parseRefusal(forkRes);
      expect(refused.code).toBe("invalid_state");
      expect(refused.text).toContain(
        "Harness unforkable cannot fork a thread. Start a new thread and tell it what to build on.",
      );
      expect(await listSessionIds(arranged)).toEqual([liveParent.id]);

      // Unforkable harness still accepts resume input when exited.
      const exitedParent = await spawnAndEnd(arranged, {
        prompt: "start the work",
        providerAccountId: findProviderAccountId(arranged, "harnesses/unforkable"),
      });
      const resumeRes = await post(
        arranged.harness.base,
        `/api/v1/sessions/${exitedParent.id}/input`,
        { text: "go on", steer: false },
        arranged.token,
      );
      expect(resumeRes.status, await resumeRes.clone().text()).toBe(200);

      // Unstructured harness accepts spawn with no output schema.
      const unstructured = await spawnSessionOrFail(arranged, {
        prompt: "assess this",
        providerAccountId: findProviderAccountId(arranged, "harnesses/unstructured"),
      });
      expect(unstructured.runnerId).toBe(arranged.runnerId);

      // Unstructured harness refuses output schema even with no runner connected, and judges harness before subset.
      arranged.wire.close();
      await waitForRunnerGone(arranged);
      const idsBefore = await listSessionIds(arranged);
      const refuse = async (outputSchema: unknown) => {
        const response = await spawnSession(arranged, {
          prompt: "assess this",
          providerAccountId: findProviderAccountId(arranged, "harnesses/unstructured"),
          outputSchema,
        });
        expect(response.status).toBe(400);
        const body = (await response.json()) as {
          error: { code: string; details: { issues: ReadonlyArray<unknown> } };
        };
        expect(body.error.code).toBe("validation");
        return body.error.details.issues;
      };
      expect(await refuse(SCHEMA)).toEqual([{ path: ["outputSchema"], message: SCHEMA_REFUSAL }]);
      expect(
        await refuse({
          ...SCHEMA,
          properties: { verdict: { type: "string", oneOf: [{ type: "string" }] } },
        }),
      ).toEqual([{ path: ["outputSchema"], message: SCHEMA_REFUSAL }]);
      expect(await listSessionIds(arranged)).toEqual(idsBefore);
    });
  });

  it("refuses a fork on a runner whose build cannot fork the parent's harness, and writes no session", async () => {
    const capabilities = [
      ...CURRENT_CAPABILITIES,
      ...FACTS.adapters.filter((adapter) => adapter !== "harnesses/alpha").map(buildForkCapability),
    ];
    await sharedWithFleet(
      async (arranged) => {
        const parent = await spawnAndEnd(arranged, {
          prompt: "start the work",
          providerAccountId: findProviderAccountId(arranged, "harnesses/alpha"),
        });

        const response = await fork(arranged, parent.id, "now do the tests");

        expect(response.status).toBe(409);
        const refused = await parseRefusal(response);
        expect(refused.code).toBe("invalid_state");
        expect(refused.text).toMatch(
          /The runner [^"]+ runs a Hercule too old to fork a Harness alpha thread\. Upgrade Hercule on it, then fork again\./,
        );
        expect(await listSessionIds(arranged)).toEqual([parent.id]);
      },
      { plugins: buildPlugins(), facts: FACTS, models: MODELS, capabilities },
    );
  });
});
