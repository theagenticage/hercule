/**
 * The operation table.
 *
 * One row per operation: its id (`<entity>.<verb>`, the same word the CLI and
 * the built-in workflow actions use), what a caller must hold to reach it, and
 * its explicit `{ method, path }`. Path nouns are plural although operation ids
 * are singular; that is the one place the two spellings differ.
 *
 * The controller reads this table on every request; it is not documentation.
 * The static grant check runs in HTTP middleware before the payload is
 * decoded, so `unauthenticated` comes before `forbidden`, which comes before
 * `validation`, the order the error envelope requires. The middleware finds
 * the row by joining the group and endpoint identifiers with a dot.
 * `api.test.ts` checks that the table and the HttpApi declaration match one
 * to one.
 */
import type { AnswerPlace } from "@hercule/plugin-host";
import type { Grant } from "./grants";

/**
 * What a caller must hold. A grant always contains a dot, so the three markers
 * can never collide with one:
 *
 * - `unauthenticated` - reachable with no credential at all.
 * - `setup-token` - reachable only with the one-time setup token.
 * - `authenticated` - any credential of any kind; no grant is checked.
 */
export type Requirement = Grant | "unauthenticated" | "setup-token" | "authenticated";

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * One row of the operation table.
 *
 * A GET operation only reads. An operation with another method changes
 * something, unless its row sets `readOnly`: an operation that changes
 * nothing but takes its input as a request body, such as validating a
 * workflow, uses POST and sets it. The controller keeps such an operation
 * answering while a promotion freezes it, like a GET.
 *
 * `usableIn` lists the places where the user's answer may run the operation:
 * on a decision Notification, on a Signal, or both. A row without it is never
 * bound, so a new operation is safe until its author opts in. The operation
 * then needs a schema of its whole input in `bound-operations.ts`, and
 * `bound-operations.test.ts` refuses it when it is too dangerous for one click.
 * Which operations a workflow step may call is decided by the built-in
 * actions, not by this field.
 *
 * `carriesSecret` marks an operation whose input can carry a secret although
 * its grant does not show it: the grant family of `requires` already says so
 * for the `credential`, `secret` and `infra` families (see `canCarrySecrets`).
 * `mcp.manage` also covers operations that carry none, so
 * `mcpServer.create`, `mcpServer.setToken` and `mcpServer.finishSignIn`, which
 * take a token or a sign-in code, set it.
 */
interface OperationRow {
  readonly requires: Requirement;
  readonly method: Method;
  readonly path: string;
  readonly readOnly?: true;
  readonly carriesSecret?: true;
  readonly usableIn?: readonly [AnswerPlace, ...ReadonlyArray<AnswerPlace>];
}

/**
 * Routes use Effect's `:param` path syntax; the published API documents the
 * same routes with `{param}`.
 */
