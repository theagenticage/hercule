/**
 * Computes what a new thread starts with.
 * The model comes from the first of these that applies:
 *
 * - in a project that names a Model Profile, the entry of the Recent list that
 *   profile holds, else the profile's default entry;
 * - the `thread.*` settings the user has set;
 * - the first Model Profile's default entry.
 *
 * Built-in defaults fill the rest. The rule is written once here
 * because two screens use it: the composer prefills a new thread from it, and
 * Settings > Threads shows it as the form's state. Two copies of a rule drift
 * apart.
 *
 * "Nothing picked" is always `null`, never an empty string. That happens when:
 *
 * - no account exists;
 * - no runner is ready for the picked account;
 * - the Model Profile has no entry and no model is stored;
 * - no profile has been created.
 *
 * The caller decides what to do (dim the field, disable Send); it never gets
 * an empty id that the API would reject.
 */
import type {
  AccessMode,
  ModelProfile,
  Profile,
  Project,
  ProviderAccount,
  ResolvedModelProfileEntry,
  Runner,
  SettingsState,
} from "@hercule/contract";
import { findSnapshotModel } from "@hercule/contract";
import {
  buildProfileEntryKey,
  findAccountDefaultEntry,
  findProfileDefaultEntry,
  isSameProfileEntry,
  listProfileEntries,
} from "../model-profiles/profile-entries";
import { findProjectModelProfile } from "../model-profiles/profile-lookup";
import type { ThreadConfig } from "./config";
import type { RecentModel } from "./recent";
import { resolveThreadHarnessId } from "../provider-accounts";
import { findDefaultProviderAccountId } from "./default-provider-account";
import { buildRunnerMenu } from "./runner-menu";

const DEFAULT_PROFILE_NAME = "unrestricted";
const DEFAULT_ACCESS_MODE: AccessMode = "approval-required";

export interface ThreadDefaults {
  readonly providerAccountId: string | null;
  /** The qualified harness id the thread runs in; `null` runs it in the account's default harness. */
  readonly harnessId: string | null;
  readonly model: string | null;
  readonly accessMode: AccessMode;
  readonly runnerId: string | null;
  readonly profileId: string | null;
}

/** The account, harness and model a new thread starts on, before a runner is chosen for it. */
interface StartingEntry {
  readonly account: ProviderAccount | undefined;
  /** The qualified harness id, or `null` for the account's default harness. */
  readonly harnessId: string | null;
  readonly model: string | null;
}

/**
 * The Model Profile a project names and the entries the user picked lately,
 * which together decide where a new thread in that project starts.
 */
interface ProjectStart {
  readonly modelProfile: ModelProfile;
  /** The entries the user picked, newest first. */
  readonly recent: readonly RecentModel[];
}

/**
 * Returns the starting entry that runs the profile `entry` on `account`, in
 * the harness the entry resolved to, so the thread runs where the menu showed.
 */
const buildStartingEntry = (
  account: ProviderAccount,
  entry: ResolvedModelProfileEntry,
): StartingEntry => ({ account, harnessId: entry.resolvedHarnessId, model: entry.model });

/**
 * Returns the entry a new thread in a project with a profile starts on: the
 * newest entry of `recent` that the profile holds, else the profile's default
 * entry. Returns `undefined` when the profile holds no entry to start on, or
 * the entry's account no longer exists, and then the thread default applies.
 */
const chooseProjectStartingEntry = (
  accounts: readonly ProviderAccount[],
  { modelProfile, recent }: ProjectStart,
): StartingEntry | undefined => {
  const entries = listProfileEntries(modelProfile);
  const picked = recent
    .map((pick) => entries.find((entry) => isSameProfileEntry(buildProfileEntryKey(entry), pick)))
    .find((entry) => entry !== undefined);
  const entry = picked ?? findProfileDefaultEntry(modelProfile);
  const account = accounts.find((each) => each.id === entry?.providerAccountId);
  return entry === undefined || account === undefined
    ? undefined
    : buildStartingEntry(account, entry);
};

/**
 * Returns the account, harness and model a new thread starts on:
 *
 * - in a project that names a profile, the entry
 *   `chooseProjectStartingEntry` returns, when it returns one;
 * - otherwise the thread default, which is the first of these that applies.
 *   The stored `thread.*` settings, when the stored account still exists. A
 *   stored harness and model belong to the stored account. With no stored
 *   model, the open profile's entry for that account applies. When nothing
 *   is stored, or the stored account is gone, the open profile's default
 *   entry applies. A model stored without an account is ignored, because it
 *   belonged to no account that exists. When there is no such entry, the
 *   first account that is ready, with no model.
 *
 * A stored model that is an alias, such as `opus`, becomes the exact model it
 * names, because a thread keeps the model it was started with.
 *
 * A stored model that no profile holds is still the user's choice. It stays
 * picked and the menu shows it is not offered, rather than silently replacing
 * it with another model.
 */
