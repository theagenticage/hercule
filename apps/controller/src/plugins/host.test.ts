/**
 * Tests the registration pass of `PluginHost.boot`, through `Plugins.query`
 * and `Plugins.read`:
 *
 * - what the catalog holds after a boot;
 * - what a second boot on the same database changes;
 * - what a plugin that cannot be loaded, or whose `register` fails, leaves
 *   behind.
 *
 * Nothing is mocked.
 */
import { describe, expect, it } from "vitest";
import { Cause, Effect, Option, Schema } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import {
  HOST_API,
  PluginError,
  registerConnectionType,
  registerEventSource,
  registerMcpServer,
  type FeedDeclaration,
  type ParseCatalogBody,
  type ParseUsageBody,
  type Plugin,
  type PluginCapability,
  type ProviderDefinition,
  type ProviderRegistrationOptions,
  type HarnessDefinition,
  type HarnessProviderSupport,
  type WorkflowActionContribution,
} from "@hercule/plugin-host";
import { HarnessHome } from "@hercule/protocol";
import { withTransaction } from "../db";
import { PluginHost, Plugins } from "./index";
import { pluginRepository } from "./repository";
import {
  asUser,
  buildActionPlugin,
  buildDeskMcpServer,
  buildMcpServerPlugin,
  createPluginFixture,
  NOTE_APPEND_ACTION,
  notesPlugin,
  buildPluginStack,
  buildHarnessDefinition,
  buildProviderDefinition,
  IDLE_FEEDS,
  IDLE_INGEST_OPEN,
} from "./testing";

/** Runs an effect on a fresh plugin stack, as the user, like a request through the API. */
const run = <A, E>(body: Effect.Effect<A, E, Plugins | PluginHost | SqlClient.SqlClient>) =>
  Effect.runPromise(body.pipe(Effect.provide(buildPluginStack()), asUser));

const findDetail = <T extends { readonly id: string }>(details: ReadonlyArray<T>, id: string) =>
  details.find((detail) => detail.id === id);

/** What two fixture harnesses run, so a test can tell their catalog rows apart. */
const RUNS_ALPHA: HarnessProviderSupport = {
  providerId: "vendor/vendor",
  kinds: [{ kind: "api-key", modelArgument: "{model}", credentialVariable: "ALPHA_KEY" }],
  models: "all",
};
const RUNS_BETA: HarnessProviderSupport = {
  providerId: "vendor/vendor",
  kinds: [{ kind: "api-key", modelArgument: "beta/{model}", credentialVariable: "BETA_KEY" }],
  models: "own-list",
};

describe("PluginHost.boot on an empty database", () => {
  it("lists every registry plugin enabled, unconfigured, with its one contribution", async () => {
    const alpha = createPluginFixture({
      id: "alpha",
      definitions: [buildHarnessDefinition("alpha", [RUNS_ALPHA])],
    });
    const beta = createPluginFixture({
      id: "beta",
      definitions: [buildHarnessDefinition("beta", [RUNS_BETA])],
    });

    const details = await run(
      Effect.gen(function* () {
        yield* Effect.flatMap(PluginHost, (host) => host.boot([alpha.plugin, beta.plugin]));
        return yield* Effect.flatMap(Plugins, (plugins) => plugins.query());
      }),
    );

    expect(details.map((detail) => detail.id)).toEqual(["alpha", "beta"]);

    for (const [id, runs] of [
      ["alpha", RUNS_ALPHA],
      ["beta", RUNS_BETA],
    ] as const) {
      const detail = findDetail(details, id);
      expect(detail?.enabled).toBe(true);
      expect(detail?.config).toEqual({});
      expect(detail?.contributions).toHaveLength(1);
      const contribution = detail?.contributions[0];
      expect(contribution?.extensionPoint).toBe("harness");
      expect(contribution?.id).toBe(`${id}/${id}`);
      expect(contribution?.definition).toMatchObject({ id: `${id}/${id}`, runs: [runs] });
    }
  });
});

describe("a second PluginHost.boot on the same database", () => {
  it("lists only the plugins still in the registry, each contribution once", async () => {
    const alpha = createPluginFixture({ id: "alpha" });
    const beta = createPluginFixture({ id: "beta" });

    const details = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([alpha.plugin, beta.plugin]);
        yield* host.boot([beta.plugin]);
        const repository = yield* pluginRepository;
        return {
          listed: yield* Effect.flatMap(Plugins, (plugins) => plugins.query()),
          catalog: yield* repository.contributions(),
        };
      }),
    );

    expect(details.listed.map((detail) => detail.id)).toEqual(["beta"]);
    expect(findDetail(details.listed, "beta")?.contributions).toHaveLength(1);
    expect(details.catalog.get("alpha")).toBeUndefined();
  });

  it("keeps a plugin disabled between boots", async () => {
    const alpha = createPluginFixture({ id: "alpha" });
    const beta = createPluginFixture({ id: "beta" });

    const details = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([alpha.plugin, beta.plugin]);
        const sql = yield* SqlClient.SqlClient;
        yield* withTransaction(sql, sql`UPDATE plugins SET enabled = 0 WHERE id = 'alpha'`);
        yield* host.boot([alpha.plugin, beta.plugin]);
        return yield* Effect.flatMap(Plugins, (plugins) => plugins.query());
      }),
    );

    expect(findDetail(details, "alpha")?.enabled).toBe(false);
    expect(findDetail(details, "beta")?.enabled).toBe(true);
  });
});

describe("a plugin the host cannot load", () => {
  it("gets refused for wrong host API version, unimplemented capability, or unrenderable config schema", async () => {
    const future = createPluginFixture({ id: "future", hostApi: HOST_API + 1 });
    const channels = createPluginFixture({ id: "channels-plugin", capabilities: ["channels"] });
    const nested = createPluginFixture({
      id: "nested-plugin",
      configSchema: Schema.Struct({ server: Schema.Struct({ host: Schema.String }) }),
    });

    const { futureStatus, futureDetail, channelsStatus, nestedStatus } = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([future.plugin, channels.plugin, nested.plugin]);
        return {
          futureStatus: yield* host.status("future"),
          futureDetail: yield* Effect.flatMap(Plugins, (plugins) => plugins.read("future")),
          channelsStatus: yield* host.status("channels-plugin"),
          nestedStatus: yield* host.status("nested-plugin"),
        };
      }),
    );

    expect(future.hosts).toEqual([]);
    expect(channels.hosts).toEqual([]);
    expect(nested.hosts).toEqual([]);

    expect(Option.getOrNull(futureStatus)).toEqual({
      _tag: "refused",
      reason: { kind: "hostApi", expected: HOST_API, actual: HOST_API + 1 },
    });
    expect(futureDetail.status).toEqual({
      _tag: "refused",
      reason: { kind: "hostApi", expected: HOST_API, actual: HOST_API + 1 },
    });
    expect(futureDetail.contributions).toEqual([]);

    expect(Option.getOrNull(channelsStatus)).toEqual({
      _tag: "refused",
      reason: { kind: "unimplementedCapability", capability: "channels" },
    });

    const nestedRefused = Option.getOrNull(nestedStatus) as {
      readonly _tag: string;
      readonly reason: { readonly kind: string; readonly message: string };
    } | null;
    expect(nestedRefused?._tag).toBe("refused");
    expect(nestedRefused?.reason.kind).toBe("unsupportedConfigSchema");
    expect(nestedRefused?.reason.message.length).toBeGreaterThan(0);
  });
});

