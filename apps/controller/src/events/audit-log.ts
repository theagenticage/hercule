/**
 * The audit writer: actor-stamped mutations and security events, appended to
 * the one event log.
 *
 * There is no separate audit subsystem. The `events` table holds two
 * populations: pipeline events, which the event router evaluates against triggers
 * and subscriptions, and audit entries, which it never does. An audit entry is
 * a row the controller writes about itself - `source: "platform"`, no
 * Connection - carrying the actor of the mutation that caused it. A mutation
 * whose record a trigger may listen for, such as a task's creation, is
 * recorded as a platform event instead (`platform-events.ts`), which carries
 * the actor the same way.
 */
import { Context, Effect, Layer } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import {
  RUNNER_ACTIVITY_KINDS,
  type Actor,
  type InvalidateKind,
  type MutableLiveTopic,
  type RunnerActivityKind,
} from "@hercule/contract";
import { announce, nowIso } from "../db";
import { appendPlatformSourceEvent } from "./platform-source-event";

/**
 * The audit kinds this build emits, following `<entity>.<verb>ed`. The list
 * grows as more operations become auditable, and is never re-cut, so a kind
 * stays readable in old rows. A kind moves off it only to become a platform
 * event, which is read the same way: `task.created` and `task.updated` did.
 */
export const AUDIT_KINDS = [
  "auth.login.succeeded",
  "auth.login.failed",
  "auth.logout.succeeded",
  "auth.apiKey.minted",
  "auth.apiKey.revoked",
  "user.passwordChanged",
  "setup.completed",
  "settings.updated",
  "profile.created",
  "profile.updated",
  "profile.deleted",
  "secret.created",
  "secret.rotated",
  "secret.deleted",
  "event.enriched",
  "task.deleted",
  "task.summarized",
  "task.merged",
  "task.stageReported",
  "task.failureRestored",
  "project.created",
  "project.updated",
  "project.deleted",
  "resource.created",
  "resource.updated",
  "resource.deleted",
  "workspace.created",
  "workspace.observed",
  "workspace.attachmentRetried",
  "workspace.deleted",
  "workspace.disposalRequested",
  "workspace.disposalRefused",
  "workspace.detached",
  "runner.updated",
  "runner.joinToken.minted",
  "runner.joinToken.revoked",
  "runner.joined",
  "runner.stateChanged",
  "runner.drained",
  "runner.undrained",
  "runner.retired",
  "runner.placementsChanged",
  "runner.crashLooping",
  "controller.updated",
  "controller.promotionToken.minted",
  "controller.promotion.started",
  "controller.promotion.cancelled",
  "controller.sealed",
  "controller.unsealed",
  "plugin.enabled",
  "plugin.disabled",
  "plugin.configured",
  "plugin.retried",
  "plugin.stateReset",
  "plugin.intakeUpdated",
  "plugin.errored",
  "connection.created",
  "connection.updated",
  "connection.credentialsSet",
  "connection.deleted",
  "providerAccount.created",
  "providerAccount.updated",
  "providerAccount.deleted",
  "providerAccount.signedIn",
  "modelProfile.created",
  "modelProfile.updated",
  "modelProfile.deleted",
  "agent.created",
  "agent.updated",
  "agent.deleted",
  "assistant.created",
  "assistant.updated",
  "assistant.deleted",
  "memory.written",
  "memory.appended",
  "memory.deleted",
  "wikiPage.written",
  "wikiPage.archived",
  "wikiPage.restored",
  "skill.imported",
  "skill.proposed",
  "skill.applied",
  "skill.rejected",
  "skill.deleted",
  "mcpServer.created",
  "mcpServer.updated",
  "mcpServer.deleted",
  "reviewComment.created",
  "reviewComment.updated",
  "reviewComment.deleted",
  "artifact.put",
  // One per tool call a session sends through the MCP Gateway. It names no
  // record, so it announces no live topic.
  "mcpTool.called",
  "workflow.created",
  "workflow.updated",
  "workflow.deleted",
  "workflow.invalidated",
  "workflow.revalidated",
  "trigger.paused",
  "trigger.resumed",
  "session.spawned",
  "session.interrupted",
  "session.responded",
  "session.answered",
  "session.stopped",
  "session.continued",
  "session.reconciled",
  "session.markedDone",
  "session.reopened",
  "session.archived",
  "session.movedToTask",
  "session.seen",
  "session.markedUnread",
  "session.snoozed",
  "session.unsnoozed",
  "session.pinned",
  "session.unpinned",
  "session.mcpServersChanged",
  "notification.created",
  "notification.decided",
  "notification.withdrawn",
  "signal.raised",
  "signal.decided",
  "signal.withdrawn",
  "signal.markedDone",
  // Nothing writes these three any more: snoozing and Not urgent are gone.
  // They stay because the log still holds entries of them, and the log reads
  // this list to tell an audit entry from an event it routes.
  "signal.snoozed",
  "signal.unsnoozed",
  "signal.priorityLowered",
  "ignoreRule.created",
  "ignoreRule.deleted",
  "discussion.created",
  "discussion.posted",
  "permission.requested",
  "textGeneration.completed",
  "textGeneration.failed",
] as const;

