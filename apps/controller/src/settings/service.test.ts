import { describe, expect, it } from "vitest";
import { Effect, Layer, Schema, Stream } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import {
  ConnectionValidationFailed,
  HOST_API,
  registerConnectionType,
  type Plugin,
} from "@hercule/plugin-host";
import { completeSetup, get, post, send, withServer, type ServerHarness } from "../http/testing";
import { CurrentActor, type Actor } from "../actor";
import { uuidFromString, withTransaction } from "../db";
import {
  buildHarnessDefinition,
  buildPluginStack,
  buildProviderDefinition,
  createPluginFixture,
} from "../plugins/testing";
import { readEventsOfKind } from "../events/testing";
import { Settings, SettingsLayer } from "./repository";
import { SettingsOperations, SettingsOperationsLayer } from "./service";

type Deps = SettingsOperations | Settings | SqlClient.SqlClient;

const layer = SettingsOperationsLayer.pipe(
  Layer.provideMerge(SettingsLayer),
  Layer.provideMerge(buildPluginStack()),
);

const USER_ID = "0199e0e7-0000-7000-8000-000000000000";

const USER: Actor = {
  _tag: "user",
  userId: USER_ID,
  credential: { kind: "login", id: "0199e0e7-0001-7000-8000-000000000000", tokenHash: "x" },
};

/** Inserts the user row that the `user_settings` foreign key needs. Setup writes it at runtime. */
const addUser = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  withTransaction(
    sql,
    sql`
      INSERT INTO users (id, username, password_hash, created_at, updated_at)
      VALUES (${uuidFromString(USER_ID)}, 'rogier', 'x', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    `,
  ),
);

const run = <A, E>(effect: Effect.Effect<A, E, Deps>) =>
  Effect.runPromise(
    Effect.andThen(addUser, effect).pipe(
      Effect.provideService(CurrentActor, USER),
      Effect.provide(layer),
    ),
  );

/** Runs a call with no actor, like an in-process caller, and returns its error. */
const runAnonymous = <A, E>(effect: Effect.Effect<A, E, Deps>) =>
  Effect.runPromise(Effect.andThen(addUser, effect).pipe(Effect.flip, Effect.provide(layer)));