describe("a plugin whose register fails", () => {
  it("marks plugins errored for register failure, functions, duplicate ids, overlong names, and unknown keys while keeping other plugins", async () => {
    const broken = createPluginFixture({
      id: "broken",
      registerFails: "the harness binary is missing",
    });
    const callback = createPluginFixture({
      id: "callback",
      definitions: [
        {
          ...buildHarnessDefinition("callback"),
          displayName: (() => undefined) as unknown as string,
        },
      ],
    });
    const twice = createPluginFixture({
      id: "twice",
      definitions: [buildHarnessDefinition("same"), buildHarnessDefinition("same")],
    });
    const shouty = createPluginFixture({
      id: "shouty",
      definitions: [{ ...buildHarnessDefinition("shouty"), displayName: "S".repeat(129) }],
    });
    const extra = createPluginFixture({
      id: "extra",
      definitions: [
        {
          ...buildHarnessDefinition("extra"),
          onStart: () => undefined,
        } as HarnessDefinition,
      ],
    });
    const other = createPluginFixture({ id: "other" });

    const { details } = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([
          broken.plugin,
          callback.plugin,
          twice.plugin,
          shouty.plugin,
          extra.plugin,
          other.plugin,
        ]);
        return { details: yield* Effect.flatMap(Plugins, (plugins) => plugins.query()) };
      }),
    );

    const brokenDetail = findDetail(details, "broken");
    expect(brokenDetail?.status).toMatchObject({ _tag: "errored" });
    expect((brokenDetail?.status as { message?: string }).message).toContain(
      "the harness binary is missing",
    );
    expect(brokenDetail?.contributions).toEqual([]);
    expect(broken.calls).toEqual([]);

    const callbackDetail = findDetail(details, "callback");
    expect(callbackDetail?.status).toMatchObject({ _tag: "errored" });
    expect((callbackDetail?.status as { message?: string }).message).toContain("displayName");
    expect(callbackDetail?.contributions).toEqual([]);
    expect(callback.calls).toEqual([]);

    const twiceDetail = findDetail(details, "twice");
    expect(twiceDetail?.status).toMatchObject({ _tag: "errored" });
    expect((twiceDetail?.status as { message?: string }).message).toContain("harness");
    expect((twiceDetail?.status as { message?: string }).message).toContain("twice/same");
    expect(twiceDetail?.contributions).toEqual([]);

    expect(findDetail(details, "shouty")?.status._tag).toBe("errored");
    expect(findDetail(details, "shouty")?.contributions).toEqual([]);

    expect(findDetail(details, "extra")?.status._tag).toBe("errored");
    expect(findDetail(details, "extra")?.contributions).toEqual([]);

    expect(findDetail(details, "other")?.contributions).toHaveLength(1);
  });

  it("qualifies harness ids, enforces 128-char and Harness Home folder rules", async () => {
    const first = createPluginFixture({
      id: "first",
      definitions: [buildHarnessDefinition("claude-code", [RUNS_ALPHA])],
    });
    const second = createPluginFixture({
      id: "second",
      definitions: [buildHarnessDefinition("claude-code", [RUNS_BETA])],
    });
    const dotted = createPluginFixture({
      id: "my-plugin2",
      definitions: [buildHarnessDefinition("Claude_Code.v2-x")],
    });
    const fits = createPluginFixture({
      id: "p".repeat(63),
      definitions: [{ ...buildHarnessDefinition("a".repeat(64)), displayName: "Fits" }],
    });
    const tooLong = createPluginFixture({
      id: "q".repeat(64),
      definitions: [{ ...buildHarnessDefinition("a".repeat(64)), displayName: "Too long" }],
    });

    const { details, live } = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([first.plugin, second.plugin, dotted.plugin, fits.plugin, tooLong.plugin]);
        return {
          details: yield* Effect.flatMap(Plugins, (plugins) => plugins.query()),
          live: yield* host.harnesses(),
        };
      }),
    );

    expect(findDetail(details, "first")?.status._tag).toBe("active");
    expect(findDetail(details, "second")?.status._tag).toBe("active");
    expect(findDetail(details, "p".repeat(63))?.status._tag).toBe("active");
    const refusal = findDetail(details, "q".repeat(64))?.status;
    expect(refusal?._tag).toBe("errored");
    expect(refusal?._tag === "errored" ? refusal.message : "").toContain(
      "129 characters long, and the limit is 128",
    );
    expect(findDetail(details, "q".repeat(64))?.contributions).toEqual([]);
    expect(live.slice(0, 2).map((definition) => [definition.id, definition.runs])).toEqual([
      ["first/claude-code", [RUNS_ALPHA]],
      ["second/claude-code", [RUNS_BETA]],
    ]);
    const dottedLive = live.find((definition) => definition.id === "my-plugin2/Claude_Code.v2-x");
    expect(dottedLive).toBeDefined();
    expect(Schema.is(HarnessHome)(`providers/homes/account-1/${dottedLive!.id}`)).toBe(true);

    for (const [label, word] of [
      ["a space", "my harness"],
      ["a leading dash", "-harness"],
      ["a leading dot", ".harness"],
      ["a path separator", "a/b"],
      ["an accent", "hârness"],
      ["65 characters", "a".repeat(65)],
    ] as const) {
      const message = await bootAndReadError(
        createPluginFixture({ id: "folder", definitions: [buildHarnessDefinition(word)] }).plugin,
      );
      expect(message, label).toContain("Harness Home");
    }

    const longPlugin = await bootAndReadError(
      createPluginFixture({ id: "p".repeat(65), definitions: [buildHarnessDefinition("pi")] })
        .plugin,
    );
    expect(longPlugin).toContain("65 characters long");
    expect(longPlugin).toContain("Harness Home");
  });
});

/** Boots one plugin and returns its status message when it errored, or `undefined` when it loaded. */
const bootAndReadError = (plugin: Plugin): Promise<string | undefined> =>
  run(
    Effect.gen(function* () {
      const host = yield* PluginHost;
      yield* host.boot([plugin]);
      const status = Option.getOrNull(yield* host.status(plugin.manifest.id));
      return status?._tag === "errored" ? status.message : undefined;
    }),
  );

describe("what a harness declares it runs", () => {
  const harnessWith = (runs: HarnessDefinition["runs"]) =>
    createPluginFixture({ id: "runner", definitions: [buildHarnessDefinition("runner", runs)] })
      .plugin;

  it("validates qualified providerId, unique providers/kinds, and single {model} placeholder", async () => {
    expect(
      await bootAndReadError(harnessWith([{ ...RUNS_ALPHA, providerId: "vendor" }])),
    ).toContain("providerId");

    const dupProvider = await bootAndReadError(harnessWith([RUNS_ALPHA, RUNS_BETA]));
    expect(dupProvider).toContain("runner/runner");
    expect(dupProvider).toContain("vendor/vendor more than once");

    const dupKind = await bootAndReadError(
      harnessWith([{ ...RUNS_ALPHA, kinds: [RUNS_ALPHA.kinds[0]!, RUNS_ALPHA.kinds[0]!] }]),
    );
    expect(dupKind).toContain("the account kind api-key of vendor/vendor");

    for (const modelArgument of ["vendor/model", "{model}/{model}"]) {
      const message = await bootAndReadError(
        harnessWith([{ ...RUNS_ALPHA, kinds: [{ kind: "api-key", modelArgument }] }]),
      );
      expect(message, modelArgument).toContain("runs.0.kinds.0.modelArgument");
    }
  });
});

