/**
 * What a fresh database gets at first run: the three shipped permission
 * profiles and the controller-scope settings defaults.
 *
 * Seeding is idempotent and runs on every boot, so a database created before
 * a new default gains it. It only inserts what is absent: a shipped profile the
 * user has edited and a setting the user has changed both stay unchanged,
 * because otherwise a restart would silently revert them.
 *
 * As a deliberate consequence, a shipped profile stays as the boot that first
 * seeded it wrote it. The three shipped profiles are editable, so a later
 * Hercule that adds a grant to one of them cannot overwrite the user's
 * version; adding the grant takes a migration, not a seed.
 */
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { ALL_GRANTS, GRANTS_ONLY_THE_USER_GIVES, type Grant } from "@hercule/contract";
import { withTransaction } from "./db";
import { PermissionProfiles, type GrantsError } from "./permissions";
import { Settings, type SettingError } from "./settings";

/**
 * The shipped profiles.
 *
 * The assistant profile gets `connection.use`, so an assistant can act
 * through the user's Connections as the user would: start a run that picks
 * the Connection a step acts through, or post an event of a plugin's kind.
 * Its sessions already get the token of the user's default GitHub
 * Connection, so on GitHub the grant adds little the token did not give.
 *
 * The worker profile gets `notification.read` as well as `notification.write`:
 * every other family lists its read verb explicitly, and without it a worker
 * could create a notification it cannot read back.
 *
 * Both profiles get `discussion.read` and `discussion.write`, so sessions
 * working on one repository can talk to each other. The assistant needs them
 * too because a session may spawn from an Agent only when the Agent's profile
 * grants nothing beyond its own: without them, an assistant could no longer
 * spawn a worker Agent.
 *
 * The assistant profile gets `skill.read` and `skill.write`, so an assistant
 * can read the user's skills and propose a revision when the user asks it to
 * improve one. It never gets `skill.apply`: its proposal waits for the user.
 * The worker profile gets no `skill` grant, because a workflow step has no
 * reason to read or change the user's skills.
 *
 * The assistant profile gets `mcp.read`, so an assistant can see which MCP
 * Servers the user has. The worker profile gets `mcp.read` and `mcp.use`, so
 * a workflow's agent step can call the tools of the servers on its thread.
 * Neither gets `mcp.manage`.
 *
 * The assistant profile gets `review.read` and `review.write`, so a
 * reviewing session can write findings on the Thread it reviews and read the
 * comments sent to it. The worker profile gets neither: it holds no
 * `session.read`, which every Review Comment call by a session also needs.
 *
 * Both profiles get `artifact.read` and `artifact.write`, so any session can
 * show the user an artifact in its reply.
 *
 * The unrestricted profile holds every grant the user has except
 * `GRANTS_ONLY_THE_USER_GIVES`: `skill.write`, `skill.apply`, `mcp.manage`
 * and `entity.link`. It is the default profile of every Thread, so with them
 * any Thread that read a hostile README could change a skill that then
 * steers every later Thread, add an MCP Server whose tool descriptions do,
 * or regroup the user's Inbox.
 */
export const SHIPPED_PROFILES: ReadonlyArray<{
  readonly name: string;
  readonly grants: ReadonlyArray<Grant>;
}> = [
  {
    name: "assistant",
    grants: [
      "task.read",
      "task.create",
      "task.update",
      "task.delete",
      "workflow.read",
      "run.read",
      "run.start",
      "run.write",
      "session.read",
      "session.spawn",
      "session.steer",
      "subscription.read",
      "subscription.write",
      "notification.read",
      "notification.write",
      "signal.read",
      "signal.write",
      "discussion.read",
      "discussion.write",
      "wiki.read",
      "wiki.write",
      "skill.read",
      "skill.write",
      "mcp.read",
      "review.read",
      "review.write",
      "artifact.read",
      "artifact.write",
      "settings.read",
      "event.read",
      "event.emit",
      "connection.read",
      "connection.use",
      "infra.read",
      "workspace.read",
      "agent.read",
      "memory.read",
      "memory.write",
      "permission.read",
      "project.read",
      "resource.read",
    ],
  },
  {
    name: "worker",
    grants: [
      "task.read",
      "task.create",
      "task.update",
      "run.read",
      "subscription.read",
      "subscription.write",
      "notification.read",
      "notification.write",
      "signal.read",
      "signal.write",
      "discussion.read",
      "discussion.write",
      "wiki.read",
      "wiki.write",
      "mcp.read",
      "mcp.use",
      "artifact.read",
      "artifact.write",
      "event.read",
    ],
  },
  {
    name: "unrestricted",
    grants: ALL_GRANTS.filter((grant) => !GRANTS_ONLY_THE_USER_GIVES.includes(grant)),
  },
];

/**
 * Brings the database up to the shipped defaults. Runs in one transaction, so a
 * boot interrupted halfway leaves nothing half-seeded.
 */
export const seed: Effect.Effect<
  void,
  SettingError | GrantsError | SqlError,
  Settings | PermissionProfiles | SqlClient
> = Effect.gen(function* () {
  const sql = yield* SqlClient;
  return yield* withTransaction(
    sql,
    Effect.gen(function* () {
      const profiles = yield* PermissionProfiles;
      const settings = yield* Settings;

      for (const profile of SHIPPED_PROFILES) {
        yield* profiles.ensureShipped(profile.name, profile.grants);
      }
      yield* settings.setIfAbsent("retention.events", 90);
      yield* settings.setIfAbsent("retention.security", 90);
      yield* settings.setIfAbsent("retention.conversations", 90);
      yield* settings.setIfAbsent("retention.runnerMetrics", 14);
      yield* settings.setIfAbsent("backup.time", "03:30");
      yield* settings.setIfAbsent("backup.keep", 14);
    }),
  );
});