export type AuditKind = (typeof AUDIT_KINDS)[number];

// Typing the set as `AuditKind` makes the compiler check that every
// runner-activity kind the contract lists is a kind this build emits.
const RUNNER_ACTIVITY_KIND_SET: ReadonlySet<AuditKind> = new Set<AuditKind>(RUNNER_ACTIVITY_KINDS);

/**
 * The kind prefixes whose entries are about a credential, a secret or the
 * user's own account. The shipped agent profiles withhold these families, so a
 * profile that may read the log still cannot read these entries: only the
 * `event.audit` grant returns them.
 *
 * `SECURITY_KINDS` is derived from the kind list rather than written out, so a
 * kind added under one of these prefixes is behind the grant from the start.
 * The API-key kinds need no prefix of their own: they are spelled
 * `auth.apiKey.*` and so fall under `auth.` already.
 */
const SECURITY_PREFIXES = ["secret.", "auth.", "user."];

/** The audit kinds only an actor holding `event.audit` is shown. */
export const SECURITY_KINDS: ReadonlyArray<AuditKind> = AUDIT_KINDS.filter((kind) =>
  SECURITY_PREFIXES.some((prefix) => kind.startsWith(prefix)),
);

/**
 * The audit kinds that record a change to a Live Topic record, and which way
 * the record changed. An entry of a kind listed here must name the record it is
 * about in `record`. The payload also holds the id, but in a different shape
 * for each verb, and the live overlay needs an id it can read without knowing
 * the verb.
 */