describe("settings.read and settings.update", () => {
  it("reads empty and populated scopes, patches/replaces keys under user_id, audits keys without values, and rejects anonymous callers", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const settings = yield* SettingsOperations;
        const sql = yield* SqlClient.SqlClient;
        const store = yield* Settings;

        const initial = yield* settings.read();
        yield* withTransaction(
          sql,
          Effect.gen(function* () {
            yield* store.set("retention.events", 30);
            yield* store.setForUser(USER_ID, "timezone", "Europe/Amsterdam");
          }),
        );
        const seeded = yield* settings.read();

        yield* settings.update({ controller: { "backup.keep": 14, "backup.time": "03:30" } });
        const afterUserPatch = yield* settings.update({
          user: {
            timezone: "UTC",
            "onboarding.completedSteps": ["timezone", "assistant"],
            "ui.threadRows": "plain",
            "ui.threadCard.hiddenKinds": ["github/issue", "linear/project"],
            "ui.threadCard.hideLinked": true,
            "ui.threadCard.subagents": true,
            "ui.diff.layout": "split",
          },
          controller: {
            "session.inactivityTimeoutMinutes": 5,
            "session.absoluteTimeoutMinutes": 60,
          },
        });
        const replaced = yield* settings.update({ user: { timezone: "Europe/Amsterdam" } });
        const userRows = yield* sql<{
          readonly key: string;
        }>`SELECT key FROM user_settings WHERE user_id = ${uuidFromString(USER_ID)} ORDER BY key`;
        const audit = yield* readEventsOfKind("settings.updated");

        return { initial, seeded, afterUserPatch, replaced, userRows, audit };
      }),
    );

    expect(outcome.initial).toEqual({ controller: {}, user: {} });
    expect(outcome.seeded).toEqual({
      controller: { "retention.events": 30 },
      user: { timezone: "Europe/Amsterdam" },
    });
    expect(outcome.afterUserPatch).toEqual({
      controller: {
        "retention.events": 30,
        "backup.keep": 14,
        "backup.time": "03:30",
        "session.inactivityTimeoutMinutes": 5,
        "session.absoluteTimeoutMinutes": 60,
      },
      user: {
        timezone: "UTC",
        "onboarding.completedSteps": ["timezone", "assistant"],
        "ui.threadRows": "plain",
        "ui.threadCard.hiddenKinds": ["github/issue", "linear/project"],
        "ui.threadCard.hideLinked": true,
        "ui.threadCard.subagents": true,
        "ui.diff.layout": "split",
      },
    });
    expect(outcome.replaced.user["timezone"]).toBe("Europe/Amsterdam");
    expect(outcome.userRows.map((r) => r.key)).toContain("timezone");
    expect(outcome.audit).toHaveLength(3);
    expect(outcome.audit[0]?.actor).toBe("user");
    expect(outcome.audit[0]?.payload).toEqual({
      keys: [
        { scope: "controller", key: "backup.keep" },
        { scope: "controller", key: "backup.time" },
      ],
    });
    expect(JSON.stringify(outcome.audit[0]?.payload)).not.toContain("03:30");

    // Anonymous callers are rejected on read and update, and write nothing.
    const anonRead = await runAnonymous(
      Effect.flatMap(SettingsOperations, (settings) => settings.read()),
    );
    expect(anonRead).toMatchObject({
      error: { code: "forbidden", details: { grant: "settings.read" } },
    });
    const anonWrite = await runAnonymous(
      Effect.flatMap(SettingsOperations, (settings) =>
        settings.update({ user: { timezone: "UTC" } }),
      ),
    );
    expect(anonWrite).toMatchObject({ error: { code: "forbidden" } });
  });

  it("rejects empty patches, invalid IANA timezone, invalid UI settings, and invalid session timeouts without writing", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const settings = yield* SettingsOperations;
        const emptyPatch = yield* Effect.flip(settings.update({}));
        const emptyScopes = yield* Effect.flip(settings.update({ controller: {}, user: {} }));
        const badTimezone = yield* Effect.flip(
          settings.update({ user: { timezone: "Mars/Olympus_Mons", "ui.threadRows": "plain" } }),
        );

        const badUi: Array<{ readonly key: string; readonly error: unknown }> = [];
        for (const [key, value] of [
          ["ui.threadRows", "rich"],
          ["ui.diff.layout", "sideways"],
          ["ui.threadCard.hiddenKinds", ["issue"]],
          ["ui.threadCard.hideLinked", "yes"],
          ["ui.threadCard.subagents", 1],
        ] as const) {
          badUi.push({
            key,
            error: yield* Effect.flip(settings.update({ user: { [key]: value } })),
          });
        }

        const badTimeouts: Array<{
          readonly key: string;
          readonly value: number;
          readonly error: unknown;
        }> = [];
        for (const key of [
          "session.inactivityTimeoutMinutes",
          "session.absoluteTimeoutMinutes",
        ] as const) {
          for (const value of [0, -1, 1.5]) {
            badTimeouts.push({
              key,
              value,
              error: yield* Effect.flip(settings.update({ controller: { [key]: value } })),
            });
          }
        }

        return {
          emptyPatch,
          emptyScopes,
          badTimezone,
          badUi,
          badTimeouts,
          state: yield* settings.read(),
          audit: yield* readEventsOfKind("settings.updated"),
        };
      }),
    );

    expect(outcome.emptyPatch).toMatchObject({ error: { code: "validation" } });
    expect(outcome.emptyScopes).toMatchObject({ error: { code: "validation" } });
    expect(outcome.badTimezone).toMatchObject({
      error: {
        code: "validation",
        details: {
          issues: [
            {
              path: ["user", "timezone"],
              message:
                '"Mars/Olympus_Mons" is not a timezone. Write an IANA timezone, such as Europe/Amsterdam.',
            },
          ],
        },
      },
    });
    for (const { key, error } of outcome.badUi) {
      expect(error, key).toMatchObject({ _tag: "SettingError", scope: "user", key });
    }
    for (const { key, value, error } of outcome.badTimeouts) {
      expect(error, `${key} = ${String(value)}`).toMatchObject({
        _tag: "SettingError",
        scope: "controller",
        key,
      });
    }
    expect(outcome.state).toEqual({ controller: {}, user: {} });
    expect(outcome.audit).toEqual([]);
  });
});

/*
 * The tests below cover the keys that thread workspaces and the expiry sweep
 * read. They call the HTTP API rather than the service, because the contract
 * defines the set of keys and the values each key accepts, and an invalid
 * value must reach the caller as a `validation` error.
 */
const PAT = "ghp_a-token";

