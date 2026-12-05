/**
 * Tests what the migration that gives the shipped `assistant` and
 * `unrestricted` profiles their `review` grants does to profiles that already
 * exist. Seeding cannot do this: it inserts a profile only if it is absent.
 * The tests cover:
 *
 * - the two profiles without the grants, and `worker`, which gains none;
 * - the migration running a second time;
 * - a profile the user made;
 * - a custom profile the user gave the name of a shipped one.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { TestDatabaseWriter } from "../testing";
import { runMigrations } from "../migrate";
import { migrations } from "./index";
import reviewGrants from "./0141-review-grants";

const BEFORE = migrations.filter(([id]) => id < 141);
const THROUGH = migrations.filter(([id]) => id <= 141);

const at = "2026-12-01T00:00:00.000Z";

interface Seeded {
  readonly name: string;
  readonly grants: ReadonlyArray<string>;
  readonly shipped: boolean;
}

interface Read {
  readonly grants: ReadonlyArray<string>;
  readonly updatedAt: string;
}

/**
 * Returns the profiles after the migration has run. With `runAgain`, it runs
 * the migration a second time on the migrated database first.
 */
const seedAndMigrate = (
  seeded: ReadonlyArray<Seeded>,
  options: { readonly runAgain: boolean } = { runAgain: false },
): Promise<ReadonlyMap<string, Read>> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations(BEFORE);
      yield* Effect.forEach(
        seeded,
        (profile, index) =>
          sql`INSERT INTO permission_profiles (id, name, grants, shipped, created_at, updated_at)
            VALUES (unhex(${`0199e0e77b217000800000000000${String(index).padStart(4, "0")}`}),
                    ${profile.name}, ${JSON.stringify(profile.grants)},
                    ${profile.shipped ? 1 : 0}, ${at}, ${at})`,
      );
      yield* runMigrations(THROUGH);
      if (options.runAgain) yield* reviewGrants;
      const rows = yield* sql<{
        readonly name: string;
        readonly grants: string;
        readonly updated_at: string;
      }>`SELECT name, grants, updated_at FROM permission_profiles ORDER BY name`;
      return new Map(
        rows.map((row) => [
          row.name,
          { grants: JSON.parse(row.grants) as ReadonlyArray<string>, updatedAt: row.updated_at },
        ]),
      );
    }).pipe(Effect.provide(TestDatabaseWriter), Effect.orDie),
  );

/** The profiles an older build seeded, written the way that build wrote them. */
const SHIPPED: ReadonlyArray<Seeded> = [
  { name: "assistant", grants: ["session.read", "mcp.read"], shipped: true },
  { name: "worker", grants: ["task.read", "mcp.use"], shipped: true },
  { name: "unrestricted", grants: ["session.read", "permission.write"], shipped: true },
  { name: "reviewer", grants: ["session.read"], shipped: false },
];

describe("the review grants on shipped profiles seeded before they existed", () => {
  it.each([
    ["assistant", ["session.read", "mcp.read", "review.read", "review.write"]],
    ["unrestricted", ["session.read", "permission.write", "review.read", "review.write"]],
  ])(
    "gives the shipped %s profile both review grants and updates updated_at",
    async (name, grants) => {
      const profiles = await seedAndMigrate(SHIPPED);

      expect(profiles.get(name)?.grants).toEqual(grants);
      expect(profiles.get(name)?.updatedAt).not.toBe(at);
    },
  );

  it("gives the shipped worker profile nothing, because it holds no session.read", async () => {
    const profiles = await seedAndMigrate(SHIPPED);

    expect(profiles.get("worker")).toEqual({ grants: ["task.read", "mcp.use"], updatedAt: at });
  });

  it("adds nothing when the migration runs a second time", async () => {
    const profiles = await seedAndMigrate(SHIPPED, { runAgain: true });

    expect(profiles.get("assistant")?.grants).toEqual([
      "session.read",
      "mcp.read",
      "review.read",
      "review.write",
    ]);
  });

  it("adds only the missing grant to a profile that already has one", async () => {
    const profiles = await seedAndMigrate([
      { name: "unrestricted", grants: ["review.write"], shipped: true },
    ]);

    expect(profiles.get("unrestricted")?.grants).toEqual(["review.write", "review.read"]);
  });

  it("leaves a profile the user made, and custom profiles named like shipped ones, unchanged", async () => {
    const profiles = await seedAndMigrate([
      { name: "reviewer", grants: ["session.read"], shipped: false },
      { name: "assistant", grants: ["session.read"], shipped: false },
      { name: "unrestricted", grants: ["session.read"], shipped: false },
      { name: "everything", grants: ["session.read"], shipped: true },
    ]);

    for (const name of ["reviewer", "assistant", "unrestricted", "everything"]) {
      expect(profiles.get(name)).toEqual({ grants: ["session.read"], updatedAt: at });
    }
  });
});
