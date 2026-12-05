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

describe("settings.read", () => {
  it("returns the keys that are set, and leaves out the rest", async () => {
    const state = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* Settings;
        yield* withTransaction(
          sql,
          Effect.gen(function* () {
            yield* store.set("retention.events", 30);
            yield* store.setForUser(USER_ID, "timezone", "Europe/Amsterdam");
          }),
        );
        return yield* Effect.flatMap(SettingsOperations, (settings) => settings.read());
      }),
    );
    expect(state).toEqual({
      controller: { "retention.events": 30 },
      user: { timezone: "Europe/Amsterdam" },
    });
  });

  it("returns two empty scopes when no setting has been written", async () => {
    const state = await run(Effect.flatMap(SettingsOperations, (settings) => settings.read()));
    expect(state).toEqual({ controller: {}, user: {} });
  });

  it("rejects a caller with no credential", async () => {
    const error = await runAnonymous(
      Effect.flatMap(SettingsOperations, (settings) => settings.read()),
    );
    expect(error).toMatchObject({
      error: { code: "forbidden", details: { grant: "settings.read" } },
    });
  });
});

describe("settings.update", () => {
  it("writes the keys in the patch, keeps the other keys, and returns all settings", async () => {
    const state = await run(
      Effect.gen(function* () {
        const settings = yield* SettingsOperations;
        yield* settings.update({ controller: { "backup.keep": 14 } });
        return yield* settings.update({
          user: { timezone: "UTC", "onboarding.completedSteps": ["timezone", "assistant"] },
        });
      }),
    );
    expect(state).toEqual({
      controller: { "backup.keep": 14 },
      user: { timezone: "UTC", "onboarding.completedSteps": ["timezone", "assistant"] },
    });
  });

  it("replaces a key that is already set", async () => {
    const state = await run(
      Effect.gen(function* () {
        const settings = yield* SettingsOperations;
        yield* settings.update({ user: { timezone: "UTC" } });
        return yield* settings.update({ user: { timezone: "Europe/Amsterdam" } });
      }),
    );
    expect(state.user).toEqual({ timezone: "Europe/Amsterdam" });
  });

  it("records the written keys in the audit entry, but not their values", async () => {
    const entries = await run(
      Effect.gen(function* () {
        const settings = yield* SettingsOperations;
        yield* settings.update({
          controller: { "backup.time": "03:30" },
          user: { timezone: "UTC" },
        });
        return yield* readEventsOfKind("settings.updated");
      }),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.actor).toBe("user");
    expect(entries[0]?.payload).toEqual({
      keys: [
        { scope: "controller", key: "backup.time" },
        { scope: "user", key: "timezone" },
      ],
    });
    expect(JSON.stringify(entries[0]?.payload)).not.toContain("03:30");
  });

  it("rejects a patch with no key, and writes no audit entry", async () => {
    const error = await run(
      Effect.gen(function* () {
        const settings = yield* SettingsOperations;
        const failure = yield* Effect.flip(settings.update({}));
        expect(yield* readEventsOfKind("settings.updated")).toEqual([]);
        return failure;
      }),
    );
    expect(error).toMatchObject({ error: { code: "validation" } });
  });

  it("rejects a patch whose scopes are empty objects", async () => {
    const error = await run(
      Effect.flatMap(SettingsOperations, (settings) =>
        Effect.flip(settings.update({ controller: {}, user: {} })),
      ),
    );
    expect(error).toMatchObject({ error: { code: "validation" } });
  });

  it("rejects a timezone that is not an IANA zone name, and writes nothing", async () => {
    // The Scheduler reads cron schedules in this zone, so a name the runtime
    // does not know would make every such schedule fail to parse.
    const outcome = await run(
      Effect.gen(function* () {
        const settings = yield* SettingsOperations;
        const failure = yield* Effect.flip(
          settings.update({ user: { timezone: "Mars/Olympus_Mons", "ui.threadRows": "plain" } }),
        );
        return { failure, state: yield* settings.read() };
      }),
    );
    expect(outcome.failure).toMatchObject({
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
    expect(outcome.state.user).toEqual({});
  });

  it("writes the user scope under the caller's own id", async () => {
    const rows = await run(
      Effect.gen(function* () {
        const settings = yield* SettingsOperations;
        const sql = yield* SqlClient.SqlClient;
        yield* settings.update({ user: { timezone: "UTC" } });
        return yield* sql<{
          readonly key: string;
        }>`SELECT key FROM user_settings WHERE user_id = ${uuidFromString(USER_ID)}`;
      }),
    );
    expect(rows).toEqual([{ key: "timezone" }]);
  });

  it("writes a thread row density and reads it back", async () => {
    const state = await run(
      Effect.gen(function* () {
        const settings = yield* SettingsOperations;
        yield* settings.update({ user: { "ui.threadRows": "plain" } });
        return yield* settings.read();
      }),
    );
    expect(state.user).toEqual({ "ui.threadRows": "plain" });
  });

  it("rejects a thread row density that is not one of the two the shell offers", async () => {
    const error = await run(
      Effect.flatMap(SettingsOperations, (settings) =>
        Effect.flip(settings.update({ user: { "ui.threadRows": "rich" } as never })),
      ),
    );
    expect(error).toMatchObject({ _tag: "SettingError", scope: "user", key: "ui.threadRows" });
  });

  it("writes the thread card and diff layout settings and reads them back", async () => {
    const written = {
      "ui.threadCard.hiddenKinds": ["github/issue", "linear/project"],
      "ui.threadCard.hideLinked": true,
      "ui.threadCard.subagents": true,
      "ui.diff.layout": "split",
    } as const;
    const state = await run(
      Effect.gen(function* () {
        const settings = yield* SettingsOperations;
        yield* settings.update({ user: written });
        return yield* settings.read();
      }),
    );
    expect(state.user).toEqual(written);
  });

  it.each([
    ["ui.diff.layout", "sideways"],
    ["ui.threadCard.hiddenKinds", ["issue"]],
    ["ui.threadCard.hideLinked", "yes"],
    ["ui.threadCard.subagents", 1],
  ])("rejects %s set to %j, and writes nothing", async (key, value) => {
    const outcome = await run(
      Effect.gen(function* () {
        const settings = yield* SettingsOperations;
        const error = yield* Effect.flip(settings.update({ user: { [key]: value } }));
        return { error, state: yield* settings.read() };
      }),
    );
    expect(outcome.error).toMatchObject({ _tag: "SettingError", scope: "user", key });
    expect(outcome.state.user).toEqual({});
  });

  it("writes both session timeouts in whole minutes and reads them back", async () => {
    const state = await run(
      Effect.gen(function* () {
        const settings = yield* SettingsOperations;
        yield* settings.update({
          controller: {
            "session.inactivityTimeoutMinutes": 5,
            "session.absoluteTimeoutMinutes": 60,
          },
        });
        return yield* settings.read();
      }),
    );
    expect(state.controller).toEqual({
      "session.inactivityTimeoutMinutes": 5,
      "session.absoluteTimeoutMinutes": 60,
    });
  });

  it("rejects a session timeout that is zero, negative or not a whole number of minutes", async () => {
    // A timeout of zero would give a session no time at all, and a fraction of
    // a minute does not convert cleanly to the milliseconds the API uses.
    for (const key of [
      "session.inactivityTimeoutMinutes",
      "session.absoluteTimeoutMinutes",
    ] as const) {
      for (const value of [0, -1, 1.5]) {
        const error = await run(
          Effect.flatMap(SettingsOperations, (settings) =>
            Effect.flip(settings.update({ controller: { [key]: value } })),
          ),
        );
        expect(error, `${key} = ${String(value)}`).toMatchObject({
          _tag: "SettingError",
          scope: "controller",
          key,
        });
      }
    }
  });

  it("writes nothing when the caller is not allowed to write", async () => {
    const error = await runAnonymous(
      Effect.flatMap(SettingsOperations, (settings) =>
        settings.update({ user: { timezone: "UTC" } }),
      ),
    );
    expect(error).toMatchObject({ error: { code: "forbidden" } });

    const state = await run(Effect.flatMap(SettingsOperations, (settings) => settings.read()));
    expect(state.user).toEqual({});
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

describe("the thread workspace default", () => {
  // There are two values, not three. `none` was removed because it always
  // meant the same as unset: a project with repositories never offers it, and
  // a project without them has no other choice.
  it("accepts both workspace values and reads each one back", async () => {
    await withSettings(async (base, token) => {
      for (const value of ["primary", "ephemeral"]) {
        const response = await patchSettings(base, token, { user: { "thread.workspace": value } });
        expect(response.status, `${value}: ${await response.clone().text()}`).toBe(200);
        expect((await readSettings(base, token)).user["thread.workspace"]).toBe(value);
      }
    });
  });

  it("is absent until it is written, so the default lives in the code that reads it", async () => {
    await withSettings(async (base, token) => {
      expect((await readSettings(base, token)).user["thread.workspace"]).toBeUndefined();
    });
  });

  /**
   * Narrowing a key's type must not break the settings screen for a user who
   * has the old value stored. A row this version cannot read is left out,
   * which here means the same as unset.
   */
  it("reads a stored value that is no longer valid as unset", async () => {
    await withSettings(async (base, token, harness) => {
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
    });
  });

  it("rejects any other value, including `none`", async () => {
    await withSettings(async (base, token) => {
      for (const value of ["worktree", "none"]) {
        const response = await patchSettings(base, token, { user: { "thread.workspace": value } });
        expect(await readErrorCode(response), value).toBe("validation");
        expect((await readSettings(base, token)).user["thread.workspace"]).toBeUndefined();
      }
    });
  });
});

describe("the GitHub default for sessions without a workspace", () => {
  it("sets a GitHub connection and clears it again", async () => {
    await withSettings(async (base, token) => {
      const github = await connect(base, token, "github/github", { pat: PAT });

      const set = await patchSettings(base, token, {
        user: { "github.defaultConnectionId": github },
      });
      expect(set.status, await set.clone().text()).toBe(200);
      expect((await readSettings(base, token)).user["github.defaultConnectionId"]).toBe(github);

      const cleared = await patchSettings(base, token, {
        user: { "github.defaultConnectionId": null },
      });
      expect(cleared.status, await cleared.clone().text()).toBe(200);
      expect((await readSettings(base, token)).user["github.defaultConnectionId"]).toBeNull();
    });
  });

  it("rejects a connection that is not a GitHub connection", async () => {
    await withSettings(async (base, token) => {
      const mailbox = await connect(base, token, "mailer/mailbox", { token: "t" });
      const response = await patchSettings(base, token, {
        user: { "github.defaultConnectionId": mailbox },
      });
      expect(await readErrorCode(response)).toBe("validation");
      expect((await readSettings(base, token)).user["github.defaultConnectionId"]).toBeUndefined();
    });
  });

  it("refuses the old thread key as an unknown key", async () => {
    await withSettings(async (base, token) => {
      const github = await connect(base, token, "github/github", { pat: PAT });
      const response = await patchSettings(base, token, {
        user: { "thread.githubConnectionId": github },
      });
      expect(response.status, await response.clone().text()).toBe(400);
      expect(await readErrorCode(response)).toBe("validation");
      expect((await readSettings(base, token)).user).not.toHaveProperty(
        "thread.githubConnectionId",
      );
    });
  });
});

describe("the idle unload timeout", () => {
  it("accepts a positive whole number of minutes and reads it back", async () => {
    await withSettings(async (base, token) => {
      const response = await patchSettings(base, token, {
        controller: { "session.idleUnloadMinutes": 20 },
      });
      expect(response.status, await response.clone().text()).toBe(200);
      expect((await readSettings(base, token)).controller["session.idleUnloadMinutes"]).toBe(20);
    });
  });

  it("rejects zero and a fractional number of minutes, and keeps the stored value", async () => {
    await withSettings(async (base, token) => {
      const stored = await patchSettings(base, token, {
        controller: { "session.idleUnloadMinutes": 20 },
      });
      expect(stored.status, await stored.clone().text()).toBe(200);

      for (const value of [0, 1.5]) {
        const response = await patchSettings(base, token, {
          controller: { "session.idleUnloadMinutes": value },
        });
        expect(await readErrorCode(response), String(value)).toBe("validation");
      }
      expect((await readSettings(base, token)).controller["session.idleUnloadMinutes"]).toBe(20);
    });
  });
});

describe("the workspace expiry windows", () => {
  it("accepts positive whole numbers of hours and days", async () => {
    await withSettings(async (base, token) => {
      const response = await patchSettings(base, token, {
        controller: { "workspace.orphanTtlHours": 6, "workspace.idleTtlDays": 90 },
      });
      expect(response.status, await response.clone().text()).toBe(200);
      expect((await readSettings(base, token)).controller).toMatchObject({
        "workspace.orphanTtlHours": 6,
        "workspace.idleTtlDays": 90,
      });
    });
  });

  it("rejects zero, a negative window and a fractional window", async () => {
    await withSettings(async (base, token) => {
      for (const key of ["workspace.orphanTtlHours", "workspace.idleTtlDays"]) {
        for (const value of [0, -1, 1.5]) {
          const response = await patchSettings(base, token, { controller: { [key]: value } });
          expect(await readErrorCode(response), `${key} = ${String(value)}`).toBe("validation");
        }
      }
      expect(await readSettings(base, token)).toMatchObject({ controller: {} });
    });
  });
});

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

describe("the text generation model", () => {
  it("accepts off, automatic and an existing provider account with a model, in a harness or not", async () => {
    await withSettings(async (base, token) => {
      const account = await readFirstAccount(base, token);
      for (const model of [
        "off",
        "automatic",
        { providerAccountId: account.id, model: "fast" },
        { providerAccountId: account.id, harnessId: account.defaultHarnessId, model: "fast" },
      ]) {
        const response = await patchSettings(base, token, {
          controller: { "textGeneration.model": model },
        });
        expect(response.status, await response.clone().text()).toBe(200);
        expect((await readSettings(base, token)).controller["textGeneration.model"]).toEqual(model);
      }
    });
  });

  it("rejects an account that does not exist, and keeps the stored value", async () => {
    await withSettings(async (base, token) => {
      await patchSettings(base, token, { controller: { "textGeneration.model": "off" } });

      const response = await patchSettings(base, token, {
        controller: {
          "textGeneration.model": {
            providerAccountId: "0199e0e7-0000-7000-8000-0000000000aa",
            model: "fast",
          },
        },
      });

      expect(await readErrorCode(response)).toBe("validation");
      expect((await readSettings(base, token)).controller["textGeneration.model"]).toBe("off");
    });
  });

  it("rejects a harness this build does not carry, and keeps the stored value", async () => {
    await withSettings(async (base, token) => {
      const account = await readFirstAccount(base, token);
      await patchSettings(base, token, { controller: { "textGeneration.model": "off" } });

      const response = await patchSettings(base, token, {
        controller: {
          "textGeneration.model": {
            providerAccountId: account.id,
            harnessId: "nowhere/nowhere",
            model: "fast",
          },
        },
      });

      expect(await readErrorCode(response)).toBe("validation");
      expect((await readSettings(base, token)).controller["textGeneration.model"]).toBe("off");
    });
  });

  it("rejects a harness this build carries but the account cannot run, and keeps the stored value", async () => {
    await withSettings(async (base, token) => {
      const account = await readFirstAccount(base, token);
      await patchSettings(base, token, { controller: { "textGeneration.model": "off" } });

      const response = await patchSettings(base, token, {
        controller: {
          "textGeneration.model": {
            providerAccountId: account.id,
            harnessId: "other/other",
            model: "fast",
          },
        },
      });

      expect(await readErrorCode(response)).toBe("validation");
      expect((await readSettings(base, token)).controller["textGeneration.model"]).toBe("off");
    });
  });

  it("rejects a model with no account, and an unknown word", async () => {
    await withSettings(async (base, token) => {
      for (const model of [{ model: "fast" }, "sometimes"]) {
        const response = await patchSettings(base, token, {
          controller: { "textGeneration.model": model },
        });
        expect(await readErrorCode(response), JSON.stringify(model)).toBe("validation");
      }
    });
  });
});

describe("the text generation model in a harness that makes no text generations", () => {
  /**
   * One provider whose default harness `tg/nongenerating` declares no text
   * generations, and that also runs in `tg/capable`, which does.
   */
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

  const withAccountInNonGeneratingHarness = (
    body: (
      base: string,
      token: string,
      account: { readonly id: string; readonly defaultHarnessId: string },
    ) => Promise<void>,
  ): Promise<void> =>
    withServer(
      async (harness) => {
        const token = await completeSetup(harness.base);
        await body(harness.base, token, await readFirstAccount(harness.base, token));
      },
      { plugins: [nonGeneratingPlugin] },
    );

  const readIssues = async (
    response: Response,
  ): Promise<ReadonlyArray<{ path: ReadonlyArray<string>; message: string }>> =>
    ((await response.json()) as { error: { details: { issues: never } } }).error.details.issues;

  const REFUSAL =
    "Harness nongenerating makes no text generations; pick another model in Settings › System";

  it("rejects a model of an account whose default harness makes none, naming the account", async () => {
    await withAccountInNonGeneratingHarness(async (base, token, account) => {
      expect(account.defaultHarnessId).toBe("tg/nongenerating");

      const response = await patchSettings(base, token, {
        controller: { "textGeneration.model": { providerAccountId: account.id, model: "fast" } },
      });

      expect(await readIssues(response)).toEqual([
        {
          path: ["controller", "textGeneration.model", "providerAccountId"],
          message: expect.stringContaining(REFUSAL) as unknown,
        },
      ]);
      expect((await readSettings(base, token)).controller).not.toHaveProperty(
        "textGeneration.model",
      );
    });
  });

  it("rejects a model that names a harness that makes none, naming the harness", async () => {
    await withAccountInNonGeneratingHarness(async (base, token, account) => {
      const response = await patchSettings(base, token, {
        controller: {
          "textGeneration.model": {
            providerAccountId: account.id,
            harnessId: "tg/nongenerating",
            model: "fast",
          },
        },
      });

      expect(await readIssues(response)).toEqual([
        {
          path: ["controller", "textGeneration.model", "harnessId"],
          message: expect.stringContaining(REFUSAL) as unknown,
        },
      ]);
    });
  });

  it("accepts the same account in a harness that does, and as the Thread default", async () => {
    await withAccountInNonGeneratingHarness(async (base, token, account) => {
      const model = { providerAccountId: account.id, harnessId: "tg/capable", model: "fast" };
      const chosen = await patchSettings(base, token, {
        controller: { "textGeneration.model": model },
      });
      expect(chosen.status, await chosen.clone().text()).toBe(200);

      const thread = await patchSettings(base, token, {
        user: { "thread.providerAccountId": account.id },
      });
      expect(thread.status, await thread.clone().text()).toBe(200);
    });
  });
});

describe("the Thread default account", () => {
  it("accepts an existing provider account, with the harness it can run or none", async () => {
    await withSettings(async (base, token) => {
      const account = await readFirstAccount(base, token);
      for (const user of [
        { "thread.providerAccountId": account.id },
        { "thread.providerAccountId": account.id, "thread.harnessId": account.defaultHarnessId },
        { "thread.providerAccountId": account.id, "thread.harnessId": null },
      ]) {
        const response = await patchSettings(base, token, { user });
        expect(response.status, await response.clone().text()).toBe(200);
        expect((await readSettings(base, token)).user).toMatchObject(user);
      }
    });
  });

  it("rejects an account that does not exist, naming the key, and keeps the stored value", async () => {
    await withSettings(async (base, token) => {
      const account = await readFirstAccount(base, token);
      await patchSettings(base, token, { user: { "thread.providerAccountId": account.id } });

      const response = await patchSettings(base, token, {
        user: { "thread.providerAccountId": "0199e0e7-0000-7000-8000-0000000000aa" },
      });

      expect(await readErrorCode(response)).toBe("validation");
      expect((await readSettings(base, token)).user["thread.providerAccountId"]).toBe(account.id);
    });
  });

  it("rejects a harness the account cannot run, with or without the account in the patch", async () => {
    await withSettings(async (base, token) => {
      const account = await readFirstAccount(base, token);
      await patchSettings(base, token, { user: { "thread.providerAccountId": account.id } });

      for (const user of [
        { "thread.providerAccountId": account.id, "thread.harnessId": "other/other" },
        // The account comes from the stored value, so the pair checked is the one stored afterwards.
        { "thread.harnessId": "other/other" },
      ]) {
        const response = await patchSettings(base, token, { user });
        expect(await readErrorCode(response), JSON.stringify(user)).toBe("validation");
      }
      expect((await readSettings(base, token)).user["thread.harnessId"]).toBeUndefined();
    });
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