const RECORD_KINDS = {
  "task.deleted": "deleted",
  // The entry names both Tasks: the survivor, which gained the source's work,
  // and the source, which is gone from every read. `task.summarized` is not
  // here: a summary write announces the Task itself, as a derived change that
  // rides the slow window, so a burst of summaries does not re-read the board
  // once each.
  "task.merged": "updated",
  "runner.joined": "created",
  "runner.updated": "updated",
  "runner.stateChanged": "updated",
  "runner.drained": "updated",
  "runner.undrained": "updated",
  "runner.retired": "updated",
  "runner.placementsChanged": "updated",
  "plugin.enabled": "updated",
  "plugin.disabled": "updated",
  "plugin.configured": "updated",
  "plugin.retried": "updated",
  "plugin.stateReset": "updated",
  "plugin.intakeUpdated": "updated",
  "plugin.errored": "updated",
  "connection.created": "created",
  "connection.updated": "updated",
  "connection.credentialsSet": "updated",
  "connection.deleted": "deleted",
  "providerAccount.created": "created",
  "providerAccount.updated": "updated",
  "providerAccount.deleted": "deleted",
  "providerAccount.signedIn": "updated",
  "modelProfile.created": "created",
  "modelProfile.updated": "updated",
  "modelProfile.deleted": "deleted",
  "workflow.created": "created",
  "workflow.updated": "updated",
  "workflow.deleted": "deleted",
  // A stored workflow stopped validating, or validates again, because a
  // plugin, agent or Connection it uses changed. Its source is unchanged.
  "workflow.invalidated": "updated",
  "workflow.revalidated": "updated",
  // A trigger has no Live Topic of its own. It is part of its workflow, so
  // the record these entries name is the workflow.
  "trigger.paused": "updated",
  "trigger.resumed": "updated",
  "session.spawned": "created",
  // The record it names is the new session, which is what came into being.
  "session.continued": "created",
  "session.reconciled": "updated",
  "session.markedDone": "updated",
  "session.reopened": "updated",
  "session.archived": "updated",
  "session.movedToTask": "updated",
  "session.seen": "updated",
  "session.markedUnread": "updated",
  "session.snoozed": "updated",
  "session.unsnoozed": "updated",
  "session.pinned": "updated",
  "session.unpinned": "updated",
  "session.mcpServersChanged": "updated",
  "notification.created": "created",
  "notification.decided": "updated",
  "notification.withdrawn": "updated",
  "signal.raised": "created",
  "signal.decided": "updated",
  "signal.withdrawn": "updated",
  // One entry of these four kinds records one move on several signals, so it
  // names every signal the move changed. Only the first is still written.
  "signal.markedDone": "updated",
  "signal.snoozed": "updated",
  "signal.unsnoozed": "updated",
  "signal.priorityLowered": "updated",
  // An Ignore Rule has no Live Topic of its own. The records this entry
  // names are the open signals the new rule resolved, which may be none.
  "ignoreRule.created": "updated",
  "discussion.created": "created",
  // A new Post changes its Discussion: its counts and its last Post's time.
  "discussion.posted": "updated",
  // The record it names is the asking session, whose list of open Permission
  // Requests gained one.
  "permission.requested": "updated",
  // One kind for a create and an update: either way the page's newest
  // revision is new, and a client reads the page again.
  "wikiPage.written": "updated",
  // An archived or restored page is a changed page: a client reads the
  // listing again and finds the page gone from it, or back in it.
  "wikiPage.archived": "updated",
  "wikiPage.restored": "updated",
  // A Skill is named by its name. An import that creates a Skill is recorded
  // as updated too: either way a client reads the Skill again.
  "skill.imported": "updated",
  "skill.proposed": "updated",
  "skill.applied": "updated",
  // Rejecting the last proposal of a proposal-only Skill deletes the Skill;
  // a client reading it again finds it gone, as after a delete.
  "skill.rejected": "updated",
  "skill.deleted": "deleted",
  "mcpServer.created": "created",
  "mcpServer.updated": "updated",
  "mcpServer.deleted": "deleted",
  // A Review Comment is read through its session, so the record these
  // entries name is the session, whose list of comments changed.
  "reviewComment.created": "updated",
  "reviewComment.updated": "updated",
  "reviewComment.deleted": "updated",
  // An Artifact is listed by its session, so the record this entry names is
  // the session, whose list of artifacts changed.
  "artifact.put": "updated",
} as const satisfies Partial<Record<AuditKind, InvalidateKind>>;

type RecordAuditKind = keyof typeof RECORD_KINDS;

/**
 * Which records an entry is about, in the vocabulary the live overlay uses:
 *
 * - most entries name one record by its `id`;
 * - an entry that records one change made to several records at once names
 *   them all in `ids`;
 * - a session also names the conversation it answers, or `null` for none,
 *   which the live overlay pushes with it.
 */
export type AuditRecord =
  | { readonly topic: Exclude<MutableLiveTopic, "session">; readonly id: string }
  | { readonly topic: Exclude<MutableLiveTopic, "session">; readonly ids: ReadonlyArray<string> }
  | { readonly topic: "session"; readonly id: string; readonly conversationId: string | null };

/** What every audit entry carries, whichever kind it is. */
interface AuditFields {
  /**
   * Null when the entry has no actor the system can name. For example, a failed
   * login has no actor, because its credential matched no one. Ingested and
   * scheduled events carry the same null.
   */
  readonly actor: Actor | null;
  /**
   * When the recorded change happened: the timestamp the change wrote on its
   * own rows. An operation that stamps rows passes it, so the entry is never
   * dated before the row it describes. Without it there would be two clock
   * reads, separated by the wait for the write transaction, and a caller
   * reading the log by time could find a task created before the event that
   * records its creation. An entry with no rows to match, such as a login or a
   * logout, leaves it out, and `append` reads the clock instead.
   */
  readonly at?: string;
}

