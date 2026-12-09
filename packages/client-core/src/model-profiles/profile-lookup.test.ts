/**
 * Tests the lookups of Model Profiles: the profile a project names, the
 * profile with an id, the profiles that hold an account and the projects a
 * profile serves.
 */
import { describe, expect, it } from "vitest";
import type { Project } from "@hercule/contract";
import {
  ANTHROPIC_IDENTITY,
  OPENAI_IDENTITY,
  buildModelProfile,
  buildProfileEntry,
  buildProfileSection,
} from "../providers.testing";
import {
  findModelProfileOrFirst,
  findProjectModelProfile,
  listAccountModelProfiles,
  listProjectsOfModelProfile,
} from "./profile-lookup";

const AT = "2026-09-05T09:00:00.000Z";

const MAIN = buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [])], {
  id: "profile-main",
  name: "Main",
});
const WORK = buildModelProfile(
  [
    buildProfileSection(OPENAI_IDENTITY, [buildProfileEntry(OPENAI_IDENTITY, "gpt-6")]),
    buildProfileSection(ANTHROPIC_IDENTITY, "pending"),
  ],
  { id: "profile-work", name: "Work" },
);

const buildProject = (id: string, fields: Partial<Project> = {}): Project => ({
  id,
  name: id,
  mcpServerIds: [],
  createdAt: AT,
  updatedAt: AT,
  ...fields,
});

describe("profile lookup helpers", () => {
  it("resolves project profiles, account profiles, fallback profiles, and projects per profile", () => {
    const projects = [
      buildProject("p-work", { modelProfileId: WORK.id }),
      buildProject("p-plain"),
      buildProject("p-gone", { modelProfileId: "profile-deleted" }),
    ];
    expect(findProjectModelProfile(projects, [MAIN, WORK], "p-work")).toBe(WORK);
    for (const [label, projectId] of [
      ["no profile", "p-plain"],
      ["deleted profile", "p-gone"],
      ["unknown project", "p-unknown"],
      ["null project", null],
    ] as const) {
      expect(findProjectModelProfile(projects, [MAIN, WORK], projectId), label).toBeUndefined();
    }

    expect(listAccountModelProfiles([MAIN, WORK], ANTHROPIC_IDENTITY.id)).toEqual([MAIN, WORK]);
    expect(listAccountModelProfiles([WORK, MAIN], ANTHROPIC_IDENTITY.id)).toEqual([WORK, MAIN]);
    expect(listAccountModelProfiles([MAIN, WORK], OPENAI_IDENTITY.id)).toEqual([WORK]);
    expect(listAccountModelProfiles([MAIN, WORK], "account-unknown")).toEqual([]);

    expect(findModelProfileOrFirst([MAIN, WORK], WORK.id)).toBe(WORK);
    for (const id of [undefined, "profile-deleted"]) {
      expect(findModelProfileOrFirst([MAIN, WORK], id), String(id)).toBe(MAIN);
    }
    expect(findModelProfileOrFirst([], "profile-main")).toBeUndefined();

    const byProfile = [
      buildProject("api", { modelProfileId: WORK.id }),
      buildProject("site", { modelProfileId: MAIN.id }),
      buildProject("docs"),
      buildProject("app", { modelProfileId: WORK.id }),
    ];
    expect(listProjectsOfModelProfile(byProfile, WORK.id).map(({ id }) => id)).toEqual([
      "api",
      "app",
    ]);
  });
});