const TABLE = {
  "setup.read": { requires: "unauthenticated", method: "GET", path: "/api/v1/setup" },
  "setup.complete": { requires: "setup-token", method: "POST", path: "/api/v1/setup/complete" },

  "auth.login": { requires: "unauthenticated", method: "POST", path: "/api/v1/auth/login" },
  "auth.logout": { requires: "authenticated", method: "POST", path: "/api/v1/auth/logout" },
  "auth.wsTicket": { requires: "authenticated", method: "POST", path: "/api/v1/auth/ws-ticket" },

  "apiKey.query": { requires: "credential.read", method: "GET", path: "/api/v1/api-keys" },
  "apiKey.create": { requires: "credential.write", method: "POST", path: "/api/v1/api-keys" },
  "apiKey.revoke": {
    requires: "credential.write",
    method: "DELETE",
    path: "/api/v1/api-keys/:id",
  },

  // The username is half of what a person signs in with, so reading it is a
  // credential read, like listing API keys. The service lets only the user
  // call it, so a session is refused even when its profile holds the grant.
  "user.read": { requires: "credential.read", method: "GET", path: "/api/v1/user" },
  "user.setPassword": {
    requires: "credential.write",
    method: "POST",
    path: "/api/v1/user/password",
  },

  "settings.read": { requires: "settings.read", method: "GET", path: "/api/v1/settings" },
  "settings.update": { requires: "settings.write", method: "PATCH", path: "/api/v1/settings" },

  // Asking for a grant is never forbidden: a session asks exactly because its
  // profile lacks the grant. The service refuses every caller but a session.
  "permission.request": {
    requires: "authenticated",
    method: "POST",
    path: "/api/v1/permissions/request",
  },
  "permission.decide": {
    requires: "permission.write",
    method: "POST",
    path: "/api/v1/permissions/requests/:id/decide",
    usableIn: ["notification.answer"],
  },

  "profile.query": { requires: "permission.read", method: "GET", path: "/api/v1/profiles" },
  "profile.read": { requires: "permission.read", method: "GET", path: "/api/v1/profiles/:id" },
  "profile.create": { requires: "permission.write", method: "POST", path: "/api/v1/profiles" },
  "profile.update": {
    requires: "permission.write",
    method: "PATCH",
    path: "/api/v1/profiles/:id",
  },
  "profile.delete": {
    requires: "permission.write",
    method: "DELETE",
    path: "/api/v1/profiles/:id",
  },

  "secret.query": { requires: "secret.read", method: "GET", path: "/api/v1/secrets" },
  "secret.set": {
    requires: "secret.write",
    method: "PUT",
    path: "/api/v1/secrets/:ownerKind/:ownerId/:name",
  },
  "secret.delete": {
    requires: "secret.write",
    method: "DELETE",
    path: "/api/v1/secrets/:ownerKind/:ownerId/:name",
  },

  "task.query": { requires: "task.read", method: "GET", path: "/api/v1/tasks" },
  // Reads a Thread's open question and the runs of each Task as well as the
  // Tasks, so a caller also needs `session.query` and `run.query` (the grants
  // `session.read` and `run.read`). A caller without them gets `Forbidden`,
  // not a thinner board. A GET only reads, so the row needs no `readOnly`.
  "task.queryBoard": { requires: "task.read", method: "GET", path: "/api/v1/tasks/board" },
  // No `usableIn`: a report only means something from a session, so a bound action never runs it.
  "task.reportStage": {
    requires: "task.update",
    method: "POST",
    path: "/api/v1/tasks/report-stage",
  },
  // Reads whether any live Task has a failed run, so the service also needs
  // `run.query`.
  "task.readAttention": {
    requires: "task.read",
    method: "GET",
    path: "/api/v1/tasks/attention",
  },
  // Reads a Task's sessions, their open Requests and its runs, so the service
  // also needs `session.query` and `run.query`, as `task.queryBoard` does.
  "task.readDetail": {
    requires: "task.read",
    method: "GET",
    path: "/api/v1/tasks/:id/detail",
  },
  "task.read": { requires: "task.read", method: "GET", path: "/api/v1/tasks/:id" },
  "task.create": {
    requires: "task.create",
    method: "POST",
    path: "/api/v1/tasks",
    usableIn: ["signal.answer"],
  },
  "task.update": {
    requires: "task.update",
    method: "PATCH",
    path: "/api/v1/tasks/:id",
    usableIn: ["notification.answer", "signal.answer"],
  },
  "task.move": { requires: "task.update", method: "POST", path: "/api/v1/tasks/:id/move" },
  "task.linkEntity": {
    requires: "task.update",
    method: "POST",
    path: "/api/v1/tasks/:id/entities/link",
  },
  "task.unlinkEntity": {
    requires: "task.update",
    method: "POST",
    path: "/api/v1/tasks/:id/entities/unlink",
  },
  // Merging and undoing a Try again are the user's own corrections: a session
  // token is refused whatever its profile holds.
  "task.merge": { requires: "task.update", method: "POST", path: "/api/v1/tasks/:id/merge" },
  // Adding and removing a blocker are `task.update` writes, so a session may
  // set one. The merge check only reads.
  "task.addBlocker": {
    requires: "task.update",
    method: "POST",
    path: "/api/v1/tasks/:id/blockers",
  },
  "task.removeBlocker": {
    requires: "task.update",
    method: "DELETE",
    path: "/api/v1/tasks/:id/blockers/:blockedByTaskId",
  },
  "task.checkMerge": {
    requires: "task.read",
    method: "GET",
    path: "/api/v1/tasks/:id/merge-check",
  },
  "task.undoTryAgain": {
    requires: "task.update",
    method: "POST",
    path: "/api/v1/tasks/:id/try-again/undo",
  },
  "task.delete": { requires: "task.delete", method: "DELETE", path: "/api/v1/tasks/:id" },

  // An Initiative has no grant family of its own: it reuses `task.read` and
  // `task.update`, as an External Entity does. Every write is the user's
  // only, which the service checks, so a session is refused whatever its
  // profile holds.
  "initiative.query": { requires: "task.read", method: "GET", path: "/api/v1/initiatives" },
  "initiative.read": { requires: "task.read", method: "GET", path: "/api/v1/initiatives/:id" },
  "initiative.create": { requires: "task.update", method: "POST", path: "/api/v1/initiatives" },
  "initiative.update": {
    requires: "task.update",
    method: "PATCH",
    path: "/api/v1/initiatives/:id",
  },
  "initiative.close": {
    requires: "task.update",
    method: "POST",
    path: "/api/v1/initiatives/:id/close",
  },
  "initiative.reopen": {
    requires: "task.update",
    method: "POST",
    path: "/api/v1/initiatives/:id/reopen",
  },
  "initiative.delete": {
    requires: "task.update",
    method: "DELETE",
    path: "/api/v1/initiatives/:id",
  },

  "notification.query": {
    requires: "notification.read",
    method: "GET",
    path: "/api/v1/notifications",
  },
  "notification.count": {
    requires: "notification.read",
    method: "GET",
    path: "/api/v1/notifications/count",
  },
  "notification.read": {
    requires: "notification.read",
    method: "GET",
    path: "/api/v1/notifications/:id",
  },
  "notification.create": {
    requires: "notification.write",
    method: "POST",
    path: "/api/v1/notifications",
  },
  "notification.withdraw": {
    requires: "notification.write",
    method: "POST",
    path: "/api/v1/notifications/:id/withdraw",
  },
  "notification.act": {
    requires: "notification.write",
    method: "POST",
    path: "/api/v1/notifications/:id/act",
  },

  "signal.query": { requires: "signal.read", method: "GET", path: "/api/v1/signals" },
  "signal.read": { requires: "signal.read", method: "GET", path: "/api/v1/signals/:id" },
  // Raising is a verb on signals with no signal to act on yet, so its path is
  // the collection's plus the verb, as `run.start`'s is.
  "signal.raise": { requires: "signal.write", method: "POST", path: "/api/v1/signals/raise" },
  "signal.act": { requires: "signal.write", method: "POST", path: "/api/v1/signals/:id/act" },
  // The Hand to an agent answers bind it, so it is usable in a signal's answer.
  "signal.handOff": {
    requires: "signal.write",
    method: "POST",
    path: "/api/v1/signals/:id/hand-off",
    usableIn: ["signal.answer"],
  },
  "signal.withdraw": {
    requires: "signal.write",
    method: "POST",
    path: "/api/v1/signals/:id/withdraw",
  },
  // Done sends nothing to the source and takes a list of ids, so its path is
  // the collection's plus the verb.
  "signal.markDone": {
    requires: "signal.write",
    method: "POST",
    path: "/api/v1/signals/mark-done",
  },
  // An External Entity has no grant family of its own: the Inbox is the
  // user's view of what concerns them, and a card becomes a Task, so reading
  // uses `task.read` and every move uses `task.update`, as `modelProfile`
  // reuses `infra.*`. Take on, undo, dismiss, restore, search, add, link and
  // unlink are the user's only, which the service checks. Search also needs the
  // Connection read grant, because it reads through the user's Connections.
  // The Inbox and the detail show the text of signals, so `queryInbox`,
  // `countInbox` and `read` also need `signal.query`, which the service checks
  // beside the `task.read` that this table checks. `readInboxOutline` and
  // `suggestInboxValues` need `connection.query` too, because they name accounts.
  // `queryInbox` also needs `workflow.query`, `connection.query` and
  // `run.query`, for the offers and the workflows running on a card's Task.
  "externalEntity.queryInbox": {
    requires: "task.read",
    method: "POST",
    path: "/api/v1/external-entities/inbox/query",
  },
  // Reads the values of one field among a list's things, so the service also
  // checks `signal.query`, as `queryInbox` does, and `connection.query`, because
  // the `account` field's values are account labels.
  "externalEntity.suggestInboxValues": {
    requires: "task.read",
    method: "POST",
    path: "/api/v1/external-entities/inbox/values",
  },
  // Reads the group of one thing: its members and the links between them. It
  // shows no signal text, but a thing is on the Inbox because of its signals,
  // so the service also checks `signal.query`, as `countInbox` does.
  "externalEntity.readInboxGroup": {
    requires: "task.read",
    method: "POST",
    path: "/api/v1/external-entities/inbox/group",
  },
  "externalEntity.countInbox": {
    requires: "task.read",
    method: "GET",
    path: "/api/v1/external-entities/inbox/count",
  },
  "externalEntity.readInboxOutline": {
    requires: "task.read",
    method: "GET",
    path: "/api/v1/external-entities/inbox/outline",
  },
  // Names a Project and a Resource, so the service also checks `project.read`
  // and `resource.read`. A POST that reads and stores nothing.
  "externalEntity.matchProject": {
    requires: "task.read",
    method: "POST",
    path: "/api/v1/external-entities/match-project",
  },
  // The card of each thing, from stored record data only: no signal text,
  // offer or Inbox membership, so `task.read` is the whole grant. A POST that
  // reads and stores nothing.
  "externalEntity.readCards": {
    requires: "task.read",
    method: "POST",
    path: "/api/v1/external-entities/cards",
  },
  // Stored record data only, as `readCards`: no signal text, so `task.read`
  // is the whole grant.
  "externalEntity.listForTask": {
    requires: "task.read",
    method: "GET",
    path: "/api/v1/tasks/:taskId/external-entities",
  },
  "externalEntity.search": {
    requires: "task.read",
    method: "GET",
    path: "/api/v1/external-entities/search",
  },
  "externalEntity.listSuggestions": {
    requires: "task.read",
    method: "GET",
    path: "/api/v1/external-entities/suggestions",
  },
  "externalEntity.read": {
    requires: "task.read",
    method: "GET",
    path: "/api/v1/external-entities/:id",
  },
  "externalEntity.readBlocks": {
    requires: "task.read",
    method: "GET",
    path: "/api/v1/external-entities/:id/blocks",
  },
  "externalEntity.readChanges": {
    requires: "task.read",
    method: "GET",
    path: "/api/v1/external-entities/:id/changes",
  },
  "externalEntity.readReviewThreads": {
    requires: "task.read",
    method: "GET",
    path: "/api/v1/external-entities/:id/review-threads",
  },
  "externalEntity.takeOn": {
    requires: "task.update",
    method: "POST",
    path: "/api/v1/external-entities/:id/take-on",
  },
  "externalEntity.undoTakeOn": {
    requires: "task.update",
    method: "POST",
    path: "/api/v1/external-entities/:id/take-on/undo",
  },
  "externalEntity.takeOnTogether": {
    requires: "task.update",
    method: "POST",
    path: "/api/v1/external-entities/take-on",
  },
  "externalEntity.undoTakeOnTogether": {
    requires: "task.update",
    method: "POST",
    path: "/api/v1/external-entities/take-on/undo",
  },
  // Handing off starts a run, and undoing it cancels one, so the grants are
  // the run operations'. Both are the user's own: a session token is refused
  // whatever its profile holds.
  "externalEntity.handOff": {
    requires: "run.start",
    method: "POST",
    path: "/api/v1/external-entities/:id/hand-off",
  },
  "externalEntity.undoHandOff": {
    requires: "run.write",
    method: "POST",
    path: "/api/v1/external-entities/handoffs/:runId/undo",
  },
  "externalEntity.dismiss": {
    requires: "task.update",
    method: "POST",
    path: "/api/v1/external-entities/dismiss",
  },
  "externalEntity.restore": {
    requires: "task.update",
    method: "POST",
    path: "/api/v1/external-entities/restore",
  },
  "externalEntity.reportAttention": {
    requires: "task.read",
    method: "POST",
    path: "/api/v1/external-entities/attention",
  },
  "externalEntity.addToWork": {
    requires: "task.update",
    method: "POST",
    path: "/api/v1/external-entities/add-to-work",
  },
  "externalEntity.link": {
    requires: "entity.link",
    method: "POST",
    path: "/api/v1/external-entities/links",
  },
  "externalEntity.unlink": {
    requires: "entity.link",
    method: "POST",
    path: "/api/v1/external-entities/links/remove",
  },
  // An Ignore Rule has no grant family of its own: it is part of how signals
  // are raised. `create` and `delete` are the user's only, which the service
  // checks, because a grant alone does not tell the user from an agent.
  "ignoreRule.query": { requires: "signal.read", method: "GET", path: "/api/v1/ignore-rules" },
  "ignoreRule.create": {
    requires: "signal.write",
    method: "POST",
    path: "/api/v1/ignore-rules",
    usableIn: ["signal.answer"],
  },
  "ignoreRule.delete": {
    requires: "signal.write",
    method: "DELETE",
    path: "/api/v1/ignore-rules/:id",
  },

  "discussion.query": { requires: "discussion.read", method: "GET", path: "/api/v1/discussions" },
  "discussion.read": {
    requires: "discussion.read",
    method: "GET",
    path: "/api/v1/discussions/:id",
  },
  "discussion.create": {
    requires: "discussion.write",
    method: "POST",
    path: "/api/v1/discussions",
  },
  "discussion.post": {
    requires: "discussion.write",
    method: "POST",
    path: "/api/v1/discussions/:id/post",
  },

  "project.query": { requires: "project.read", method: "GET", path: "/api/v1/projects" },
  "project.read": { requires: "project.read", method: "GET", path: "/api/v1/projects/:id" },
  "project.create": { requires: "project.write", method: "POST", path: "/api/v1/projects" },
  "project.update": { requires: "project.write", method: "PATCH", path: "/api/v1/projects/:id" },
  "project.delete": { requires: "project.write", method: "DELETE", path: "/api/v1/projects/:id" },

  "resource.query": { requires: "resource.read", method: "GET", path: "/api/v1/resources" },
  "resource.read": { requires: "resource.read", method: "GET", path: "/api/v1/resources/:id" },
  // Reads the repo's main workspace on the runner, so it needs the grant that
  // reads workspaces.
  "resource.listBranches": {
    requires: "workspace.read",
    method: "GET",
    path: "/api/v1/resources/:id/branches",
  },
  "resource.create": { requires: "resource.write", method: "POST", path: "/api/v1/resources" },
  "resource.update": {
    requires: "resource.write",
    method: "PATCH",
    path: "/api/v1/resources/:id",
  },
  "resource.delete": {
    requires: "resource.write",
    method: "DELETE",
    path: "/api/v1/resources/:id",
  },

  "workspace.query": { requires: "workspace.read", method: "GET", path: "/api/v1/workspaces" },
  "workspace.read": { requires: "workspace.read", method: "GET", path: "/api/v1/workspaces/:id" },
  "workspace.provision": {
    requires: "workspace.write",
    method: "POST",
    path: "/api/v1/workspaces",
  },
  "workspace.attach": {
    requires: "workspace.write",
    method: "POST",
    path: "/api/v1/workspaces/attach",
  },
  "workspace.inspect": {
    requires: "workspace.read",
    method: "POST",
    path: "/api/v1/workspaces/:id/inspect",
  },
  "workspace.readChanges": {
    requires: "workspace.read",
    method: "GET",
    path: "/api/v1/workspaces/:id/changes",
  },
  "workspace.readFileDiff": {
    requires: "workspace.read",
    method: "GET",
    path: "/api/v1/workspaces/:id/file-diff",
  },
  "workspace.readFileDiffs": {
    requires: "workspace.read",
    method: "POST",
    path: "/api/v1/workspaces/:id/file-diffs",
    // A POST because sixteen paths do not fit a query string; it changes nothing.
    readOnly: true,
  },
  "workspace.dispose": {
    requires: "workspace.write",
    method: "DELETE",
    path: "/api/v1/workspaces/:id",
  },
  // Removing many workspaces at once is refused to every session token,
  // whatever its profile holds, like `session.archive`: the user chooses what
  // to throw away.
  "workspace.disposeMany": {
    requires: "workspace.write",
    method: "POST",
    path: "/api/v1/workspaces/dispose",
  },
  "workspace.detach": {
    requires: "workspace.write",
    method: "POST",
    path: "/api/v1/workspaces/:id/detach",
  },

  "event.query": { requires: "event.read", method: "GET", path: "/api/v1/events" },
  "event.read": { requires: "event.read", method: "GET", path: "/api/v1/events/:id" },
  "event.countByConnection": {
    requires: "event.read",
    method: "GET",
    path: "/api/v1/events/counts",
  },
  "event.emit": { requires: "event.emit", method: "POST", path: "/api/v1/events/emit" },
  // Enriching an event writes to the event log, and `event.emit` is the log's
  // only write grant. There is no separate grant for amending an event.
  "event.enrich": { requires: "event.emit", method: "POST", path: "/api/v1/events/:id/enrich" },

  "subscription.query": {
    requires: "subscription.read",
    method: "GET",
    path: "/api/v1/subscriptions",
  },
  "subscription.create": {
    requires: "subscription.write",
    method: "POST",
    path: "/api/v1/subscriptions",
  },
  "subscription.cancel": {
    requires: "subscription.write",
    method: "DELETE",
    path: "/api/v1/subscriptions/:id",
  },

  "workflow.query": { requires: "workflow.read", method: "GET", path: "/api/v1/workflows" },
  "workflow.read": { requires: "workflow.read", method: "GET", path: "/api/v1/workflows/:id" },
  "workflow.create": { requires: "workflow.write", method: "POST", path: "/api/v1/workflows" },
  "workflow.update": {
    requires: "workflow.write",
    method: "PATCH",
    path: "/api/v1/workflows/:id",
  },
  "workflow.delete": {
    requires: "workflow.write",
    method: "DELETE",
    path: "/api/v1/workflows/:id",
  },
  // Validation stores nothing, so it needs only the read grant. Like a save,
  // it reports whether the Agents and Connections the workflow refers to
  // exist.
  "workflow.validate": {
    requires: "workflow.read",
    method: "POST",
    path: "/api/v1/workflows/validate",
    readOnly: true,
  },

  // One operation starts a run, of a stored workflow or of one sent with the
  // request. It is a verb on runs with no run to act on yet, so its path is
  // the collection's plus the verb.
  "run.start": {
    requires: "run.start",
    method: "POST",
    path: "/api/v1/runs/start",
    usableIn: ["notification.answer", "signal.answer"],
  },
  "run.query": { requires: "run.read", method: "GET", path: "/api/v1/runs" },
  "run.read": { requires: "run.read", method: "GET", path: "/api/v1/runs/:id" },
  "run.cancel": { requires: "run.write", method: "POST", path: "/api/v1/runs/:id/cancel" },
  // A re-run starts a run, so it needs the grant that starting one needs.
  "run.rerun": { requires: "run.start", method: "POST", path: "/api/v1/runs/:id/rerun" },

  // Triage is the user's: setting it up makes a profile that holds
  // `entity.link`, a grant only the user gives. The service refuses sessions.
  "triage.read": { requires: "workflow.read", method: "GET", path: "/api/v1/triage" },
  "triage.setUp": { requires: "workflow.write", method: "POST", path: "/api/v1/triage/set-up" },
  "triage.update": { requires: "workflow.write", method: "PATCH", path: "/api/v1/triage" },

  // Every trigger belongs to a workflow, so listing triggers needs the workflow
  // read grant. Triggers have no grant family of their own.
  "trigger.query": { requires: "workflow.read", method: "GET", path: "/api/v1/triggers" },
  // Pausing a trigger changes its workflow's behaviour, so it needs the grant
  // that changing the workflow needs.
  "trigger.pause": {
    requires: "workflow.write",
    method: "POST",
    path: "/api/v1/workflows/:workflowId/triggers/:triggerId/pause",
  },
  // The breaker's decision offers resuming as its answer.
  "trigger.resume": {
    requires: "workflow.write",
    method: "POST",
    path: "/api/v1/workflows/:workflowId/triggers/:triggerId/resume",
    usableIn: ["notification.answer"],
  },

  // The two catalogs used to write a workflow: the actions a step can call and
  // the event kinds a trigger can listen for. They are only needed to write
  // workflows, so they use the workflow read grant instead of a grant family
  // of their own.
  "workflowAction.query": {
    requires: "workflow.read",
    method: "GET",
    path: "/api/v1/workflow-actions",
  },
  "eventKind.query": { requires: "workflow.read", method: "GET", path: "/api/v1/event-kinds" },

  "runner.query": { requires: "infra.read", method: "GET", path: "/api/v1/runners" },
  "runner.read": { requires: "infra.read", method: "GET", path: "/api/v1/runners/:id" },
  "runner.update": { requires: "infra.write", method: "PATCH", path: "/api/v1/runners/:id" },
  "runner.drain": { requires: "infra.write", method: "POST", path: "/api/v1/runners/:id/drain" },
  "runner.undrain": {
    requires: "infra.write",
    method: "POST",
    path: "/api/v1/runners/:id/undrain",
  },
  "runner.retire": { requires: "infra.write", method: "POST", path: "/api/v1/runners/:id/retire" },
  "runner.refreshFacts": {
    requires: "infra.write",
    method: "POST",
    path: "/api/v1/runners/:id/refresh-facts",
  },
  "runner.probe": {
    requires: "infra.write",
    method: "POST",
    path: "/api/v1/runners/:id/probe",
  },
  "runner.installHarness": {
    requires: "infra.write",
    method: "POST",
    path: "/api/v1/runners/:id/install-harness",
  },
  "runner.createJoinToken": {
    requires: "infra.write",
    method: "POST",
    path: "/api/v1/runners/join-tokens",
  },
  "runner.queryJoinTokens": {
    requires: "infra.write",
    method: "GET",
    path: "/api/v1/runners/join-tokens",
  },
  "runner.revokeJoinToken": {
    requires: "infra.write",
    method: "DELETE",
    path: "/api/v1/runners/join-tokens/:id",
  },

  "runnerMetrics.query": {
    requires: "infra.read",
    method: "GET",
    path: "/api/v1/runner-metrics",
  },

  "plugin.query": { requires: "infra.read", method: "GET", path: "/api/v1/plugins" },
  "plugin.read": { requires: "infra.read", method: "GET", path: "/api/v1/plugins/:id" },
  "plugin.enable": {
    requires: "infra.write",
    method: "POST",
    path: "/api/v1/plugins/:id/enable",
  },
  "plugin.disable": {
    requires: "infra.write",
    method: "POST",
    path: "/api/v1/plugins/:id/disable",
  },
  "plugin.retry": { requires: "infra.write", method: "POST", path: "/api/v1/plugins/:id/retry" },
  "plugin.resetState": {
    requires: "infra.write",
    method: "POST",
    path: "/api/v1/plugins/:id/reset-state",
  },
  "plugin.configure": {
    requires: "infra.write",
    method: "PUT",
    path: "/api/v1/plugins/:id/config",
  },
  "plugin.updateIntake": {
    requires: "infra.write",
    method: "PUT",
    path: "/api/v1/plugins/:id/intake",
  },

  "harness.query": { requires: "infra.read", method: "GET", path: "/api/v1/harnesses" },

  "provider.query": { requires: "infra.read", method: "GET", path: "/api/v1/providers" },

  "providerAccount.query": {
    requires: "infra.read",
    method: "GET",
    path: "/api/v1/provider-accounts",
  },
  "providerAccount.read": {
    requires: "infra.read",
    method: "GET",
    path: "/api/v1/provider-accounts/:id",
  },
  "providerAccount.create": {
    requires: "infra.write",
    method: "POST",
    path: "/api/v1/provider-accounts",
  },
  "providerAccount.update": {
    requires: "infra.write",
    method: "PATCH",
    path: "/api/v1/provider-accounts/:id",
  },
  "providerAccount.delete": {
    requires: "infra.write",
    method: "DELETE",
    path: "/api/v1/provider-accounts/:id",
  },
  "providerAccount.signIn": {
    requires: "infra.write",
    method: "POST",
    path: "/api/v1/provider-accounts/:id/sign-in",
  },
  "providerAccount.submitSignInCode": {
    requires: "infra.write",
    method: "POST",
    path: "/api/v1/provider-accounts/:id/sign-in-code",
  },
  "providerAccount.readCatalog": {
    requires: "infra.read",
    method: "GET",
    path: "/api/v1/provider-accounts/:id/catalog",
  },
  "providerAccount.refresh": {
    requires: "infra.write",
    method: "POST",
    path: "/api/v1/provider-accounts/:id/refresh",
  },

  "modelProfile.query": { requires: "infra.read", method: "GET", path: "/api/v1/model-profiles" },
  "modelProfile.read": {
    requires: "infra.read",
    method: "GET",
    path: "/api/v1/model-profiles/:id",
  },
  "modelProfile.create": {
    requires: "infra.write",
    method: "POST",
    path: "/api/v1/model-profiles",
  },
  "modelProfile.update": {
    requires: "infra.write",
    method: "PATCH",
    path: "/api/v1/model-profiles/:id",
  },
  "modelProfile.delete": {
    requires: "infra.write",
    method: "DELETE",
    path: "/api/v1/model-profiles/:id",
  },

  "connection.query": { requires: "connection.read", method: "GET", path: "/api/v1/connections" },
  "connection.read": {
    requires: "connection.read",
    method: "GET",
    path: "/api/v1/connections/:id",
  },
  "connection.create": {
    requires: "connection.manage",
    method: "POST",
    path: "/api/v1/connections",
  },
  "connection.update": {
    requires: "connection.manage",
    method: "PATCH",
    path: "/api/v1/connections/:id",
  },
  "connection.delete": {
    requires: "connection.manage",
    method: "DELETE",
    path: "/api/v1/connections/:id",
  },
  "connection.setCredentials": {
    requires: "connection.manage",
    method: "POST",
    path: "/api/v1/connections/:id/credentials",
  },
  "connection.listChoices": {
    requires: "connection.manage",
    method: "GET",
    path: "/api/v1/connections/:id/choices/:field",
  },
  // The input may carry the values the user pastes for a type that creates its
  // OAuth client at setup, such as a provider's configuration token.
  "connection.startOAuth": {
    requires: "connection.manage",
    carriesSecret: true,
    method: "POST",
    path: "/api/v1/oauth/start",
  },
  // The query holds the one-time `code` of the sign-in.
  "connection.finishOAuth": {
    requires: "connection.manage",
    carriesSecret: true,
    method: "POST",
    path: "/api/v1/oauth/finish",
  },
  "connection.startDeviceFlow": {
    requires: "connection.manage",
    method: "POST",
    path: "/api/v1/oauth/device/start",
  },
  "connection.pollDeviceFlow": {
    requires: "connection.manage",
    method: "POST",
    path: "/api/v1/oauth/device/poll",
  },

  "agent.query": { requires: "agent.read", method: "GET", path: "/api/v1/agents" },
  "agent.read": { requires: "agent.read", method: "GET", path: "/api/v1/agents/:id" },
  "agent.create": { requires: "agent.write", method: "POST", path: "/api/v1/agents" },
  "agent.update": { requires: "agent.write", method: "PATCH", path: "/api/v1/agents/:id" },
  "agent.delete": { requires: "agent.write", method: "DELETE", path: "/api/v1/agents/:id" },

  "assistant.query": { requires: "agent.read", method: "GET", path: "/api/v1/assistants" },
  "assistant.read": { requires: "agent.read", method: "GET", path: "/api/v1/assistants/:id" },
  "assistant.create": { requires: "agent.write", method: "POST", path: "/api/v1/assistants" },
  "assistant.update": {
    requires: "agent.write",
    method: "PATCH",
    path: "/api/v1/assistants/:id",
  },
  "assistant.delete": {
    requires: "agent.write",
    method: "DELETE",
    path: "/api/v1/assistants/:id",
  },

  // Memory is an owned sub-resource of an assistant. A session token reaches
  // only its own assistant's memory; the service checks that after the grant.
  "memory.list": {
    requires: "memory.read",
    method: "GET",
    path: "/api/v1/assistants/:id/memory",
  },
  "memory.search": {
    requires: "memory.read",
    method: "GET",
    path: "/api/v1/assistants/:id/memory/search",
  },
  "memory.read": {
    requires: "memory.read",
    method: "GET",
    path: "/api/v1/assistants/:id/memory/:name",
  },
  "memory.write": {
    requires: "memory.write",
    method: "PUT",
    path: "/api/v1/assistants/:id/memory/:name",
  },
  "memory.append": {
    requires: "memory.write",
    method: "POST",
    path: "/api/v1/assistants/:id/memory/:name/append",
  },
  "memory.delete": {
    requires: "memory.write",
    method: "DELETE",
    path: "/api/v1/assistants/:id/memory/:name",
  },

  "wikiPage.query": { requires: "wiki.read", method: "GET", path: "/api/v1/wiki-pages" },
  "wikiPage.read": { requires: "wiki.read", method: "GET", path: "/api/v1/wiki-pages/:id" },
  "wikiPage.create": { requires: "wiki.write", method: "POST", path: "/api/v1/wiki-pages" },
  "wikiPage.update": { requires: "wiki.write", method: "PATCH", path: "/api/v1/wiki-pages/:id" },
  "wikiPage.archive": {
    requires: "wiki.write",
    method: "POST",
    path: "/api/v1/wiki-pages/:id/archive",
  },
  "wikiPage.restore": {
    requires: "wiki.write",
    method: "POST",
    path: "/api/v1/wiki-pages/:id/restore",
  },

  "skill.query": { requires: "skill.read", method: "GET", path: "/api/v1/skills" },
  "skill.read": { requires: "skill.read", method: "GET", path: "/api/v1/skills/:name" },
  // The service refuses every caller but the user, whatever grants a
  // session's profile holds: a session proposes a skill instead.
  "skill.import": { requires: "skill.apply", method: "POST", path: "/api/v1/skills/import" },
  // Only a session may call it: the service refuses every other caller.
  "skill.propose": { requires: "skill.write", method: "POST", path: "/api/v1/skills/propose" },
  "skill.delete": { requires: "skill.apply", method: "DELETE", path: "/api/v1/skills/:name" },
  "skill.check": { requires: "skill.write", method: "POST", path: "/api/v1/skills/check" },
  "skill.diff": {
    requires: "skill.read",
    method: "GET",
    path: "/api/v1/skills/:name/revisions/:revisionHash/diff",
  },
  "skill.apply": {
    requires: "skill.apply",
    method: "POST",
    path: "/api/v1/skills/:name/revisions/:revisionHash/apply",
  },
  "skill.reject": {
    requires: "skill.apply",
    method: "POST",
    path: "/api/v1/skills/:name/revisions/:revisionHash/reject",
  },
  "skill.applyUpdates": {
    requires: "skill.apply",
    method: "POST",
    path: "/api/v1/skills/apply-updates",
  },

  "mcpServer.query": { requires: "mcp.read", method: "GET", path: "/api/v1/mcp-servers" },
  "mcpServer.read": { requires: "mcp.read", method: "GET", path: "/api/v1/mcp-servers/:id" },
  "mcpServer.create": {
    requires: "mcp.manage",
    carriesSecret: true,
    method: "POST",
    path: "/api/v1/mcp-servers",
  },
  "mcpServer.update": { requires: "mcp.manage", method: "PATCH", path: "/api/v1/mcp-servers/:id" },
  "mcpServer.delete": { requires: "mcp.manage", method: "DELETE", path: "/api/v1/mcp-servers/:id" },
  "mcpServer.check": {
    requires: "mcp.manage",
    method: "POST",
    path: "/api/v1/mcp-servers/:id/check",
  },
  "mcpServer.setToken": {
    requires: "mcp.manage",
    carriesSecret: true,
    method: "POST",
    path: "/api/v1/mcp-servers/:id/token",
  },
  "mcpServer.startSignIn": {
    requires: "mcp.manage",
    method: "POST",
    path: "/api/v1/mcp-servers/:id/sign-in",
  },
  // The query holds the one-time `code` of the sign-in.
  "mcpServer.finishSignIn": {
    requires: "mcp.manage",
    carriesSecret: true,
    method: "POST",
    path: "/api/v1/mcp-servers/:id/sign-in/finish",
  },

  "conversation.query": { requires: "agent.read", method: "GET", path: "/api/v1/conversations" },
  "conversation.read": {
    requires: "agent.read",
    method: "GET",
    path: "/api/v1/conversations/:id",
  },
  "conversation.queryMessages": {
    requires: "agent.read",
    method: "GET",
    path: "/api/v1/conversations/:id/messages",
  },
  "conversation.send": {
    requires: "agent.write",
    method: "POST",
    path: "/api/v1/conversations/:id/messages",
  },

  "session.query": { requires: "session.read", method: "GET", path: "/api/v1/sessions" },
  "session.read": { requires: "session.read", method: "GET", path: "/api/v1/sessions/:id" },
  "session.querySubagents": {
    requires: "session.read",
    method: "GET",
    path: "/api/v1/sessions/:id/subagents",
  },
  "session.querySkills": {
    requires: "session.read",
    method: "GET",
    path: "/api/v1/sessions/:id/skills",
  },
  // Reads the main workspace of each repo on the runner, so it needs the same
  // grant as reading workspaces.
  "session.previewSkills": {
    requires: "workspace.read",
    method: "GET",
    path: "/api/v1/sessions/preview-skills",
  },
  // Whether a spawn starts a Thread is known only after the body is decoded:
  // it names no `agentId`. So the static check cannot also require
  // `thread.start`, and `placeSession` checks it itself.
  "session.spawn": { requires: "session.spawn", method: "POST", path: "/api/v1/sessions" },
  "session.update": {
    requires: "session.steer",
    method: "PATCH",
    path: "/api/v1/sessions/:id",
  },
  "session.input": {
    requires: "session.steer",
    method: "POST",
    path: "/api/v1/sessions/:id/input",
    usableIn: ["notification.answer"],
  },
  "session.interrupt": {
    requires: "session.steer",
    method: "POST",
    path: "/api/v1/sessions/:id/interrupt",
  },
  "session.respondToApprovalRequest": {
    requires: "session.steer",
    method: "POST",
    path: "/api/v1/sessions/:id/respond-to-approval-request",
    usableIn: ["notification.answer"],
  },
  "session.respondToQuestion": {
    requires: "session.steer",
    method: "POST",
    path: "/api/v1/sessions/:id/respond-to-question",
  },
  "session.stop": {
    requires: "session.steer",
    method: "POST",
    path: "/api/v1/sessions/:id/stop",
  },
  // Continuing opens a new session on the same native transcript. That is
  // spawning, not steering, even though the path holds an existing session id.
  // Forking a Thread also needs `thread.start`, which `continueSession` checks
  // once it has read the parent.
  "session.continue": {
    requires: "session.spawn",
    method: "POST",
    path: "/api/v1/sessions/:id/continue",
  },
  // Marking a Thread Done or reopening it changes how the Thread is filed,
  // not what it runs, but it is still a change to a session someone drives,
  // so it takes the same grant as stopping one. Both take a list of ids, so
  // their paths are the collection's plus the verb.
  "session.markDone": {
    requires: "session.steer",
    method: "POST",
    path: "/api/v1/sessions/mark-done",
  },
  "session.reopen": {
    requires: "session.steer",
    method: "POST",
    path: "/api/v1/sessions/reopen",
  },
  // Moving a Thread to another Task changes how it is filed, as marking it
  // Done does, so it takes the same grant. Only the user may do it.
  "session.moveToTask": {
    requires: "session.steer",
    method: "POST",
    path: "/api/v1/sessions/:id/move-to-task",
  },
  // Marking a session seen changes only the user's own reading mark, but it
  // is still a write to a session, so it takes the same grant as the other
  // writes the user makes. Only the user may do it.
  "session.markSeen": {
    requires: "session.steer",
    method: "POST",
    path: "/api/v1/sessions/:id/seen",
  },
  // Marking a session unread is the user's own reading mark again, so it takes
  // the grant markSeen takes. Only the user may do it.
  "session.markUnread": {
    requires: "session.steer",
    method: "POST",
    path: "/api/v1/sessions/:id/unread",
  },
  // Snoozing hides a Thread from the user's own sidebar, so it takes the grant
  // markSeen takes. Only the user may do it.
  "session.snooze": {
    requires: "session.steer",
    method: "POST",
    path: "/api/v1/sessions/snooze",
  },
  "session.unsnooze": {
    requires: "session.steer",
    method: "POST",
    path: "/api/v1/sessions/unsnooze",
  },
  // Pinning changes only where a Thread sits in the user's own sidebar, so it
  // takes the grant snoozing takes. Only the user may do it.
  "session.pin": {
    requires: "session.steer",
    method: "POST",
    path: "/api/v1/sessions/pin",
  },
  "session.unpin": {
    requires: "session.steer",
    method: "POST",
    path: "/api/v1/sessions/unpin",
  },
  // Archiving puts Threads away for good. The grant is the one the user
  // holds, but the operation is also refused to every session token, whatever
  // its profile holds, because an agent that archived a Thread could make the
  // user's work unresumable without the user seeing it.
  "session.archive": {
    requires: "session.steer",
    method: "POST",
    path: "/api/v1/sessions/archive",
  },

  // Owned sub-resources of a session: the id in the path is the session's, and
  // the grant is the session's, because an input is what that session was told.
  "input.query": {
    requires: "session.read",
    method: "GET",
    path: "/api/v1/sessions/:id/inputs",
  },
  "input.update": {
    requires: "session.steer",
    method: "PATCH",
    path: "/api/v1/sessions/:id/inputs/:inputId",
  },
  "input.cancel": {
    requires: "session.steer",
    method: "DELETE",
    path: "/api/v1/sessions/:id/inputs/:inputId",
  },
  "input.steer": {
    requires: "session.steer",
    method: "POST",
    path: "/api/v1/sessions/:id/inputs/:inputId/steer",
  },

  // A session caller also needs `session.read`, and some changes are the
  // user's or the author's only; the service checks both.
  "reviewComment.create": {
    requires: "review.write",
    method: "POST",
    path: "/api/v1/sessions/:id/review-comments",
  },
  "reviewComment.query": {
    requires: "review.read",
    method: "GET",
    path: "/api/v1/sessions/:id/review-comments",
  },
  "reviewComment.read": {
    requires: "review.read",
    method: "GET",
    path: "/api/v1/review-comments/:id",
  },
  "reviewComment.update": {
    requires: "review.write",
    method: "PATCH",
    path: "/api/v1/review-comments/:id",
  },
  "reviewComment.include": {
    requires: "review.write",
    method: "POST",
    path: "/api/v1/sessions/:id/review-comments/include",
  },
  "reviewComment.publish": {
    requires: "review.write",
    method: "POST",
    path: "/api/v1/review-comments/:id/publish",
  },
  "reviewComment.delete": {
    requires: "review.write",
    method: "DELETE",
    path: "/api/v1/review-comments/:id",
  },

  // An owned sub-resource: the id in the path is the session's, and the grant
  // is the session's own read, because a transcript is what that session said.
  "transcript.read": {
    requires: "session.read",
    method: "GET",
    path: "/api/v1/sessions/:id/transcript",
  },
  "transcript.query": { requires: "session.read", method: "GET", path: "/api/v1/transcripts" },
  "artifact.put": { requires: "artifact.write", method: "POST", path: "/api/v1/artifacts" },
  "artifact.query": { requires: "artifact.read", method: "GET", path: "/api/v1/artifacts" },
  "artifact.read": { requires: "artifact.read", method: "GET", path: "/api/v1/artifacts/:id" },
  "attachment.create": {
    requires: "session.steer",
    method: "POST",
    path: "/api/v1/attachments",
  },
  "attachment.readContent": {
    requires: "session.read",
    method: "GET",
    path: "/api/v1/attachments/:id/content",
  },
  "attachment.delete": {
    requires: "session.steer",
    method: "DELETE",
    path: "/api/v1/attachments/:id",
  },

  "controller.read": { requires: "infra.read", method: "GET", path: "/api/v1/controller" },
  "controller.update": { requires: "infra.write", method: "PATCH", path: "/api/v1/controller" },
  "controller.createPromotionToken": {
    requires: "infra.write",
    method: "POST",
    path: "/api/v1/controller/promotion-tokens",
  },
} as const satisfies Record<string, OperationRow>;