/** A GitHub connection type that checks the token locally instead of calling api.github.com. */
const githubPlugin: Plugin = {
  manifest: {
    id: "github",
    displayName: "GitHub",
    hostApi: HOST_API,
    capabilities: ["connections"],
    configSchema: Schema.Struct({}),
  },
  register: (host) =>
    registerConnectionType(host, {
      type: "github",
      displayName: "GitHub",
      setup: [{ kind: "credentials", fields: [{ name: "pat", label: "Personal access token" }] }],
      validate: (credentials: Record<string, string>) =>
        credentials["pat"] === PAT
          ? Effect.succeed({ displayName: "octocat", accountId: "583231" })
          : Effect.fail(new ConnectionValidationFailed({ message: "GitHub rejected the token." })),
    }),
  activate: () => Effect.succeed(Effect.void),
};

const mailerPlugin: Plugin = {
  manifest: {
    id: "mailer",
    displayName: "Mailer",
    hostApi: HOST_API,
    capabilities: ["connections"],
    configSchema: Schema.Struct({}),
  },
  register: (host) =>
    registerConnectionType(host, {
      type: "mailbox",
      displayName: "Mailbox",
      setup: [{ kind: "credentials", fields: [{ name: "token", label: "Token" }] }],
      validate: () => Effect.succeed({ displayName: "work@example.com", accountId: "mailbox-1" }),
    }),
  activate: () => Effect.succeed(Effect.void),
};

interface SettingsState {
  readonly controller: Record<string, unknown>;
  readonly user: Record<string, unknown>;
}

const withSettings = (
  body: (base: string, token: string, harness: ServerHarness) => Promise<void>,
): Promise<void> =>
  withServer(
    async (harness) => {
      const token = await completeSetup(harness.base);
      await body(harness.base, token, harness);
    },
    // `other/other` is a harness this build carries that no provider lists.
    {
      plugins: [
        githubPlugin,
        mailerPlugin,
        createPluginFixture({ id: "other", definitions: [buildHarnessDefinition("other")] }).plugin,
      ],
    },
  );

const patchSettings = (base: string, token: string, body: unknown): Promise<Response> =>
  send("PATCH", base, "/api/v1/settings", { body, token });

const readSettings = async (base: string, token: string): Promise<SettingsState> => {
  const response = await get(base, "/api/v1/settings", token);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as SettingsState;
};

const readErrorCode = async (response: Response): Promise<string> =>
  ((await response.json()) as { error: { code: string } }).error.code;

const connect = async (
  base: string,
  token: string,
  type: string,
  credentials: Record<string, string>,
): Promise<string> => {
  const response = await post(
    base,
    "/api/v1/connections",
    { type, label: "work", labels: ["Code"], credentials },
    token,
  );
  expect(response.status, await response.clone().text()).toBe(201);
  return ((await response.json()) as { id: string }).id;
};

/** Reads the oldest Provider Account over the API. */
const readFirstAccount = async (
  base: string,
  token: string,
): Promise<{ readonly id: string; readonly defaultHarnessId: string }> => {
  const response = await get(base, "/api/v1/provider-accounts", token);
  const accounts = (await response.json()) as ReadonlyArray<{
    readonly id: string;
    readonly defaultHarnessId: string;
  }>;
  return accounts[0]!;
};