/**
 * References only - an id, a name, an owner, a reason. Never a secret value,
 * a token, a password or a password hash: the event log is read by the
 * Intake views and kept for at least 90 days.
 */
type AuditPayload = Readonly<Record<string, unknown>>;

/**
 * The payload of a runner-activity entry. `runnerId` is the runner the entry is
 * about, which is the runner of the session or workspace it records, and not
 * the runner of the actor that caused it.
 *
 * The key is required, so a call site cannot forget it. It is `undefined` only
 * for `runner.crashLooping`: the local runner's crash loop can be reported
 * before the runner has announced its id. Such an entry is stored with no
 * runner. Every other runner-activity kind names a runner that exists.
 */
type RunnerAuditPayload = AuditPayload & { readonly runnerId: string };

/** The payload of a `runner.crashLooping` entry, whose runner may not be known yet. */
type CrashLoopAuditPayload = AuditPayload & { readonly runnerId: string | undefined };

/**
 * One audit entry: what happened, who caused it, and what it was about. The
 * type splits on two questions about the kind:
 *
 * - Does the entry name a Live Topic record (`record`)? Only the kinds in
 *   `RECORD_KINDS` do, and they must.
 * - Does the entry name a runner (`payload.runnerId`)? Only the kinds in
 *   `RUNNER_ACTIVITY_KINDS` do, and they must.
 *
 * A call site that leaves either out does not compile.
 */
export type AuditEntry = AuditFields & RecordPart & RunnerPart;

/** The first question: a record-kind entry must name its record, any other must not. */
type RecordPart =
  | { readonly kind: RecordAuditKind; readonly record: AuditRecord }
  | { readonly kind: Exclude<AuditKind, RecordAuditKind>; readonly record?: undefined };

/** The second question: a runner-activity entry must name its runner, any other has any payload. */
type RunnerPart =
  | {
      readonly kind: Exclude<RunnerActivityKind, "runner.crashLooping">;
      readonly payload: RunnerAuditPayload;
    }
  | { readonly kind: "runner.crashLooping"; readonly payload: CrashLoopAuditPayload }
  | { readonly kind: Exclude<AuditKind, RunnerActivityKind>; readonly payload: AuditPayload };

/** Returns true if the entry is of a runner-activity kind, so its payload names its runner. */
const hasRunnerPayload = (
  entry: AuditEntry,
): entry is Extract<AuditEntry, { readonly kind: RunnerActivityKind }> =>
  RUNNER_ACTIVITY_KIND_SET.has(entry.kind);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return {
    /**
     * Appends one audit entry, in the caller's transaction. Transactions are
     * ambient, so an append inside a `withTransaction` rolls back with the
     * mutation it records: the log never claims something that did not happen.
     */
    append: (entry: AuditEntry): Effect.Effect<void, SqlError> =>
      Effect.gen(function* () {
        yield* appendPlatformSourceEvent(sql, {
          kind: entry.kind,
          actor: entry.actor,
          payload: entry.payload,
          at: entry.at ?? (yield* nowIso),
          ...(hasRunnerPayload(entry) && entry.payload.runnerId !== undefined
            ? { runnerId: entry.payload.runnerId }
            : {}),
        });
        // A row about records is also announced as a change to each of them.
        if (entry.record === undefined) return;
        const kind = RECORD_KINDS[entry.kind];
        if ("ids" in entry.record) {
          for (const id of entry.record.ids) {
            yield* announce({ _tag: "record", topic: entry.record.topic, id, kind });
          }
        } else {
          yield* announce({ _tag: "record", ...entry.record, kind });
        }
      }),
  };
});

/** The audit writer. */
export class AuditLog extends Context.Service<AuditLog, Effect.Success<typeof make>>()(
  "hercule/controller/events/AuditLog",
) {}

export const AuditLogLayer: Layer.Layer<AuditLog, never, SqlClient.SqlClient> = Layer.effect(
  AuditLog,
  make,
);
