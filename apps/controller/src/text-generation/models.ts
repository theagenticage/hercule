/**
 * Works out which Provider Account, harness and model text generations run on
 * now, from the `textGeneration.model` setting, and which runners could make
 * the call there.
 *
 * - `off`: nothing runs.
 * - A chosen account and model: exactly that, in the chosen harness or else
 *   the account's default harness. If that harness cannot make text
 *   generations, nothing runs. It is never replaced by another account
 *   or harness, so a user who chose OpenAI never has a call quietly go to
 *   Anthropic.
 * - `automatic` (the default when the setting is unset): the oldest account
 *   (in the order they were added) that meets all of these:
 *   - its default harness is carried by this build, the account can run in it,
 *     and it makes text generations (as `decideTextGenerationHarness`
 *     decides);
 *   - its provider names a suggested text generation model that the
 *     account's Model Catalog holds;
 *   - it can run now on a runner able to make the call.
 *
 *   Choosing the model is visible, not hidden: Settings shows what
 *   `automatic` resolves to. When no account qualifies, the message names,
 *   for each account that could have, the first part it lacks: a model list,
 *   the suggested model in that list, or a runner.
 *
 * A runner could make the call when it is placeable (online, active, not
 * reserved), has negotiated the text generation capability, and can run the
 * account in the harness (`ProviderAccountRunners`). Which model to offer is a
 * question about the account, not about a runner: `automatic` picks a model
 * that the account's stored Model Catalog holds, and the runner choice then
 * ignores models. A catalog that was never read holds none, so an account is
 * skipped until its first read ends.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { findModelById, type ModelCatalog } from "@hercule/contract";
import { TEXT_GENERATION_CAPABILITY } from "@hercule/protocol";
import { decideTextGenerationHarness, PluginHost, type RegisteredProvider } from "../plugins";
import {
  describeProviderAccount,
  ModelCatalogs,
  ProviderAccountRunners,
  providerAccountRepository,
  type AccountRunners,
  type StoredProviderAccount,
} from "../provider-accounts";
import { runnerRepository, type PlacementCandidate } from "../runners";
import { Settings } from "../settings";

/**
 * What the setting resolves to now:
 *
 * - `off`: text generation is switched off.
 * - `resolved`: calls run on this account, harness and model. `runnerIds`
 *   lists the runners that could make the call, in no particular order. It is
 *   empty when a chosen model is offered by no such runner. `providerAccountName` is
 *   how a message names the account, such as "Anthropic · work".
 * - `unresolved`: no model can be used, and `message` explains why in words a
 *   user can act on. For example `automatic` found no match.
 *
 * Every variant carries `failureKey`, which names the setting value and what
 * it resolved to. The last failure is stored under it and shown only under
 * the same key. So a failure is hidden when the user chooses another model,
 * and also when `automatic` starts resolving to another account, harness or
 * model.
 */
export type TextGenerationTarget = { readonly failureKey: string } & TextGenerationChoice;

/** What a value of the setting resolves to, before it is tied to that value. */
type TextGenerationChoice =
  | { readonly _tag: "off" }
  | {
      readonly _tag: "resolved";
      readonly providerAccountId: string;
      readonly providerAccountName: string;
      readonly harnessId: string;
      readonly model: string;
      readonly runnerIds: ReadonlyArray<string>;
    }
  | { readonly _tag: "unresolved"; readonly message: string };

/**
 * Returns why `automatic` found no model.
 *
 * With no account that could qualify, it names the small models of the
 * providers that suggest one (such as "OpenAI's, Z.ai's or Anthropic's small
 * model") so the user knows which account to add. Otherwise it lists
 * `skipped`, why each such account was passed over, so the user sees the one
 * part that failed instead of a general hint.
 */
const buildNoAutomaticMatchMessage = (
  providers: ReadonlyArray<RegisteredProvider>,
  skipped: ReadonlyArray<string>,
): string => {
  if (skipped.length > 0) return `Automatic finds no model: ${skipped.join("; ")}`;
  const owners = providers
    .filter((provider) => provider.suggestedTextGenerationModel !== undefined)
    .map((provider) => `${provider.displayName}'s`);
  if (owners.length === 0) {
    return "Automatic finds no model, because no provider names a small model for it; pick a model in Settings › System";
  }
  const ownerList =
    owners.length === 1 ? owners[0]! : `${owners.slice(0, -1).join(", ")} or ${owners.at(-1)!}`;
  return `Automatic finds no model; add an account that offers ${ownerList} small model and can run on an up-to-date runner`;
};