const chooseStartingEntry = (
  settingsUser: SettingsState["user"],
  accounts: readonly ProviderAccount[],
  openProfile: ModelProfile | undefined,
  projectStart: ProjectStart | undefined,
): StartingEntry => {
  const projectEntry =
    projectStart === undefined ? undefined : chooseProjectStartingEntry(accounts, projectStart);
  if (projectEntry !== undefined) return projectEntry;
  const storedAccount = accounts.find(
    (each) => each.id === settingsUser["thread.providerAccountId"],
  );
  if (storedAccount !== undefined) {
    const storedModel = settingsUser["thread.model"];
    if (storedModel !== undefined) {
      const harnessId = resolveThreadHarnessId(
        storedAccount,
        settingsUser["thread.harnessId"] ?? null,
      );
      return {
        account: storedAccount,
        harnessId: settingsUser["thread.harnessId"] ?? null,
        model: findSnapshotModel(storedAccount, harnessId, storedModel)?.slug ?? storedModel,
      };
    }
    const entry =
      openProfile === undefined
        ? undefined
        : findAccountDefaultEntry(openProfile, storedAccount.id);
    return entry === undefined
      ? { account: storedAccount, harnessId: settingsUser["thread.harnessId"] ?? null, model: null }
      : buildStartingEntry(storedAccount, entry);
  }
  const entry = openProfile === undefined ? undefined : findProfileDefaultEntry(openProfile);
  const entryAccount = accounts.find((each) => each.id === entry?.providerAccountId);
  if (entry !== undefined && entryAccount !== undefined)
    return buildStartingEntry(entryAccount, entry);
  return {
    account: accounts.find((each) => each.id === findDefaultProviderAccountId(accounts)),
    harnessId: null,
    model: null,
  };
};

/**
 * Returns the account, harness and model a new thread outside a project
 * starts on, by the rule of `computeThreadDefaults`: what an Agent made "as
 * new Threads start", such as triage's, runs on.
 */
export const computeThreadStart = ({
  settingsUser,
  accounts,
  modelProfiles,
}: {
  readonly settingsUser: SettingsState["user"];
  readonly accounts: readonly ProviderAccount[];
  /** The user's Model Profiles; the first is the open one. */
  readonly modelProfiles: readonly ModelProfile[];
}): Pick<ThreadDefaults, "providerAccountId" | "harnessId" | "model"> => {
  const { account, harnessId, model } = chooseStartingEntry(
    settingsUser,
    accounts,
    modelProfiles[0],
    undefined,
  );
  return { providerAccountId: account?.id ?? null, harnessId, model };
};

/** What `computeThreadDefaults` reads. */
interface ThreadDefaultsInput {
  readonly settingsUser: SettingsState["user"];
  readonly accounts: readonly ProviderAccount[];
  readonly runners: readonly Runner[];
  readonly profiles: readonly Profile[];
  readonly thisMacRunnerId: string | null;
  /** The user's Model Profiles; the first is the open one. */
  readonly modelProfiles: readonly ModelProfile[];
  /**
   * Given for a thread in a project that names a profile. It decides the model
   * before the settings do.
   */
  readonly projectStart?: ProjectStart | undefined;
}

/**
 * Returns the defaults for a new thread, from the user's settings, the open
 * Model Profile (the first one) and the available runners.
 */
export const computeThreadDefaults = ({
  settingsUser,
  accounts,
  runners,
  profiles,
  thisMacRunnerId,
  modelProfiles,
  projectStart,
}: ThreadDefaultsInput): ThreadDefaults => {
  const { account, harnessId, model } = chooseStartingEntry(
    settingsUser,
    accounts,
    modelProfiles[0],
    projectStart,
  );
  const runnerId =
    account === undefined
      ? null
      : buildRunnerMenu(
          runners,
          thisMacRunnerId,
          account,
          resolveThreadHarnessId(account, harnessId),
        ).defaultRunnerId;

  return {
    providerAccountId: account?.id ?? null,
    harnessId,
    model,
    accessMode: settingsUser["thread.accessMode"] ?? DEFAULT_ACCESS_MODE,
    runnerId,
    profileId:
      settingsUser["thread.profileId"] ??
      profiles.find((profile) => profile.name === DEFAULT_PROFILE_NAME)?.id ??
      profiles[0]?.id ??
      null,
  };
};

/**
 * Returns what a Draft Thread runs with before the user picks anything: the
 * defaults of `computeThreadDefaults`, no model options, the draft's project,
 * and the workspace it joins. When the project names a Model Profile that
 * still exists, the model is the newest entry of `recent` that the profile
 * holds, else the profile's default entry. `workspaceId` is `null` for a draft that joins
 * no workspace; the composer then opens it where the stored `thread.workspace`
 * setting says, which the config carries along.
 *
 * Call it on every render rather than keeping the result, so a catalog that
 * changes while the draft is open, such as after a sign-in, fills in
 * whatever the user has not picked.
 */
export const buildDraftConfig = ({
  settingsUser,
  accounts,
  runners,
  profiles,
  thisMacRunnerId,
  modelProfiles,
  projects,
  recent,
  projectId,
  workspaceId,
}: {
  readonly settingsUser: SettingsState["user"];
  readonly accounts: readonly ProviderAccount[];
  readonly runners: readonly Runner[];
  readonly profiles: readonly Profile[];
  readonly thisMacRunnerId: string | null;
  readonly modelProfiles: readonly ModelProfile[];
  readonly projects: readonly Project[];
  /** The entries the user picked, newest first. */
  readonly recent: readonly RecentModel[];
  readonly projectId: string | null;
  readonly workspaceId: string | null;
}): ThreadConfig => {
  const modelProfile = findProjectModelProfile(projects, modelProfiles, projectId);
  return {
    ...computeThreadDefaults({
      settingsUser,
      accounts,
      runners,
      profiles,
      thisMacRunnerId,
      modelProfiles,
      projectStart: modelProfile === undefined ? undefined : { modelProfile, recent },
    }),
    options: {},
    projectId,
    workspace: workspaceId === null ? null : { kind: "existing", workspaceId },
    preferredWorkspace: settingsUser["thread.workspace"] ?? null,
  };
};
