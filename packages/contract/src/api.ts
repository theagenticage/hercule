/**
 * The public API: one HttpApi declaration, prefixed `/api/v1`.
 *
 * Groups are named for the entity family; an endpoint's identifier is the
 * operation's verb, so `<group>.<endpoint>` is the operation id verbatim and
 * the route table in `operations.ts` can be looked up from a request without a
 * second naming scheme.
 */
import * as HttpApi from "effect/http-api/HttpApi";
import { API_PREFIX } from "./api-prefix";
import { agent } from "./groups/agent";
import { apiKey } from "./groups/api-key";
import { assistant } from "./groups/assistant";
import { artifact } from "./groups/artifact";
import { attachment } from "./groups/attachment";
import { auth } from "./groups/auth";
import { connection } from "./groups/connection";
import { controller } from "./groups/controller";
import { conversation } from "./groups/conversation";
import { event } from "./groups/event";
import { eventKind } from "./groups/event-kind";
import { externalEntity } from "./groups/external-entity";
import { input } from "./groups/input";
import { plugin } from "./groups/plugin";
import { profile } from "./groups/profile";
import { harness } from "./groups/harness";
import { provider } from "./groups/provider";
import { modelProfile } from "./groups/model-profile";
import { providerAccount } from "./groups/provider-account";
import { notification } from "./groups/notification";
import { permission } from "./groups/permission";
import { signal } from "./groups/signal";
import { discussion } from "./groups/discussion";
import { ignoreRule } from "./groups/ignore-rule";
import { initiative } from "./groups/initiative";
import { project } from "./groups/project";
import { resource } from "./groups/resource";
import { reviewComment } from "./groups/review-comment";
import { run } from "./groups/run";
import { runner } from "./groups/runner";
import { runnerMetrics } from "./groups/runner-metrics";
import { secret } from "./groups/secret";
import { session } from "./groups/session";
import { settings } from "./groups/settings";
import { setup } from "./groups/setup";
import { mcpServer } from "./groups/mcp-server";
import { skill } from "./groups/skill";
import { subscription } from "./groups/subscription";
import { task } from "./groups/task";
import { memory } from "./groups/memory";
import { transcript } from "./groups/transcript";
import { trigger } from "./groups/trigger";
import { triage } from "./groups/triage";
import { user } from "./groups/user";
import { wikiPage } from "./groups/wiki-page";
import { workflow } from "./groups/workflow";
import { workflowAction } from "./groups/workflow-action";
import { workspace } from "./groups/workspace";

/**
 * The public API. Each decode of a request part (path, query, headers, body)
 * collects every problem in that part instead of stopping at the first, so a
 * refused request names every field to fix at once (spec 11, "One error per
 * response").
 *
 * The parts are still decoded one after the other, path first and body last,
 * and the first part that fails is the refusal: a bad id hides a bad body. A
 * `closedRecord` also stops at its first bad key.
 */
export const api = HttpApi.make("hercule")
  .add(
    setup,
    auth,
    apiKey,
    user,
    settings,
    profile,
    permission,
    secret,
    task,
    initiative,
    notification,
    signal,
    externalEntity,
    ignoreRule,
    discussion,
    project,
    resource,
    workspace,
    event,
    subscription,
    workflow,
    trigger,
    triage,
    workflowAction,
    eventKind,
    run,
    runner,
    runnerMetrics,
    plugin,
    harness,
    provider,
    providerAccount,
    modelProfile,
    connection,
    agent,
    assistant,
    conversation,
    session,
    input,
    reviewComment,
    transcript,
    memory,
    wikiPage,
    artifact,
    skill,
    mcpServer,
    attachment,
    controller,
  )
  .prefix(API_PREFIX)
  .annotate(HttpApi.ParseOptions, { errors: "all" });
