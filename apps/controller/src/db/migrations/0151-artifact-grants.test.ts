/**
 * Tests what the migration that gives the shipped profiles their `artifact`
 * grants does to profiles that already exist. Seeding cannot do this: it
 * inserts a profile only if it is absent.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { TestDatabaseWriter } from "../testing";
import { runMigrations } from "../migrate";
import { migrations } from "./index";
import artifactGrants from "./0151-artifact-grants";

const BEFORE = migrations.filter(([id]) => id < 151);
const THROUGH = migrations.filter(([id]) => id <= 151);

const at = "2026-12-01T00:00:00.000Z";

interface Seeded {
  readonly name: string;
  readonly grants: ReadonlyArray<string>;
  readonly shipped: boolean;
}

/** Seeds `seeded` before the migration, migrates, and returns each profile's grants by name. */
const seedAndMigrate = (
  seeded: ReadonlyArray<Seeded>,
  options: { readonly runAgain: boolean } = { runAgain: false },
): Promise<ReadonlyMap<string, ReadonlyArray<string>>> =>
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
      if (options.runAgain) yield* artifactGrants;
      const rows = yield* sql<{ readonly name: string; readonly grants: string }>`
        SELECT name, grants FROM permission_profiles`;
      return new Map(
        rows.map((row) => [row.name, JSON.parse(row.grants) as ReadonlyArray<string>]),
      );
    }).pipe(Effect.provide(TestDatabaseWriter), Effect.orDie),
  );

describe("the artifact grants on shipped profiles seeded before they existed", () => {
  it.each(["assistant", "worker", "unrestricted"])(
    "gives the shipped %s profile both artifact grants, once",
    async (name) => {
      const profiles = await seedAndMigrate([{ name, grants: ["task.read"], shipped: true }], {
        runAgain: true,
      });

      expect(profiles.get(name)).toEqual(["task.read", "artifact.read", "artifact.write"]);
    },
  );

  it("leaves a profile the user made, and one named like a shipped one, unchanged", async () => {
    const profiles = await seedAndMigrate([
      { name: "designer", grants: ["task.read"], shipped: false },
      { name: "worker", grants: ["task.read"], shipped: false },
    ]);

    expect(profiles.get("designer")).toEqual(["task.read"]);
    expect(profiles.get("worker")).toEqual(["task.read"]);
  });
});
