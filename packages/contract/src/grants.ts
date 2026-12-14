/**
 * The grant vocabulary.
 *
 * A grant is part of the wire contract:
 *
 * - a 403 response puts the missing grant in `details.grant`;
 * - `profile.create` takes a list of grants;
 * - the CLI's `--help` prints the grant an operation needs.
 *
 * So the vocabulary lives here rather than only inside the controller. The
 * controller keeps no list of its own: it imports `Grant` and `GrantSchema`
 * from here. `api.test.ts` checks that every operation requires a grant from
 * this list.
 */
import { Schema } from "effect";

/** The grant families and their verbs. Families are coarser than operations. */
export const GRANT_FAMILIES = {
  task: ["read", "create", "update", "delete"],
  workflow: ["read", "write"],
  // `start` is apart from `write` so that a profile can follow and cancel runs
  // without starting any: the shipped `worker` profile must not start runs, or
  // a workflow's agent step could start its own workflow again.
  run: ["read", "start", "write"],
  session: ["read", "spawn", "steer"],
  // A family of its own because it reads as what it allows: starting or
  // forking a Thread from inside a session. It never stands alone: the call is
  // still `session.spawn` or `session.continue`, so it needs `session.spawn`
  // as well.
  thread: ["start"],
  subscription: ["read", "write"],
  notification: ["read", "write"],
  signal: ["read", "write"],
  discussion: ["read", "write"],
  settings: ["read", "write"],
  // `audit` is the security entries of the event log, which `read` alone does
  // not return: an entry about a secret, a credential or the user's account is
  // withheld from a profile that has not been given this verb as well.
  event: ["read", "emit", "audit"],
  connection: ["read", "manage", "use"],
  infra: ["read", "write"],
  workspace: ["read", "write"],
  agent: ["read", "write"],
  memory: ["read", "write"],
  wiki: ["read", "write"],
  // Artifacts a session shows in its replies. A family of its own, so the
  // shipped `worker` profile can put them without any `session` grant.
  artifact: ["read", "write"],
  // Proposing and applying are two verbs on purpose: `write` lets a session
  // file a proposed Skill Revision, which reaches no session until someone
  // applies it, and `apply` changes what every new Thread loads.
  skill: ["read", "write", "apply"],
  // `use` is a call through the MCP Gateway, which is not an operation of the
  // API, so no operation requires it. `manage` is a grant only the user gives.
  mcp: ["read", "manage", "use"],
  permission: ["read", "write"],
  // Review Comments on a session's diffs. A session caller also needs
  // `session.read`, because the comments are part of the session they are for.
  review: ["read", "write"],
  project: ["read", "write"],
  // Moves on outside things that only the user made before triage (#1184):
  // `link` joins two things into one group, or takes back a link an agent
  // made. Only the user gives it, so a Thread on the unrestricted profile
  // cannot link; the triage profile holds it when its switch is on.
  entity: ["link"],
  resource: ["read", "write"],
  secret: ["read", "write"],
  credential: ["read", "write"],
} as const satisfies Record<string, ReadonlyArray<string>>;

/** A grant family: the broad area of operations a grant covers. */
export type GrantFamily = keyof typeof GRANT_FAMILIES;

/**
 * A grant, written `<family>.<verb>`. A 403 response reports the missing
 * grant, and an escalation asks for one.
 */
export type Grant = {
  [F in GrantFamily]: `${F}.${(typeof GRANT_FAMILIES)[F][number]}`;
}[GrantFamily];

/** Every grant in the vocabulary, family order then verb order. */
export const ALL_GRANTS: ReadonlyArray<Grant> = Object.entries(GRANT_FAMILIES).flatMap(
  ([family, verbs]) => verbs.map((verb) => `${family}.${verb}` as Grant),
);

/** A grant string, validated against the closed vocabulary. */
export const GrantSchema = Schema.Literals(ALL_GRANTS);

/**
 * The grants that only the user gives, to a profile or through a Permission
 * Request. The shipped `unrestricted` profile is seeded without them.
 *
 * - `skill.write` and `skill.apply` let a session change the Skill Library,
 *   and a skill steers every Thread that loads it.
 * - `mcp.manage` lets a session add an MCP Server or change which servers a
 *   thread has, and a server's tool descriptions steer every thread that has
 *   it.
 * - `entity.link` lets a session join outside things into one group in the
 *   Inbox. A session that read hostile text could otherwise regroup the
 *   user's Inbox, so only a profile the user chose, such as triage's, holds it.
 *
 * The shipped `unrestricted` profile is the default profile of every Thread
 * and holds `permission.write`, so without this rule a Thread that read a
 * hostile README could give itself one of these grants and then use it
 * (spec 13 section 6.2).
 */
export const GRANTS_ONLY_THE_USER_GIVES: ReadonlyArray<Grant> = [
  "skill.write",
  "skill.apply",
  "mcp.manage",
  "entity.link",
];

/**
 * `GRANTS_ONLY_THE_USER_GIVES` as a refusal message names them: each grant in
 * backticks, joined with commas and a final "or", as in "`a`, `b` or `c`".
 * Built from the list, so a message never names a different set of grants
 * than the check refuses.
 */
export const GRANTS_ONLY_THE_USER_GIVES_TEXT = (() => {
  const quoted = GRANTS_ONLY_THE_USER_GIVES.map((grant) => `\`${grant}\``);
  return `${quoted.slice(0, -1).join(", ")} or ${quoted.at(-1)}`;
})();