describe("a plugin that registers a provider", () => {
  const providerPlugin = (
    id: string,
    providers: ReadonlyArray<ProviderDefinition>,
    providerOptions?: ProviderRegistrationOptions,
  ) =>
    createPluginFixture({
      id,
      capabilities: ["providers"],
      definitions: [],
      providers,
      ...(providerOptions === undefined ? {} : { providerOptions }),
    }).plugin;

  it("is listed in registry order under its qualified id, in the catalog and in the host", async () => {
    const vendor = providerPlugin("vendor", [
      buildProviderDefinition("vendor", ["alpha/alpha"]),
      buildProviderDefinition("second"),
    ]);
    const other = providerPlugin("other", [buildProviderDefinition("vendor")]);

    const { details, live } = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([vendor, other]);
        return {
          details: yield* Effect.flatMap(Plugins, (plugins) => plugins.query()),
          live: yield* host.providers(),
        };
      }),
    );

    expect(details.map((detail) => detail.status._tag)).toEqual(["active", "active"]);
    // The catalog lists a plugin's contributions sorted by id; the host keeps registration order.
    expect(details.flatMap((detail) => detail.contributions.map((one) => one.id))).toEqual([
      "vendor/second",
      "vendor/vendor",
      "other/vendor",
    ]);
    expect(details[0]?.contributions[0]?.extensionPoint).toBe("provider");
    expect(live.map((provider) => provider.id)).toEqual([
      "vendor/vendor",
      "vendor/second",
      "other/vendor",
    ]);
    // An account kind keeps the provider's own word, and the harnesses it lists keep their qualified ids.
    expect(live[0]?.kinds.map((kind) => [kind.id, kind.harnesses])).toEqual([
      ["api-key", ["alpha/alpha"]],
    ]);
  });

  it("is registered even while the plugin is disabled, like a harness", async () => {
    const vendor = providerPlugin("vendor", [buildProviderDefinition("vendor")]);

    const live = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([vendor]);
        const sql = yield* SqlClient.SqlClient;
        yield* withTransaction(sql, sql`UPDATE plugins SET enabled = 0 WHERE id = 'vendor'`);
        yield* host.boot([vendor]);
        return yield* host.providers();
      }),
    );

    expect(live.map((provider) => provider.id)).toEqual(["vendor/vendor"]);
  });

  it("refuses invalid provider definitions, setup steps, key checks, usage, and catalog declarations", async () => {
    const definition = buildProviderDefinition("vendor");
    const parseQuota: ParseUsageBody = () => ({ readings: [] });
    const parseCatalogBody: ParseCatalogBody = () => [];
    const usageEndpoint = {
      readBy: "endpoint",
      url: "https://api.example.com/v1/usage",
      headers: { authorization: "{apiKey}" },
    } as const;
    const apiSource = {
      kind: "provider-api",
      url: "https://api.example.com/v1/models",
      headers: { authorization: "Bearer {apiKey}" },
    } as const;
    const credentials = {
      kind: "credentials",
      fields: [{ name: "apiKey", label: "API key" }],
    } as const;

    expect(
      await bootAndReadError(
        providerPlugin("vendor", [buildProviderDefinition("vendor", ["alpha"])]),
      ),
      "unqualified harness",
    ).toContain("harnesses");

    const dupKind = await bootAndReadError(
      providerPlugin("vendor", [
        { ...definition, kinds: [definition.kinds[0], definition.kinds[0]] },
      ]),
    );
    expect(dupKind).toContain("vendor/vendor");
    expect(dupKind).toContain("the account kind api-key more than once");

    const twice = providerPlugin("twice", [
      buildProviderDefinition("same"),
      buildProviderDefinition("same"),
    ]);
    const dupId = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([twice]);
        const status = Option.getOrNull(yield* host.status("twice"));
        return {
          message: status?._tag === "errored" ? status.message : undefined,
          live: yield* host.providers(),
        };
      }),
    );
    expect(dupId.message).toContain("twice/same");
    expect(dupId.live).toEqual([]);

    const overlong = await bootAndReadError(
      providerPlugin("overlong", [
        { ...buildProviderDefinition("a".repeat(120)), displayName: "Too long" },
      ]),
    );
    expect(overlong).toContain("the provider id");
    expect(overlong).toContain("129 characters long, and the limit is 128");

    expect(
      await bootAndReadError(
        providerPlugin("vendor", [
          { ...definition, favouriteColour: "blue" } as ProviderDefinition,
        ]),
      ),
      "unknown key",
    ).toContain("favouriteColour");

    for (const fields of [
      [{ name: "token", label: "Token" }],
      [
        { name: "apiKey", label: "API key" },
        { name: "orgId", label: "Organization" },
      ],
    ]) {
      const msg = await bootAndReadError(
        providerPlugin("vendor", [
          {
            ...definition,
            kinds: [{ ...definition.kinds[0], setup: [{ kind: "credentials", fields }] }],
          },
        ]),
      );
      expect(msg).toContain(
        `the fields ${fields.map((field) => field.name).join(", ")}; a credentials step must have exactly one field, named apiKey`,
      );
    }

    for (const step of ["oauth", "device", "pairing"] as const) {
      const msg = await bootAndReadError(
        providerPlugin("vendor", [
          {
            ...definition,
            kinds: [
              { ...definition.kinds[0], setup: [...definition.kinds[0].setup, { kind: step }] },
            ],
          },
        ]),
      );
      expect(msg, step).toContain("the account kind api-key of the provider vendor/vendor");
      expect(msg, step).toContain(`declares the setup step ${step}`);
    }

    const { id, title, description, setup, harnesses } = definition.kinds[0];
    const noKeyCheck = await bootAndReadError(
      providerPlugin("vendor", [
        { ...definition, kinds: [{ id, title, description, setup, harnesses }] },
      ]),
    );
    expect(noKeyCheck).toContain("the account kind api-key of the provider vendor/vendor");
    expect(noKeyCheck).toContain("declares no keyCheck");

    for (const url of [
      "http://api.example.com/v1/models",
      "ftp://api.example.com/v1/models",
      "api.example.com/v1/models",
      "https://api.example.com/{apiKey}/models",
      "https://{apiKey}.example.com/models",
    ]) {
      expect(
        await bootAndReadError(
          providerPlugin("vendor", [
            { ...definition, kinds: [{ ...definition.kinds[0], keyCheck: { url, headers: {} } }] },
          ]),
        ),
        url,
      ).toContain(`its keyCheck url ${url} is not a fixed https:// URL`);
    }

    for (const value of ["{token}", "Bearer {apiKey} {orgId}", "{{apiKey}}", "Bearer {apiKey"]) {
      expect(
        await bootAndReadError(
          providerPlugin("vendor", [
            {
              ...definition,
              kinds: [
                {
                  ...definition.kinds[0],
                  keyCheck: {
                    url: "https://api.example.com/v1/models",
                    headers: { authorization: value },
                  },
                },
              ],
            },
          ]),
        ),
        value,
      ).toContain("its keyCheck header authorization holds a placeholder");
    }

    for (const headers of [{}, { accept: "application/json" }]) {
      const msg = await bootAndReadError(
        providerPlugin("vendor", [
          {
            ...definition,
            kinds: [
              {
                ...definition.kinds[0],
                keyCheck: { url: "https://api.example.com/v1/models", headers },
              },
            ],
          },
        ]),
      );
      expect(msg).toContain("its keyCheck sends no key");
      expect(msg).toContain("{apiKey}");
    }

    const badUsageHarness = await bootAndReadError(
      providerPlugin("vendor", [
        {
          ...definition,
          kinds: [{ ...definition.kinds[0], usage: { readBy: "harness", harnessId: "beta/beta" } }],
        },
      ]),
    );
    expect(badUsageHarness).toContain("its usage is read through the harness beta/beta");

    const tokenKind = {
      id,
      title,
      description,
      harnesses,
      setup: [{ kind: "harness-login", method: "create-token" }],
    } as const;
    expect(
      await bootAndReadError(
        providerPlugin("vendor", [
          { ...definition, kinds: [{ ...tokenKind, usage: usageEndpoint }] },
        ]),
      ),
    ).toContain("the kind has no credentials step");
    expect(
      await bootAndReadError(
        providerPlugin("vendor", [
          {
            ...definition,
            kinds: [
              {
                ...definition.kinds[0],
                usage: { ...usageEndpoint, url: "http://api.example.com/u" },
              },
            ],
          },
        ]),
      ),
    ).toContain("its usage url http://api.example.com/u is not a fixed https:// URL");
    expect(
      await bootAndReadError(
        providerPlugin("vendor", [
          {
            ...definition,
            kinds: [{ ...definition.kinds[0], usage: { ...usageEndpoint, headers: {} } }],
          },
        ]),
      ),
    ).toContain("its usage sends no key");

    expect(
      await bootAndReadError(
        providerPlugin("vendor", [
          { ...definition, kinds: [{ ...definition.kinds[0], usage: usageEndpoint }] },
        ]),
      ),
    ).toContain("registers no parseUsageBody for it");

    for (const kindId of ["api-key", "no-such-kind"]) {
      expect(
        await bootAndReadError(
          providerPlugin("vendor", [definition], { parseUsageBody: { [kindId]: parseQuota } }),
        ),
        kindId,
      ).toContain(`registers a parseUsageBody for ${kindId}`);
    }

    expect(
      await bootAndReadError(
        providerPlugin("vendor", [{ ...definition, catalogSource: apiSource }], {
          parseCatalogBody,
        }),
      ),
      "valid provider-api catalog",
    ).toBeUndefined();
    expect(
      await bootAndReadError(
        providerPlugin("vendor", [{ ...definition, catalogSource: apiSource }]),
      ),
    ).toContain("registers no parseCatalogBody");
    expect(
      await bootAndReadError(providerPlugin("vendor", [definition], { parseCatalogBody })),
    ).toContain("catalogSource kind provider-api");
    expect(
      await bootAndReadError(
        providerPlugin(
          "vendor",
          [
            {
              ...definition,
              catalogSource: apiSource,
              kinds: [
                ...definition.kinds,
                { id: "subscription", title, description, harnesses, setup: [] },
              ],
            },
          ],
          { parseCatalogBody },
        ),
      ),
    ).toContain("its account kinds subscription have no credentials step");

    for (const { source, expected } of [
      {
        source: { ...apiSource, url: "http://api.example.com/v1/models" },
        expected:
          "its catalogSource url http://api.example.com/v1/models is not a fixed https:// URL",
      },
      {
        source: { ...apiSource, headers: { authorization: "Bearer {token}" } },
        expected: "its catalogSource header authorization holds a placeholder",
      },
      { source: { ...apiSource, headers: {} }, expected: "its catalogSource sends no key" },
    ]) {
      expect(
        await bootAndReadError(
          providerPlugin("vendor", [{ ...definition, catalogSource: source }], {
            parseCatalogBody,
          }),
        ),
      ).toContain(expected);
    }

    for (const { setup: badSetup, expected } of [
      {
        setup: [credentials, { kind: "harness-login", method: "create-token" }],
        expected: "both a credentials step and a harness-login step with the method create-token",
      },
      { setup: [credentials, credentials], expected: "more than one credentials step" },
      {
        setup: [
          { kind: "harness-login", method: "create-token" },
          { kind: "harness-login", method: "sign-in" },
        ],
        expected: "more than one harness-login step",
      },
    ] as const) {
      expect(
        await bootAndReadError(
          providerPlugin("vendor", [
            { ...definition, kinds: [{ ...definition.kinds[0], setup: [...badSetup] }] },
          ]),
        ),
        expected,
      ).toContain(expected);
    }

    expect(
      await bootAndReadError(
        providerPlugin("vendor", [{ ...definition, defaultHarnessId: "beta/beta" }]),
      ),
    ).toContain("the provider vendor/vendor has the default harness beta/beta");

    const missingDefaultInSecondKind = await bootAndReadError(
      providerPlugin("vendor", [
        {
          ...buildProviderDefinition("vendor", ["alpha/alpha"]),
          kinds: [
            buildProviderDefinition("vendor", ["alpha/alpha"]).kinds[0],
            {
              ...buildProviderDefinition("vendor", ["alpha/alpha"]).kinds[0],
              id: "other-key",
              harnesses: ["beta/beta"],
            },
          ],
        },
      ]),
    );
    expect(missingDefaultInSecondKind).toContain("other-key");

    expect(
      await bootAndReadError(
        providerPlugin("vendor", [
          {
            ...buildProviderDefinition("vendor", ["alpha/alpha"]),
            catalogSource: { kind: "harness-probe", harnessId: "beta/beta" },
          },
        ]),
      ),
    ).toContain("reads its Model Catalog from the harness beta/beta");

    expect(
      await bootAndReadError(
        providerPlugin("vendor", [
          { ...definition, defaultSelection: "none", defaultSelectionMaker: "Google" },
        ]),
      ),
    ).toContain(
      "the provider vendor/vendor declares the defaultSelectionMaker Google but its defaultSelection is none",
    );

    expect(
      await bootAndReadError(
        providerPlugin("vendor", [
          {
            ...definition,
            kinds: [{ ...definition.kinds[0], setup: [{ kind: "ssh" }] }],
          } as unknown as ProviderDefinition,
        ]),
      ),
    ).toContain("setup");
  });

  it("accepts a key kind with a checklist beside credentials and multi-header keyCheck", async () => {
    const definition = buildProviderDefinition("vendor");
    const live = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([
          providerPlugin("vendor", [
            {
              ...definition,
              kinds: [
                {
                  ...definition.kinds[0],
                  setup: [
                    { kind: "checklist", markdown: "Get a key." },
                    ...definition.kinds[0].setup,
                  ],
                  keyCheck: {
                    url: "https://api.example.com/v1/models",
                    headers: { "x-api-key": "{apiKey}", authorization: "Bearer {apiKey}" },
                  },
                },
              ],
            },
          ]),
        ]);
        return yield* host.providers();
      }),
    );

    expect(live.map((provider) => provider.id)).toEqual(["vendor/vendor"]);
  });
});