/** Every operation id in the public API. */
export type OperationId = keyof typeof TABLE;

export interface Operation extends OperationRow {
  readonly id: OperationId;
}

export const OPERATIONS = TABLE;

/** Every operation, in table order: what the CLI enumerates for `--help`. */
export const ALL_OPERATIONS: ReadonlyArray<Operation> = Object.entries(TABLE).map(([id, row]) => ({
  id: id as OperationId,
  ...row,
}));

/** Checks whether the string is an operation id. */
export const isOperationId = (id: string): id is OperationId => id in TABLE;

const ROWS: Readonly<Record<OperationId, OperationRow>> = TABLE;

/** Returns what a caller must hold to call the operation. */
export const readRequirement = (id: OperationId): Requirement => TABLE[id].requires;

/**
 * Checks whether the operation's input can carry a credential or a secret
 * value. These are the operations that need:
 *
 * - a grant of the `credential` or `secret` family;
 * - a grant of the `infra` family, because a Provider Account is given its API
 *   keys;
 * - `connection.manage`, because a Connection is created with its
 *   credentials;
 * - no grant at all, before sign-in: `auth.login` and `setup.complete` carry
 *   a password;
 * - a row that sets `carriesSecret`, which takes a token.
 *
 * Text that could hold such a value must not be copied into a record many
 * readers see, such as a notification or an event.
 */
export const canCarrySecrets = (id: OperationId): boolean => {
  const requirement = readRequirement(id);
  return (
    /^(credential|secret|infra)\./.test(requirement) ||
    requirement === "connection.manage" ||
    requirement === "unauthenticated" ||
    requirement === "setup-token" ||
    ROWS[id].carriesSecret === true
  );
};
