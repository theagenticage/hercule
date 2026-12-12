/**
 * Adds the `review` grants to the shipped `assistant` and `unrestricted`
 * profiles in a database that already has them (spec 13, "The `review`
 * grants in the shipped profiles").
 *
 * Seeding inserts a profile only if it is absent, so a profile seeded by an
 * earlier build never gains a grant added later. Both profiles get
 * `review.read` and `review.write`, so a reviewing session can write findings
 * on the Thread it reviews and read the comments sent to it.
 *
 * `worker` gets neither: it holds no `session.read`, which every
 * `reviewComment.*` call by a session also needs, so the grants would give it
 * nothing. That is why the profiles are named one by one, never every row
 * with `shipped = 1`. Each profile is also selected by `shipped = 1`, so a
 * custom profile the user gave the name of a shipped one is not widened, and
 * a profile the user made is left as it is. Each grant is added only where it
 * is missing, so running the migration again changes nothing.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { nowIso } from "../time";

/** The grants each shipped profile gains, by the profile's name. */
const ADDED_GRANTS: ReadonlyArray<readonly [profile: string, grant: string]> = [
  ["assistant", "review.read"],
  ["assistant", "review.write"],
  ["unrestricted", "review.read"],
  ["unrestricted", "review.write"],
];

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const at = yield* nowIso;

  for (const [profile, grant] of ADDED_GRANTS) {
    yield* sql`
      UPDATE permission_profiles
      SET grants = json_insert(grants, '$[#]', ${grant}), updated_at = ${at}
      WHERE name = ${profile}
        AND shipped = 1
        AND NOT EXISTS (
          SELECT 1 FROM json_each(permission_profiles.grants) WHERE value = ${grant}
        )
    `;
  }
});