describe("a plugin whose register crashes, invalid registries, and unknown reads", () => {
  it("marks plugins errored when register throws or dies while keeping other plugins", async () => {
    const thrower = createPluginFixture({
      id: "thrower",
      register: () => {
        throw new Error("no such directory");
      },
    });
    const dying = createPluginFixture({
      id: "dying",
      register: () => Effect.die(new Error("the manifest was generated wrong")),
    });
    const other = createPluginFixture({ id: "other" });

    const { throwerStatus, dyingStatus, details, missingError } = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([thrower.plugin, dying.plugin, other.plugin]);
        return {
          throwerStatus: yield* host.status("thrower"),
          dyingStatus: yield* host.status("dying"),
          details: yield* Effect.flatMap(Plugins, (plugins) => plugins.query()),
          missingError: yield* Effect.flip(
            Effect.flatMap(Plugins, (plugins) => plugins.read("absent")),
          ),
        };
      }),
    );

    expect(Option.getOrNull(throwerStatus)).toEqual({
      _tag: "errored",
      message: "no such directory",
    });
    expect(Option.getOrNull(dyingStatus)).toEqual({
      _tag: "errored",
      message: "the manifest was generated wrong",
    });
    expect(findDetail(details, "other")?.contributions).toHaveLength(1);
    expect(missingError).toMatchObject({ error: { code: "not_found" } });
    expect(JSON.stringify(missingError)).toContain("absent");
  });

  it("fails boot for duplicate plugin ids, invalid manifest ids, or reserved id core", async () => {
    const doubled = await run(
      Effect.flatMap(PluginHost, (host) =>
        host.boot([
          createPluginFixture({ id: "doubled" }).plugin,
          createPluginFixture({ id: "doubled" }).plugin,
        ]),
      ).pipe(Effect.catchCause((cause) => Effect.succeed(Cause.pretty(cause)))),
    );
    expect(doubled).toContain("doubled");

    const wrong = createPluginFixture({ id: "fine" });
    const badManifest = await run(
      Effect.flatMap(PluginHost, (host) =>
        host.boot([{ ...wrong.plugin, manifest: { ...wrong.plugin.manifest, id: "Not A Slug" } }]),
      ).pipe(Effect.catchCause((cause) => Effect.succeed(Cause.pretty(cause)))),
    );
    expect(badManifest).toContain("id");
    expect(badManifest).toContain("Not A Slug");

    const reserved = await run(
      Effect.flatMap(PluginHost, (host) =>
        host.boot([createPluginFixture({ id: "core" }).plugin]),
      ).pipe(
        Effect.as("booted"),
        Effect.catchCause((cause) => Effect.succeed(Cause.pretty(cause))),
      ),
    );
    expect(reserved).toContain("a plugin with the id core");
    expect(reserved).toContain("Give the plugin another id.");
  });
});

