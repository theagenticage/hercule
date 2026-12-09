import { describe, expect, it } from "vitest";
import { ALL_GRANTS, GRANT_FAMILIES, type Grant } from "@hercule/contract";
import {
  applyGrantChange,
  chooseNewProfileName,
  describeProfileAgents,
  describeProfileInUse,
  describeUnrestrictedGrantChange,
  formatGrantVerb,
  GRANT_FAMILY_TEXT,
  groupAgentsByProfile,
  isUnrestrictedProfile,
  readGrantFamily,
  sortProfiles,
  type ProfileAgent,
} from "./permission-profiles";

const agent = (name: string, kind: ProfileAgent["kind"] = "agent", id = name): ProfileAgent => ({
  id,
  name,
  kind,
});

describe("permission profiles", () => {
  it("keeps GRANT_FAMILY_TEXT aligned with GRANT_FAMILIES, formats grant verbs/families, and updates grant lists in contract order", () => {
    expect(Object.keys(GRANT_FAMILY_TEXT)).toEqual(Object.keys(GRANT_FAMILIES));
    for (const [family, { label, hint }] of Object.entries(GRANT_FAMILY_TEXT)) {
      expect(label, family).not.toBe("");
      expect(hint.endsWith("."), family).toBe(true);
    }

    expect(formatGrantVerb("read")).toBe("Read");
    expect(formatGrantVerb("audit")).toBe("Audit");
    expect(readGrantFamily("task.delete")).toBe("task");
    expect(readGrantFamily("infra.write")).toBe("infra");

    expect(
      applyGrantChange(["task.read", "run.read"], { grant: "task.update", held: true }),
    ).toEqual(["task.read", "task.update", "run.read"]);
    expect(
      applyGrantChange(["task.read", "task.update", "run.read"], {
        grant: "task.update",
        held: false,
      }),
    ).toEqual(["task.read", "run.read"]);
    expect(applyGrantChange(["task.read"], { grant: "task.read", held: true })).toEqual([
      "task.read",
    ]);
    expect(applyGrantChange(["task.read"], { grant: "run.read", held: false })).toEqual([
      "task.read",
    ]);
    const shuffled: Grant[] = ["secret.read", "task.read", "secret.read"];
    expect(applyGrantChange(shuffled, { grant: "workflow.read", held: true })).toEqual([
      "task.read",
      "workflow.read",
      "secret.read",
    ]);

    const all = ALL_GRANTS.reduce<ReadonlyArray<Grant>>(
      (held, grant) => applyGrantChange(held, { grant, held: true }),
      [],
    );
    expect(all).toEqual(ALL_GRANTS);
    expect(
      ALL_GRANTS.reduce((held, grant) => applyGrantChange(held, { grant, held: false }), all),
    ).toEqual([]);
  });

  it("chooses unique new profile names, sorts profiles, and detects unrestricted profile changes", () => {
    expect(chooseNewProfileName([])).toBe("New profile");
    expect(chooseNewProfileName([{ name: "Reviewer" }])).toBe("New profile");
    expect(chooseNewProfileName([{ name: "New profile" }])).toBe("New profile 2");
    expect(chooseNewProfileName([{ name: "New profile" }, { name: "New profile 3" }])).toBe(
      "New profile 2",
    );
    expect(
      chooseNewProfileName([
        { name: "New profile" },
        { name: "New profile 2" },
        { name: "New profile 3" },
      ]),
    ).toBe("New profile 4");
    expect(chooseNewProfileName([{ name: "new profile" }])).toBe("New profile");

    const profile = (id: string, name: string, shipped: boolean) => ({ id, name, shipped });
    expect(
      sortProfiles([
        profile("1", "Reviewer", false),
        profile("2", "worker", true),
        profile("3", "Releaser", false),
        profile("4", "assistant", true),
      ]).map(({ name }) => name),
    ).toEqual(["assistant", "worker", "Releaser", "Reviewer"]);

    const tied = [profile("b", "Same", false), profile("a", "Same", false)];
    expect(sortProfiles(tied).map(({ id }) => id)).toEqual(["a", "b"]);
    expect(tied.map(({ id }) => id)).toEqual(["b", "a"]);

    expect(isUnrestrictedProfile({ name: "unrestricted", shipped: true })).toBe(true);
    expect(isUnrestrictedProfile({ name: "worker", shipped: true })).toBe(false);
    expect(isUnrestrictedProfile({ name: "unrestricted", shipped: false })).toBe(false);

    expect(
      describeUnrestrictedGrantChange("unrestricted", { grant: "task.delete", held: false }),
    ).toBe("This takes Delete on Tasks away from unrestricted.");
    expect(
      describeUnrestrictedGrantChange("unrestricted", { grant: "infra.write", held: true }),
    ).toBe("This gives Write on Machines back to unrestricted.");
    expect(
      describeUnrestrictedGrantChange("unrestricted", { grant: "skill.apply", held: true }),
    ).toBe("This gives Apply on Skills to unrestricted.");
    expect(
      describeUnrestrictedGrantChange("unrestricted", { grant: "mcp.manage", held: true }),
    ).toBe("This gives Manage on MCP servers to unrestricted.");
  });

  it("groups agents by profile and describes profile usage", () => {
    const grouped = groupAgentsByProfile(
      [
        { id: "a2", name: "pr-review", permissionProfileId: "p1" },
        { id: "a1", name: "fix-step", permissionProfileId: "p1" },
        { id: "a3", name: "triage-step", permissionProfileId: "p2" },
      ],
      [
        { id: "s2", name: "Milo", permissionProfileId: "p1" },
        { id: "s1", name: "Ada", permissionProfileId: "p1" },
      ],
    );
    expect(grouped.get("p1")).toEqual([
      { id: "s1", name: "Ada", kind: "assistant" },
      { id: "s2", name: "Milo", kind: "assistant" },
      { id: "a1", name: "fix-step", kind: "agent" },
      { id: "a2", name: "pr-review", kind: "agent" },
    ]);
    expect(grouped.get("p2")).toEqual([{ id: "a3", name: "triage-step", kind: "agent" }]);
    expect([
      ...groupAgentsByProfile([], [{ id: "s1", name: "Ada", permissionProfileId: "p1" }]).keys(),
    ]).toEqual(["p1"]);
    expect(groupAgentsByProfile([], []).size).toBe(0);
    expect(
      groupAgentsByProfile(
        [
          { id: "b", name: "same", permissionProfileId: "p1" },
          { id: "a", name: "same", permissionProfileId: "p1" },
        ],
        [],
      )
        .get("p1")
        ?.map((each) => each.id),
    ).toEqual(["a", "b"]);

    expect(describeProfileAgents([])).toBe("Nothing");
    expect(describeProfileAgents([agent("Milo")])).toBe("Milo");
    expect(describeProfileAgents([agent("Milo"), agent("pr-review")])).toBe("Milo, pr-review");
    expect(describeProfileAgents([agent("Milo"), agent("pr-review"), agent("a")])).toBe(
      "Milo, pr-review and 1 more",
    );
    expect(
      describeProfileAgents([
        agent("Milo"),
        agent("pr-review"),
        agent("a"),
        agent("b"),
        agent("c"),
      ]),
    ).toBe("Milo, pr-review and 3 more");

    expect(describeProfileInUse([])).toBeNull();
    expect(describeProfileInUse([agent("Milo")])).toBe(
      "Milo uses it. Move it to another profile first.",
    );
    expect(describeProfileInUse([agent("Milo"), agent("pr-review")])).toBe(
      "Milo and pr-review use it. Move them to another profile first.",
    );
    expect(
      describeProfileInUse([agent("Milo"), agent("pr-review"), agent("a"), agent("b"), agent("c")]),
    ).toBe("Milo, pr-review and 3 more use it. Move them to another profile first.");
    expect(describeProfileInUse([agent("Milo"), agent("pr-review"), agent("a")])).toBe(
      "Milo, pr-review and 1 more use it. Move them to another profile first.",
    );
  });
});
