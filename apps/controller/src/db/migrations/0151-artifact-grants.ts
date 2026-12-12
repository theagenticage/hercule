/**
 * Adds the `artifact` grants to the shipped `assistant`, `worker` and
 * `unrestricted` profiles in a database that already has them (spec 11,
 * "artifact").
 *
 * Seeding inserts a profile only if it is absent, so a profile seeded by an
 * earlier build never gains a grant added later. All three profiles get
 * `artifact.read` and `artifact.write`, so any session can show the user an
 * artifact in its reply. Each profile is selected by its name and by
 * `shipped = 1`, so a custom profile the user gave the name of a shipped one
 * is not widened, and a profile the user made is left as it is. Each grant is
 * added only where it is missing, so running the migration again changes
 * nothing. It rewrites profile rows, so the upgrade test checks the grants
 * each shipped profile holds after it.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { nowIso } from "../time";

const PROFILES = ["assistant", "worker", "unrestricted"];
const GRANTS = ["artifact.read", "artifact.write"];

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const at = yield* nowIso;

  for (const profile of PROFILES) {
    for (const grant of GRANTS) {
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
  }
});