/**
 * A config field marked `choices` loads its values from the external account
 * through the connection type's `listChoices`. Registration refuses a mark
 * with no loader behind it, and a mark anywhere a Connection's form is not
 * the place the choices are shown.
 */
describe("a config field that loads its choices from the account", () => {
  const TEAM_FIELD = Schema.Struct({
    team: Schema.optionalKey(Schema.String.annotate({ title: "Team", choices: true })),
  });

  /** Boots a plugin with one connection type, and returns the plugin's status and contributions. */
  const bootConnectionType = (
    parts: Record<string, unknown>,
    manifestConfigSchema: Schema.Top = Schema.Struct({}),
  ) => {
    const plugin: Plugin = {
      manifest: {
        id: "teams",
        displayName: "Plugin teams",
        hostApi: HOST_API,
        capabilities: ["connections"],
        configSchema: manifestConfigSchema,
      },
      register: (host) =>
        registerConnectionType(host, {
          type: "desk",
          displayName: "Desk",
          setup: [{ kind: "credentials", fields: [{ name: "token", label: "Token" }] }],
          validate: () => Effect.succeed({ displayName: "Desk", accountId: "desk-1" }),
          ...parts,
        }),
      activate: () => Effect.succeed(Effect.void),
    };
    return run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([plugin]);
        return {
          status: Option.getOrNull(yield* host.status("teams")) as {
            readonly _tag: string;
            readonly message?: string;
            readonly reason?: { readonly message: string };
          } | null,
          detail: yield* Effect.flatMap(Plugins, (plugins) => plugins.read("teams")),
        };
      }),
    );
  };

  it("validates choices-marked config fields across valid, missing loader, wrong type, required, and plugin-config cases", async () => {
    const valid = await bootConnectionType({
      configSchema: TEAM_FIELD,
      listChoices: () => Effect.succeed([{ value: "t1", label: "Backend" }]),
    });
    expect(valid.status?._tag).toBe("active");
    expect(valid.detail.contributions).toHaveLength(1);
    expect(valid.detail.contributions[0]?.definition).toMatchObject({
      configSchema: { properties: { team: { type: "string", "x-choices": true } } },
    });

    const noLoader = await bootConnectionType({ configSchema: TEAM_FIELD });
    expect(noLoader.status?._tag).toBe("errored");
    expect(noLoader.status?.message).toContain("teams/desk");
    expect(noLoader.status?.message).toContain("listChoices");
    expect(noLoader.detail.contributions).toEqual([]);

    const nonString = await bootConnectionType({
      configSchema: Schema.Struct({ limit: Schema.Finite.annotate({ choices: true }) }),
      listChoices: () => Effect.succeed([]),
    });
    expect(nonString.status?._tag).toBe("errored");
    expect(nonString.status?.message).toContain("limit");

    const required = await bootConnectionType({
      configSchema: Schema.Struct({ team: Schema.String.annotate({ choices: true }) }),
      listChoices: () => Effect.succeed([]),
    });
    expect(required.status?._tag).toBe("errored");
    expect(required.status?.message).toContain("teams/desk");
    expect(required.status?.message).toContain('"team"');
    expect(required.status?.message).toContain("must be optional");
    expect(required.detail.contributions).toEqual([]);

    const onPlugin = await bootConnectionType({}, TEAM_FIELD);
    expect(onPlugin.status?._tag).toBe("refused");
    expect(onPlugin.status?.reason?.message).toContain("connection type only");
  });
});

/**
 * An `oauth` or `device` step is a flow the setup screen offers, and its
 * declaration is where that flow sends the user and asks for tokens. One
 * without the other cannot work, so registration refuses the type and names
 * what is missing.
 */
