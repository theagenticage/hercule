/**
 * Tests the pure rules of Intake settings:
 *
 * - a plugin's choice and a Connection's choice are layered on the plugin's
 *   defaults, the Connection's winning;
 * - a write drops the entries that equal the level below, and refuses a kind
 *   the plugin does not declare;
 * - an entry for a kind the plugin no longer declares is ignored on read.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { IntakeOverrides, IntakeSettings } from "@hercule/contract";
import {
  applyIntakeOverrides,
  createPluginNotLoadedError,
  normalizeIntakeOverrides,
  NO_INTAKE_OVERRIDES,
} from "./settings";

/** What a plugin gives before the user chooses anything. */
const defaults: IntakeSettings = {
  eventKinds: [
    { kind: "pr.opened", description: "A pull request was opened.", on: true, level: "default" },
    { kind: "pr.labeled", description: "A label was added.", on: false, level: "default" },
  ],
  signalKinds: [
    {
      kind: "github/team-review-requested",
      label: "Team review requested",
      description: "A review was requested from your team.",
      matchFields: [{ name: "team", label: "Team" }],
      on: true,
      level: "default",
    },
    {
      kind: "github/review-requested",
      label: "Review requested",
      description: "A review was requested from you.",
      matchFields: [{ name: "repo", label: "Repository" }],
      on: true,
      level: "default",
    },
  ],
};

const noKinds: IntakeSettings = { eventKinds: [], signalKinds: [] };

const onOf = (
  settings: ReadonlyArray<{ readonly kind: string; readonly on: boolean; readonly level: string }>,
) => Object.fromEntries(settings.map(({ kind, on, level }) => [kind, `${on}@${level}`]));

describe("intake settings rules", () => {
  it("applyIntakeOverrides layers plugin and connection choices, preserves order/texts, and ignores removed or prototype keys", () => {
    const plugin = applyIntakeOverrides(
      defaults,
      {
        eventKinds: { "pr.labeled": true },
        signalKinds: { "github/team-review-requested": false },
      },
      "plugin",
    );
    expect(onOf(plugin.eventKinds)).toEqual({
      "pr.opened": "true@default",
      "pr.labeled": "true@plugin",
    });
    expect(onOf(plugin.signalKinds)).toEqual({
      "github/team-review-requested": "false@plugin",
      "github/review-requested": "true@default",
    });
    expect(plugin.eventKinds.map(({ kind }) => kind)).toEqual(["pr.opened", "pr.labeled"]);
    expect(plugin.signalKinds[0]).toMatchObject({
      label: "Team review requested",
      description: "A review was requested from your team.",
    });

    const work = applyIntakeOverrides(
      plugin,
      { eventKinds: {}, signalKinds: { "github/team-review-requested": true } },
      "connection",
    );
    const personal = applyIntakeOverrides(plugin, NO_INTAKE_OVERRIDES, "connection");
    expect(onOf(work.signalKinds)["github/team-review-requested"]).toBe("true@connection");
    expect(onOf(personal.signalKinds)["github/team-review-requested"]).toBe("false@plugin");

    expect(
      applyIntakeOverrides(
        defaults,
        { eventKinds: { "pr.removed": true }, signalKinds: { "github/removed": false } },
        "plugin",
      ),
    ).toEqual(defaults);

    const protoSafe = applyIntakeOverrides(
      {
        eventKinds: [{ kind: "toString", description: "", on: true, level: "default" }],
        signalKinds: [],
      },
      NO_INTAKE_OVERRIDES,
      "plugin",
    );
    expect(protoSafe.eventKinds[0]).toMatchObject({ on: true, level: "default" });
  });

  const normalize = (written: IntakeOverrides, below = defaults) =>
    Effect.runSyncExit(normalizeIntakeOverrides(written, below));

  const readValidationError = (exit: ReturnType<typeof normalize>) => {
    if (!Exit.isFailure(exit)) throw new Error("expected the write to be refused");
    const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
    if (failure === undefined) throw new Error("expected a typed failure");
    return failure.error;
  };

  it("normalizeIntakeOverrides stores diffs against the level below, drops matching/toggled/removed entries", () => {
    expect(
      normalize({
        eventKinds: { "pr.labeled": true },
        signalKinds: { "github/review-requested": false },
      }),
    ).toEqual(
      Exit.succeed({
        eventKinds: { "pr.labeled": true },
        signalKinds: { "github/review-requested": false },
      }),
    );

    expect(
      normalize({
        eventKinds: { "pr.opened": true, "pr.labeled": false },
        signalKinds: { "github/review-requested": true },
      }),
    ).toEqual(Exit.succeed({ eventKinds: {}, signalKinds: {} }));

    const plugin = applyIntakeOverrides(
      defaults,
      { eventKinds: { "pr.labeled": true }, signalKinds: {} },
      "plugin",
    );
    expect(normalize({ eventKinds: { "pr.labeled": true }, signalKinds: {} }, plugin)).toEqual(
      Exit.succeed({ eventKinds: {}, signalKinds: {} }),
    );
    expect(normalize({ eventKinds: { "pr.labeled": false }, signalKinds: {} }, plugin)).toEqual(
      Exit.succeed({ eventKinds: { "pr.labeled": false }, signalKinds: {} }),
    );

    const read = applyIntakeOverrides(
      defaults,
      { eventKinds: { "pr.removed": true, "pr.labeled": true }, signalKinds: {} },
      "plugin",
    );
    expect(read.eventKinds.map(({ kind }) => kind)).not.toContain("pr.removed");
    const written = Effect.runSync(
      normalizeIntakeOverrides(
        {
          eventKinds: Object.fromEntries(
            read.eventKinds.filter(({ level }) => level === "plugin").map((s) => [s.kind, s.on]),
          ),
          signalKinds: {},
        },
        defaults,
      ),
    );
    expect(written).toEqual({ eventKinds: { "pr.labeled": true }, signalKinds: {} });
  });

  it("normalizeIntakeOverrides refuses undeclared kinds with clear issues/choices, and createPluginNotLoadedError guides recovery", () => {
    const both = readValidationError(
      normalize({
        eventKinds: { "pr.unknown": true, "pr.other": true },
        signalKinds: { "github/unknown": false },
      }),
    ).error;
    expect(both.details.issues).toEqual([
      {
        path: ["intake", "eventKinds", "pr.unknown"],
        message: "pr.unknown is not an event kind of this plugin.",
      },
      {
        path: ["intake", "eventKinds", "pr.other"],
        message: "pr.other is not an event kind of this plugin.",
      },
      {
        path: ["intake", "signalKinds", "github/unknown"],
        message: "github/unknown is not a signal kind of this plugin.",
      },
    ]);
    expect(both.message).toBe(
      "The plugin does not declare pr.unknown, pr.other, github/unknown. " +
        "Choose event kinds from pr.opened, pr.labeled. " +
        "Choose signal kinds from github/team-review-requested, github/review-requested.",
    );

    const eventOnly = readValidationError(
      normalize({ eventKinds: { "pr.unknown": true }, signalKinds: {} }),
    ).error;
    expect(eventOnly.message).toBe(
      "The plugin does not declare pr.unknown. Choose event kinds from pr.opened, pr.labeled.",
    );

    const empty = readValidationError(
      normalize({ eventKinds: { "pr.opened": true }, signalKinds: {} }, noKinds),
    ).error;
    expect(empty.message).toContain("declares no event kinds");

    const notLoaded = createPluginNotLoadedError("github").error;
    expect(notLoaded.code).toBe("validation");
    expect(notLoaded.message).toContain("github failed to load");
    expect(notLoaded.message).toContain("restart the controller");
  });
});
