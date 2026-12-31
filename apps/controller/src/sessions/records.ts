/**
 * Converts a stored session into the `Session` record the API returns.
 *
 * Every field on the record comes from the row, except `unenforced` and
 * `resumeHeld`. `done`, `archived`, `reopenedAt`, `lastTurnEndedAt` and `seenThroughAt` are left off the record while the row
 * holds `NULL` for them, and so are `snoozedAt`, `snoozedUntil`, `snoozeId` and `pinnedAt`. Each open Request a subagent asked also gets that
 * subagent's name, from the names the row was read with. `resumeHeld` is the crash-loop guard's rule applied to the
 * row, so every reader of the record agrees with the controller about it. The list
 * of spec fields the session's harness ignores is read from the harness
 * definition on every read. So when a new binary's adapter starts enforcing a
 * field, the field drops off the list.
 *
 * `sessionRecordComposer` is an effect rather than a plain function because
 * the harness definitions live in the plugin host. Every caller outside this
 * domain builds session records here, so two callers that read the same row
 * always agree on what it means.
 *
 * There are two effects, one inside the other, and both levels matter:
 *
 * - The outer effect reads the plugin host once, when the service is built.
 * - The inner effect reads the harness definitions once per call, so a page
 *   of sessions is built against one list of definitions instead of one per
 *   row.
 */
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import type { Session, SessionRequest } from "@hercule/contract";
import { PluginHost } from "../plugins";
import { listUnenforcedFields } from "../harnesses";
import type { ReadSession, StoredSession } from "./repository";
import { buildUsageFields } from "./usage";
import { isResumeHeld } from "./resume-hold";

/**
 * Returns `request` with the name of the subagent that asked it, looked up
 * in `subagentNames`. Returns it unchanged when the session's own agent
 * asked, or when the subagent has no name yet.
 */
const addSubagentName = (
  request: SessionRequest,
  subagentNames: StoredSession["subagentNames"],
): SessionRequest => {
  const name = request.subagentId === undefined ? undefined : subagentNames.get(request.subagentId);
  return name === undefined ? request : { ...request, subagentName: name };
};

/**
 * Returns the open Requests of a stored session as the `Session` record
 * shows them: oldest first, each with the name of the subagent that asked it.
 * Every reader of a session's open Requests builds them here.
 */
export const buildOpenRequests = (
  stored: Pick<StoredSession, "openRequests" | "subagentNames">,
): ReadonlyArray<SessionRequest> =>
  stored.openRequests.map((request) => addSubagentName(request, stored.subagentNames));

export const sessionRecordComposer: Effect.Effect<
  Effect.Effect<(stored: ReadSession) => Session>,
  never,
  PluginHost
> = Effect.gen(function* () {
  const host = yield* PluginHost;

  return Effect.map(host.harnesses(), (definitions) => (stored: ReadSession): Session => ({
    ...Struct.omit(stored, [
      "disallowedTools",
      "crashGuardArmed",
      "inputWaiting",
      "conversationDeleted",
      "usage",
      "usageProcess",
      "openRequests",
      "subagentNames",
      "done",
      "archived",
      "reopenedAt",
      "lastTurnEndedAt",
      "lastTurnState",
      "seenThroughAt",
      "snoozedAt",
      "snoozedUntil",
      "snoozeId",
      "pinnedAt",
      "taskId",
    ]),
    // Each key is left out, not set to `undefined`, while it holds nothing.
    ...(stored.taskId === null ? {} : { taskId: stored.taskId }),
    ...(stored.done === null ? {} : { done: stored.done }),
    ...(stored.archived === null ? {} : { archived: stored.archived }),
    ...(stored.reopenedAt === null ? {} : { reopenedAt: stored.reopenedAt }),
    ...(stored.lastTurnEndedAt === null ? {} : { lastTurnEndedAt: stored.lastTurnEndedAt }),
    ...(stored.lastTurnState === null ? {} : { lastTurnState: stored.lastTurnState }),
    ...(stored.seenThroughAt === null ? {} : { seenThroughAt: stored.seenThroughAt }),
    ...(stored.snoozedAt === null ? {} : { snoozedAt: stored.snoozedAt }),
    ...(stored.snoozedUntil === null ? {} : { snoozedUntil: stored.snoozedUntil }),
    ...(stored.snoozeId === null ? {} : { snoozeId: stored.snoozeId }),
    ...(stored.pinnedAt === null ? {} : { pinnedAt: stored.pinnedAt }),
    openRequests: buildOpenRequests(stored),
    ...buildUsageFields(stored.usage),
    resumeHeld: isResumeHeld(stored),
    unenforced: listUnenforcedFields(definitions, stored.harnessId, stored.disallowedTools),
  }));
});