describe("a connection type's token flows", () => {
  const OAUTH = {
    authorizationUrl: "https://example.test/authorize",
    tokenUrl: "https://example.test/token",
    scopes: [],
  };
  const PUBLIC_REDIRECT_URI = "http://127.0.0.1:4937/oauth/callback";
  const CREATED_CLIENT = {
    createdAtSetup: { fields: [{ name: "token", label: "Token", secret: true }] },
    redirectUris: ["http://127.0.0.1/callback"],
  };
  const createOAuthClient = () => Effect.succeed({ clientId: "made", deleteClient: Effect.void });
  const DEVICE = {
    clientId: "client",
    deviceCodeUrl: "https://example.test/device/code",
    tokenUrl: "https://example.test/token",
    scopes: [],
  };

  /** Boots a plugin that registers one connection type with the given flow parts. */
  const bootWithType = (parts: Record<string, unknown>) => {
    const plugin: Plugin = {
      manifest: {
        id: "flows",
        displayName: "Plugin flows",
        hostApi: HOST_API,
        capabilities: ["connections"],
        configSchema: Schema.Struct({}),
      },
      register: (host) =>
        registerConnectionType(host, {
          type: "forge",
          displayName: "Forge",
          setup: [],
          validate: () => Effect.succeed({ displayName: "Forge", accountId: "forge-1" }),
          ...parts,
        }),
      activate: () => Effect.succeed(Effect.void),
    };
    return run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([plugin]);
        return yield* host.status("flows");
      }),
    );
  };

  it("refuses invalid oauth, device, publicClient, createdAtSetup, and reserved credential field declarations", async () => {
    const cases: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
      [
        "an oauth step without its declaration",
        { setup: [{ kind: "oauth" }] },
        "the oauth step needs the oauth declaration",
      ],
      [
        "a device step without its declaration",
        { setup: [{ kind: "device" }] },
        "the device step needs the device declaration",
      ],
      [
        "a device declaration without its step",
        {
          setup: [{ kind: "credentials", fields: [{ name: "pat", label: "Token" }] }],
          device: DEVICE,
        },
        "the device declaration needs a device step",
      ],
      [
        "both a redirect flow and a device flow",
        { setup: [{ kind: "oauth" }, { kind: "device" }], oauth: OAUTH, device: DEVICE },
        "not both",
      ],
      [
        "a public client with an empty client id",
        {
          setup: [{ kind: "oauth" }],
          oauth: { ...OAUTH, publicClient: { clientId: "", redirectUris: [PUBLIC_REDIRECT_URI] } },
        },
        "the public client's clientId is empty",
      ],
      [
        "a public client with no redirect URIs",
        {
          setup: [{ kind: "oauth" }],
          oauth: { ...OAUTH, publicClient: { clientId: "public", redirectUris: [] } },
        },
        "the public client has no redirectUris",
      ],
      ...[
        "/oauth/callback",
        "ftp://127.0.0.1:4937/oauth/callback",
        "https://hercule.example/oauth/callback",
        "http://192.168.1.20:4937/oauth/callback",
        "http://127.0.0.1:4937/other",
        "http://127.0.0.1:4937/base/oauth/callback",
        "http://127.0.0.1:4937/?next=/oauth/callback",
        "http://127.0.0.1:4937/oauth/callback?next=1",
        "http://127.0.0.1:4937/oauth/callback#top",
      ].map((uri): [string, Record<string, unknown>, string] => [
        `a public client with the redirect URI ${uri}`,
        {
          setup: [{ kind: "oauth" }],
          oauth: {
            ...OAUTH,
            publicClient: { clientId: "public", redirectUris: [PUBLIC_REDIRECT_URI, uri] },
          },
        },
        `the public client's redirect URI ${uri} is not an http or https URL on localhost, 127.0.0.1 or [::1] with no query or fragment and a path of /oauth/callback or /callback`,
      ]),
      [
        "createOAuthClient without a client created at setup",
        {
          setup: [{ kind: "oauth" }],
          oauth: {
            ...OAUTH,
            publicClient: { clientId: "public", redirectUris: [PUBLIC_REDIRECT_URI] },
          },
          createOAuthClient,
        },
        "createOAuthClient is for a client created at setup",
      ],
      [
        "createOAuthClient without any public client",
        { setup: [{ kind: "oauth" }], oauth: OAUTH, createOAuthClient },
        "createOAuthClient needs oauth.publicClient.createdAtSetup",
      ],
      [
        "a client created at setup without createOAuthClient",
        { setup: [{ kind: "oauth" }], oauth: { ...OAUTH, publicClient: CREATED_CLIENT } },
        "needs a createOAuthClient function",
      ],
      [
        "a client created at setup with no fields",
        {
          setup: [{ kind: "oauth" }],
          oauth: {
            ...OAUTH,
            publicClient: { ...CREATED_CLIENT, createdAtSetup: { fields: [] } },
          },
          createOAuthClient,
        },
        "createdAtSetup has no fields",
      ],
      [
        "a client created at setup with a field named twice",
        {
          setup: [{ kind: "oauth" }],
          oauth: {
            ...OAUTH,
            publicClient: {
              ...CREATED_CLIENT,
              createdAtSetup: {
                fields: [
                  { name: "token", label: "Token" },
                  { name: "token", label: "Again" },
                ],
              },
            },
          },
          createOAuthClient,
        },
        "names the field token twice",
      ],
      [
        "a client created at setup with a field named like the core's token set",
        {
          setup: [{ kind: "oauth" }],
          oauth: {
            ...OAUTH,
            publicClient: {
              ...CREATED_CLIENT,
              createdAtSetup: { fields: [{ name: "oauth.tokens", label: "Token" }] },
            },
          },
          createOAuthClient,
        },
        "the field name oauth.tokens is reserved",
      ],
      [
        "a client created at setup with more fields than a setup takes",
        {
          setup: [{ kind: "oauth" }],
          oauth: {
            ...OAUTH,
            publicClient: {
              ...CREATED_CLIENT,
              createdAtSetup: {
                fields: Array.from({ length: 17 }, (_, index) => ({
                  name: `field${String(index)}`,
                  label: "Field",
                })),
              },
            },
          },
          createOAuthClient,
        },
        "has 17 fields, and a setup takes at most 16",
      ],
      [
        "a client created at setup with a field name longer than a name may be",
        {
          setup: [{ kind: "oauth" }],
          oauth: {
            ...OAUTH,
            publicClient: {
              ...CREATED_CLIENT,
              createdAtSetup: { fields: [{ name: "n".repeat(200), label: "Field" }] },
            },
          },
          createOAuthClient,
        },
        "a field name of oauth.publicClient.createdAtSetup is 200 characters",
      ],
      [
        "a public client that declares both a clientId and a client created at setup",
        {
          setup: [{ kind: "oauth" }],
          oauth: { ...OAUTH, publicClient: { ...CREATED_CLIENT, clientId: "shipped" } },
          createOAuthClient,
        },
        "declares both a clientId and createdAtSetup",
      ],
      [
        "a catcher redirect URI on https",
        {
          setup: [{ kind: "oauth" }],
          oauth: {
            ...OAUTH,
            publicClient: { ...CREATED_CLIENT, redirectUris: ["https://127.0.0.1/callback"] },
          },
          createOAuthClient,
        },
        "the public client's redirect URI https://127.0.0.1/callback is not",
      ],
      [
        "a catcher redirect URI on localhost",
        {
          setup: [{ kind: "oauth" }],
          oauth: {
            ...OAUTH,
            publicClient: { ...CREATED_CLIENT, redirectUris: ["http://localhost/callback"] },
          },
          createOAuthClient,
        },
        "the public client's redirect URI http://localhost/callback is not",
      ],
      [
        "a catcher redirect URI with port 0",
        {
          setup: [{ kind: "oauth" }],
          oauth: {
            ...OAUTH,
            publicClient: { ...CREATED_CLIENT, redirectUris: ["http://127.0.0.1:0/callback"] },
          },
          createOAuthClient,
        },
        "the public client's redirect URI http://127.0.0.1:0/callback is not",
      ],
      [
        "a catcher redirect URI on the IPv6 loopback address",
        {
          setup: [{ kind: "oauth" }],
          oauth: {
            ...OAUTH,
            publicClient: { ...CREATED_CLIENT, redirectUris: ["http://[::1]/callback"] },
          },
          createOAuthClient,
        },
        "the public client's redirect URI http://[::1]/callback is not",
      ],
      [
        "a client created at setup with no redirect URIs",
        {
          setup: [{ kind: "oauth" }],
          oauth: { ...OAUTH, publicClient: { ...CREATED_CLIENT, redirectUris: [] } },
          createOAuthClient,
        },
        "the public client has no redirectUris",
      ],
      [
        "a pasted credential field named like the core's token set",
        { setup: [{ kind: "credentials", fields: [{ name: "oauth.tokens", label: "Tokens" }] }] },
        "the credential field name oauth.tokens is reserved",
      ],
      [
        "a public client that is not an object",
        { setup: [{ kind: "oauth" }], oauth: { ...OAUTH, publicClient: "shipped" } },
        "publicClient",
      ],
    ];
    for (const [label, parts, reason] of cases) {
      const message = readErroredMessage(await bootWithType(parts));
      if (label !== "a public client that is not an object") {
        expect(message, label).toContain("flows/forge");
      }
      expect(message, label).toContain(reason);
    }
  });

  it("accepts valid publicClient, createdAtSetup, and device+pasted flows, keeping createOAuthClient out of the catalog", async () => {
    expect(
      readErroredMessage(
        await bootWithType({
          setup: [
            { kind: "oauth" },
            { kind: "credentials", fields: [{ name: "apiKey", label: "Personal API key" }] },
          ],
          oauth: {
            ...OAUTH,
            publicClient: {
              clientId: "public",
              redirectUris: [
                PUBLIC_REDIRECT_URI,
                "http://localhost:4937/oauth/callback",
                "https://[::1]:4937/oauth/callback",
              ],
            },
          },
        }),
      ),
    ).toBeUndefined();

    expect(
      readErroredMessage(
        await bootWithType({
          setup: [{ kind: "oauth" }],
          oauth: {
            ...OAUTH,
            publicClient: {
              ...CREATED_CLIENT,
              redirectUris: [
                "http://127.0.0.1/callback",
                "http://localhost/oauth/callback",
                "http://127.0.0.1:4937/callback",
              ],
            },
          },
          createOAuthClient,
        }),
      ),
    ).toBeUndefined();

    expect(
      readErroredMessage(
        await bootWithType({
          setup: [
            { kind: "device" },
            { kind: "credentials", fields: [{ name: "pat", label: "Token" }] },
          ],
          device: DEVICE,
        }),
      ),
    ).toBeUndefined();

    const plugin: Plugin = {
      manifest: {
        id: "flows",
        displayName: "Plugin flows",
        hostApi: HOST_API,
        capabilities: ["connections"],
        configSchema: Schema.Struct({}),
      },
      register: (host) =>
        registerConnectionType(host, {
          type: "forge",
          displayName: "Forge",
          setup: [{ kind: "oauth" }],
          oauth: { ...OAUTH, publicClient: CREATED_CLIENT },
          createOAuthClient,
          validate: () => Effect.succeed({ displayName: "Forge", accountId: "forge-1" }),
        }),
      activate: () => Effect.succeed(Effect.void),
    };
    const stored = await run(
      Effect.gen(function* () {
        yield* Effect.flatMap(PluginHost, (host) => host.boot([plugin]));
        const contributions = yield* Effect.flatMap(pluginRepository, (repository) =>
          repository.contributions(),
        );
        return JSON.stringify(contributions.get("flows"));
      }),
    );
    expect(stored).toContain('"createdAtSetup":{"fields":[{"name":"token"');
    expect(stored).not.toContain("createOAuthClient");
  });
});

/** Returns the message of an errored plugin, or `undefined` if the plugin is not errored. */
const readErroredMessage = (status: Option.Option<unknown>): string | undefined => {
  const found = Option.getOrNull(status) as { readonly _tag: string; readonly message?: string };
  return found._tag === "errored" ? found.message : undefined;
};