describe("settings over HTTP", () => {
  it("validates thread.workspace, github.defaultConnectionId, idleUnloadMinutes, and workspace expiry windows", async () => {
    await withSettings(async (base, token, harness) => {
      // thread.workspace: absent by default, rejects invalid values, reads stale DB value `"none"` as unset, accepts primary/ephemeral.
      expect((await readSettings(base, token)).user["thread.workspace"]).toBeUndefined();
      for (const value of ["worktree", "none"]) {
        const res = await patchSettings(base, token, { user: { "thread.workspace": value } });
        expect(await readErrorCode(res), value).toBe("validation");
      }
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            harness.sql,
            harness.sql`INSERT INTO user_settings (user_id, key, value, updated_at)
                        SELECT id, 'thread.workspace', '"none"', '2026-09-16T00:00:00.000Z'
                        FROM users LIMIT 1`,
          ),
        ),
      );
      expect((await readSettings(base, token)).user["thread.workspace"]).toBeUndefined();
      for (const value of ["primary", "ephemeral"]) {
        const res = await patchSettings(base, token, { user: { "thread.workspace": value } });
        expect(res.status, `${value}: ${await res.clone().text()}`).toBe(200);
        expect((await readSettings(base, token)).user["thread.workspace"]).toBe(value);
      }

      // github.defaultConnectionId: rejects non-GitHub & old key, sets & clears GitHub connection.
      const github = await connect(base, token, "github/github", { pat: PAT });
      const mailbox = await connect(base, token, "mailer/mailbox", { token: "t" });
      expect(
        await readErrorCode(
          await patchSettings(base, token, { user: { "github.defaultConnectionId": mailbox } }),
        ),
      ).toBe("validation");
      const oldKey = await patchSettings(base, token, {
        user: { "thread.githubConnectionId": github },
      });
      expect(oldKey.status).toBe(400);
      expect(await readErrorCode(oldKey)).toBe("validation");
      expect((await readSettings(base, token)).user).not.toHaveProperty(
        "thread.githubConnectionId",
      );

      expect(
        (await patchSettings(base, token, { user: { "github.defaultConnectionId": github } }))
          .status,
      ).toBe(200);
      expect((await readSettings(base, token)).user["github.defaultConnectionId"]).toBe(github);
      expect(
        (await patchSettings(base, token, { user: { "github.defaultConnectionId": null } })).status,
      ).toBe(200);
      expect((await readSettings(base, token)).user["github.defaultConnectionId"]).toBeNull();

      // session.idleUnloadMinutes & workspace expiry windows.
      expect(
        (await patchSettings(base, token, { controller: { "session.idleUnloadMinutes": 20 } }))
          .status,
      ).toBe(200);
      for (const value of [0, 1.5]) {
        expect(
          await readErrorCode(
            await patchSettings(base, token, {
              controller: { "session.idleUnloadMinutes": value },
            }),
          ),
          String(value),
        ).toBe("validation");
      }
      expect((await readSettings(base, token)).controller["session.idleUnloadMinutes"]).toBe(20);

      for (const key of ["workspace.orphanTtlHours", "workspace.idleTtlDays"]) {
        for (const value of [0, -1, 1.5]) {
          expect(
            await readErrorCode(await patchSettings(base, token, { controller: { [key]: value } })),
            `${key} = ${String(value)}`,
          ).toBe("validation");
        }
      }
      expect(
        (
          await patchSettings(base, token, {
            controller: { "workspace.orphanTtlHours": 6, "workspace.idleTtlDays": 90 },
          })
        ).status,
      ).toBe(200);
      expect((await readSettings(base, token)).controller).toMatchObject({
        "workspace.orphanTtlHours": 6,
        "workspace.idleTtlDays": 90,
      });
    });
  });

  it("validates textGeneration.model and thread.providerAccountId / thread.harnessId", async () => {
    await withSettings(async (base, token) => {
      const account = await readFirstAccount(base, token);

      // Valid textGeneration.model forms.
      for (const model of [
        "off",
        "automatic",
        { providerAccountId: account.id, model: "fast" },
        { providerAccountId: account.id, harnessId: account.defaultHarnessId, model: "fast" },
      ]) {
        const res = await patchSettings(base, token, {
          controller: { "textGeneration.model": model },
        });
        expect(res.status, await res.clone().text()).toBe(200);
        expect((await readSettings(base, token)).controller["textGeneration.model"]).toEqual(model);
      }

      // Invalid textGeneration.model forms keep the stored value ("off").
      await patchSettings(base, token, { controller: { "textGeneration.model": "off" } });
      for (const [label, model] of [
        [
          "missing account",
          { providerAccountId: "0199e0e7-0000-7000-8000-0000000000aa", model: "fast" },
        ],
        [
          "unknown harness",
          { providerAccountId: account.id, harnessId: "nowhere/nowhere", model: "fast" },
        ],
        [
          "unusable harness",
          { providerAccountId: account.id, harnessId: "other/other", model: "fast" },
        ],
        ["missing account field", { model: "fast" }],
        ["unknown word", "sometimes"],
      ] as const) {
        const res = await patchSettings(base, token, {
          controller: { "textGeneration.model": model },
        });
        expect(await readErrorCode(res), label).toBe("validation");
      }
      expect((await readSettings(base, token)).controller["textGeneration.model"]).toBe("off");

      // Valid & invalid Thread default account + harness.
      for (const user of [
        { "thread.providerAccountId": account.id },
        { "thread.providerAccountId": account.id, "thread.harnessId": account.defaultHarnessId },
        { "thread.providerAccountId": account.id, "thread.harnessId": null },
      ]) {
        const res = await patchSettings(base, token, { user });
        expect(res.status, await res.clone().text()).toBe(200);
        expect((await readSettings(base, token)).user).toMatchObject(user);
      }

      expect(
        await readErrorCode(
          await patchSettings(base, token, {
            user: { "thread.providerAccountId": "0199e0e7-0000-7000-8000-0000000000aa" },
          }),
        ),
      ).toBe("validation");
      expect((await readSettings(base, token)).user["thread.providerAccountId"]).toBe(account.id);

      for (const user of [
        { "thread.providerAccountId": account.id, "thread.harnessId": "other/other" },
        { "thread.harnessId": "other/other" },
      ]) {
        expect(await readErrorCode(await patchSettings(base, token, { user }))).toBe("validation");
      }
      expect((await readSettings(base, token)).user["thread.harnessId"]).toBeNull();
    });
  });

  it("refuses a non-generating harness for textGeneration.model, and accepts a capable harness or Thread default", async () => {
    const nonGeneratingPlugin = createPluginFixture({
      id: "tg",
      capabilities: ["harnesses", "providers"],
      definitions: ["nongenerating", "capable"].map((name) =>
        buildHarnessDefinition(
          name,
          [
            {
              providerId: "tg/provider",
              kinds: [{ kind: "api-key", modelArgument: "{model}" }],
              models: "all",
            },
          ],
          name === "nongenerating" ? { textGeneration: "unsupported" } : {},
        ),
      ),
      providers: [buildProviderDefinition("provider", ["tg/nongenerating", "tg/capable"])],
    }).plugin;

    const readIssues = async (
      response: Response,
    ): Promise<ReadonlyArray<{ path: ReadonlyArray<string>; message: string }>> =>
      ((await response.json()) as { error: { details: { issues: never } } }).error.details.issues;

    const REFUSAL =
      "Harness nongenerating makes no text generations; pick another model in Settings › System";

    await withServer(
      async (harness) => {
        const token = await completeSetup(harness.base);
        const account = await readFirstAccount(harness.base, token);
        expect(account.defaultHarnessId).toBe("tg/nongenerating");

        const byDefault = await patchSettings(harness.base, token, {
          controller: { "textGeneration.model": { providerAccountId: account.id, model: "fast" } },
        });
        expect(await readIssues(byDefault)).toEqual([
          {
            path: ["controller", "textGeneration.model", "providerAccountId"],
            message: expect.stringContaining(REFUSAL) as unknown,
          },
        ]);
        expect((await readSettings(harness.base, token)).controller).not.toHaveProperty(
          "textGeneration.model",
        );

        const byHarness = await patchSettings(harness.base, token, {
          controller: {
            "textGeneration.model": {
              providerAccountId: account.id,
              harnessId: "tg/nongenerating",
              model: "fast",
            },
          },
        });
        expect(await readIssues(byHarness)).toEqual([
          {
            path: ["controller", "textGeneration.model", "harnessId"],
            message: expect.stringContaining(REFUSAL) as unknown,
          },
        ]);

        const capable = await patchSettings(harness.base, token, {
          controller: {
            "textGeneration.model": {
              providerAccountId: account.id,
              harnessId: "tg/capable",
              model: "fast",
            },
          },
        });
        expect(capable.status, await capable.clone().text()).toBe(200);

        const thread = await patchSettings(harness.base, token, {
          user: { "thread.providerAccountId": account.id },
        });
        expect(thread.status, await thread.clone().text()).toBe(200);
      },
      { plugins: [nonGeneratingPlugin] },
    );
  });
});

