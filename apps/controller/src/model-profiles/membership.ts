/**
 * The Model Profiles side of the `ModelProfileMembership` port that Provider
 * Accounts declares: what a profile does when an account is deleted and when
 * a Model Catalog read of the account lands.
 *
 * It works on the rows alone. It does not use the Model Profile service, so
 * Provider Accounts can depend on it without a cycle between the two layers.
 * Every method runs inside the caller's transaction. Those that change
 * profiles raise the revision of each profile they change by one, so a client
 * holding the old revision is refused `conflict` and reads the profile again.
 * `findDefaultHarnessClashes` only reads.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { SYSTEM_ACTOR } from "../actor";
import { nowIso } from "../db";
import { AuditLog } from "../events";
import { ModelProfileMembership, type DefaultHarnessClash } from "../provider-accounts";
import {
  fillPendingSections,
  findModelsClashingOnDefaultHarness,
  removeAccountFromBody,
  replaceModelsInBody,
} from "./profile-body";
import { modelProfileRepository } from "./repository";

const make = Effect.gen(function* () {
  const profiles = yield* modelProfileRepository;
  const audit = yield* AuditLog;

  return ModelProfileMembership.of({
    /**
     * Takes the account out of every profile: its section, its dismissed
     * models, and a default entry that was its own (the first remaining entry
     * becomes the default, or none when nothing remains).
     */
    removeProviderAccount: (providerAccountId) =>
      Effect.gen(function* () {
        const at = yield* nowIso;
        for (const profile of yield* profiles.list()) {
          const body = removeAccountFromBody(profile.body, providerAccountId);
          if (body !== null) yield* profiles.save(profile.id, { name: profile.name, body, at });
        }
      }).pipe(Effect.catchTag("SchemaError", Effect.die)),

    /**
     * Replaces models of the account by the rules of `replaceModelsInBody`,
     * then fills its waiting sections (`fillPendingSections`), and saves each
     * changed profile once. No one asked for a replacement, so its audit
     * entry names the system.
     */
    applyCatalog: (account, { replacements, selection }) =>
      Effect.gen(function* () {
        const at = yield* nowIso;
        for (const profile of yield* profiles.list()) {
          const replaced = replaceModelsInBody(
            profile.body,
            account.id,
            account.defaultHarnessId,
            replacements,
          );
          const filled =
            selection === null
              ? null
              : fillPendingSections(replaced ?? profile.body, account.id, selection);
          const body = filled ?? replaced;
          if (body === null) continue;
          yield* profiles.save(profile.id, { name: profile.name, body, at });
          if (replaced === null) continue;
          yield* audit.append({
            kind: "modelProfile.updated",
            actor: SYSTEM_ACTOR,
            payload: {
              modelProfileId: profile.id,
              revision: profile.revision + 1,
              name: profile.name,
            },
            record: { topic: "provider", id: profile.id },
            at,
          });
        }
      }).pipe(Effect.catchTag("SchemaError", Effect.die)),

    /**
     * Lists, for each profile, the models of the account's sections that
     * would appear twice in a section if `defaultHarnessId` became the
     * account's default harness.
     */
    findDefaultHarnessClashes: (providerAccountId, defaultHarnessId) =>
      Effect.gen(function* () {
        const clashes: Array<DefaultHarnessClash> = [];
        for (const profile of yield* profiles.list()) {
          for (const section of profile.body.accounts) {
            if (section.providerAccountId !== providerAccountId) continue;
            for (const model of findModelsClashingOnDefaultHarness(section, defaultHarnessId)) {
              clashes.push({ profileName: profile.name, model });
            }
          }
        }
        return clashes;
      }).pipe(Effect.catchTag("SchemaError", Effect.die)),
  });
});

export const ModelProfileMembershipLayer: Layer.Layer<
  ModelProfileMembership,
  never,
  SqlClient.SqlClient | AuditLog
> = Layer.effect(ModelProfileMembership)(make);