describe("the workflow action catalog", () => {
  it("has a row for each built-in action, owned by core, and one for each plugin action under its qualified id", async () => {
    const rows = await run(
      Effect.gen(function* () {
        yield* Effect.flatMap(PluginHost, (host) => host.boot([notesPlugin]));
        const contributions = yield* Effect.flatMap(pluginRepository, (repository) =>
          repository.contributions(),
        );
        return [...contributions].flatMap(([owner, owned]) =>
          owned
            .filter((row) => row.extensionPoint === "workflow-action")
            .map((row) => `${owner} ${row.id}`),
        );
      }),
    );

    expect(rows.sort()).toEqual([
      "core git.commit",
      "core git.push",
      "core notification.create",
      "core run.start",
      "core task.create",
      "core task.query",
      "core task.update",
      "core wait",
      "notes notes/note.append",
    ]);
  });

  it("marks a plugin errored if its action id contains a / or its input schema is not a struct", async () => {
    const statuses = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([
          buildActionPlugin("slashed", { ...NOTE_APPEND_ACTION, id: "note/append" }),
          buildActionPlugin("listed", {
            ...NOTE_APPEND_ACTION,
            input: Schema.Array(Schema.String),
          }),
        ]);
        return {
          slashed: yield* host.status("slashed"),
          listed: yield* host.status("listed"),
          actions: yield* host.listActiveWorkflowActions(),
        };
      }),
    );

    expect(readErroredMessage(statuses.slashed)).toContain("The id cannot contain a / character");
    expect(readErroredMessage(statuses.listed)).toContain("struct");
    expect(statuses.actions.map((action) => action.id)).toEqual([
      "git.commit",
      "git.push",
      "notification.create",
      "run.start",
      "task.create",
      "task.query",
      "task.update",
      "wait",
    ]);
  });

  it("lists the actions of active plugins only, and finds the action of a stopped or failed plugin by id", async () => {
    const found = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([
          notesPlugin,
          {
            ...buildActionPlugin("broken", NOTE_APPEND_ACTION),
            activate: () => Effect.fail(new PluginError({ message: "broken on purpose" })),
          },
          buildActionPlugin("slashed", { ...NOTE_APPEND_ACTION, id: "note/append" }),
        ]);
        yield* host.stop("notes");
        const listed = (yield* host.listActiveWorkflowActions()).map((action) => action.id);
        const lookups = yield* Effect.forEach(
          ["notes/note.append", "broken/note.append", "slashed/note/append", "absent/note.append"],
          (id) =>
            Effect.map(
              host.findWorkflowAction(id),
              Option.map((action) => action.owner),
            ),
        );
        return { listed, lookups, broken: yield* host.status("broken") };
      }),
    );

    expect(readErroredMessage(found.broken)).toContain("broken on purpose");
    expect(found.listed.filter((id) => id.includes("/"))).toEqual([]);
    expect(found.lookups).toEqual([
      Option.some("notes"),
      Option.some("broken"),
      Option.none(),
      Option.none(),
    ]);
  });

  it("marks a plugin errored if an action that acts through a Connection has a connection field, or declares another plugin's Connection type", async () => {
    const statuses = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([
          buildActionPlugin("shadowed", {
            ...NOTE_APPEND_ACTION,
            connection: { type: "shadowed/shadowed" },
            input: Schema.Struct({ text: Schema.String, connection: Schema.String }),
          }),
          buildActionPlugin("borrowed", {
            ...NOTE_APPEND_ACTION,
            connection: { type: "github/github" },
          }),
          buildActionPlugin("owned", {
            ...NOTE_APPEND_ACTION,
            connection: { type: "owned/owned" },
          }),
        ]);
        return {
          shadowed: yield* host.status("shadowed"),
          borrowed: yield* host.status("borrowed"),
          owned: yield* host.status("owned"),
        };
      }),
    );

    expect(readErroredMessage(statuses.shadowed)).toContain(
      "its input schema has a field named connection, and that name is reserved",
    );
    expect(readErroredMessage(statuses.borrowed)).toContain(
      "a Connection of type github/github, which the plugin borrowed does not declare",
    );
    expect(readErroredMessage(statuses.owned)).toBeUndefined();
  });

  it("marks a plugin errored if an action lists notification.answer", async () => {
    const status = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([
          // A cast gets past TypeScript, which refuses the place.
          buildActionPlugin("noticed", {
            ...NOTE_APPEND_ACTION,
            usableIn: ["notification.answer"],
            describe: () => [{ kind: "text", text: "Append a note" }],
          } as unknown as WorkflowActionContribution),
        ]);
        return yield* host.status("noticed");
      }),
    );

    expect(readErroredMessage(status)).toContain(
      "it lists notification.answer in usableIn. A plugin action cannot answer a decision Notification",
    );
  });

  it("marks a plugin errored if an action the user's answer may run has no describe, and keeps one that has it", async () => {
    const found = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([
          // A cast gets past TypeScript, which refuses an answer place
          // without describe, as a plugin built without types could.
          buildActionPlugin("silent", {
            ...NOTE_APPEND_ACTION,
            usableIn: ["workflow.step", "signal.answer"],
          } as unknown as WorkflowActionContribution),
          buildActionPlugin("described", {
            ...NOTE_APPEND_ACTION,
            usableIn: ["signal.answer"],
            describe: () => [{ kind: "text", text: "Append a note" }],
          }),
        ]);
        return {
          silent: yield* host.status("silent"),
          described: yield* host.status("described"),
          action: yield* host.findWorkflowAction("described/note.append"),
        };
      }),
    );

    expect(readErroredMessage(found.silent)).toContain(
      "it lists signal.answer in usableIn but has no describe function",
    );
    expect(readErroredMessage(found.described)).toBeUndefined();
    expect(Option.getOrThrow(found.action).usableIn).toEqual(["signal.answer"]);
  });
});

/**
 * Builds a plugin that declares one event source, with the id `word`, and one
 * event kind. The source polls nothing unless `options.feeds` declares feeds,
 * the manifest requests `event-sources` and `events` unless
 * `options.capabilities` replaces them, and the source is for the type
 * `<id>/<id>` unless `options.connectionType` names another.
 */
const buildEventSourcePlugin = (
  id: string,
  word: string,
  kind: string,
  options: {
    readonly feeds?: Record<string, FeedDeclaration>;
    readonly capabilities?: ReadonlyArray<PluginCapability>;
    readonly connectionType?: string;
  } = {},
): Plugin => ({
  manifest: {
    id,
    displayName: `Plugin ${id}`,
    hostApi: HOST_API,
    capabilities: options.capabilities ?? ["event-sources", "events"],
    configSchema: Schema.Struct({}),
  },
  register: (host) =>
    registerEventSource(host, {
      id: word,
      connectionType: options.connectionType ?? `${id}/${id}`,
      feeds: options.feeds ?? IDLE_FEEDS,
      open: IDLE_INGEST_OPEN,
      kinds: {
        [kind]: {
          description: `Something happened: ${kind}`,
          schema: Schema.Struct({ url: Schema.String }),
          availableToTriage: true,
        },
      },
    }),
  activate: () => Effect.succeed(Effect.void),
});

describe("the activation of a plugin", () => {
  it("is a new number each time the plugin starts, and none while it is stopped", async () => {
    const activations = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([buildMcpServerPlugin("acme")]);
        const first = yield* host.readActivation("acme");
        yield* host.stop("acme");
        const stopped = yield* host.readActivation("acme");
        yield* host.refresh("acme");
        return { first, stopped, again: yield* host.readActivation("acme") };
      }),
    );

    expect(activations.first).toBeTypeOf("number");
    expect(activations.stopped).toBeUndefined();
    expect(activations.again).toBeTypeOf("number");
    expect(activations.again).not.toBe(activations.first);
  });
});