describe("the text generation model changes", () => {
  it("emit once a write of the setting commits, and not for other keys or a refused write", async () => {
    const emissions = await run(
      Effect.gen(function* () {
        const settings = yield* SettingsOperations;
        let count = 0;
        yield* Effect.forkChild(
          Stream.runForEach(settings.textGenerationModelChanges, () =>
            Effect.sync(() => {
              count += 1;
            }),
          ),
        );
        // Lets the forked fiber subscribe before the first write.
        yield* Effect.sleep("10 millis");
        const counts: Array<number> = [];
        const write = (patch: Parameters<typeof settings.update>[0]) =>
          Effect.andThen(Effect.ignore(settings.update(patch)), Effect.sleep("10 millis")).pipe(
            Effect.andThen(Effect.sync(() => counts.push(count))),
          );
        yield* write({ controller: { "textGeneration.model": "off" } });
        yield* write({ controller: { "retention.events": 30 } });
        // An account that does not exist is refused, and the write rolls back.
        yield* write({
          controller: {
            "textGeneration.model": {
              providerAccountId: "0199e0e7-0002-7000-8000-000000000000",
              model: "small",
            },
          },
        });
        yield* write({ controller: { "textGeneration.model": "automatic" } });
        return counts;
      }),
    );
    expect(emissions).toEqual([1, 1, 1, 2]);
  });
});