/**
 * Returns why `automatic` passes over an account whose provider suggests
 * `model`, as one clause, or null when the account qualifies. It names the
 * first part that fails, in this order:
 *
 * - the account's Model Catalog was never read successfully, with the error
 *   of its last read when it has one (an account added before its sign-in
 *   is the common case);
 * - the catalog does not hold `model`;
 * - no runner able to take the call can run the account (`capableRunnerIds`
 *   is empty); `available` says why when no runner at all can run it.
 */
const explainAutomaticSkip = (
  name: string,
  model: string,
  catalog: Pick<ModelCatalog, "models" | "readAt" | "error"> | undefined,
  available: AccountRunners,
  capableRunnerIds: ReadonlyArray<string>,
): string | null => {
  if (catalog === undefined || catalog.readAt === null) {
    const error = catalog?.error ?? null;
    return error === null
      ? `${name} has no model list yet`
      : `${name} has no model list yet (${error.replace(/\.$/, "")})`;
  }
  if (findModelById(catalog.models, model) === undefined) {
    return `${name}'s model list doesn't include ${model}`;
  }
  if (capableRunnerIds.length === 0) {
    return (
      available.noRunnerMessage ?? `no up-to-date runner can run ${name} with the model ${model}`
    );
  }
  return null;
};

const CHOSEN_ACCOUNT_GONE =
  "the provider account chosen for text generation was deleted; choose another in Settings";

const TEXT_GENERATION_OFF_REASON = "text generation is off in Settings";

/**
 * Returns why no text generation can run on the target, as one short clause
 * a user can act on. The reason is:
 *
 * - for `off`: that text generation is switched off in Settings;
 * - for `unresolved`: the target's own message;
 * - for `resolved`: that no runner able to take the call can run the
 *   account with the model. So call it for a resolved target only when its
 *   `runnerIds` is empty.
 */
export const explainTextGenerationUnavailable = (target: TextGenerationTarget): string => {
  switch (target._tag) {
    case "off":
      return TEXT_GENERATION_OFF_REASON;
    case "unresolved":
      return target.message;
    case "resolved":
      return `no up-to-date runner can run ${target.providerAccountName} with the model ${target.model}`;
  }
};

/**
 * Returns why no text generation can run on the target now, or null when a
 * runner could take a call: the target resolves and at least one runner
 * offers its model. Otherwise returns `explainTextGenerationUnavailable`.
 *
 * The status in `controller.read`, the run engine's check before a text
 * generation step calls, and the error of a call that could not be placed
 * all use this one rule, so they never disagree.
 */
export const buildTextGenerationUnavailableReason = (
  target: TextGenerationTarget,
): string | null =>
  target._tag === "resolved" && target.runnerIds.length > 0
    ? null
    : explainTextGenerationUnavailable(target);

/**
 * Checks whether a runner can be asked for a text generation at all: it is
 * placeable (online, active, not reserved) and negotiated the text generation
 * capability at its last hello.
 */
const canTakeTextGeneration = (candidate: PlacementCandidate): boolean =>
  candidate.placeable && candidate.capabilities.includes(TEXT_GENERATION_CAPABILITY);