describe("the MCP server catalog", () => {
  it("finds the live server whatever its plugin's status, and lists every server the boot registered", async () => {
    const found = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([buildMcpServerPlugin("acme")]);
        const active = yield* host.findMcpServer("acme/desk");
        yield* host.stop("acme");
        return {
          active,
          stopped: yield* host.findMcpServer("acme/desk"),
          stoppedIsActive: yield* host.isActive("acme"),
          listed: (yield* host.listMcpServers()).map((server) => server.id),
          absent: yield* host.findMcpServer("acme/other"),
        };
      }),
    );

    expect(Option.getOrThrow(found.active)).toMatchObject({
      id: "acme/desk",
      pluginId: "acme",
      connectionType: "acme/desk",
    });
    expect(Option.isSome(found.stopped)).toBe(true);
    expect(found.stoppedIsActive).toBe(false);
    expect(found.listed).toEqual(["acme/desk"]);
    expect(Option.isNone(found.absent)).toBe(true);
  });

  it("accepts a server registered before its Connection type", async () => {
    const status = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([buildMcpServerPlugin("acme", { serverFirst: true })]);
        return yield* host.status("acme");
      }),
    );

    expect(readErroredMessage(status)).toBeUndefined();
    expect(status).toEqual(Option.some({ _tag: "active" }));
  });

  it("refuses invalid MCP server registrations and duplicate server ids", async () => {
    const cases: ReadonlyArray<
      readonly [string, Parameters<typeof buildMcpServerPlugin>[1], string]
    > = [
      [
        "an id that is not a valid server name",
        { server: { ...buildDeskMcpServer("acme"), id: "Desk-Tickets" } },
        "lowercase letters, digits and single _",
      ],
      [
        "the reserved id hercule",
        { server: { ...buildDeskMcpServer("acme"), id: "hercule" } },
        "cannot be hercule",
      ],
      [
        "an origin with a path",
        { server: { ...buildDeskMcpServer("acme"), origin: "https://mcp.desk.example/mcp" } },
        "exactly the scheme",
      ],
      [
        "a Connection type of another plugin",
        { server: { ...buildDeskMcpServer("acme"), connectionType: "other/desk" } },
        "which another plugin owns",
      ],
      [
        "a Connection type the plugin does not register",
        { registerType: false },
        "which the plugin acme does not register",
      ],
      [
        "no mcp-servers capability",
        { capabilities: ["connections"] as const },
        "the mcp-servers capability was not granted",
      ],
    ];
    for (const [name, options, message] of cases) {
      const outcome = await run(
        Effect.gen(function* () {
          const host = yield* PluginHost;
          yield* host.boot([buildMcpServerPlugin("acme", options)]);
          return { status: yield* host.status("acme"), servers: yield* host.listMcpServers() };
        }),
      );
      expect(readErroredMessage(outcome.status), name).toContain(message);
      expect(outcome.servers, name).toEqual([]);
    }

    const dupStatus = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        const once = buildMcpServerPlugin("acme");
        yield* host.boot([
          {
            ...once,
            register: (registration) =>
              Effect.andThen(
                once.register(registration),
                registerMcpServer(registration, buildDeskMcpServer("acme")),
              ),
          },
        ]);
        return yield* host.status("acme");
      }),
    );
    expect(readErroredMessage(dupStatus)).toContain("acme/desk is registered twice");
  });
});

describe("the event source catalog", () => {
  it("stores feeds and kinds, and lists sources of active plugins only", async () => {
    const { definition, listed } = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([
          buildEventSourcePlugin("acme", "acme", "acme.thing.done", {
            feeds: {
              notifications: { defaultIntervalSeconds: 60, minIntervalSeconds: 30 },
              repos: { defaultIntervalSeconds: 300 },
            },
          }),
          buildEventSourcePlugin("bolt", "bolt", "bolt.thing.done"),
        ]);
        yield* host.stop("bolt");
        const catalog = yield* Effect.flatMap(pluginRepository, (repository) =>
          repository.contributions(),
        );
        return {
          definition: catalog.get("acme")?.find((row) => row.extensionPoint === "event-source")
            ?.definition,
          listed: yield* host.listActiveEventSources(),
        };
      }),
    );

    expect(definition).toMatchObject({
      connectionType: "acme/acme",
      kinds: { "acme.thing.done": { description: "Something happened: acme.thing.done" } },
      feeds: {
        notifications: { defaultIntervalSeconds: 60, minIntervalSeconds: 30 },
        repos: { defaultIntervalSeconds: 300 },
      },
    });
    expect(listed.map((source) => [source.id, source.connectionType])).toEqual([
      ["acme/acme", "acme/acme"],
    ]);
  });

  it("refuses invalid feeds, missing capabilities, bad ids, foreign/duplicate connection types, and core event kinds", async () => {
    const feedCases: ReadonlyArray<readonly [string, Record<string, FeedDeclaration>, string]> = [
      ["a feed name with a /", { "a/b": { defaultIntervalSeconds: 60 } }, 'the feed name "a/b"'],
      ["an empty feed name", { "": { defaultIntervalSeconds: 60 } }, 'the feed name ""'],
      ["a zero interval", { repos: { defaultIntervalSeconds: 0 } }, "the feed repos is invalid"],
      [
        "a minimum longer than the default",
        { repos: { defaultIntervalSeconds: 60, minIntervalSeconds: 120 } },
        "Make the minimum no longer than the default.",
      ],
      ["no feeds at all", {}, "declares no feeds, so the host would never poll it"],
      [
        "a default longer than one day",
        { repos: { defaultIntervalSeconds: 86_401 } },
        "the feed repos has a default interval of 86401 seconds",
      ],
    ];
    for (const [label, feeds, expected] of feedCases) {
      const status = await run(
        Effect.gen(function* () {
          const host = yield* PluginHost;
          yield* host.boot([buildEventSourcePlugin("acme", "acme", "acme.thing.done", { feeds })]);
          return yield* host.status("acme");
        }),
      );
      expect(readErroredMessage(status), label).toContain(expected);
    }

    const twoSources: Plugin = {
      ...buildEventSourcePlugin("acme", "acme", "acme.thing.done"),
      register: (host) =>
        Effect.forEach(
          ["first", "second"],
          (word) =>
            registerEventSource(host, {
              id: word,
              connectionType: "acme/acme",
              feeds: IDLE_FEEDS,
              open: IDLE_INGEST_OPEN,
              kinds: {
                [`acme.${word}.done`]: {
                  description: `Something happened: ${word}`,
                  schema: Schema.Struct({ url: Schema.String }),
                  availableToTriage: true,
                },
              },
            }),
          { discard: true },
        ),
    };

    const pluginCases: ReadonlyArray<readonly [string, Plugin, string, string]> = [
      [
        "missing events capability",
        buildEventSourcePlugin("acme", "acme", "acme.thing.done", {
          capabilities: ["event-sources"],
        }),
        "acme",
        `Add "events" to the manifest's capabilities.`,
      ],
      [
        "id with /",
        buildEventSourcePlugin("acme", "acme/feed", "acme.thing.done"),
        "acme",
        "The id cannot contain a / character",
      ],
      [
        "foreign connectionType",
        buildEventSourcePlugin("acme", "acme", "acme.thing.done", { connectionType: "bolt/bolt" }),
        "acme",
        "the event source acme is for the Connection type bolt/bolt, which another plugin owns",
      ],
      [
        "two sources for one connectionType",
        twoSources,
        "acme",
        "the event sources acme/first and acme/second are both for the Connection type acme/acme",
      ],
      [
        "core event kind task.created",
        buildEventSourcePlugin("task", "task", "task.created"),
        "task",
        "the event kind task.created is already declared by the core",
      ],
      [
        "core event kind cron.tick",
        buildEventSourcePlugin("cron", "cron", "cron.tick"),
        "cron",
        "the event kind cron.tick is already declared by the core",
      ],
    ];
    for (const [label, plugin, id, expected] of pluginCases) {
      const status = await run(
        Effect.gen(function* () {
          const host = yield* PluginHost;
          yield* host.boot([plugin]);
          return yield* host.status(id);
        }),
      );
      expect(readErroredMessage(status), label).toContain(expected);
    }
  });
});
