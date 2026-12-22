/**
 * What a Model Profile stores in its `body` column, and the pure changes made
 * to it. The profile's id, name and revision live in their own columns.
 *
 * A section whose `entries` is `null` is waiting for its account's first
 * Model Catalog read, which fills it with the Default Selection. A client
 * reads that as `selectionPending: true` with no entries.
 */
import * as Schema from "effect/Schema";
import { DismissedNewModel, Id, ModelProfileEntry } from "@hercule/contract";
import type { DefaultSelection } from "../provider-accounts";

/** One account's section as it is stored. */
export const StoredSection = Schema.Struct({
  providerAccountId: Id,
  harnessId: Schema.NullOr(Schema.String),
  entries: Schema.NullOr(Schema.Array(ModelProfileEntry)),
});

export type StoredSection = Schema.Schema.Type<typeof StoredSection>;

export const StoredProfileBody = Schema.Struct({
  accounts: Schema.Array(StoredSection),
  defaultEntry: Schema.NullOr(ModelProfileEntry),
  dismissedNewModels: Schema.Array(DismissedNewModel),
});

export type StoredProfileBody = Schema.Schema.Type<typeof StoredProfileBody>;

/** Returns the entries a Default Selection gives a section of the account: its models, in its order, in the section's harness. */
export const buildSelectionEntries = (
  providerAccountId: string,
  selection: DefaultSelection,
): ReadonlyArray<ModelProfileEntry> =>
  selection.models.map((model) => ({ providerAccountId, model, harnessId: null }));

/**
 * Returns the entry a profile takes as its default when a Default Selection
 * fills it and it had none: the selection's default model when the selection
 * holds it, else the first of the entries. `null` when there are no entries.
 */
export const pickSelectionDefault = (
  entries: ReadonlyArray<ModelProfileEntry>,
  selection: DefaultSelection,
): ModelProfileEntry | null =>
  entries.find((entry) => entry.model === selection.defaultModel) ?? entries[0] ?? null;

/** Returns whether two entries are the same row of the menu: same account, model and stored harness. */
export const isSameEntry = (left: ModelProfileEntry, right: ModelProfileEntry): boolean =>
  left.providerAccountId === right.providerAccountId &&
  left.model === right.model &&
  left.harnessId === right.harnessId;

/**
 * Returns the harness an entry runs in when it or its section names one: the
 * entry's own, else the section's. Returns `null` when neither does, which
 * means the entry follows the account's default harness.
 */
export const findNamedHarnessId = (
  entry: ModelProfileEntry,
  section: Pick<StoredSection, "harnessId">,
): string | null => entry.harnessId ?? section.harnessId;

/** Returns the entries of every section that has them, in menu order. */
export const listEntries = (body: StoredProfileBody): ReadonlyArray<ModelProfileEntry> =>
  body.accounts.flatMap((section) => section.entries ?? []);

/**
 * Returns the body without the account: its section and the models of it the
 * profile had dismissed. A default entry of the account moves to the first
 * remaining entry, or `null` when none remains. Returns `null` when the body
 * does not hold the account, so a caller can tell nothing changed.
 */
export const removeAccountFromBody = (
  body: StoredProfileBody,
  providerAccountId: string,
): StoredProfileBody | null => {
  if (!body.accounts.some((section) => section.providerAccountId === providerAccountId)) {
    return null;
  }
  const remaining: StoredProfileBody = {
    accounts: body.accounts.filter((section) => section.providerAccountId !== providerAccountId),
    defaultEntry: body.defaultEntry,
    dismissedNewModels: body.dismissedNewModels.filter(
      (dismissed) => dismissed.providerAccountId !== providerAccountId,
    ),
  };
  return body.defaultEntry?.providerAccountId === providerAccountId
    ? { ...remaining, defaultEntry: listEntries(remaining)[0] ?? null }
    : remaining;
};

/**
 * Returns the body with every pending section of the account filled with the
 * selection. When the body had no default entry, the first filled section's
 * entries give it one (`pickSelectionDefault`). Returns `null` when the
 * account has no pending section, so a caller can tell nothing changed.
 */
export const fillPendingSections = (
  body: StoredProfileBody,
  providerAccountId: string,
  selection: DefaultSelection,
): StoredProfileBody | null => {
  const isPending = (section: StoredSection): boolean =>
    section.providerAccountId === providerAccountId && section.entries === null;
  if (!body.accounts.some(isPending)) return null;
  const entries = buildSelectionEntries(providerAccountId, selection);
  return {
    ...body,
    accounts: body.accounts.map((section) =>
      isPending(section) ? { ...section, entries } : section,
    ),
    defaultEntry: body.defaultEntry ?? pickSelectionDefault(entries, selection),
  };
};

/**
 * Returns the body with models of the account replaced, in its entries, the
 * default entry and the dismissed models. `replacements` maps a stored model
 * id to its new one, and `defaultHarnessId` is the harness an entry runs in
 * when neither it nor its section names one. Of two entries that become the
 * same model in the same harness only the first is kept, because a profile
 * that lists a model twice cannot be saved. A default entry that was dropped
 * moves to the one kept. Returns `null` when the body holds none of the
 * models, so a caller can tell nothing changed.
 */
export const replaceModelsInBody = (
  body: StoredProfileBody,
  providerAccountId: string,
  defaultHarnessId: string,
  replacements: ReadonlyMap<string, string>,
): StoredProfileBody | null => {
  let changed = false;
  const replace = <Row extends { readonly providerAccountId: string; readonly model: string }>(
    row: Row,
  ): Row => {
    const model =
      row.providerAccountId === providerAccountId ? replacements.get(row.model) : undefined;
    if (model === undefined) return row;
    changed = true;
    return { ...row, model };
  };
  let defaultEntry = body.defaultEntry === null ? null : replace(body.defaultEntry);
  const accounts = body.accounts.map((section) => {
    if (section.entries === null || section.providerAccountId !== providerAccountId) {
      return section;
    }
    const runsSame = (left: ModelProfileEntry, right: ModelProfileEntry): boolean =>
      left.model === right.model &&
      (findNamedHarnessId(left, section) ?? defaultHarnessId) ===
        (findNamedHarnessId(right, section) ?? defaultHarnessId);
    const kept: Array<ModelProfileEntry> = [];
    for (const entry of section.entries.map(replace)) {
      const earlier = kept.find((one) => runsSame(one, entry));
      if (earlier === undefined) kept.push(entry);
      else if (defaultEntry !== null && isSameEntry(defaultEntry, entry)) defaultEntry = earlier;
    }
    return { ...section, entries: kept };
  });
  const dismissedNewModels = body.dismissedNewModels.map(replace);
  return changed ? { accounts, defaultEntry, dismissedNewModels } : null;
};

/**
 * Returns the models of the section that would appear twice if the account's
 * default harness became `defaultHarnessId`. An entry follows the account's
 * default harness only when neither it nor its section names a harness, and
 * such an entry then lands on an entry that names `defaultHarnessId` itself
 * for the same model. A section that names a harness is not moved by the
 * account's default.
 */
export const findModelsClashingOnDefaultHarness = (
  section: StoredSection,
  defaultHarnessId: string,
): ReadonlyArray<string> => {
  if (section.harnessId !== null || section.entries === null) return [];
  const namedHere = new Set(
    section.entries
      .filter((entry) => entry.harnessId === defaultHarnessId)
      .map((entry) => entry.model),
  );
  return section.entries
    .filter((entry) => entry.harnessId === null && namedHere.has(entry.model))
    .map((entry) => entry.model);
};