const make = Effect.gen(function* () {
  const settings = yield* Settings;
  const accounts = yield* providerAccountRepository;
  const catalogs = yield* ModelCatalogs;
  const runners = yield* runnerRepository;
  const accountRunners = yield* ProviderAccountRunners;
  const host = yield* PluginHost;
  /** Reads the ids of the runners that can be asked for a text generation. */
  const readCapableRunnerIds = Effect.map(
    runners.listPlacementCandidates(),
    (candidates) => new Set(candidates.filter(canTakeTextGeneration).map((one) => one.id)),
  );

  /**
   * Keeps the runners where the account can run (`runnerIds`) that can also be
   * asked for a text generation.
   */
  const filterCapableRunners = (
    runnerIds: ReadonlyArray<string>,
    capable: ReadonlySet<string>,
  ): ReadonlyArray<string> => runnerIds.filter((runnerId) => capable.has(runnerId));

  /**
   * Resolves one account in one harness (the account's default when
   * `harnessId` is absent) and a model to a target. An account that cannot
   * make text generations in the harness (it cannot run there, or the harness
   * makes no text generations) is `unresolved`, with the reason in the message.
   */
  const resolveProviderAccountModel = (
    account: StoredProviderAccount,
    harnessId: string | undefined,
    model: string,
  ): Effect.Effect<TextGenerationChoice, SqlError> =>
    Effect.gen(function* () {
      const providers = yield* host.providers();
      const providerAccountName = describeProviderAccount(account, providers);
      const choice = decideTextGenerationHarness(
        providers,
        yield* host.harnesses(),
        account,
        harnessId,
      );
      if (choice._tag === "refused") {
        return {
          _tag: "unresolved",
          message: `${providerAccountName} cannot be the text generation model: ${choice.reason}`,
        } as const;
      }
      const [available] = yield* accountRunners.listMany([
        { providerAccountId: account.id, harnessId: choice.harness.id },
      ]);
      return {
        _tag: "resolved",
        providerAccountId: account.id,
        providerAccountName,
        harnessId: choice.harness.id,
        model,
        runnerIds: filterCapableRunners(available!.runnerIds, yield* readCapableRunnerIds),
      } as const;
    });

  /**
   * Finds the first account, oldest first, that meets the `automatic` rule in
   * the file header. An account that fails any part of it is skipped.
   *
   * Reads the accounts, the catalogs and the runners once, then decides in
   * memory, so the number of queries does not grow with the number of
   * accounts.
   */
  const resolveAutomatic: Effect.Effect<TextGenerationChoice, SqlError> = Effect.gen(function* () {
    const providers = yield* host.providers();
    const harnesses = yield* host.harnesses();
    const candidates = [];
    for (const account of yield* accounts.list()) {
      const choice = decideTextGenerationHarness(providers, harnesses, account);
      if (choice._tag === "refused") continue;
      const model = choice.provider.suggestedTextGenerationModel;
      if (model === undefined) continue;
      candidates.push({ account, harnessId: choice.harness.id, model });
    }
    const available = yield* accountRunners.listMany(
      candidates.map(({ account, harnessId }) => ({ providerAccountId: account.id, harnessId })),
    );
    const stored = yield* catalogs.listCatalogs();
    const capable = yield* readCapableRunnerIds;
    const skipped: Array<string> = [];
    for (const [index, { account, harnessId, model }] of candidates.entries()) {
      const providerAccountName = describeProviderAccount(account, providers);
      const runnerIds = filterCapableRunners(available[index]!.runnerIds, capable);
      const skip = explainAutomaticSkip(
        providerAccountName,
        model,
        stored.find((one) => one.providerAccountId === account.id),
        available[index]!,
        runnerIds,
      );
      if (skip !== null) {
        skipped.push(skip);
        continue;
      }
      return {
        _tag: "resolved",
        providerAccountId: account.id,
        providerAccountName,
        harnessId,
        model,
        runnerIds,
      } as const;
    }
    return {
      _tag: "unresolved",
      message: buildNoAutomaticMatchMessage(providers, skipped),
    } as const;
  });

  return {
    /**
     * Resolves the setting to what text generations run on now. A resolved
     * target carries the account, the harness and the runners that could
     * make the call, so the caller does not read them again. Reads the
     * stored snapshots and never probes a runner, so a sign-in that expired
     * since the last probe still resolves; the call then fails with an
     * explanation. Fails only when the database cannot be read.
     */
    resolve: (): Effect.Effect<TextGenerationTarget, SqlError> =>
      Effect.gen(function* () {
        const setting = (yield* settings.all())["textGeneration.model"] ?? "automatic";
        const choice: TextGenerationChoice = yield* Effect.gen(function* () {
          if (setting === "off") return { _tag: "off" } as const;
          if (setting === "automatic") return yield* resolveAutomatic;
          const chosen = yield* accounts.one(setting.providerAccountId);
          if (Option.isNone(chosen)) {
            return { _tag: "unresolved", message: CHOSEN_ACCOUNT_GONE } as const;
          }
          return yield* resolveProviderAccountModel(chosen.value, setting.harnessId, setting.model);
        });
        const ran =
          choice._tag === "resolved"
            ? {
                providerAccountId: choice.providerAccountId,
                harnessId: choice.harnessId,
                model: choice.model,
              }
            : null;
        return { ...choice, failureKey: JSON.stringify({ setting, ran }) };
      }),
  };
});

/** The text generation model, as the setting resolves it. */
export class TextGenerationModels extends Context.Service<
  TextGenerationModels,
  Effect.Success<typeof make>
>()("hercule/controller/text-generation/TextGenerationModels") {}

export const TextGenerationModelsLayer: Layer.Layer<
  TextGenerationModels,
  never,
  SqlClient.SqlClient | Settings | PluginHost | ProviderAccountRunners | ModelCatalogs
> = Layer.effect(TextGenerationModels)(make);
