# Domain model

This document pins the shape of every Hercule domain entity: the fields the design tickets fixed, the relationships between entities and which of them are optional, the one fixed status axis each entity carries, the identity rules (Hercule ids versus harness-native and external ids), and the platform events each entity emits. Where another document owns a record's field list (Run, Step record, Notification, SessionSpec, Trigger, event envelope, memory documents, permission profiles), this document keeps purpose, relationships, status axis and identity and links the owner for the fields. Behaviour belongs to the owning subsystem document and is only pointed at here. The vocabulary is the glossary in [GLOSSARY.md](../../GLOSSARY.md); this document does not restate definitions.

## Model-wide rules

These rules hold for every entity below.

1. **All links are optional; no mandatory parents.** A session needs no task, run, workspace, or conversation. A run needs no task or workflow. A task needs no project. Every relationship in this document is optional unless it says "required". Rationale: the predecessor's mandatory `task_id` was its biggest structural mistake ([Domain model & ubiquitous language](https://github.com/theagenticage/hercule/issues/6)).
2. **One fixed status axis per entity, no user-definable domain states.** Where an entity has a status, its enum is fixed by this document or the owning document it links. No entity accepts user-defined states. Kanban-style groupings~~, "needs a call", "proposed", tiers like Now / Today / When you can, and topic tabs~~ are presentation over labels and fixed fields, never domain states. *(Amended 2026-10-10, [#395](https://github.com/theagenticage/hercule/issues/395), [#392](https://github.com/theagenticage/hercule/issues/392): the Intake words this rule listed are retired, and a Proposal is now a Signal of its own, below.)*
3. **Labels are not states.** Labels are bare strings in a flat namespace, created implicitly on first use. There is no label registry entity; the core blesses no label (shipped workflows may use conventional ones ~~such as `proposed`~~; topics are labels). *(Amended 2026-10-10, [#395](https://github.com/theagenticage/hercule/issues/395), [#392](https://github.com/theagenticage/hercule/issues/392): `proposed` is retired; a Proposal is a `proposal` Signal and no Task exists until Accept.)* Colours and descriptions of labels are presentation. A label never gates, transitions, or auto-derives a status.
4. **The controller owns all domain state; runners own material state.** Every entity here is a row in the controller's one SQLite database ([04-state-store.md](./04-state-store.md)). Workspace files, harness-native session data and the runner's event outbox live on runner disk and are referenced from the controller only by id ([03-controller-and-runners.md](./03-controller-and-runners.md), [ADR 0002](../adr/0002-orchestration-stays-on-the-controller.md)).
5. **Controller records hold no absolute paths; runner paths are runner-owned facts keyed by id.** The rules are in [04-state-store.md](./04-state-store.md) (Relocatable Data Root).
6. **Every mutation is actor-stamped** (`user` or `session:<id>`) in the event log; no entity carries a separate audit trail ([11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md)).
7. **Secrets are references.** Fields marked "secret" hold a reference into the owner-scoped secrets table; the value never appears in any entity row, log line or API response ([13-security.md](./13-security.md)).
8. **Single user, widen later.** No entity carries an owner or tenant column in v1. The `actor` field and the user record are the places a later multi-user model widens; nothing else may assume "the user".
9. **Sessions copy, never reference.** An Agent supplies values at spawn; the Session row holds its own copy of everything that shaped it (its `spec`, its `permissionProfileId`), and no property of a running or past session is ever read through its `agentId`. `agentId` is lineage. A session with no agent at all is a Thread (below). Reassigning an agent's profile or changing its defaults affects sessions spawned afterwards; editing a profile's grants applies live, because the session points at the profile row ([ADR 0030](../adr/0030-sessions-copy-their-configuration-and-a-thread-has-no-agent.md); resolved 2026-09-01, [Domain model residue](https://github.com/theagenticage/hercule/issues/46)).

**Ids** (resolved 2026-09-01, [Domain model residue](https://github.com/theagenticage/hercule/issues/46)): every Hercule-owned entity is identified by a **UUIDv7** minted by the controller, stored as a 16-byte primary key and rendered as the canonical lowercase string on the wire, in typed references (`run:<uuid>`, `session:<uuid>`), in actor stamps and in branch names. The one exception is the Event, whose `id` is the integer log position ([08-events-and-connections.md](./08-events-and-connections.md)); per-session stream rows are keyed by (session, position). Where a human reads or types an id, the short form is the **last eight hex characters** (the random tail; the head is a timestamp shared by every id minted in the same minute), and the CLI accepts a full id or an unambiguous tail of eight or more characters (`conflict` if ambiguous). Rationale and storage rules: [04-state-store.md](./04-state-store.md).

## Entity-relationship overview

```mermaid
erDiagram
  PROJECT |o--o{ TASK : "projectId (optional)"
  PROJECT }o--o{ RESOURCE : "spans"
  INITIATIVE |o--o{ TASK : "initiativeId (optional, at most one)"
  TASK }o--o{ TASK : "waits on (task_blockers, a DAG)"
  PROJECT |o--o{ INITIATIVE : "projectId (its lane, optional)"
  CONNECTION |o--o{ RESOURCE : "reached via (optional)"
  RESOURCE ||--o{ CHECKOUT : "working copy of"
  WORKSPACE ||--o{ CHECKOUT : "contains 0..N"
  RUNNER ||--o{ WORKSPACE : "pinned to"
  RUNNER ||--o{ SESSION : "pinned to"
  WORKSPACE |o--o{ SESSION : "cwd (optional)"
  TASK |o--o{ SESSION : "taskId (always on a Thread)"
  TASK |o--o{ RUN : "optional link"
  TASK ||--o{ PROVENANCE_ENTRY : "never edited"
  PROVENANCE_ENTRY }o--o| EVENT : "eventId (optional)"
  PROVENANCE_ENTRY }o--o| RUN : "runId (optional)"
  WORKFLOW |o--o{ RUN : "stamped from (optional)"
  WORKFLOW ||--o{ TRIGGER : "owns"
  WORKFLOW ||--o{ STEP : "graph nodes"
  RUN ||--|| EXECUTION_PLAN : "freezes"
  RUN ||--o{ STEP_RECORD : "per step per iteration"
  STEP_RECORD |o--o| SESSION : "agent step"
  RUN ||--o{ SUBSCRIPTION : "holds"
  SESSION ||--o{ SUBSCRIPTION : "holds"
  EVENT |o--o{ RUN : "triggerEvent (copied)"
  TRIGGER ||--o{ RUN : "spawned by (start trigger)"
  SESSION ||--o{ TURN : "episodes"
  SESSION ||--o{ QUEUED_INPUT : "controller-owned queue"
  SESSION ||--|| SESSION_BINDING : "native id"
  SESSION ||--|| SESSION_TOKEN : "minted per session"
  AGENT |o--o{ SESSION : "lineage (optional; null = Thread)"
  SESSION }o--|| PERMISSION_PROFILE : "copied at spawn"
  AGENT }o--|| PERMISSION_PROFILE : "bounded by"
  PROVIDER ||--o{ PROVIDER_ACCOUNT : "account at"
  PROVIDER_ACCOUNT ||--o{ AGENT : "runs on"
  PROVIDER_ACCOUNT ||--o{ SESSION : "routing key, with a harness"
  HARNESS ||--o{ SESSION : "runs in"
  PROVIDER_ACCOUNT ||--o{ CAPABILITY_SNAPSHOT : "per harness per runner"
  RUNNER ||--o{ CAPABILITY_SNAPSHOT : "probed on"
  PROVIDER_ACCOUNT ||--o| MODEL_CATALOG : "lists"
  PROVIDER_ACCOUNT ||--o| ACCOUNT_USAGE : "reported"
  MODEL_PROFILE }o--o{ PROVIDER_ACCOUNT : "picks models from"
  PROJECT }o--o| MODEL_PROFILE : "modelProfileId (optional)"
  PROJECT }o--o{ MCP_SERVER : "mcpServerIds (default for new threads)"
  SESSION }o--o{ MCP_SERVER : "mcpServers (its own list)"
  CONNECTION |o--o{ MCP_SERVER : "reached via (plugin servers)"
  ASSISTANT ||--|| AGENT : "specialization of"
  ASSISTANT ||--o{ CONVERSATION : "one per platform container"
  ASSISTANT ||--o{ CHANNEL_BINDING : "reached through"
  ASSISTANT ||--o{ MEMORY_DOCUMENT : "core + topics"
  CONVERSATION ||--o{ SESSION : "lineage"
  CONVERSATION ||--o{ CONVERSATION_MESSAGE : "stores"
  CONNECTION ||--o{ CHANNEL_BINDING : "scope of"
  CONNECTION ||--o{ EVENT : "stamped on"
  PLUGIN ||--o{ CONNECTION : "defines type"
  PLUGIN ||--o{ HARNESS : "registers definition"
  PLUGIN ||--o{ PROVIDER : "registers definition"
  NOTIFICATION }o--o| RUN : "about (optional)"
  NOTIFICATION }o--o| TASK : "about (optional)"
  NOTIFICATION }o--o| SESSION : "about (optional)"
  SIGNAL }o--o| EVENT : "origin and resolution (optional)"
  SIGNAL }o--o| RUN : "raised by (optional)"
  IGNORE_RULE ||--o{ IGNORE_RULE_CATCH : "caught"
  IGNORE_RULE_CATCH ||--|| EVENT : "eventId"
  SCREENING }o--|| EVENT : "one per event and kind"
  SCREENING }o--o| RUN : "screened by (optional)"
  RESOURCE ||--o{ DISCUSSION : "repo only"
  DISCUSSION ||--o{ POST : "append-only"
  DISCUSSION }o--o{ SESSION : "participants"
  RESOURCE ||--o{ WIKI_PAGE : "the repo's Wiki"
  WIKI_PAGE ||--o{ WIKI_REVISION : "append-only"
  SKILL ||--o{ SKILL_REVISION : "revisions"
  SKILL |o--o| SKILL_REVISION : "currentRevisionHash (optional)"
  SKILL |o--o| SKILL_REVISION : "availableRevisionHash (optional)"
```

*(Diagram amended 2026-10-10, [#395](https://github.com/theagenticage/hercule/issues/395): Signal, Snooze, Ignore Rule with its catches, and Screening.)* *(Diagram amended 2026-11-21, [#1243](https://github.com/theagenticage/hercule/issues/1243): Snooze is removed.)*

*(Diagram amended 2026-10-14, [#665](https://github.com/theagenticage/hercule/issues/665): Discussion, Post, Wiki Page and its revisions.)*

*(Diagram amended 2026-10-18, [#312](https://github.com/theagenticage/hercule/issues/312): Skill and its Skill Revisions.)*

*(Diagram amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406): Provider instance is replaced by Harness, Provider and Provider Account, with the account's Model Catalog and Account Usage, and Model Profiles that a Project may name; [ADR 0048](../adr/0048-harnesses-and-provider-accounts-are-separate.md).)*

*(Diagram amended 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207): MCP Server, named by a Project as a default and by a Session as its own list, and reached through a Connection when a plugin offers it; [ADR 0059](../adr/0059-sessions-reach-mcp-servers-through-a-gateway-in-the-controller.md).)*

In prose, the model has ~~five~~ six clusters:

- **Work triangle**: Task (intent), Run (execution of a plan), Session (agent conversation). Any two are linked only when the link is meaningful; links live on the Run and Session side, and a Task's runs and sessions are derived by query.
- **Automation**: Workflow owns Triggers and Steps; a Run freezes an Execution Plan and holds Subscriptions; Events flow through one pipeline stamped with their Connection; Notifications are ~~the output to the user~~ Hercule's own messages to the user, and Signals are what Intake asks of the user (*(Amended 2026-10-10, [#395](https://github.com/theagenticage/hercule/issues/395); [ADR 0040](../adr/0040-intake-holds-signals-notifications-are-hercules-own-messages.md).)*); Ignore Rules and Screenings decide which events become Signals.
- **Actors and access**: Agent (with a Permission Profile), Assistant (an Agent plus Conversations, Channel Bindings and Memory), Thread (a session the user drives with no Agent), Platform Identities (owner / trusted), Actor stamps, Session Tokens, API Keys, Grants and Permission Requests.
- **Organization**: Project spans Resources; Resources are checked out into Workspaces on Runners as Checkouts; Resources may reference the Connection that reaches them. *(Amended 2026-10-18, [#312](https://github.com/theagenticage/hercule/issues/312).)* The Skill Library holds Skills with their Skill Revisions.
- **Infrastructure and extension**: Controller identity, Runners (with states and capabilities), ~~Provider instances with Capability Snapshots~~ Harnesses, Providers and Provider Accounts (with Capability Snapshots, a Model Catalog and Account Usage), Model Profiles *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)*, Plugins with their state, Connections, MCP Servers *(Amended 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)*, Secrets.
- **Coordination** *(Added 2026-10-14, [#665](https://github.com/theagenticage/hercule/issues/665).)*: per repo Resource, Discussions with their Posts, and a Wiki of Wiki Pages with their revisions. Sessions that edit the same file meet in a Discussion ([19-agent-coordination.md](./19-agent-coordination.md)).

## Work

### Task

Purpose: the thin, work-type-agnostic work item that triage produces and workflows consume ([ADR 0019](../adr/0019-the-task-model-is-thin-workflows-own-task-semantics.md)).

Fields (pinned):

| Field | Type | Notes |
|---|---|---|
| `id` | Hercule id | |
| `title` | string | |
| `description` | markdown | Enrichment edits this; no comment thread in v1 |
| `stage` | enum | *(Added 2026-11-07, [#1029](https://github.com/theagenticage/hercule/issues/1029).)* `exploring`, `planned`, `building`, `in-review`, `landed`, `done`, `dropped`. Fixed axis, below. The truth about where the Task stands |
| `status` | enum | A coarse reading of `stage`, below. Written only from the stage |
| `priority` | enum | `urgent` / `high` / `normal` / `low`; optional, default `normal`; user and agents write the same field through the same op |
| `labels` | string[] | Bare strings, flat namespace, implicit creation |
| `projectId` | Hercule id, optional | At most one project |
| `mcpServers` | *(Added 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)* the session's own list of MCP Servers ([MCP Server](#mcp-server), below): an array of `{ mcpServerId, name, leftOut }`, empty by default. `name` is the server's name when the entry was written; it never changes. `leftOut` is written only at a start. It is the reason the server was left out at the last start, an `McpServerLeftOutReason`: `"switched-off"`, `"checking"`, `"needs-sign-in"`, `"unreachable"`, `"error"`, `"runner-too-old"`, `"harness-unsupported"` or `"missing-grant"` (the session's profile lacks `mcp.use`). It is `null` when the server could be called at the last start, and also for an entry added since, which has not been checked at a start yet. [21-mcp.md](./21-mcp.md) section 3.8 has the precedence when several reasons apply. Every session kind has the field. Only a Thread's list can be non-empty in v1: the list of an Agent's session, a workflow step's session and an assistant's session is empty until [#222](https://github.com/theagenticage/hercule/issues/222). The list is the session's own copy (rule 9): changing a Project's list or the thread defaults later never touches it. It is not the `mcpServers` of `spec`: that field of the `SessionSpec` holds the one entry that points the harness at the MCP Gateway ([06-providers.md](./06-providers.md) section 4). The rules for who sets the list and what a new session starts with are in the Thread section, below. When `leftOut` is written, and what the gateway serves, is in [21-mcp.md](./21-mcp.md) |
| `initiativeId` | Hercule id, optional | *(Added 2026-11-08, [#1036](https://github.com/theagenticage/hercule/issues/1036), [ADR 0056](../adr/0056-initiatives-and-blockers-are-thin-structure-over-tasks.md).)* At most one [Initiative](#initiative). A Task may also wait on other Tasks; that is the `task_blockers` relation below, not a field of the row |
| `provenance` | Provenance entry[] | Entries are never edited or removed; a merge can move them to another Task ([09-tasks.md](./09-tasks.md#merging-tasks)) |
| `createdAt`, `updatedAt`, `stageChangedAt`, `statusChangedAt` | timestamps | `stageChangedAt` moves only when `stage` changes, and `statusChangedAt` only when `status` changes |
| `deletedAt` | timestamp, optional | soft delete: set by `task.delete`, the row stays (Deletion rules, below) |

Not present in v1: assignee, subtasks, comments, a suggested-priority shadow field (the actor-stamped event log serves that need).

Stage axis *(added 2026-11-07, [#1029](https://github.com/theagenticage/hercule/issues/1029), [ADR 0052](../adr/0052-tasks-have-a-stage-and-threads-join-them.md))*: `exploring`, `planned`, `building`, `in-review`, `landed`, `done`, `dropped`, a fixed list. Status axis: `open` -> `in-progress` -> `done`, plus `cancelled`, a coarse reading of the stage (`exploring` and `planned` are `open`, `building`, `in-review` and `landed` are `in-progress`, `done` is `done`, `dropped` is `cancelled`). `task.update { status }` still works and picks a stage; sending `stage` and `status` together is refused. Any-to-any transitions; no state machine enforcement; no core auto-transitions; no completion gating. A stage, and so a status, changes only via an explicit `task.update`; the one thing the core does by itself is create a Task, at `exploring`, for a Thread that has none to join. "Done means the PR merged" is a shipped-workflow convention implemented by the work run's own signal trigger and a final `task.update` step ([09-tasks.md](./09-tasks.md)). `cancelled` means decided not to do; delete (soft, `deletedAt`) means it should never have existed: the row stays for history, `task.read` answers `not_found`, and the event log keeps the audit (Deletion rules, below).

Relationships: `projectId` and `initiativeId` optional. *(Added 2026-11-08, [#1036](https://github.com/theagenticage/hercule/issues/1036), [ADR 0056](../adr/0056-initiatives-and-blockers-are-thin-structure-over-tasks.md).)* **Blockers:** a Task waits on other Tasks through `task_blockers (task_id, blocked_by_task_id, created_at, created_by)`, one stored direction owned by the tasks domain, with "blocks" as the inverse read. The edges are always a DAG, a finished blocker stops blocking while its edge stays, and the core gates nothing on them ([09-tasks.md](./09-tasks.md#blockers)). Run and Session links to a task live on the Run and Session rows; the task's run and session lists are derived by query. *(Amended 2026-11-07, [#1029](https://github.com/theagenticage/hercule/issues/1029).)* Every Thread has a Task: the core picks one when it writes the Thread, or makes one ([09-tasks.md](./09-tasks.md#threads-and-their-tasks)). A Task is joined to an ephemeral workspace by an explicit row, `task_workspaces`, so that later Threads in the same folder land on the same Task. ~~Proposal (a Task labelled `proposed` plus its pending decision Notification) and~~ Topic (a label) ~~are~~ is vocabulary over this row, not a field. *(Amended 2026-10-10, [#395](https://github.com/theagenticage/hercule/issues/395), [#392](https://github.com/theagenticage/hercule/issues/392).)* A Proposal is a `proposal` Signal (below), not a Task: no Task exists until the user presses Accept.

Identity: Hercule id only. External refs live in provenance and are never unique across tasks.

Platform events: `task.created` carries a full snapshot (it fires for the Task the core makes for a Thread too); `task.updated` carries `{taskId, changes}` where `changes` holds `{old, new}` per changed scalar field (`changes.status` whenever the coarse status changes, `changes.stage` for every stage change, and, *(added 2026-11-08, [#1036](https://github.com/theagenticage/hercule/issues/1036))* `changes.initiativeId`) and `{added, removed}` per changed array field (`changes.blockedBy` lists blocker Task ids); one update op emits exactly one event; provenance-only appends also emit `task.updated`. `task.deleted` carries `{taskId, snapshot}`, the final row, because nothing can read it afterwards. The actor is the envelope's `actor` field, not repeated in the payload ([08-events-and-connections.md](./08-events-and-connections.md), [09-tasks.md](./09-tasks.md)).

### Provenance entry

Purpose: one record of an event, run or external thing that created or touched a task. New entries are only appended, and an entry is never edited or removed. *(Amended 2026-11-07, [#1031](https://github.com/theagenticage/hercule/issues/1031).)* A merge of two Tasks moves the merged Task's entries to the survivor, whole and unchanged ([09-tasks.md](./09-tasks.md#merging-tasks)).

Shape (pinned): `{ ref?: ExternalRef, eventId?: Hercule id, runId?: Hercule id, at: timestamp, actor: Actor }`. Entries are never edited or removed.

External Ref canonical form: a fully-qualified id `<type>:<kind>:<identity>`, for example `github:issue:owner/repo#42`, `gmail:thread:<id>`, `sentry:issue:123`. The plugin that defines the type owns canonicalization. The Connection an event arrived through is excluded from the identity. No uniqueness constraint across tasks: the `task.query` guard convention treats "any open task with this ref" as ~~the duplicate signal~~ a later event about the same thing *(amended 2026-10-10, [#395](https://github.com/theagenticage/hercule/issues/395))* ([09-tasks.md](./09-tasks.md), [10-triage-intake-and-notifications.md](./10-triage-intake-and-notifications.md)). Refs typically originate from the event envelope's `refs` field and are copied here by triage.

Relationships: `eventId` points into the event log (the referenced event may be TTL-pruned; the entry survives), `runId` into Runs.

An entry MUST carry at least one of `ref`, `eventId`, `runId` (`validation` otherwise; resolved 2026-09-01, [Domain model residue](https://github.com/theagenticage/hercule/issues/46)): `{at, actor}` alone says nothing the actor-stamped `task.updated` event does not. A hand-made task simply has an empty provenance list.

### Initiative

*(Added 2026-11-08, [#1036](https://github.com/theagenticage/hercule/issues/1036), [ADR 0056](../adr/0056-initiatives-and-blockers-are-thin-structure-over-tasks.md).)* Purpose: the user's own lasting intent, such as "Gift card refunds", that several Tasks serve. A Task belongs to at most one. It is a grouping and a colour on Work, with a target and a close; it carries no behaviour and gates nothing ([ADR 0056](../adr/0056-initiatives-and-blockers-are-thin-structure-over-tasks.md)). It is not a Project, which groups materials and is the lane a card sits in, and it is not an outside initiative, which is an External Entity ([External Entity](#external-entity)) and only ever a lane or a filter.

Fields (pinned):

| Field | Type | Notes |
|---|---|---|
| `id` | Hercule id | |
| `name` | string | 1 to 200 characters |
| `intent` | string | What this is for. 0 to 2000 characters |
| `target` | string, optional | What finished looks like, when it is a goal. 1 to 200 characters |
| `targetDate` | timestamp, optional | |
| `hue` | one of `INITIATIVE_HUES` | The hue of its flag, line and beads: 245, 150, 300, 200, 345, 118, 270, 175, 325, 222, 135, 100 (oklch). The list keeps away from marigold and tomato, which mean things. Create with no hue takes the one used by the fewest open Initiatives, ties in list order |
| `projectId` | Hercule id, optional | The lane it draws in under "In lanes". Absent, or a project no longer listed: the No project lane |
| `closedAt` | timestamp, optional | Set when the user closes it. Its Tasks keep their `initiativeId` |
| `createdAt`, `updatedAt` | timestamps | |
| `deletedAt` | timestamp, optional | Soft delete, like a Task |

Relationships: a Task names at most one Initiative, and an Initiative may hold Tasks from several projects. A project's soft-delete does not touch its Initiatives. Created, changed, closed, reopened and deleted only by the user, even when a session holds the grant. The operations and the rules for a Task's `initiativeId` are in [11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md#initiative) and [09-tasks.md](./09-tasks.md#initiatives).

Status axis: none; `closedAt` is a flag, not a state machine. Identity: Hercule id only. Platform events: none. An Initiative announces on the `initiative` live topic only ([14-web-app.md](./14-web-app.md)); a change to a Task's `initiativeId` is a `task.updated`.

### External Entity

*(Added 2026-11-07, [#1032](https://github.com/theagenticage/hercule/issues/1032); [ADR 0054](../adr/0054-external-entities-are-durable-records-kept-true-by-polls.md).)*

Purpose: a durable record of one outside thing, such as a pull request or a ticket, kept true by a plugin's polls. It is what the Inbox lists and what Work groups by. It is never a copy of the thing.

Fields: owned by [20 section 1](./20-external-entities.md#1-the-model). One row per canonical External Ref, holding the rendered slots a card draws (identifier, title, status, person, facts) and copies of the kind's `noun`, `card`, `pace` and `patience`, so a card draws after its plugin is gone.

Relationships, all by ref and never by the entity's id, so each outlives pruning:

- **Observation**: one row per ref and Connection. It holds the concerns that Connection reported, whether it can read the ref, and its read bookkeeping. An entity's concern, access and freshness are derived from its observations.
- **Scan**: one row per Connection and kind, `last_complete_at`.
- **Relation Claim**: one row per claim that one ref is `part-of` or `linked` to another, by a source, a person or a text, and `current` or `conflicted`. `part-of` is a graph and stays acyclic.
- **Task link** (`task_entity_links`): one row per Task and ref, written with the Task's provenance and by `takeOn` and `addToWork`. `following` on a link says the user added the thing to Work from nothing that concerned them. `taken_at` says when the user took the thing on through this link (null when they did not): Take on and Add to Work set it, also on a link that a hand-off, a session or a signal made. The link is the relation and provenance stays the history ([09-tasks.md](./09-tasks.md#entity-links)).

Status axes: none stored. `lifecycle` (`open`, `completed`, `abandoned`) is the source's word and Hercule never sets it. Whether a card is on the Inbox, its `access` and `stale` are worked out on read. A card is dismissed by `dismissed_at`, undone by `restore`.

Identity: Hercule id, and `UNIQUE (ref)`. Two Connections that see one thing share one entity. A ref is not unique across Tasks.

Platform events: none. A poll that changes an entity emits no event and raises no signal. The live topic `externalEntity` nudges clients ([14-web-app.md](./14-web-app.md#wire-format)).

Deletion: no operation deletes an entity. A daily sweep prunes one with no concern, no Task link, no open signal and no dismissal after 30 days without change ([20 section 4.3](./20-external-entities.md#43-pruning)). Claims, links and signals key on the ref, so they stay readable.

### Run

Purpose: one execution of a frozen Execution Plan, the only thing called a run ([ADR 0001](../adr/0001-runs-freeze-an-execution-plan.md)).

Fields: the run record is owned by [07-workflows.md](./07-workflows.md) (section 7.2): `id`, `workflowId | null`, frozen `plan`, resolved `inputs`, `workspaceId?` and `runnerId?` (the run's one workspace and runner, once pinned), `origin` (trigger / manual / action / api), `triggerEvent` (a copy of the triggering event, surviving event-log pruning), ~~`rerunOf`~~ `originalRunId` *(renamed 2026-09-27, [#81](https://github.com/theagenticage/hercule/issues/81))*, `status`, `failureReason` (closed set: `validation-error`, `expression-error`, `iteration-limit`, `schema-failure`, `step-failed`, `session-failed`, `workspace-failed`, `no-runner` *(amended 2026-12-05, [#1274](https://github.com/theagenticage/hercule/issues/1274))*), `failedStepId`, `steps[]` (step records), `createdAt`, `startedAt`, `finishedAt`. Ticket 13 pins the content (frozen plan, resolved inputs, triggering event, per-step records, failure reason); the names are 07's consolidation; the execution semantics are [Workflow execution semantics](https://github.com/theagenticage/hercule/issues/36)'s. This document adds one optional link: `taskId` (the all-links-optional work triangle; the task's run list is derived from it).

How a run was started is `origin` plus `triggerEvent`; the check-in view's provenance-first ranking (started by you > standing workflow > routine schedule) needs no further field ([14-web-app.md](./14-web-app.md)).

Status axis (mirrored from 07): `pending` -> `running` -> terminal `completed` | `failed` | `cancelled`. `pending` is the effect row the event matcher inserts before the run is scheduled ([ADR 0009](../adr/0009-all-events-flow-through-one-persisted-pipeline.md)). *(amended 2026-09-28, [#82](https://github.com/theagenticage/hercule/issues/82): the matcher's row is a trigger effect, not the run; the run is written `pending` when the effect is delivered, [07-workflows.md](./07-workflows.md) section 2.1)* *(Amended 2026-09-24, [#79](https://github.com/theagenticage/hercule/issues/79): a run started by request is `pending` from the request that writes it until the run engine takes it up; [07-workflows.md](./07-workflows.md) section 7.2.)* A run blocked on a signal is `running` with nothing running and a live Subscription; "waiting" is a derived view. `failed` is terminal (recovery is re-run). The user may cancel at any time; a run's Subscriptions live exactly until it reaches a terminal state. A run takes place in one workspace on one runner ([07-workflows.md](./07-workflows.md) section 4.4).

Re-run: whole-run only, two modes (replay the frozen plan, or re-stamp from the current workflow with the same inputs; the latter is the default). Both create a new Run referencing the original through ~~`rerunOf`~~ `originalRunId` *(renamed 2026-09-27, [#81](https://github.com/theagenticage/hercule/issues/81))*.

Relationships: `workflowId` optional; `taskId` optional *(amended 2026-10-20, [#801](https://github.com/theagenticage/hercule/issues/801): set only by `signal.handOff`, never by `run.start`, kept by a re-run; carried on the run platform events; [07-workflows.md](./07-workflows.md) section 7.2)*; `workspaceId` and `runnerId` optional (set when the first ~~agent step~~ workspace step starts *(amended 2026-09-25, [#257](https://github.com/theagenticage/hercule/issues/257): a workspace step is an agent step or a workspace action; [ADR 0035](../adr/0035-an-action-declares-where-it-runs.md))*); agent steps link to Sessions from their step record; holds zero or more Subscriptions.

Identity: Hercule id.

Platform events: `run.completed`, `run.failed`, `run.cancelled`; payloads owned by [08-events-and-connections.md](./08-events-and-connections.md). Cancellation is not a failure and has its own kind. These are the only run kinds in v1; kinds grow additively.

*(Amended 2026-09-24, [#79](https://github.com/theagenticage/hercule/issues/79).)* Runs exist now, with the fields [07-workflows.md](./07-workflows.md) section 7.2 lists as built. ~~`taskId` is not on the run yet; it joins with the ticket that links a run to a Task.~~ *(Amended 2026-10-20, [#801](https://github.com/theagenticage/hercule/issues/801): `taskId` is built, see Relationships above.)* `workspaceId`, `runnerId`, `triggerEvent` ~~and `rerunOf`~~ join with the tickets that set them~~, and the platform events with [#81](https://github.com/theagenticage/hercule/issues/81)~~. *(Amended 2026-09-27, [#81](https://github.com/theagenticage/hercule/issues/81): `originalRunId` (the provisional `rerunOf`) and the three run platform events are built, [07-workflows.md](./07-workflows.md) sections 7.3 and 7.4.)*

*(Amended 2026-09-28, [#82](https://github.com/theagenticage/hercule/issues/82).)* `triggerEvent` and the `trigger` origin are built. So is the failure reason `validation-error`, for a run a start trigger starts when its workflow or the inputs mapped from the event do not validate ([07-workflows.md](./07-workflows.md) sections 7.1 and 7.2).

*(Amended 2026-10-04, [#83](https://github.com/theagenticage/hercule/issues/83).)* Agent steps and signal triggers are built. The failure reasons `schema-failure` and `session-failed` are built with them, so every reason in the closed set is now built. A run lists its live run-held Subscriptions as `subscriptions`. An agent step's Session links back to the run with `runId` and `stepId`, and the step record names the session with `sessionId` ([07-workflows.md](./07-workflows.md) sections 4.2 and 7.2).

#### Execution Plan

Purpose: the executable content a run executes, frozen at run start. Contents: input declarations, the step graph (steps with their `join` and `terminal` flags, edges with conditions and `maxTraversals`), the signal triggers the run will instantiate as Subscriptions (source nodes of the graph), the workspace policy ~~and placement inputs~~ (*amended 2026-09-24, [#79](https://github.com/theagenticage/hercule/issues/79)*, below), and the action references. Stored inline on the Run; never shared between runs and never edited. Editing a workflow never affects an existing plan. Shape and validation rules: [07-workflows.md](./07-workflows.md).

*(Amended 2026-09-24, [#79](https://github.com/theagenticage/hercule/issues/79).)* The plan is stored inline on the Run as the parsed workflow definition (the contract's `WorkflowDefinition`), `name` and `description` included, so a run can be named and drawn after its workflow is renamed or deleted. There are no placement inputs to freeze: the definition has no `runner` field ~~until agent steps run ([#83](https://github.com/theagenticage/hercule/issues/83))~~. Agent steps run without one: a run with an agent step is pinned to a runner that ~~hosts the Agent's provider instance~~ can run the Agent's Provider Account in its harness *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)*, as any run with a workspace step is pinned *(amended 2026-10-04, [#83](https://github.com/theagenticage/hercule/issues/83))*.

#### Step record

Purpose: what one node (step or signal trigger) did in one iteration of one run.

Fields: owned by [07-workflows.md](./07-workflows.md) (`StepRecord`): `stepId` (a step id or a signal trigger id), `iteration`, `status`, `startedAt`, `finishedAt`, `output`, `sessionId` (agent steps), `error`. The triage agent's stored structured verdict ~~that Intake surfaces~~ is the `output` of the triage agent step *(Amended 2026-10-10, [#395](https://github.com/theagenticage/hercule/issues/395): Intake shows the reasoning triage writes as a `text` block on the Signal it raises, [spec 10 §9.5](./10-triage-intake-and-notifications.md#95-blocks).)* ([10-triage-intake-and-notifications.md](./10-triage-intake-and-notifications.md)). A signal node gets one ~~`completed`~~ record per firing, holding its mapped event. The Event Router writes it `pending` when an event matches, and the run marks it `completed` as it fires the node's edges *(amended 2026-10-04, [#83](https://github.com/theagenticage/hercule/issues/83))*.

Status axis (mirrored from 07), monotonic per record: `pending` (a queued iteration behind a busy step) -> `running` -> `completed` | `failed` | `cancelled`; `skipped` is set at creation and final. A re-entered step never leaves `completed`: the next iteration is a new record.

*(Amended 2026-09-24, [#79](https://github.com/theagenticage/hercule/issues/79).)* A step record is `pending` from its creation until its action is called, not only as a queued iteration. `error` is `{ code, message }`, not a string. ~~`skipped` is not built yet ([#80](https://github.com/theagenticage/hercule/issues/80)).~~ `skipped` is built, and is not set at creation: a record moves `pending → skipped` when its step's condition is false as the record would start *(amended 2026-09-25, [#80](https://github.com/theagenticage/hercule/issues/80))*. The rules as built are in [07-workflows.md](./07-workflows.md) section 7.2.

### Session

Purpose: one harness-backed agent conversation, resumable and forkable, the only place agent work happens.

Fields (pinned across [#6](https://github.com/theagenticage/hercule/issues/6), [#7](https://github.com/theagenticage/hercule/issues/7), [#12](https://github.com/theagenticage/hercule/issues/12), [#16](https://github.com/theagenticage/hercule/issues/16), [#17](https://github.com/theagenticage/hercule/issues/17); names follow [06-providers.md](./06-providers.md)):

| Field | Notes |
|---|---|
| `id` | Hercule id; distinct from any harness-native id |
| `title` | at most 80 characters, set at spawn. An agent step's session is titled `<workflow name> · <step id>` ([07-workflows.md](./07-workflows.md) section 4.2). Any other session is titled with its opening prompt cut short: the first non-empty line, or the first image's name when the text is blank ([11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md) section 2). *(Added 2026-10-11, [#282](https://github.com/theagenticage/hercule/issues/282).)* **A Thread's title may change once.** The cut-short title is shown at once and is the fallback. At the Thread's first submission, a text generation with the purpose `thread.title` runs in the background, beside the turn, and reads the first message only ([06-providers.md](./06-providers.md) section 14.6). When it succeeds, its title replaces the cut-short one. When text generation is off or the call fails, the cut-short title stays. The call also answers `needsRefinement`, true when the first message leaves the subject unclear; it is stored with the session, null until a generated title is stored (a role-only answer leaves it null), and is not on the contract. A later refinement after the first turn reads it ([#283](https://github.com/theagenticage/hercule/issues/283)). Agent step and assistant sessions keep the title they were given at spawn. *(Amended 2026-10-23, [#827](https://github.com/theagenticage/hercule/issues/827).)* A fork of a Thread (`session.continue`) gets the same call, on its first message, which is its continuation prompt; it used to keep its cut-short title. A fork of an Agent's session gets no call. *(Added 2026-11-07, [#1029](https://github.com/theagenticage/hercule/issues/1029).)* A Task the core made for the Thread takes the generated title too, under the conditions in [09-tasks.md](./09-tasks.md#the-tasks-title-follows-the-threads). |
| `role` | *(Added 2026-10-23, [#827](https://github.com/theagenticage/hercule/issues/827).)* optional, null when there is none: the session's one- or two-word name for its job, such as "review", "tests" or "migration". It is a name, never a permission. `session.spawn` takes it (CLI `--role`): one line, trimmed, not blank, at most 24 characters counted as Unicode code points, and holding no control or format characters (Unicode classes `Cc` and `Cf`), except the zero-width non-joiner and joiner (U+200C, U+200D), which some scripts and emoji need. Anything else is refused as `validation`. A role is set at spawn, or once by the title generation when the session has none. Once set, a role never changes: `session.update` has no `role`. A Thread started without one gets a generated role from the same `thread.title` call that generates its title ([06-providers.md](./06-providers.md) section 14.6). The controller cleans a generated role (line breaks and runs of spaces become one space, control and format characters are removed, except the zero-width non-joiner and joiner) and keeps it only when it then passes the spawn rule above and the session has no role. When spawn gave a role, the generated one is ignored and the spawn role stays. A generated role that fails the rule is dropped, never cut. A session spawned from an Agent gets no call, so its only role is the one `--role` gave. Agent step and assistant sessions have no role. A fork takes no role from its parent. **Display rule, for every Thread:** its role if it has one, else its title cut short. *(Amended 2026-12-05, [#1418](https://github.com/theagenticage/hercule/issues/1418).)* One exception: the desktop Thread Card's agents list names a Thread by its title, with its role, numbered the same way, beside it in a fainter mark, because a one-word role is too short to recognize there (spec 17, The agents list). When two or more sessions of one Workspace share a role, ignoring case, clients number them by creation time, ties by session id: `review`, `review 2`, `review 3`, each in its own spelling. This is display only, nothing is stored, and no check at spawn or in the call looks for duplicates (`labelWorkspaceSessions` in `@hercule/client-core` does the numbering, for the desktop header and the sidebar alike). Stored in a nullable `role` column on `sessions`; the migration fills no rows. On the contract `Session` as `role: string \| null`. |
| `kind` | *(Amended 2026-10-23, [#828](https://github.com/theagenticage/hercule/issues/828).)* required; what the session is, exactly one of `thread`, `agent`, `run`, `assistant`. `thread`: no Agent is behind it (`agentId` is null), and a Thread that a run's step or an assistant started is still a `thread`. `run`: an Agent session that a run's agent step started (`runId` is set). `assistant`: an Agent session that answers an assistant's conversation (`conversationId` is set). `agent`: any other Agent session. It is never stored: `sessions.kind` is a virtual generated column of `agent_id`, `run_id` and `conversation_id` (checked in that order), indexed on `(kind, created_at, id)`, and the migration rewrites no row. `agentId`, `runId` and `conversationId` stay, as the records the session came from. Clients read `kind` instead of testing those ids for null. `session.query` filters by one kind or several (`kind`, repeated in the query string), and by `doneSince` ([11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md) section 2). |
| `agentId` | optional; the Agent whose values were copied at spawn - lineage only, never read through afterwards (rule 9); `null` = a Thread |
| `permissionProfileId` | required; copied at spawn from the Agent, or for a Thread from the `thread.profileId` setting when the user starts it and from the calling session's profile when a session does; the profile the session token carries |
| ~~`instanceId`~~ | ~~provider instance; the routing key for the adapter (instance, never provider id)~~ |
| `providerAccountId` | *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)* the Provider Account the session runs on (who pays); with `harnessId`, the routing key for the adapter. Fixed at start: a session never changes account ([06-providers.md](./06-providers.md)) |
| `harnessId` | *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)* the harness the session runs in, a qualified id; fixed at start, like the account |
| `runnerId` | pinned where the session starts; never migrates |
| `workspaceId` | optional; `null` is a workspace-less session |
| `projectId` | optional; the Project a Thread was opened in - picked before the draft, it bounds the composer's workspaces and groups the thread in the sidebar ([14-web-app.md](./14-web-app.md) §The composer); `null` on agent sessions, whose project is the run's. *(Added 2026-09-11, [#160](https://github.com/theagenticage/hercule/issues/160).)* *(Amended 2026-10-13, [#593](https://github.com/theagenticage/hercule/issues/593): a Thread a session starts takes the calling session's project while that project exists, and none if it was deleted.)* |
| `requestedAccessMode` | the access mode asked for by the user or the agent step |
| `accessMode` | the effective mode after the hardcoded downward fallback; equals `spec.accessMode` |
| `modelSelection` | the model and options in force now; seeded from `spec` at spawn and rewritten when a delivered input carries a new one, so resume and fork carry it |
| `spec` | the controller-authored `SessionSpec`, stored byte-for-byte; fields owned by [06-providers.md](./06-providers.md) section 4 |
| `nativeSessionId` | from the Session Binding, below |
| `taskId` | *(Amended 2026-11-07, [#1029](https://github.com/theagenticage/hercule/issues/1029), [ADR 0052](../adr/0052-tasks-have-a-stage-and-threads-join-them.md).)* optional; the Task the session belongs to. A Thread always has one, set when it is written: the Task named in the spawn, the caller's Task, the live Task of its ephemeral workspace, or a new one. An Agent's session joins one by the first three and never creates one. A run step's session takes its run's `taskId`. An assistant's session has none. A harness resume keeps it. The rule is in [09-tasks.md](./09-tasks.md#threads-and-their-tasks). Not required: a session spawned from an Agent may have none |
| `runId` + `stepId`, `conversationId` | all optional; a session may belong to none. `runId` and `stepId` are set together on an agent step's session, and `session.query` filters by `runId` *(amended 2026-10-04, [#83](https://github.com/theagenticage/hercule/issues/83))* |
| `parentSessionId` | optional; set when the session was forked from another session (`continue.mode = fork`) |
| ~~`openRequest`~~ | ~~optional; the Request the harness is parked on - `{ requestId, itemId, kind, decisions, detail }` ([06-providers.md](./06-providers.md) section 6.5), at most one at a time; written by the normalized stream, `null` when nothing is waiting. *(Added 2026-09-13, [#70](https://github.com/theagenticage/hercule/issues/70).)*~~ |
| `openRequests` | the Requests the session's agents are parked on, oldest first, empty when nothing is waiting. Each is `{ requestId, itemId, kind, decisions, detail, subagentId? }` ([06-providers.md](./06-providers.md) section 6.5); `subagentId` names the asking subagent, absent for the session's own agent. Several can be open at once and each is answered on its own, in any order ([06-providers.md](./06-providers.md) section 13.3). Written by the normalized stream. *(Replaces `openRequest`, 2026-10-05, [#355](https://github.com/theagenticage/hercule/issues/355); [#353](https://github.com/theagenticage/hercule/issues/353).)* *(Amended 2026-10-06, [#453](https://github.com/theagenticage/hercule/issues/453).)* Each Request a subagent asked also carries `subagentName`, the subagent's name: its Subagent record's `description`, else its `agentType`. It is read from the record every time the session is read, never stored with the Request, so a name the record gains after the Request opened shows on the next read; that change is announced on the `session` topic as well as the `subagent` topic. It is absent when the session's own agent asked, and while the record holds neither field. A client then says "A subagent". The name is on the Request so that a client that reads only sessions, such as the desktop app's notifications, can name the subagent without reading its subagents. *(Amended 2026-10-26, [#770](https://github.com/theagenticage/hercule/issues/770).)* A question Request may carry `async: true`: its agent does not wait on it, so the Request is not a park, and it stays in the list after the agent's turn ends. It leaves when it is answered, when its agent is stopped, when the session exits, or when it is the oldest of more than eight open ones ([06-providers.md](./06-providers.md) section 6.5). Any other Request also leaves when its agent's turn ends. |
| `openPermissionRequests` | the session's open Permission Requests, oldest first, empty when none is open. Each is `{ id, grant, reason, operation?, createdAt }`. A request leaves the list when it is decided, or when it is withdrawn because the session exited. The agent keeps working while one is open. *(Added 2026-10-10, [#86](https://github.com/theagenticage/hercule/issues/86).)* |
| `usageReport` | optional; `{ status: "complete" \| "incomplete", counts: Usage }`. The counts cover the session's whole life. `incomplete` means a known accounting interval could not be recovered; the counts are the known subtotal, never an exact total. Incompleteness survives process exits and resumes. |
| `usage` | optional; present only when `usageReport` is complete, for compatibility; the session's Token Usage, the protocol's `Usage` shape (`inputTokens`, `outputTokens`, `cacheReadTokens?`, `cacheWriteTokens?`, `costUsd?`): every token its own agent and all its subagents have used over its whole life, summed across its processes. Absent until the first report ([06-providers.md](./06-providers.md) section 6.6). *(Added 2026-10-05, [#355](https://github.com/theagenticage/hercule/issues/355); [#377](https://github.com/theagenticage/hercule/issues/377).)* |
| `toolCalls` | how many tool calls the session made over its whole life: every `item.started` of a tool-call kind on its stream, its own agent's and every subagent's, calls that start a subagent included. Counted as each event is stored, as `Subagent.toolCalls` is. *(Added 2026-10-11, [#549](https://github.com/theagenticage/hercule/issues/549).)* |
| `subagentCounts` | *(Added 2026-12-03, [#1390](https://github.com/theagenticage/hercule/issues/1390).)* `{ total, running }`: how many Subagents the session has, and how many of them are `running`. Read from the Subagent rows, never stored. It changes when a subagent starts or settles, and is announced on the `session` topic then, so a client that shows the count needs no `subagent` subscription |
| `done` | optional; on a Thread only, `{ at, by }`: when the user, or a session holding `session.steer`, marked the Thread Done, and the actor who did. Absent on a Thread that is not Done and on every session spawned from an Agent. Being Done changes nothing about the session itself: it is a mark for the client's lists, taken off by `session.reopen` or by any new `session.input`. Not a status, and not the client's derived reading that a session is settled (exited and not resumable). *(Added 2026-10-13, [#626](https://github.com/theagenticage/hercule/issues/626).)* |
| `reopenedAt` | optional; the last time the Thread was reopened, by `session.reopen` or by input while it was Done. It stays after the Thread is marked Done again. A client sorts Threads on `max(createdAt, reopenedAt)`, so a reopened Thread comes back at the top. *(Added 2026-10-13, [#626](https://github.com/theagenticage/hercule/issues/626).)* |
| `lastTurnEndedAt` | *(Added 2026-12-05, [#1420](https://github.com/theagenticage/hercule/issues/1420).)* optional; when the session's own agent last ended a turn, however the turn ended: completed, failed or interrupted, or the session exited in the middle of it, because a process that dies mid-turn reports no end of the turn. Absent until a turn has ended. It is the controller's clock, and so is `seenThroughAt`, so the two compare. |
| `seenThroughAt` | *(Added 2026-12-05, [#1420](https://github.com/theagenticage/hercule/issues/1420).)* optional; how far the user has seen the session: the end of the latest turn they saw, or the session's creation. A Thread the user starts has it set to `createdAt`; any other session has none until the user first marks it seen with `session.markSeen` or unread with `session.markUnread`, so absent means the user has done neither, and a session with none is never unread. `session.markUnread` sets it to one millisecond before `lastTurnEndedAt`, whether or not it was set. A session is unread when `lastTurnEndedAt` is later than `seenThroughAt` ([GLOSSARY](../../GLOSSARY.md) Unread). The two are compared to the millisecond on the controller's clock, so a turn end that is not later than the seen point, because it falls in the same millisecond or the clock stepped back, does not mark the session unread. |
| `snoozedAt`, `snoozedUntil`, `snoozeId` | *(Added 2026-12-05, [#1474](https://github.com/theagenticage/hercule/issues/1474).)* optional, all absent while the session is not snoozed. `snoozedAt` is when the user snoozed it with `session.snooze`; `snoozedUntil` is when the snooze ends, and absent beside a present `snoozedAt` means until the session has news ([GLOSSARY](../../GLOSSARY.md) Snooze (Thread)). The controller clears all three when the session's own agent ends a turn (or exits in the middle of one) and when a Request opens on it, and it clears them for every session that the same `session.snooze` call snoozed, so news on one of them wakes them all; it never clears them when `snoozedUntil` passes, so a client treats a snooze whose `snoozedUntil` is not later than now as over. `snoozeId` is that call's id, opaque, present exactly when `snoozedAt` is: sessions with the same id wake together, so a client reads sessions as snoozed together only when their ids are equal. |
| `archived` | *(Added 2026-11-02, [#972](https://github.com/theagenticage/hercule/issues/972).)* optional; `{ at, by }`: when the user archived the session, and the actor, which is always `user`. Set on a Thread by `session.archive`; and once every Thread of a workspace is archived, on every Agent session of that workspace too, in the same transaction, so a sidebar row is archived whole. Final: nothing clears it. An archived session is never resumed, sent input or reopened, and its transcript stays readable. Archiving a Thread marks it Done first, so an archived Thread always has `done`. Absent on every other session. See [ADR 0050](../adr/0050-archived-threads-and-their-workspaces.md) and [11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md) section 2, `session.archive` |
| timestamps | `createdAt`, `startedAt`, `exitedAt`, `lastActivityAt` *(amended 2026-10-08, [#484](https://github.com/theagenticage/hercule/issues/484): an exit is not activity, so an exited session keeps the time of what it did last and `exitedAt` holds the exit)* (inactivity and absolute timeouts themselves are runner-owned) |

*(Added 2026-11-17, [#736](https://github.com/theagenticage/hercule/issues/736).)* A session also stores a taint flag, `false` by default: whether it has read third-party text ([13-security.md](./13-security.md) section 10). It is internal and is not a field of the Session record that the API returns. Only the controller's `taint` domain writes it.

Session-only grants approved through a Permission Request attach to the Session (see Grant). *(Amended 2026-10-10, [#86](https://github.com/theagenticage/hercule/issues/86).)* No grant is copied onto the Session row: the grants a session holds are read as its profile's grants plus the grants of its Permission Requests decided `session`, so they last as long as the Session, resumes on the same profile included. Each request records the profile the session asked under, and only those decided under its current profile count.

*(Amended 2026-09-08, [#66](https://github.com/theagenticage/hercule/issues/66).)* `modelSelection` is a field of its own rather than a read through `spec`, because the two would contradict each other: `spec` is the document the runner was sent and is never rewritten. ~~`parentSessionId` stays null on a resume, which carries on the parent's own provider-native session and so has no second lineage to record.~~ *(A resume mints no session, 2026-09-12, [#162](https://github.com/theagenticage/hercule/issues/162); `parentSessionId` is set by fork only. The row's `spec` stays the spawn-time document; the `continue` a resume sends rides the frame, not the row.)*

Status axis (consolidated from pinned lifecycle facts, owned by [06-providers.md](./06-providers.md)): `queued` (placement accepted but the runner is at its session cap) | `starting` | `idle` | `busy` (a turn is running; decides whether `sendInput` opens or steers) | `exited`. `resumable` is derived: `exited` and the runner still holds the harness-native state; it becomes false when that runner is retired or wiped.

*(Amended 2026-09-10, [#67](https://github.com/theagenticage/hercule/issues/67).)* `queued` also covers a runner that is below its disk watermark, offline, or unreachable - not only one at its session cap.

*(Amended 2026-09-12, [#162](https://github.com/theagenticage/hercule/issues/162).)* `exited` is terminal only where `resumable` is false: a resumable session is resumed in place, under its own id, by the next `session.input` ([06-providers.md](./06-providers.md) section 4.1) - the lazy process the Conversation entry above already describes. `exitedAt` records the last exit, not a final one.

Relationships: requires ~~`instanceId`~~ `providerAccountId`, `harnessId` *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)*, `runnerId`, `permissionProfileId`. Everything else optional, `agentId` included. Holds zero or more Subscriptions (registered by the session itself through the API, or migrated from a rotated predecessor in the same Conversation). Owns its Turns and Queued Inputs, and its Subagents *(amended 2026-10-05, [#355](https://github.com/theagenticage/hercule/issues/355))*. ~~Exactly one Session Token while alive.~~ *(Amended 2026-09-12, [#162](https://github.com/theagenticage/hercule/issues/162).)* Exactly one Session Token while its process runs; none while exited.

Identity: the Hercule session id and the harness-native id (Claude Code session id, Codex thread id, pi session) are separate concepts joined only by the Session Binding. All Hercule references (API, CLI, actor stamps, step records, subscriptions) use the Hercule id. *(Amended 2026-11-25, [#1278](https://github.com/theagenticage/hercule/issues/1278).)* Antigravity's harness-native id is its ACP session id.

Events: none on the domain event log in v1 (no `session.*` platform events). The session's normalized event stream (`session.*`, `subagent.started` *(added 2026-10-05, [#355](https://github.com/theagenticage/hercule/issues/355))*, `turn.*`, `item.*`, `content.delta`, `request.*`, `session.usage.updated`, `runtime.*`) is a separate per-session append-only stream, not the domain event log ([04-state-store.md](./04-state-store.md), [06-providers.md](./06-providers.md)).

#### Turn

Purpose: one user-visible episode of a session, from an input until the agent goes idle.

*(Amended 2026-10-05, [#355](https://github.com/theagenticage/hercule/issues/355); [ADR 0038](../adr/0038-a-subagent-is-part-of-its-session-not-a-session.md).)* The agent is the session's own agent or one of its subagents; for a subagent, the input is its parent agent's. The session's status follows its own agent's turns only.

Fields (from the normalized stream, [06-providers.md](./06-providers.md)): `id` (adapter-minted where the vendor has none, native where it exists; synthetic turns for unsolicited output), `sessionId`, `subagentId?` (absent for the session's own agent; *added 2026-10-05, [#355](https://github.com/theagenticage/hercule/issues/355)*), `state: completed | failed | interrupted`, `model?`, `usage?`, `costUsd?`, `error?`, started/completed timestamps. Turn state is the turn's fixed axis; a turn ends only by stopping, never by a single reply.

#### Subagent

*(Added 2026-10-05, [#355](https://github.com/theagenticage/hercule/issues/355); decided by [#350](https://github.com/theagenticage/hercule/issues/350), [#352](https://github.com/theagenticage/hercule/issues/352), [#377](https://github.com/theagenticage/hercule/issues/377); [ADR 0038](../adr/0038-a-subagent-is-part-of-its-session-not-a-session.md).)*

Purpose: an agent a session's harness delegated work to while the session runs ([GLOSSARY.md](../../GLOSSARY.md) Subagent). It works inside its session's process and settings and is owned by its session the way a Turn is. It is not a Session: it is never resumed, forked or placed on its own, has no token or access mode of its own, and does not outlive its session's process.

Fields, all written at ingest in the transaction that appends the event they come from ([06-providers.md](./06-providers.md) section 13.2):

| Field | Notes |
|---|---|
| `id` | the harness's own id for the subagent, unique within its session: the Claude agent id (not the `Agent` tool-use id), the Codex child thread id, or the child id from Hercule's pi extension. Because it comes from the harness, a subagent continued after a resume, or seen again in a replay, lands on the same record |
| `sessionId` | the session that owns it |
| `parentSubagentId` | optional; the subagent that started it, absent when the session's own agent did. Depth is computed from the chain, never stored |
| `itemId` | optional; the `subagent` item that started it, in its parent's transcript |
| `description` | optional; the short task name its parent gave it, else the first line of the brief its parent gave it (its first turn's input) |
| `agentType` | optional; the harness's name for the kind of agent: Claude's `subagent_type`, Codex's role |
| `model` | optional; the model its latest turn ran on, as the harness reports it |
| `status` | `running` \| `completed` \| `failed` \| `stopped`, computed from its turns: `running` while one is open, else the ending of its last turn (`interrupted` reads `stopped`). A subagent its parent continues goes back to `running`; one still running when its session's process exits becomes `stopped` |
| `toolCalls` | how many of its items were tool calls of any kind: commands, file changes, tools, web searches and calls on subagents *(amended 2026-10-29, [#895](https://github.com/theagenticage/hercule/issues/895): waits and image generations count too)* |
| `activity` | optional; one line saying what it is doing now, from its latest item, while it runs; absent once it has ended |
| `result` | optional; the first line of its last message, once it has ended |
| `usageReport` | optional; the same report shape as the Session's, covering this subagent alone. A missing historical interval makes the report incomplete for the subagent's remaining lifetime. |
| `usage` | optional; present only when its report is complete; its Token Usage, the same shape as the Session's, covering itself alone. Absent where the harness reports no exact count for it ([06-providers.md](./06-providers.md) section 13.5): a screen shows that as not reported, never as 0 |
| timestamps | `startedAt` (its `subagent.started`), `endedAt?` (the end of its last turn; cleared while it runs again) |

*(Added 2026-10-06, [#437](https://github.com/theagenticage/hercule/issues/437).)* The stored record also keeps internal `lastUsageReport`, the `{ source, payload }` from the latest accepted attributed `session.usage.updated` event's `raw`. It is saved in the same transaction as that usage snapshot, survives process exits and starts, and is sent to the adapter on a resume ([06-providers.md](./06-providers.md) section 13.5). A usage event accepted without `raw` clears the saved report; a late event ignored because the session already exited changes neither usage nor the report. The controller never interprets the harness payload, and the public Subagent record never includes this field. This is a persistence boundary, not a secrecy boundary: the original event's raw report remains readable through the transcript.

Its transcript is the part of its session's normalized stream attributed to it, read with the same code as the session's own transcript, which is the part attributed to no subagent ([11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md) section 2, `transcript.read`). A forked session starts with no subagents.

Rule: **an event attributed to a subagent never changes the session's own state** - its status, the Requests its own agent waits on, an assistant's reply, the session's turn notifications ([06-providers.md](./06-providers.md) section 13.1).

A Hercule session spawned by another session is not a Subagent: it is a Session of its own, and a link to the session that spawned it is left open (`parentSessionId` stays fork lineage).

#### Queued Input

Purpose: controller-owned input waiting for the session's running turn to complete, or for the session to start *(amended 2026-10-05, [#431](https://github.com/theagenticage/hercule/issues/431))*.

Fields: `sessionId`, `content` (text; for subscription deliveries also the structured event payload alongside rendered text), `source` (user input, subscription delivery, heartbeat, reminder, and `discussion`: a Discussion Input, written already claimed when a session's turn ends or an Edit Overlap steers it, so it never waits, [19-agent-coordination.md](./19-agent-coordination.md) section 5.2 *(Amended 2026-10-14, [#665](https://github.com/theagenticage/hercule/issues/665); [#666](https://github.com/theagenticage/hercule/issues/666).)*), `createdAt`, `deliveredAt?`. Editable and cancelable until the controller flushes it on `turn.completed`, except that the input a session starts with cannot be cancelled before the session starts, because it is the session's only reason to start; the user stops the session instead. It can still be edited while the session is `queued`, and neither edited nor cancelled once the start has sent it (`starting`). An input the runner refused and put back to waiting is an ordinary waiting input and can be cancelled *(amended 2026-10-05, [#431](https://github.com/theagenticage/hercule/issues/431))*; delivery rides the runner protocol's seq/ack outbox. Status axis (spec-consolidated from "editable and cancelable until delivered"): `queued` -> `delivered` | `cancelled`.

*(Amended 2026-09-08, [#66](https://github.com/theagenticage/hercule/issues/66).)* Every input is one stored row, not only the ones that wait: an input delivered straight away is a row that goes `queued` -> `delivered` within the operation, which is what gives `session.input` an id to answer with and the actor stamp somewhere to live. ~~The row is `{ id, sessionId, source, actor, text, modelSelection, status, delivery, createdAt, deliveredAt }`, with `modelSelection`, `delivery` and `deliveredAt` null rather than absent while there is nothing to say.~~ The text field is spelled `text` (see [11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md) section 2), and a delivered row records the `delivery` the runner reported. The `content` above was the stale spelling. ~~The flush trigger is the session's transition to `idle`, which covers both `turn.completed` and the `session.started` that ends `starting`, so a spawn's prompt is an ordinary queued row rather than state held in memory.~~ The flush trigger is the session's transition from `busy` to `idle`, on `turn.completed`. A start or a resume carries the session's oldest waiting row as its first input, claimed when the start is dispatched, so a spawn's prompt is still an ordinary queued row rather than state held in memory *(amended 2026-10-05, [#431](https://github.com/theagenticage/hercule/issues/431))*. `session.exited` cancels every row still `queued` except one the runner already has, which is answered on its own terms. Delivery does not ride the outbox the line above names: the outbox is not built ([03-controller-and-runners.md](./03-controller-and-runners.md) section 2.3), and an input is sent as a bounded request the runner answers.

*(Amended 2026-09-08, [#152](https://github.com/theagenticage/hercule/issues/152).)* The row carries no model: the model is Session state, not an input's payload (see [06-providers.md](./06-providers.md) section 4). The row is `{ id, sessionId, source, actor, text, status, delivery, createdAt, deliveredAt, sentAt, reason }`, with `delivery` and `deliveredAt` null until delivered, and two fields replacing the old in-memory bookkeeping: `sentAt`, set while the row is out on the wire and unanswered, null otherwise; and `reason`, why a delivery did not go through, on a row still `queued` or ended by one, null otherwise. A row refused by the runner or left unanswered goes back to `queued` with `sentAt` null and `reason` set, rather than being cancelled; only the user, the session's exit, or a controller restart ends a row for good, and see [06-providers.md](./06-providers.md) section 5 for exactly which rows each of those three reaches. *(Amended 2026-10-05, [#83](https://github.com/theagenticage/hercule/issues/83).)* An agent step's prompt left unanswered is the exception: it moves to the status `sent` rather than back to `queued`, so it is never sent twice, and it keeps `sentAt` as the record that it left the controller. `sent` means the prompt left the controller and the runner never confirmed it, so the runner may have run it. It is final, except that a confirmation that arrives later still moves it to `delivered`. A refusal that arrives later leaves it `sent`. Either way, the controller asks the runner for the step's result as soon as the prompt goes unanswered, and the runner's answer settles the step ([06-providers.md](./06-providers.md) section 5). The status axis becomes `queued` -> `sent` | `delivered` | `cancelled`, and `sent` -> `delivered`. A run's end is a fourth thing that ends a row for good: it cancels the step prompts still waiting on the run's sessions, and a step prompt of an ended run that the runner refuses, or that never left the controller, is cancelled rather than put back to `queued` ([07-workflows.md](./07-workflows.md) section 4.2).

*(Added 2026-12-03, [#1390](https://github.com/theagenticage/hercule/issues/1390).)* **Review context is stored apart from the words.** The row gains `context` and `renderedContext` (`session_inputs.context`, `session_inputs.rendered_context`). `context` is null when the input was sent with none; `renderedContext` is null unless `session.input` named Review Comments.

| Field | Notes |
|---|---|
| `context` | the `ContextReference[]` the input was sent with, as the caller gave them: a `session.spawn`'s first input holds its `{ kind: "entity", entityId }` references; a `session.input` holds its `{ kind: "reviewComment", commentId }` references, at most 50 |
| `renderedContext` | the framed review block the controller wrote from those comments when it accepted the input ([11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md) section 2, `session.input`) |

- `text` stays the words the caller wrote, except for a spawn: its entity block stays in `text`, as before, and its `renderedContext` is null ([11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md) section 2, `session.spawn`).
- Rows stored before this change keep `context` null. Nothing is backfilled.
- **The prompt is frozen.** What the harness receives is `composePrompt(text, renderedContext)`: the words, one blank line, and the block. It is at most `MAX_PROMPT_LENGTH` (65,536 UTF-16 code units, `prompt.length`). The same composed prompt is sent on the first dispatch, a queued dispatch, a resume and a steer; nothing renders the block again.
- `input.update` rewrites `text` only, checks the composed length again, and stamps the caller as the row's actor (the #511 rule, [11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md) section 2). It never changes `context` or the review snapshot: the comments as `renderedContext` quotes them are frozen when the input is accepted. The one change it may make there is to rotate the block's boundary token, in the same transaction, when the edited words happen to contain the stored token. The edit box never shows the review block.
- Every transition of a row to `cancelled`, by any path, gives back the Review Comments it carried in the same transaction (Review Comment, below).

#### Session Binding

Purpose: the explicit join between a Hercule session and the harness-native object that backs it.

Shape: `SessionBinding { sessionId, nativeSessionId, ~~instanceId~~ providerAccountId, harnessId }` *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)*, owned by [06-providers.md](./06-providers.md). Returned by `startSession` and by `listSessions` on runner restart for reconciliation; the runner is known from the Session row, not the binding. Harness-native transcripts stay on the runner; the controller's normalized stream is the observable record.

#### Thread

Purpose: a session with no Agent behind it, driven by hand. The user starts it, or a session holding the `thread.start` grant starts it for the user. It is the t3-code-style "open a session on this machine" experience, and the whole product for a user who never touches workflows or Intake (resolved 2026-09-01, [Domain model residue](https://github.com/theagenticage/hercule/issues/46); [ADR 0030](../adr/0030-sessions-copy-their-configuration-and-a-thread-has-no-agent.md)).

Shape: a Session row with `agentId: null`. Nothing else distinguishes it: no thread table, no record that outlives the session, nothing named or reusable. When the user starts it, its spec is assembled from the user's **thread defaults** in the settings store - ~~`thread.instanceId`~~ `thread.providerAccountId`, `thread.harnessId` *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)*, `thread.model`, `thread.accessMode`, `thread.profileId` (shipped: ~~the first provider instance with a logged-in snapshot, that instance's default model~~ the default entry of the first Model Profile *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)*, `approval-required`, the `unrestricted` profile; [11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md) section 2) - plus whatever the user changes in the create form for this one thread; form changes are never written back. *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)* A Thread opened in a Project that names a Model Profile starts in that profile instead: the composer opens on it and picks the user's most recent entry in it, else the profile's default entry ([06-providers.md](./06-providers.md)). This decides only where the draft starts; the thread defaults still cover every other field. *(Amended 2026-10-13, [#593](https://github.com/theagenticage/hercule/issues/593): a Thread a session starts has no thread defaults; it takes the calling session's values, below.)* The create form is the composer on a draft thread ([14-web-app.md](./14-web-app.md) §App shell, 2026-09-01): the thread starts on the first message; workspace, checkout, branch, runner, profile, access mode **and ~~provider instance~~ Provider Account and harness** *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)* lock then; model and its options stay live within the ~~instance~~ account and harness through `TurnInput.modelSelection` ([06-providers.md](./06-providers.md) section 5; instance lock amended 2026-09-02, [#52](https://github.com/theagenticage/hercule/issues/52)). A Thread is also the one session kind that sees the user's own **User Material** - skills, ~~subagents~~ subagent definitions *(amended 2026-10-05, [#355](https://github.com/theagenticage/hercule/issues/355): a subagent is now something a session runs, so the material is the definitions)*, instructions, commands, settings from a local installation, ~~linked live into the instance home where the placement runner has it~~ read live from each harness's default install locations when the Thread runs on the controller's local runner *(amended 2026-10-04, [#75](https://github.com/theagenticage/hercule/issues/75))* ([06-providers.md](./06-providers.md) §9.1, [ADR 0032](../adr/0032-threads-link-the-users-own-material.md)); every other kind stays isolated. *(Amended 2026-10-13, [#593](https://github.com/theagenticage/hercule/issues/593).)* Two kinds of actor may start one (`session.spawn` without `agentId`) or fork one (`session.continue` on a session with no Agent): the user, and a session actor whose grants hold `thread.start` as well as `session.spawn`. A session without `thread.start` is `forbidden`, naming `thread.start`, and run and plugin actors stay `forbidden` because they have no permission profile to grant it on ([./13-security.md](./13-security.md) section 6.3, [ADR 0030](../adr/0030-sessions-copy-their-configuration-and-a-thread-has-no-agent.md)). A Thread a session starts takes its defaults from the calling session, never from the user's thread defaults: the value in the call, else the caller's own, else the ~~instance's~~ account's default *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)*. It takes the caller's ~~instance~~ Provider Account and harness, permission profile, requested access mode, project (while that project exists; if it was deleted, the Thread gets none) and GitHub Connection, and the caller's model and options when the ~~instance is~~ account and harness are the caller's; ~~the workspace and the runner are not copied, as for a Thread the user starts without them.~~ *(Amended 2026-10-14, [#688](https://github.com/theagenticage/hercule/issues/688).)* It runs on the caller's runner unless the call names one, and in the caller's workspace unless the call names a workspace or another runner; a spawn from an Agent by a session does the same ([03-controller-and-runners.md](./03-controller-and-runners.md) section 5.4). The caller may override any of them, but a permission profile that grants anything outside the caller's profile grants is refused ([./13-security.md](./13-security.md) section 6.3). Steering an exited Thread with a granted `session.steer` is unchanged. The "local" alias does not apply, because no client resolves it: a call that names no runner is placed by the controller ([03-controller-and-runners.md](./03-controller-and-runners.md) section 5.4).

*(Amended 2026-09-11, [#160](https://github.com/theagenticage/hercule/issues/160): the draft opens inside a Project, picked first, and the session carries it as `projectId`; the composer's placement choice is one **workspace** selector - the repo's primary Workspace ("Current checkout"), a new ephemeral one, an existing ephemeral one to join, or none - with the branch selector following it, so "checkout" is no longer a selector of its own; the composer carries no profile selector, a Thread always runs as `thread.profileId`; what locks at start is workspace, branch, runner, access mode and instance. The composer section of [14-web-app.md](./14-web-app.md) is normative for the shape.)*

*(Added 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)* **The MCP Servers of a Thread.** A Thread has its own list ([Session](#session), `mcpServers`); the setting `thread.mcpServerIds` is one more thread default, listed beside `thread.profileId` above. It is an array of MCP Server ids, and unset or empty means no servers. What a new Thread starts with depends on who starts it:

- **A Thread the user starts:** the spawn's `mcpServerIds` when it has them (an explicit empty list stays empty), else the list of its Project, else, for a Thread with no Project, the setting `thread.mcpServerIds`. A Thread in a Project never reads the setting. The composer on a draft Thread shows the list the Thread will start with, and the user changes it there ([14-web-app.md](./14-web-app.md)).
- **A Thread a session starts, and a fork a session makes** (`session.continue`): a copy of the calling session's own list, when the call has no `mcpServerIds`. A session that holds `mcp.manage` may give an explicit list on `session.spawn`, as the user can.
- **A fork the user makes:** a copy of its parent's list.
- **An Agent's session, a workflow step's session and an assistant's session:** an empty list, until [#222](https://github.com/theagenticage/hercule/issues/222).

Rules for every write of a list:

- Every write needs the grant `mcp.manage`, checked inside the operation in addition to the operation's own grant: `project.create` and `project.update` with `mcpServerIds`, `session.spawn` and `session.update` with `mcpServerIds`, and `settings.update` of `thread.mcpServerIds`. `mcp.manage` is a grant only the user gives ([13-security.md](./13-security.md) section 6). A session holds it only when the user put it on the session's profile or approved a Permission Request for it.
- No list holds two servers with the same name. A write that would make one is refused with `validation`, naming both servers. A write is also refused with `validation` when it names an id that is unknown or was deleted, when it names one id twice, and when it is `mcpServerIds` on a `session.spawn` with `agentId` (until [#222](https://github.com/theagenticage/hercule/issues/222)).
- `session.update` with `mcpServerIds` works on a Thread that is queued, running or exited, and not on an archived one. It leaves the Thread's model selection alone. On a running session the gateway tells the harness that its tool list changed ([21-mcp.md](./21-mcp.md)).
- The operations and their CLI flags are in [11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md).

Vocabulary: user-facing copy says "thread" ("Create new thread"). The bare word always means this concept; the harness-native "Codex thread" ([06-providers.md](./06-providers.md)) and the container level "Slack thread" ([12-assistants.md](./12-assistants.md)) are always qualified. "Chat", a non-agentic conversation surface, is a different, post-v1 concept.

Status axis: the Session's.

#### Review Comment

*(Added 2026-12-03, [#1390](https://github.com/theagenticage/hercule/issues/1390).)* [ADR 0060](../adr/0060-changes-are-read-on-demand-and-review-comments-travel-with-input.md).

Purpose: a comment on lines of a diff, held for one session and sent to it with a later input. The user writes one, or a session writes one; a Review Comment a session wrote is a **finding**. It may quote a thread from an outside review, such as a pull request's ([GLOSSARY.md](../../GLOSSARY.md) Review Thread).

Fields:

| Field | Notes |
|---|---|
| `id` | UUIDv7 |
| `sessionId` | the session the comment is for: it travels with that session's input and shows on its Thread. Not a foreign key: the session is history. A session caller of any `reviewComment.*` operation needs `session.read` as well as its `review` grant ([13-security.md](./13-security.md) section 6.1) |
| `anchor` | where the comment points, one of two kinds (below) |
| `body` | the comment, 1 to 4,096 characters |
| `origin` | optional; the outside review thread it quotes (below) |
| `state` | `open`, `included`, `sent` or `dismissed` (below) |
| `publication` | *(Amended 2026-12-05, [#1417](https://github.com/theagenticage/hercule/issues/1417).)* optional `{ url, publishedAt }`, the receipt of a comment the user posted to the outside review. Separate from `origin`: `origin` says the comment quotes a thread that was already there, `publication` says it was written there. Once set, `body` no longer changes |
| `sentInputId`, `sentBy` | set exactly when `state` is `sent`: the Queued Input that carried it, and the Actor whose `session.input` sent it. `sentBy` stays the original sender when a later `input.update` makes another caller the row's actor |
| `createdAt`, `createdBy`, `updatedAt` | `createdBy` is the Actor (`user` or `session:<id>`); the author |

`anchor` is one of:

| `kind` | Fields | Points at |
|---|---|---|
| `workspaceDiff` | `checkoutId`, `path`, `side`, `startLine`, `endLine`, `excerpt` | lines of a Checkout's diff ([03-controller-and-runners.md](./03-controller-and-runners.md) section 6.10). `checkoutId` must be a checkout of the session's workspace, else `validation` at `["anchor", "checkoutId"]`; a session with no workspace takes no `workspaceDiff` comment |
| `entityDiff` | `entityId`, `path`, `side`, `startLine`, `endLine`, `excerpt` | lines of an External Entity's diff, such as a pull request's ([20-external-entities.md](./20-external-entities.md)). *(Amended 2026-12-05, [#1417](https://github.com/theagenticage/hercule/issues/1417).)* Also an optional `commit`, the commit the lines were numbered at when the comment was written; GitHub places a comment by commit and line, so a comment without one cannot be posted |

- `path` is relative and POSIX, 1 to 4,096 characters, with no leading `/` and no `..` segment. `side` is `old` or `new`. `startLine` is at least 1 and `endLine` at least `startLine`, numbered as in the diff the author saw.
- `excerpt` is the quoted lines, 1 to 4,096 characters, cut in the middle when longer. It is what places the comment again after the file changed, and what the agent reads.

`origin` is `{ entityId, entityRef, externalThreadId?, author, url }`: the External Entity and its External Ref, the source's id of the review thread, its author as an `EntityPerson` (`{ name }`), and its address. **A comment with `origin` has an `entityDiff` anchor, and `origin.entityId` equals `anchor.entityId`.** The contract refuses any other comment with `origin`.

- **Only the user creates a comment with `origin`.** A session that sends one is refused `forbidden`, so no session can pass its text off as an outside reviewer's.
- `origin.entityId` must name a stored External Entity (`not_found`), and `origin.entityRef` must equal that entity's ref (`validation`).
- *(Added 2026-12-03, [#1390](https://github.com/theagenticage/hercule/issues/1390): Slice 5a.)* **A comment that quotes an outside thread** has the thread's comments as its `body`, in the order they were written, each as `<name>: <text>` with a blank line between two, cut in the middle past 4,096 characters as an excerpt is (`formatReviewThreadBody` in `@hercule/client-core/changes`). `origin.author` is the thread's first comment's author, and `origin.url` that comment's address.

All lengths are in characters (`string.length`, as `MAX_PROMPT_LENGTH` counts).

States and who moves them:

| From | To | Who | How |
|---|---|---|---|
| (new) | `open` | the user or a session | `reviewComment.create`: the user's comment, kept until the user includes it, or a session's finding *(Amended 2026-12-05, [#1419](https://github.com/theagenticage/hercule/issues/1419).)* |
| `open` | `included` | the user only | `reviewComment.update` ("Add to message") |
| `included` | `open` | the user | `reviewComment.update` (the user takes a comment that is not a quote of an outside thread off the message, by its chip's x or by the toggle "In next message" of its card; a quote is deleted instead, below) *(Amended 2026-12-05, [#1419](https://github.com/theagenticage/hercule/issues/1419).)* |
| `open` | `dismissed` | the user or the author | `reviewComment.update` |
| `dismissed` | `open` | the user or the author | `reviewComment.update` |
| `open`, `included` | `sent` | the caller of `session.input` | `session.input` with `context` naming it; never `reviewComment.update` |
| `sent` | `included` | the controller | the user's input that carried it is cancelled (below) |
| `sent` | `open` | the controller | a session's input that carried it is cancelled (below) |
| `sent` | `dismissed` | the controller | its input is cancelled while the session already has an active comment for the same outside thread (below) |

- Only the user moves a comment to `included`, so a session can never put a chip in the user's composer. A cancelled input returns its comments to `included` only when its actor is the user.
- The body is edited by its author only. A session may edit, dismiss or delete its own comments. The user may delete any comment that is not `sent`. A `sent` comment is not edited, moved or deleted: it belongs to the message that carried it.
- *(Amended 2026-12-05, [#1419](https://github.com/theagenticage/hercule/issues/1419).)* When the user takes a comment off the message, by its chip's x or by the toggle "In next message" of its card, what happens depends on what the comment is. A comment the user wrote, and a session's finding, go back to `open`, kept on the diff. A quote of an outside review thread (it has an `origin`) is deleted with `reviewComment.delete`: the user wrote none of it, and adding the thread again makes it anew. A quote's card offers no Edit, since its body is the outside reviewer's words and the user writes their own comment beside it, so a removal never deletes words the user typed. Apart from that removal, only the user deletes a comment of the user's, and a session only its own.
- **One active comment per outside thread.** At most one comment of a session in `open` or `included` has a given `(origin.entityId, origin.externalThreadId)`. A create that names a pair already active returns that comment unchanged. Moving a comment from `dismissed` to `open` fails `conflict` when another active comment of the session has its pair.
- **Cancelling an input gives its comments back.** Every transition of a Queued Input row to `cancelled` reaches its comments in the same transaction, whatever the path: an explicit cancel, the Thread's exit, a permanent refusal by the runner, the boot sweep of stranded rows (`cancelStranded`), an archive, and the drop of rows a session can no longer resume (`dropUnresumableInputs`). The sessions domain declares the port `SessionInputObserver.inputsCancelled(inputIds)`, called with the cancelled rows' ids; the review comments domain answers it. Where a comment returns depends on its `sentBy`, the original sender, never on the row's current actor:

  | The comment's `sentBy` | It goes to |
  |---|---|
  | `user` | `included` |
  | `session:<id>` | `open` |

  Each comment loses `sentInputId` and `sentBy`. Comments are handled one by one, in order. When the session already has an active comment for the same `(origin.entityId, origin.externalThreadId)`, the returning comment goes to `dismissed` instead, so a cancel never breaks the rule above and the comment and the input's `context` stay readable.

Retention: a Review Comment lives as long as its session, and an archived session keeps its comments. When an External Entity is pruned, `anchor.entityId` and `origin.entityId` keep the id with no record behind it; `path`, `excerpt`, `body` and `origin.url` stay readable. No diff, patch or outside review thread is stored with a comment.

Events: none on the domain event log. A write announces on the live topic `reviewComment`, keyed by `sessionId`, after it commits.

## Actors

### Agent

Purpose: the controller-owned identity that does work; one concept covering workflow agents and assistants.

Fields (pinned; defaults resolved 2026-09-01, [Domain model residue](https://github.com/theagenticage/hercule/issues/46)):

| Field | Notes |
|---|---|
| `id`, `name`, `systemPrompt` | |
| ~~`instanceId`~~ | ~~provider instance, required~~ |
| `providerAccountId` | *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)* the Provider Account its sessions run on, required. Any model in the account's Model Catalog may be named, whether or not a Model Profile lists it; an Agent never names a Model Profile |
| `harnessId` | *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)* optional; the harness its sessions run in. Absent means the account's default harness at the moment a session starts |
| `permissionProfileId` | required; shipped defaults: `worker` for agents used in workflow agent steps, `assistant` for assistants |
| `accessMode` | optional, default `full-access` (agents work in the background; `approval-required` is unworkable there) |
| `model` | optional `ModelSelection { model, options }`; effort, thinking and the other well-known option ids ride inside `options` ([06-providers.md](./06-providers.md)); absent = ~~the instance's default model from its Capability Snapshot~~ the provider's default model in the account's Model Catalog *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)* |
| ~~`mcpServers`~~ | ~~optional standing per-session MCP passthrough; nothing populates it in v1~~ deferred to [#222](https://github.com/theagenticage/hercule/issues/222); the Agent as shipped has no such field *(Amended 2026-09-19, [#76](https://github.com/theagenticage/hercule/issues/76).)* *(Amended 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)* The row stays deferred, but what [#222](https://github.com/theagenticage/hercule/issues/222) now means has changed: an Agent, and a workflow step, will name MCP Servers by id, as a session's list does, and the list is copied onto the session at spawn (rule 9). No raw MCP server configuration is ever stored on an Agent or sent to a runner: the harness is given one entry, the MCP Gateway ([21-mcp.md](./21-mcp.md), [06-providers.md](./06-providers.md) section 4). Until then an Agent's session has an empty list |
| `disallowedTools` | optional list of harness tool families to remove, in a small Hercule vocabulary ~~(`edit`, `write`, `shell`, `web`, ...)~~ each adapter maps to its harness: Claude `disallowedTools`, pi `excludeTools`; Codex declares it `unsupported` in its Capability Snapshot and the UI says so ([06-providers.md](./06-providers.md) section 3). *(Amended 2026-09-19, [#76](https://github.com/theagenticage/hercule/issues/76).)* The vocabulary is the closed set `edit`, `write`, `shell`, `web-search`, `web-fetch`, and a value outside it is refused as `validation`. Claude maps all five; pi maps `edit`, `write` and `shell` onto `edit`, `write` and `bash` and has no web tool, so a web family is honoured by absence; Codex declares it unsupported. *(Amended 2026-11-25, [#1278](https://github.com/theagenticage/hercule/issues/1278).)* Antigravity declares it `unsupported` too, as Codex does. |
| `createdAt`, `updatedAt` | |

Every value is copied into the Session at spawn (rule 9). Precedence for each default: an explicit per-step or per-spawn value, then the Agent field, then the ~~instance~~ account's *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)* default; the agent step's `accessMode` and `model` are therefore optional overrides ([07-workflows.md](./07-workflows.md) section 4.2). Placement requirements live on the Workflow, per run, never on the Agent or the step ([07-workflows.md](./07-workflows.md) section 4.4). There is no custom-tools field in v1: nothing produces a custom tool to attach (Post-v1).

Status axis: none.

Relationships: `permissionProfileId` required; ~~`instanceId`~~ `providerAccountId` *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)* required; sessions reference the agent as lineage only. Deleting an agent is refused (`invalid_state`) while any non-`exited` session references it; exited sessions keep the id and render as "deleted agent"; workflows naming it go invalid (Deletion rules, below).

### Assistant

Purpose: an Agent with channel bindings, conversations and memory, oriented to delegating work ([ADR 0014](../adr/0014-assistants-remember-through-distilled-memory-not-merged-sessions.md)).

Fields (pinned, [12-assistants.md](./12-assistants.md) section 1): everything an Agent has, plus `heartbeat { enabled (default true), schedule (cron, default `0 7-23 * * *`), timezone?, prompt, target: web | dm:<connectionId> | most-recent }`, `rotation { contextFraction (0.7), maxContextTokens (200000), dailyAt (04:00), timezone? }`, `reply (turn-end | segments)`; the Agent's `accessMode` keeps its `full-access` default and its `disallowedTools` defaults to `["edit"]` ([12-assistants.md](./12-assistants.md) section 7). Timezones fall back to the user's timezone setting. Default profile `assistant`, loosenable per assistant. One default assistant is created at setup ([15-packaging-and-operations.md](./15-packaging-and-operations.md)). Assistant sessions are workspace-less and run with the `hercule` CLI. The heartbeat is the assistant's standing Scheduled Wake (below).

Status axis: none. There is no paused state in v1; removing all bindings is how an assistant is paused.

Relationships: owns Conversations, Channel Bindings and Memory documents; memory is never shared between assistants. Deleting an assistant deletes its memory, its conversations and their messages (confirmed action *(amended 2026-09-25, [#92](https://github.com/theagenticage/hercule/issues/92))*); its sessions survive as ordinary session history.

#### Conversation

Purpose: one continuous exchange with an assistant inside one platform container, backed by a lineage of sessions.

Fields: `id`, `assistantId`, container key (`connectionId` plus `{ kind: "group" | "dm", path: string[] }` - the platform's container ids outermost first, as the channel plugin declares them; or the assistant's single web chat with no channel), ~~`currentSessionId`, the ordered session lineage (successive sessions after each rotation), and the **last-seen watermark** (the position in the container's messages up to which the assistant has been shown lines; on the conversation, not the session, so it survives rotation)~~ `channel` and `createdAt` *(amended 2026-09-25, [#92](https://github.com/theagenticage/hercule/issues/92))*. The conversation stores neither its current session nor its lineage: its lineage is the sessions whose `conversationId` is its id, oldest first, and its current session is the newest of them. Where the last-seen watermark is stored is decided with the delivery of unseen lines ([#97](https://github.com/theagenticage/hercule/issues/97); [12-assistants.md](./12-assistants.md) section 4.3). Conversations are never merged; an assistant has exactly one web-chat conversation. The messages of a container - owner, trusted and third-party lines, bot lines, the assistant's replies, notification sink posts - are **conversation messages**, child rows keyed by container that hold the conversation view and the unseen-context delivered at wake; they are not Events ([ADR 0023](../adr/0023-chat-messages-are-conversation-input-not-events.md); [12-assistants.md](./12-assistants.md) sections 2 and 4.3).

Status axis: none.

Relationships: `assistantId` required; container key required; sessions in the lineage reference it through `conversationId`; owns its Reminders. Subscriptions held by the live session migrate to the successor session on rotation, so "a subscription dies with its holder" holds for the conversation's current incarnation ([12-assistants.md](./12-assistants.md)). The current session's *process* is lazy: started on first wake, exited by the runner after an idle timeout, resumed on the next wake; rotation ends the incarnation and the successor starts on the next wake.

#### Channel Binding

Purpose: the routing rule from part of a channel connection to exactly one assistant.

Fields: `id`, `connectionId` (a channel-type Connection: Discord, Slack), `scope` (`{ kind: "group" | "dm", path: string[] }`, a prefix of a container key; the empty path is everything of that kind), `assistantId`. Matching is longest-prefix-wins over the container key of an incoming message, in the core, against the levels the channel plugin declared (Discord `guild > channel > thread`, Slack `channel > thread`); one binding per `(connection, kind, path)`. A binding is how a channel reaches an assistant; the web app reaches the same assistant without one ([12-assistants.md](./12-assistants.md) section 3).

#### Platform Identity

Purpose: one person's account on one chat platform, with the role that decides whether its messages command an assistant ([12-assistants.md](./12-assistants.md) section 4.1).

Fields: `channel` (channel contribution id), `identityKey` (plugin-formatted: Discord user id, Slack `<teamId>:<userId>`), `label`, `role` (`owner` | `trusted`), `pairedAt`. Global across Connections of that channel; claimed by a one-time pairing code sent to the bot as a DM. Owner identities authenticate bound-action clicks on channels; trusted identities may command but not decide. Recorded on the user; when multi-user arrives the record gains a user link rather than a new shape.

Status axis: none.

#### Memory documents

Purpose: the assistant's durable notes, reached only through the API ([ADR 0020](../adr/0020-assistant-memory-is-reached-only-through-the-api.md)).

Two tiers per assistant: one `core` document and named topic documents `{ name, gist, body }`; format, caps, the shrink guard, injection and taint provenance are owned by [12-assistants.md](./12-assistants.md) (section 6). Each document is a row keyed by (assistant, name), carrying core-owned provenance metadata (one entry per source conversation) when written from a tainted session. Status axis: none.

#### Scheduled Wake

Purpose: waking an assistant at a time rather than on an event ([12-assistants.md](./12-assistants.md) section 8, [ADR 0024](../adr/0024-assistants-are-woken-by-the-scheduler-not-by-workflows.md)). Fired by the core Scheduler (the component that also emits `cron.tick`), delivered as Queued Input (`source: heartbeat | reminder`) on a conversation, never through the event pipeline.

Two kinds: the **Heartbeat**, one per assistant, recurring, stored on the Assistant record; and the **Reminder**, one-shot, fields `id`, `conversationId`, `at`, `text`, `createdBy` (actor), set by the assistant on itself or by the user, delivered to the conversation that created it. A missed reminder fires late on boot; a missed heartbeat tick is skipped.

Status axis (Reminder): `pending` -> `fired` | `cancelled`.

### Actor

Purpose: who performed an operation, stamped on every mutation in the event log.

Values: `user`, `session:<sessionId>`, `run:<runId>` (a built-in action step inside a run) or `plugin:<pluginId>` (a plugin calling in-process). *(Amended 2026-09-24, [#79](https://github.com/theagenticage/hercule/issues/79): and `system`, the stamp for a change the controller made on nobody's behalf, such as enlisting a runner that presented a join token. It is only a stamp, never a caller; [11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md) section 3.1.)* Session actors are bounded by their session's profile; the other three are ungated ([11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md) section 3.1). A single user record (username, password hash) exists in v1 for login; there is no user entity in the API model beyond that record, and the actor value `user` is the only user identity. Multi-user widens this field; it is never restructured ([ADR 0013](../adr/0013-agents-operate-hercule-through-the-public-api.md)).

### Permission Profile, Grant, Permission Request

**Permission Profile**: `id`, `name`, `grants[]`. Attached to every Agent and copied onto every Session at spawn (a Thread takes the `thread.profileId` setting, or the calling session's profile when a session starts it); the session token carries the session's profile. Three shipped profiles (`assistant`, `worker`, `unrestricted`); their contents are the table in [13-security.md](./13-security.md).

**Grant**: one operation-family permission `{family, verbs}`, written `<family>.<verb>` (`task.delete`, `session.spawn`, `infra.write`). Families: `task`, `workflow`, `run`, `session`, `thread`, `subscription`, `notification`, `signal`, `discussion`, `wiki` *(added 2026-10-14, [#665](https://github.com/theagenticage/hercule/issues/665))*, `review` *(added 2026-12-03, [#1390](https://github.com/theagenticage/hercule/issues/1390))*, `settings`, `event`, `connection`, `infra`, `workspace`, `agent`, `memory`, `permission`, `project`, `resource`, `secret`, `credential`; the table with verbs is in [13-security.md](./13-security.md) section 6.1. Grant families are coarser than operation families (`infra` covers runners, plugins, providers and the controller); the contract's operation-to-grant table joins them. Grants are unscoped in v1 (`memory` excepted); finer grants can be added inside a family later without breaking profiles. A grant is the unit a 403 names and an escalation asks for. A grant approved "this session only" attaches to the Session, not the profile; "add to profile" appends it to the profile. *(Amended 2026-10-10, [#86](https://github.com/theagenticage/hercule/issues/86): "this session only" is read from the decided request, as under Session; "add to profile" appends it to the asking session's current profile through the profile update, so `profile.updated` is audited.)*

**Permission Request**: an agent's ask for a grant (`permission.request { grant, reason, operation? }`), persisted as a Notification with bound actions (`session` / `profile` / `deny` outcomes of `permission.decide`); the request registers a subscription for the asking session, through which it learns the outcome. No blocking waits. *(Amended 2026-10-10, [#86](https://github.com/theagenticage/hercule/issues/86): only a session may ask; the user, a run and a plugin already hold every grant ([13-security.md](./13-security.md) section 6.4).)*

### Session Token

Purpose: the per-session credential whose subject is the Session.

Fields: `sessionId` (subject), token (opaque random, only its hash stored), `createdAt`, `revokedAt` (set when the session ends). Carries the session's profile by resolution (token -> session -> profile, one indexed lookup; the profile id was copied onto the Session at spawn, rule 9, so a Thread resolves the same way; revoked on session end). Injected by the runner as `HERCULE_TOKEN` with `HERCULE_API_URL` and `HERCULE_SESSION=1`.

### API Key

Purpose: the user's long-lived credential for the ops CLI and scripts.

Fields: `id`, `name`, token hash (opaque random; never a JWT), `createdAt`, `lastUsedAt?`, `revokedAt?`. Always resolves to actor `user`. Minted in the web app or via `hercule login`. The web app authenticates with an opaque bearer token from password login plus a short-lived WebSocket ticket; there are no cookies ([13-security.md](./13-security.md), [14-web-app.md](./14-web-app.md), [ADR 0017](../adr/0017-the-web-app-is-a-static-pure-client-of-the-public-api.md)).

## Organization

### Project

Purpose: a grouping of related work and its materials; may span several resources.

Fields (resolved 2026-09-01, [Domain model residue](https://github.com/theagenticage/hercule/issues/46)): `id`, `name`, `description?` (markdown), `modelProfileId?` *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)*, `createdAt`, `updatedAt`, `deletedAt?`. Tasks reference a project through `projectId`; a project spans zero or more Resources through a join table, and a Resource may belong to any number of Projects. There is no default Connection: Resources carry the Connection that reaches them and Workspaces designate the git-identity one. A Project is a way to group information inside Hercule; it carries no behaviour~~.~~, with one exception, decided by Rogier on 2026-10-30 ([#406](https://github.com/theagenticage/hercule/issues/406), [ADR 0048](../adr/0048-harnesses-and-provider-accounts-are-separate.md)): a Project may name one Model Profile, and a new Thread opened in the Project starts in that profile (Thread, above). It decides only where a Thread starts: changing or clearing it later changes no existing Thread, and Agents keep their own account and model. Soft-deleted like a Task (Deletion rules, below); its tasks keep their `projectId`.

*(Amended 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)* **A Project holds two defaults for a new Thread in it:** the Model Profile it opens on (above) and the MCP Servers it starts with. Its field `mcpServerIds` is an array of MCP Server ids, empty by default. It is a default for new Threads only: changing it later never touches a Thread that exists, and changing a Thread's own list never touches the Project. A Project still carries no behaviour. Writing `mcpServerIds` needs the grant `mcp.manage` (Thread, above). Deleting an MCP Server removes it from every Project's list (MCP Server, below).

Status axis: none.

### Resource

Purpose: a durable external thing a project works with: a git repo, a folder, a mailbox.

Fields (pinned): `id`, `kind: repo | folder | mailbox`, `connectionId?` (the Connection used to reach it: the GitHub Connection that clones a repo, the gmail Connection of a mailbox), and for repo resources: the remote (origin) location, one optional setup command (stored here and never in the repo, run in fresh ephemeral checkouts; failure marks the workspace `failed`), and the untracked-file copy convention (`.workspaceinclude`, configurable). "Resource" is a vocabulary term, not a common code interface: each kind has its own fields. A connected account can play two roles: Resource (the mailbox) and event source (its Connection's ingest).

In v1 only repo resources are checkout-able; folder resources produce no workspaces; mailboxes never produce workspaces.

Relationships: `connectionId` optional; zero or more Projects; per (resource, runner) at most one primary Workspace and one runner-owned bare cache; GitHub plugin watch lists ~~are seeded from repo Resources~~ *(Amended 2026-10-04, [#89](https://github.com/theagenticage/hercule/issues/89).)* include the repo Resources linked to the Connection, read on every poll ([./08-events-and-connections.md](./08-events-and-connections.md) section 5.1). *(Amended 2026-10-14, [#665](https://github.com/theagenticage/hercule/issues/665).)* A repo Resource has Discussions and a Wiki (Coordination, below).

Identity: Hercule id. A repo Resource is additionally **unique on `(kind, canonical remote)`** (resolved 2026-09-01, [Domain model residue](https://github.com/theagenticage/hercule/issues/46)), canonical = `host/owner/repo` with scheme, `.git` suffix, ssh-versus-https form and host case stripped; a second Resource on the same remote is `conflict`. The remote is a constraint, not the key: changing it is a `resource.update`.

Status axis: none.

*(Amended 2026-10-07, [#459](https://github.com/theagenticage/hercule/issues/459), [ADR 0039](../adr/0039-workspaces-preserve-runner-local-git-state-and-human-work.md).)* The managed-only and lease-only workspace rules below are historical where superseded by this amendment and [spec 03](./03-controller-and-runners.md) section 6.8. A Resource remains portable identity, while existing or managed Git storage is selected independently for each Resource/Runner pair. An existing checkout may be registered as its main Workspace. Registration retains user ownership. A newly created managed main Checkout is a worktree of the same selected repository used for new worktrees; existing standalone clones and cache worktrees keep their topology.

Workspace fields add `ownership: managed | adopted`, `retentionPolicy: manual | automatic` and nullable `observedAt`. Thread use makes retention manual in the transaction that acquires its lease, permanently after exit; existing Thread workspaces are backfilled. Automatic lease deadlines never authorize deletion of manual workspaces. The status axis adds `disposing`, reserved before removal and refusing admission; `deleted` requires a confirmed successful outcome. An unavailable attached path is reported visibly and never recreated elsewhere. An attached primary may be detached without deleting its files.

Checkout fields add nullable `headCommit`, `startingRevision` and `baseCommit`. The requested starting revision and resolved commit are creation facts; branch/HEAD and usable refs are observed runner facts. Each Checkout is durably bound to its actual local Git repository. The shared-Git branch occupancy rule applies to every checkout using the same common directory, including an attached main and its derived worktrees. Resource setup runs in every newly created managed working copy, including managed main; registration never runs setup. These rules supersede the old fresh-ephemeral-only setup and standalone-primary statements.

### Workspace

Purpose: a provisioned working area on one runner in which sessions do their work ([ADR 0003](../adr/0003-sessions-run-as-bare-processes.md)).

Fields (pinned): `id`, `runnerId` (pinned to the runner it was provisioned on; never migrates), `kind: primary | ephemeral`, `checkouts[]` (0..N; a primary has exactly one; zero makes a scratch workspace; several make a multi-repo workspace with one checkout subdirectory per resource) *(amended 2026-09-30, [#275](https://github.com/theagenticage/hercule/issues/275): each checkout records the branch its own branch was started from, `baseBranch`, null when the caller named none and the resource's default branch was used)*, `designatedConnectionId` (the GitHub Connection whose token becomes the session's `GH_TOKEN`; ~~workspace-less sessions use a user-designated default Connection or none~~ a session whose workspace designates none, and every workspace-less session, uses the user's default GitHub Connection, `github.defaultConnectionId`, or none. The default applies only to Threads the user starts and to an assistant's conversation sessions; a session spawned from an Agent gets none, whoever spawns it, and a fork keeps its parent's Connection, [13-security.md](./13-security.md) section 9.3 *(amended 2026-09-25, [#92](https://github.com/theagenticage/hercule/issues/92))*. *(Amended 2026-10-13, [#593](https://github.com/theagenticage/hercule/issues/593).)* A Thread a session starts does not read the default either: it takes the calling session's Connection), `status`, timestamps (provisioned, last used, disposed). The on-disk path is runner-owned and is not stored on the controller. The runner-provisioned scratch directory a Codex workspace-less session needs is not a Workspace ([03-controller-and-runners.md](./03-controller-and-runners.md), [06-providers.md](./06-providers.md)).

Invariants: at most one primary workspace per (resource, runner). Primaries are standalone clones with origin at the real remote; ephemerals are git worktrees off the per-resource bare cache, on a branch named by the run (~~default~~ `hercule/run-<runId>`; [07-workflows.md](./07-workflows.md) section 4.4). A run has exactly one workspace, shared by all its ~~agent steps~~ workspace steps. *(Amended 2026-09-25, [#257](https://github.com/theagenticage/hercule/issues/257).)* A run's branch is always `hercule/run-<runId>`, never a template. A thread's ephemeral workspace is on `hercule/thread-<last 8 of the session id>`. Concurrent sessions in a workspace are allowed and surfaced, not locked.

*(Amended 2026-09-16, [#72](https://github.com/theagenticage/hercule/issues/72).)* Two changes. **Adopt-in-place is not built.** A primary is always a Hercule-managed clone under the runner's storage directory; a checkout the user already has on that machine is never read, written or taken over, and `workspace.provision` takes no path. **A failed primary is superseded, not resurrected.** "At most one primary per (resource, runner)" counts only `provisioning` and `ready`: one that could not be made holds nothing, so the next provision marks it `deleted` - the record of the attempt and the machine's words for it are kept - and opens a fresh row in its place. Primaries are still never torn down by Hercule on request.

*(Amended 2026-09-27, [#263](https://github.com/theagenticage/hercule/issues/263), [ADR 0036](../adr/0036-a-workspace-is-kept-by-leases-its-holders-release.md).)* **A workspace is kept by its leases.** Each session and each run that opens or joins a workspace holds a Workspace Lease on it, active until the holder releases it; at release the holder picks a retention (`none`, `orphan`, `idle`, `inspection`) and the time the workspace is kept until is fixed then. `sessionIds` lists the sessions holding an active lease. `keptUntil` (`Timestamp | null`) is the latest kept-until time of the workspace's leases, set only for an ephemeral workspace that is not deleted and has no active lease; a later settings change does not move it.

*(Added 2026-11-02, [#972](https://github.com/theagenticage/hercule/issues/972).)* **A workspace records its disk usage.** `diskUsage` is `{ sizeBytes, freesBytes, measuredAt } | null`, as the workspace's runner last measured it ([03-controller-and-runners.md](./03-controller-and-runners.md) section 6.9):

- `sizeBytes`: the disk space the workspace's files take, counted in allocated blocks, not file lengths.
- `freesBytes`: the part of `sizeBytes` that removing the workspace gives back: the files no other path links to. pnpm hard-links `node_modules` to its store, so those files take space but removing them frees none.
- `measuredAt`: when the runner measured it.

`diskUsageError` (`string | null`) is why the newest attempt to measure it failed, such as "Measuring took longer than 10 minutes", or null when it succeeded. It is a field of its own so a first attempt can fail with no numbers to keep: a failed attempt leaves `diskUsage` as it was, null included.

`diskUsage` is null until the first successful measurement, and always null for an adopted main workspace, which is the user's own checkout and is never measured. Nothing in it reads Git: it is about files, whatever the checkouts are. Idle time is read from the existing `lastUsedAt`, which a session's start and exit set.

*(Amended 2026-09-16, [#72](https://github.com/theagenticage/hercule/issues/72).)* The user-facing word for a primary is **main workspace**. `primary` is the kind in code, on the wire and in the database; "main workspace" is what every label, menu row and help text a person reads calls it. "Current checkout", "shared checkout" and "main checkout" are retired.

Status axis (owned by [03-controller-and-runners.md](./03-controller-and-runners.md) section 6.3; amended 2026-09-01, [Domain model residue](https://github.com/theagenticage/hercule/issues/46): `unusable` renamed `failed`, `kept-on-failure` dropped): `provisioning` -> `ready` | `failed` (the setup command failed; the files may be on disk, it was never handed to a session); `ready` | `failed` -> `deleted` (torn down by teardown or the reaper); any non-terminal -> `lost` (the runner was retired). The status reports the material state on the runner and nothing else: whether a failed run's workspace is kept for inspection is teardown policy the controller reads off ~~the run~~ its Workspace Leases (03 section 6.7; *amended 2026-09-27, [#263](https://github.com/theagenticage/hercule/issues/263)*), never a workspace state. Primaries are never torn down by Hercule and only ever become `lost`.

Relationships: `runnerId` required; Checkouts reference it; Sessions reference it optionally; Workspace Leases reference it, one per holder.

### Checkout

Purpose: one working copy of a single resource inside a workspace.

Fields: `id`, `workspaceId`, `resourceId`, `branch`, `form: clone | worktree` (a primary's checkout is a standalone clone; an ephemeral's is a worktree off the bare cache), subdirectory name within the workspace (multi-repo workspaces). Git identity per checkout (credential helper identity, `user.name`/`user.email`) derives from the resource's Connection at use time ([ADR 0016](../adr/0016-git-credentials-derive-from-connections.md), [13-security.md](./13-security.md)); nothing credential-shaped is stored on the checkout.

Git's one-branch-one-worktree guard applies across all ephemeral checkouts of one resource on one runner; primaries are standalone and never collide with it.

*(Added 2026-12-03, [#1390](https://github.com/theagenticage/hercule/issues/1390).)* **`changeTotals`** (`ChangeTotals | null`) is how much the checkout has changed: `{ files, additions, deletions, unpushed }`, the changed files and the lines added and removed under the checkout's default Diff Scope, and `unpushed`, the commits on its branch its upstream does not have (`null` when the branch has no upstream). The default Diff Scope is `branch` when the checkout has a base ([03-controller-and-runners.md](./03-controller-and-runners.md) section 6.10), else `uncommitted`. The runner reports it with the workspace's observation, so its time is the workspace's `observedAt`. `null` means no totals are known: none was reported yet, or the latest calculation failed. It holds no path and no content.

*(Added 2026-12-03, [#1390](https://github.com/theagenticage/hercule/issues/1390).)* **Diffs are read, never stored.** A Checkout's diff is read from its runner when a client asks ([11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md) section 2, `workspace.readChanges` and `workspace.readFileDiff`): a list of Changed Files under one Diff Scope, and one File Diff at a time. An External Entity's diff, such as a pull request's, is read from its source the same way. The controller keeps none of them; only `changeTotals` is stored. The words are in [GLOSSARY.md](../../GLOSSARY.md) (Change Totals, Changed File, Diff Scope, File Diff) and the shapes in [11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md).

### Skill

*(Added 2026-10-18, [#312](https://github.com/theagenticage/hercule/issues/312); [ADR 0045](../adr/0045-hercule-owns-the-users-skills.md).)*

Purpose: one skill in the Skill Library: a folder with a `SKILL.md`, kept by the controller and delivered to sessions on every runner ([06-providers.md](./06-providers.md) section 9.4). The operations are in [11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md#skill) section 2, the tables and the files in [04-state-store.md](./04-state-store.md).

Fields:

- `id`: the Hercule id, as for every entity. It stays inside the controller.
- `name`: the identity every caller uses. Unique in the Skill Library, and never changes: no operation renames a Skill. It matches `^[a-z0-9]+(-[a-z0-9]+)*$` and has at most 64 characters, the Agent Skills format's rule. `hercule` is reserved for the built-in skill and refused.
- `currentRevisionHash`: the hash of the Skill Revision that sessions get, or `null` for a Skill that exists only as a proposed Skill Revision from a session. A Skill with `currentRevisionHash: null` reaches no session.
- `availableRevisionHash`: the hash of the Skill Revision an update check found at the Skill Source and that waits to be applied, or `null` when no update waits. Only an update check sets it. Applying that revision clears it, and so do a check that finds the current content again and a change of source.
- `source`: its Skill Source (below).
- `createdAt`, `createdBy`, `updatedAt`, `updatedBy`: actor stamps (`user` or `session:<id>`, or `system` when an update check changed the Skill).
- `lastCheckedAt`, `checkError` (a string, or `null`): the result of the last update check. Set only for a GitHub source. A tree the check fetched that breaks a content rule ([11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md#skill) section 2) becomes the `checkError`, never a revision.

Whether an update waits, how many proposed revisions wait, and whether the last check failed all follow from `availableRevisionHash`, the Skill's revisions and `checkError`. Nothing else stores them.

Caps: the Skill Library holds at most 256 Skills (`MAX_SKILLS`), and at most 20 proposed Skill Revisions at once, counted across all Skills. An operation that would pass either cap is refused with `cap_exceeded` ([11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md#skill) section 2). A proposed revision of a new name creates a Skill, so it counts toward both.

Status axis: none.

Relationships: owns its Skill Revisions. `currentRevisionHash` and `availableRevisionHash`, when set, each name one of them. ~~No session row references a Skill.~~ *(Amended 2026-10-19, [#768](https://github.com/theagenticage/hercule/issues/768).)* A session row records which library skills it got, as a copy of name, revision hash and description, never as a reference ([04-state-store.md](./04-state-store.md) Skill rows). The controller decides a session's skills at every start, fork and resume, and the start frame lists them by name and revision hash ([03-controller-and-runners.md](./03-controller-and-runners.md) section 2.2). Today every Thread gets every Skill whose `currentRevisionHash` is set, and every other session gets none. That is the session's library part. A session with a workspace also has repository skills, which are not Skills and are not in the library ([06-providers.md](./06-providers.md) section 9.4).

Identity: the API, the CLI and the start frame all name a Skill by `name`. Its Hercule id is the row's key ([04-state-store.md](./04-state-store.md#skill-rows)) and is never on the wire.

**The built-in `hercule` skill is not a Skill.** It is not in the Skill Library and not in the API; the runner adds it itself ([06-providers.md](./06-providers.md) section 9.3). Its reserved name is the constant `BUILT_IN_SKILL_NAME` in `@hercule/contract`. The Skills screen draws it as a read-only row, with no detail view and no actions.

#### Skill Revision

Purpose: one immutable version of a Skill's files.

Fields:

- `hash`: the identity, spelled `revisionHash` on every wire. It is 64 lowercase hex characters, and every schema pins it as `^[0-9a-f]{64}$`. How it is computed is below.
- `origin`: how the revision first arrived:
  - `import`: read from a folder and sent with `skill.import`, by an import or by "Upload new version".
  - `github`: an update check found it at the Skill Source.
  - `session`: a session proposed it with `skill.propose`.
- `fileCount` and `sizeBytes`: the number of files, and the total bytes of their content.
- `description`: the `description` in its `SKILL.md` frontmatter, which the content rules require. Like `approvalEffects`, it is read once, when the content is checked.
- `approvalEffects`: what in its `SKILL.md` frontmatter can change approvals on Claude Code, `allowedTools` and `hooks` ([11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md) section 2, `skill`). It is read once, when the content is checked, so listing the library reads no file.
- `createdAt`, `createdBy`: actor stamps. A revision an update check found is stamped `system`.
- `appliedAt`, `appliedBy`: the last time the revision was applied, and who applied it; `null` when it was never applied. The Skills screen shows them as "applied by Ada, session s_12, 14:02". Applying a revision again overwrites both. The full history of applies is in the audit log, as `skill.applied` entries.
- `includesThirdPartyContent`: `true` when the session that proposed the revision had read third-party messages ([13-security.md](./13-security.md) section 10). The Skills screen shows "includes third-party content" beside the proposer. It is `false` for every other revision. ~~No session stores that taint yet: the ticket that builds the taint check, [#736](https://github.com/theagenticage/hercule/issues/736), also sets this field, and until then it is always `false`.~~ *(Amended 2026-11-17, [#736](https://github.com/theagenticage/hercule/issues/736).)* The session that proposes the revision stores the taint, and `skill.propose` copies it into this field. Until a channel delivers wrapped lines, only a session that a tainted session started or wrote to can be tainted, so the field is `false` in practice.

The files live outside the database, under the Data Root ([04-state-store.md](./04-state-store.md)). The row holds only the facts above. The content rules a revision must meet are with the operations ([11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md#skill) section 2).

**The hash.** The hash is the sha256, in lowercase hex, of a listing of the revision's files. The controller and the runner compute it with one shared function, `computeSkillRevisionHash` in `@hercule/protocol`, so the same content always has the same hash. The listing is built like this:

- It has one line per file, sorted by path, comparing the paths' UTF-8 bytes.
- Each line is the file's path, a zero byte, its mode, a zero byte, the sha256 of its content in lowercase hex, and a newline byte. There are no spaces.
- The path is relative to the skill's root, with `/` between its segments.
- The mode is the three ASCII characters `755` for an executable file (one whose archive entry has the owner's execute bit set) and `644` for every other file.
- The listing is hashed as UTF-8 bytes.

Directories are not content. An import drops empty directories, no archive the controller sends holds a directory entry, and the runner creates a file's parent folders as it writes the file.

A worked example. A revision holds two files. `SKILL.md`, mode `644`, holds:

```
---
name: demo
description: Says hi.
---
Run scripts/hi.sh.
```

and `scripts/hi.sh`, mode `755`, holds the one line `echo hi`. Both files end with a newline. `SKILL.md` sorts first, because the byte for `S` comes before the byte for `s`. Written with `\0` for the zero byte and `\n` for the newline byte, the listing is:

```
SKILL.md\0644\0d4aa7a22156451e0f0abfbff93eccca660e313b219ad7f73c536addd2110e88a\n
scripts/hi.sh\0755\0ab08508fdf5ca4da5c4995987bc41c56c048aaa5eeb046417ae4049b7d40286e\n
```

and the revision's hash is `e72ed80069b9b0cf3e19a4972f35e5daf05df98ed98d4e8ee131a26e6b3f711e`.

Status axis: none. A revision's row never changes, except that applying it sets `appliedAt` and `appliedBy`. What a revision is to its Skill follows from the row and the Skill's two hashes:

- **current**: the revision `currentRevisionHash` names. Sessions get it.
- **available**: the revision `availableRevisionHash` names. It waits for someone to apply it.
- **proposed**: its `origin` is `session` and it was never applied (`appliedAt` is `null`). It reaches no session until it is applied, and rejecting it deletes it.
- **history**: every revision with `appliedAt` set. The History list on the Skills screen orders them by `appliedAt` and shows each revision once.

Nothing becomes current by itself: an import or an upload is applied at once, and an available or proposed revision waits for someone to apply it. Only a revision that has been applied, the current one or one in its history, ever reaches a runner (03 section 2.2).

One revision can be in two of these states. After A and then B were applied, a check that finds A at the Skill Source again sets `availableRevisionHash` to A: no second row is written, and the available revision already has `appliedAt` set. A check that finds the content of a proposed revision points at that row in the same way, so it is both available and proposed.

Relationships: belongs to exactly one Skill (required).

Identity: its Skill and its `hash`. A revision's `SKILL.md` carries its Skill's name, so two Skills never share a hash, and a hash alone names one revision's content wherever it travels, such as to a runner.

#### Skill Source

Purpose: where a Skill comes from. A value on the Skill, not a record of its own. It has one of two kinds:

- `{ kind: "github", repo, path, branch }`: a public GitHub repository (`owner/name`), the folder inside it (`skills/engineering/code-review`), and the branch, or `null` for the default branch. An update check reads it every 3 hours and on "Check now". Only public repositories; private ones are [#739](https://github.com/theagenticage/hercule/issues/739).
- `{ kind: "upload" }`: the files came from the user's own folder. No update check reads it.

Every `skill.import` sets the source from its request, also one that answers `unchanged`, so the user can fix a wrong source by importing again. An entry in `.skill-lock.json` with `sourceType: "github"` gives a `github` source with `branch: null`; anything else gives `upload`. "Upload new version" sends no source, so it turns the source of a GitHub-sourced Skill into `upload`. A change of source clears `availableRevisionHash`, `lastCheckedAt` and `checkError`, and deletes every never-applied `github` revision that neither hash names, because those revisions came from the old source. A proposed Skill Revision of a new Skill creates the Skill with source `upload`; `skill.propose` never changes the source of an existing Skill.

## Coordination

*(Added 2026-10-14, [#665](https://github.com/theagenticage/hercule/issues/665).)* The records that let concurrent sessions coordinate on one repository. Each belongs to one Resource of kind `repo` through `resourceId`, and carries `repository`, a copy of the Resource's canonical remote taken when the record is created. The copy lets a caller without `resource.read` see which repository a record is about, and keeps the name after the Resource is deleted. Fields, rules and caps are owned by [19-agent-coordination.md](./19-agent-coordination.md) section 2; [ADR 0043](../adr/0043-agents-coordinate-through-discussions-and-a-wiki.md) records why.

### Discussion

Purpose: a shared place where sessions post to each other about one repository. An Edit Overlap opens one of kind `overlap`; an agent or the user opens one of kind `general`. Its participants are sessions: the ones that posted in it or that an Edit Overlap put into it. A session never leaves one. A Discussion has no status axis: it is never closed, merged or deleted. Read as `DiscussionSummary` in a listing and as `Discussion` with its shared files and participants ([19-agent-coordination.md](./19-agent-coordination.md) section 2.1).

### Post

Purpose: one message in a Discussion. It carries its author as `actor` only: a session (`session:<id>`), the user, a run, a plugin, or `system` for a Post the controller writes. Never edited or deleted ([19-agent-coordination.md](./19-agent-coordination.md) section 2.2).

### Wiki Page

Purpose: a page that agents write for the agents after them, in its repository's Wiki. The Wiki is the set of a repo Resource's pages, not a record of its own. A write creates a page or updates one; an update names the revision it read. Every write is a new revision that keeps the whole page with its `actor` and `at`. Revisions and pages are never deleted. *(Amended 2026-11-20, [#1223](https://github.com/theagenticage/hercule/issues/1223).)* "Every write" means every write of a page's content, a create or an update. A page that no longer helps is archived, which writes no revision: it carries who archived it, when and why, leaves the listing and takes no update. Restoring it clears that. A page is read by its id in either state. Read as `WikiPageSummary` in a listing and as `WikiPage` with its body ([19-agent-coordination.md](./19-agent-coordination.md) section 2.3).

### Artifact

*(Added 2026-12-11, [#1511](https://github.com/theagenticage/hercule/issues/1511).)* Purpose: an HTML page a session shows the user inside its reply and in the thread's Artifacts pane. It belongs to the session that put it (`sessionId`), has a `kind` (only `html`), and holds Artifact Revisions numbered from 1. Each revision is a full snapshot: title, HTML, data (any JSON value, or none), `takesInput`, an optional note, `at` and `actor`. A put without an id creates an artifact in the caller's session; a put with one adds the next revision, copying a title or data left out from the previous revision, and keeping input on once a revision had it. Revisions and artifacts are never deleted. A reply references one revision as `![title](artifact:<id>@<revision>)`. A message an artifact's page sent carries an `artifact` context reference naming the revision and its title. The workspace listing is the artifacts of every session whose `workspaceId` is that workspace, so it outlives the workspace. Read as `ArtifactSummary` in a listing and as `ArtifactWithRevision` with one revision in full. *(Amended 2026-12-11, [#1520](https://github.com/theagenticage/hercule/issues/1520).)* A revision's HTML and data are stored as files in the Data Root, named by their hash ([04-state-store.md](./04-state-store.md) Artifact files); the API reads and returns them as before.

### Edit

Purpose: the controller's internal row of which files a session edited, one per session, repository and path, with the time of the first edit. No operation reads it; an Edit Overlap shows through its Discussion's shared files ([19-agent-coordination.md](./19-agent-coordination.md) section 2.4).

## Infrastructure

### Runner

Purpose: a daemon on one machine that hosts sessions and workspaces for the controller.

Fields (pinned by [#7](https://github.com/theagenticage/hercule/issues/7), [#8](https://github.com/theagenticage/hercule/issues/8)):

| Field | Notes |
|---|---|
| `id` | Hercule id; a re-enlisted machine is a new runner with a new id |
| `name` | auto-assigned (nice-to-have: mythological names), user-editable |
| credential hash | the durable per-runner credential minted at join is an opaque random token stored hashed like every other token ([13-security.md](./13-security.md)); revoked on retire. It is not a row in the secrets table; the `runner` owner kind there is reserved for runner-scoped secrets |
| `state` | fixed axis, below |
| `lastSeenAt` | shown honestly while `unreachable` |
| probed facts | OS/arch, RAM, disk size *(added 2026-11-02, [#972](https://github.com/theagenticage/hercule/issues/972))*, docker presence, ~~provider binaries and their auth state (credential-file-free probing)~~ harness binaries and their versions *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)* (sign-in state belongs to a Provider Account and is in its Capability Snapshots, below), toolchains; self-reported at `hello`, never probed from the controller |
| `labels[]` | free-form user labels; together with probed facts these are the Runner Capabilities placement filters on |
| metrics | *(Added 2026-11-02, [#972](https://github.com/theagenticage/hercule/issues/972).)* the Runner Metrics the runner last reported: free disk, available memory, and CPU use over the last minute (average and peak); nullable until the first report. The controller also keeps a history of them, one row per minute, for `retention.runnerMetrics` days ([04-state-store.md](./04-state-store.md)). Replaces `watermark`, the old name of the same report |
| `diskUsage` | *(Added 2026-11-02, [#972](https://github.com/theagenticage/hercule/issues/972).)* what the runner last measured outside its workspaces: `{ repositoryCacheBytes, harnessHomeBytes, measuredAt } \| null` ([03-controller-and-runners.md](./03-controller-and-runners.md) section 6.9); null until the first `DiskUsageReport`, and on a runner built before it |
| `problems` | *(Added 2026-12-01, [#1116](https://github.com/theagenticage/hercule/issues/1116).)* the Runner Problems of this machine: what is wrong that Hercule cannot fix and the user can. A list, empty when nothing is wrong. Each is `{ kind: "exited", since, error }` (the controller's own local runner stopped) or `{ kind: "folderNotRemoved", since, path, reason, fix }` (the runner could not remove a folder; `fix` is a command or null). The exit comes first, then the folders oldest first; at most 21. Each clears by itself once its cause is gone ([03-controller-and-runners.md](./03-controller-and-runners.md) section 9). A record from a controller built before the field has none, and reads as an empty list |
| `maxConcurrentSessions` | default derived from probed RAM (about one session per 2 GiB, floor 1); user-overridable |
| protocol facts | negotiated protocol version and capability list from `hello`; last acked sequence number of the runner's outbox |

The controller's auto-joined local runner is an ordinary runner with no distinguishing field; "local" as a placement choice is a client-side alias ([14-web-app.md](./14-web-app.md)). *(Amended 2026-10-02, [#313](https://github.com/theagenticage/hercule/issues/313).)* A client learns which runner that is from `controller.read`'s `localRunnerId`, which the controller reads from its child on every call ([03 §3.4](./03-controller-and-runners.md)), and finds the runner itself in `runner.query`.

Runner-owned, not stored on the controller: the random storage directory created at enrollment, per-workspace paths, inactivity and absolute session timeouts, ~~the disk-space watermark,~~ the event outbox. *(Amended 2026-11-02, [#972](https://github.com/theagenticage/hercule/issues/972): the disk-space watermark has been the controller's since [#67](https://github.com/theagenticage/hercule/issues/67), `diskWatermarkBytes` on the runner row; the runner only reports its free disk.)*

A fleet-level setting names the **default runner**; promotion does not change it.

Status axis (pinned): `online` / `offline` (announced shutdown: sessions cleanly interrupted and resumable, outbox flushed, work waits) / `unreachable` (silence: state unknown, last seen shown) / `draining` (no new placements, sessions finish) / `retired` (terminal: credential revoked, workspaces marked lost, session records preserved but unresumable). Force-retiring an `unreachable` runner requires explicit confirmation.

Relationships: owns Workspaces and hosts Sessions (both pinned to it); Capability Snapshots are keyed by ~~(provider instance, runner)~~ (Provider Account, harness, runner) *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)*.

Identity: Hercule id plus its credential. Retired runners keep their records; re-enlisting the same machine creates a new Runner with new identity, credential and labels and adopts no workspaces.

### Controller identity

Purpose: the logical identity runners authenticate, independent of address ([ADR 0005](../adr/0005-promotion-is-migration-behind-a-stable-controller-identity.md)).

Fields: controller `id` and signing key material created at install and carried in the promotion bundle; the current reachable address; `sealed` flag with the signed forwarding pointer to the successor address once promoted away. Runners store this identity, not an address, and accept it wherever it appears; announcements and the forwarding pointer are signed with it.

Transient tokens minted by the controller: single-use runner join tokens and single-use promotion tokens. Both are short-lived records, not credentials of any entity.

### ~~Provider instance~~

*(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)* Provider instance is replaced by Harness, Provider and Provider Account, below, and by Model Profile ([ADR 0048](../adr/0048-harnesses-and-provider-accounts-are-separate.md)). A Provider instance coupled one harness to one vendor login; now who pays (the account) and what runs it (the harness) are separate.

~~Purpose: one configured provider (definition plus decoded config); the routing key for sessions ([ADR 0007](../adr/0007-provider-adapter-is-a-thin-interface-behind-a-normalized-event-stream.md)).~~

~~Fields: `instanceId` (the routing key; never the provider id), `providerId` (the ProviderDefinition id: `claude-code` | `codex` | `pi`), `config` (validated against the definition's `configSchema`; which of its entries live on the controller as logical settings and which the runner resolves to paths is the Conflict recorded in [06-providers.md](./06-providers.md)), `displayName`. A definition with `supportsMultipleInstances: false` has at most one instance. One instance is one login and one isolated provider home per runner.~~

~~**Capability Snapshot** (per instance x runner): `instanceId`, `runnerId`, `probedAt`, `declared` (copied `DeclaredCapabilities`, including `accessModes: Record<AccessMode, "native" | "unsupported">` and `structuredOutput`), `harnessVersion | null`, `auth {status, identity?, planLabel?, backend?}`, `models: ModelDescriptor[]`. Field lists are owned by [06-providers.md](./06-providers.md). Snapshots live in the controller DB; probing is runner-side and side-effect-free. The earlier `asks-instead` value is withdrawn; fallback between access modes is controller policy, hardcoded and strictly downward ([06-providers.md](./06-providers.md), [13-security.md](./13-security.md), [ADR 0007](../adr/0007-provider-adapter-is-a-thin-interface-behind-a-normalized-event-stream.md)).~~

~~Status axis: none on the instance; auth status is a snapshot fact per runner.~~

~~Relationships: registered by a provider Plugin; referenced by Agents and Sessions; snapshots reference Runners.~~

### Harness

*(Added 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)* Purpose: the agent program a session runs in: ~~Claude Code, Codex or pi~~ *(Amended 2026-11-25, [#1278](https://github.com/theagenticage/hercule/issues/1278).)* Claude Code, Codex, pi or Antigravity, installed on runners ([ADR 0028](../adr/0028-provider-harnesses-are-runner-installed-executables.md)).

Registered by a harness plugin as a `HarnessDefinition`; nothing about it is stored as a row. Fields owned by [06-providers.md](./06-providers.md): a qualified id (`claude-code/claude-code`, [ADR 0034](../adr/0034-a-catalog-contribution-is-identified-by-its-qualified-id.md)), display name, binary name, declared capabilities, and which providers and Account Kinds it runs, and how. Whether it is installed on a runner, and which version, are that runner's probed facts. Installing one is a Machines action ([03-controller-and-runners.md](./03-controller-and-runners.md)).

Status axis: none.

### Provider

*(Added 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)* Purpose: the company that serves models and bills for them: Anthropic, OpenAI, OpenRouter, Z.ai, OpenCode, MiniMax, Google *(added 2026-11-25, [#1278](https://github.com/theagenticage/hercule/issues/1278))*.

Registered by a provider plugin as a `ProviderDefinition`; nothing about it is stored as a row. Fields owned by [06-providers.md](./06-providers.md): a qualified id (`anthropic/anthropic`), display name, its Account Kinds (each with the setup steps that sign it in and the harnesses the provider allows it in), how it reads a Model Catalog and Account Usage, its Default Selection, and the small model it suggests for Text Generation.

Status axis: none.

### Provider Account

*(Added 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)* Purpose: one account at one Provider: who pays. With a harness, the routing key for sessions ([ADR 0048](../adr/0048-harnesses-and-provider-accounts-are-separate.md)).

Fields (owned by [06-providers.md](./06-providers.md)): `id`, `providerId`, `kind` (one of the provider's Account Kinds), `label` (optional, unique per provider; shown as "Anthropic · Work"), `identity` and `planLabel` (who is signed in, and on which plan), `defaultHarnessId`, `createdAt`, `updatedAt`. A key or token account holds its credential as a Secret owned by the account ([13-security.md](./13-security.md)); a per-machine account holds a login in a Harness Home on each runner it is signed in on. One account is one vendor identity, and never one account per runner. An account migrated from a Provider instance also carries `legacyHomeFolder` and `legacyHomeHarnessId` (the old instance folder and the harness it belongs to), which only the controller reads and no client sees ([04-state-store.md](./04-state-store.md)).

**Capability Snapshot** (per account x harness x runner): what one runner found out about one Provider Account in one harness: signed in or not, as whom, on which plan, and the models it lists. Field lists are owned by [06-providers.md](./06-providers.md). Snapshots live in the controller DB; probing is runner-side and side-effect-free *(added 2026-11-25, [#1278](https://github.com/theagenticage/hercule/issues/1278): with the exceptions for Antigravity in [06-providers.md](./06-providers.md) section 3.2)*. Whether a harness is installed, and its version, are runner facts, not snapshot facts. The earlier `asks-instead` value stays withdrawn; fallback between access modes is controller policy, hardcoded and strictly downward ([13-security.md](./13-security.md), [ADR 0007](../adr/0007-provider-adapter-is-a-thin-interface-behind-a-normalized-event-stream.md)).

**Model Catalog** (one per account): the models the account may use, each with the date it was first seen, plus the time of the last successful read and the last error. A failed read keeps the last good list. Owned by [06-providers.md](./06-providers.md).

**Account Usage** (one per account): the latest usage windows or credit the provider reported, each with the time it was read and, for a window, when it resets. One place holds it, and every surface that shows usage reads it there ([06-providers.md](./06-providers.md)).

Status axis: `ready`, `not-signed-in`, `failed` or `no-runner`. Only `failed` is stored, as the account's `failure` (a message and the time it happened), cleared when a new credential or a successful read replaces it; the other three are worked out from its credential and its snapshots ([06-providers.md](./06-providers.md)).

Relationships: belongs to a Provider; referenced by Agents, Assistants, Sessions, the thread defaults, the Text Generation setting and Model Profiles; snapshots reference Runners.

### Model Profile

*(Added 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)* Purpose: a named model menu, picked from Provider Accounts; the menu the composer shows ([ADR 0048](../adr/0048-harnesses-and-provider-accounts-are-separate.md)).

Fields (owned by [06-providers.md](./06-providers.md)): `id`, `name`, `revision`, `accounts` (in order; each a Provider Account, an optional harness that overrides the account's default, and its entries in order), `defaultEntry`, `dismissedNewModels`. An entry is one model of one account, optionally in a harness of its own. An account may sit in any number of profiles. A write names the revision it read, and a stale one is refused ([06-providers.md](./06-providers.md)).

Status axis: none.

Relationships: references Provider Accounts; a Project may name one. Agents, Assistants, workflow steps and settings never name a Model Profile.

### Connection

Purpose: a core-owned link to one external account ([ADR 0010](../adr/0010-external-accounts-are-core-owned-connections.md)).

Fields (pinned; record owned by [08-events-and-connections.md](./08-events-and-connections.md) section 8.1): `id`, `type` (the connection type's qualified id, e.g. `gmail/gmail`, `github/github`, `discord/discord`, `slack/slack`), `label` (user-facing name, e.g. "work"; defaults to the account name *(amended 2026-10-02, [#323](https://github.com/theagenticage/hercule/issues/323))*), `displayName` (the account name `validate` returns, e.g. the GitHub login; not user-editable *(added 2026-10-02, [#323](https://github.com/theagenticage/hercule/issues/323))*), `credentials` (secret references, owner `connection`), `status`, `config` (per-connection plugin config against the ~~plugin's schema, e.g. the GitHub watched-repo list seeded from repo Resources~~ Connection type's schema, e.g. the extra repositories a GitHub Connection watches *(Amended 2026-10-04, [#89](https://github.com/theagenticage/hercule/issues/89).)*), `feedIntervals` (the user's interval per feed *(added 2026-10-04, [#89](https://github.com/theagenticage/hercule/issues/89))*), `labels[]` ~~including the **default topic** chosen at setup~~ holding the connection's topics, which may be empty *(amended 2026-10-02, [#323](https://github.com/theagenticage/hercule/issues/323))*, and for channel-type connections the user's notification-delivery toggle (the ADR 0012 sink toggle). Producer-side muting of a plugin's notifications is a plugin setting, not a connection field. A connected account can play two roles: event source (ingest) and Resource (a mailbox).

Status axis (mirrored from 08, the minimum set the sources imply): `connected` | `needs-reauth` | `error` | `disabled`. Ingest runs only in `connected`.

Relationships: defined by exactly one Plugin type; one ingest loop per connection; every Event is stamped with its `connectionId`; Triggers select connections explicitly (named or a deliberate "any", never a silent all); outbound actions name the connection they act as; Resources and Channel Bindings reference it; Workspaces designate it for git identity.

Identity: Hercule id. Two plugins wanting the same external service define two types and authenticate twice (accepted cost).

## Automation

### Event

Purpose: one fact in the single persisted event pipeline ([ADR 0009](../adr/0009-all-events-flow-through-one-persisted-pipeline.md)).

Envelope: owned by [08-events-and-connections.md](./08-events-and-connections.md) (section 2), which pins the names: `id` (integer log position), `source`, `connectionId`, `system` (writable after ingest as enrichment), `kind`, `occurredAt`, `receivedAt`, `dedupKey`, `refs: ExternalRef[]`, `url`, `payload`, `raw`, `actor`. `system` and `url` come from the Intake handoff on [#21](https://github.com/theagenticage/hercule/issues/21).

Core-emitted kinds: `cron.tick {workflowId, triggerId, scheduledFor}` *(amended 2026-09-28, [#82](https://github.com/theagenticage/hercule/issues/82): and `previousFiredAt`, as in [08-events-and-connections.md](./08-events-and-connections.md) section 5.3)*, manual synthetic events, and the platform events `run.completed`, `run.failed`, `run.cancelled`, `task.created`, `task.updated` (`run.cancelled` *added 2026-09-23, [#78](https://github.com/theagenticage/hercule/issues/78)*: the core declares it beside the others, [08-events-and-connections.md](./08-events-and-connections.md) section 2). Security and audit entries (login success/failure, token minted/revoked, permission request raised/decided, secret created/rotated) and actor-stamped mutations are entries in the same log with their own kinds; they are never triggers ([13-security.md](./13-security.md)).

Effect rows the matcher derives from an event (pending run, signal delivery, queued session input) carry ~~`UNIQUE(triggerId, eventId)`~~ `UNIQUE(workflowId, triggerId, eventId)` / `UNIQUE(subscriptionId, eventId)` constraints (*amended 2026-09-23, [#78](https://github.com/theagenticage/hercule/issues/78)*: a trigger id is unique only inside its workflow). A signal delivery is the signal node's `pending` step record, unique per run, signal node and event *(amended 2026-10-04, [#83](https://github.com/theagenticage/hercule/issues/83))*; there is no delivered-events table ([04-state-store.md](./04-state-store.md)).

Retention: the event log and per-session streams are TTL-pruned (default 90 days); security events and actor-stamped mutations are kept at least 90 days; domain rows are never pruned; run records copy their triggering event so pruning never breaks audit. The final statement is in [04-state-store.md](./04-state-store.md).

Identity: the log position, which is the `id` column itself - the one integer id in the system ([04-state-store.md](./04-state-store.md)); `dedupKey` is the plugin's idempotency key per Connection, not the row identity.

Status axis: none (events are immutable except the enrichment-writable `system`).

### Subscription

Purpose: a live, correlated claim on future events held by a run or a session.

Fields: `id`, holder (`runId` or `sessionId`, exactly one), origin (the signal trigger in the run's plan that instantiated it, or session-registered through the API), for session-held ones the registered **target** (`run` / `session` / `ref` / `request`, [11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md) section 2), the correlation (event-side expression and run-state expression, evaluated lazily at match time against current run state; unresolved references are no-match), explicit connection selection, `createdAt`, `endedAt?`.

Status axis (spec-consolidated): `live` -> `ended`. ~~A subscription ends only when its holder reaches a terminal state or exits; there are no timeouts in v1.~~ *(Amended 2026-09-12, [#162](https://github.com/theagenticage/hercule/issues/162).)* A subscription ends only when its holder reaches a terminal state: a run completing, or a session exiting unresumably (an exited session that is resumable keeps its subscriptions; their deliveries are what resume it, [12-assistants.md](./12-assistants.md) section 5.1); there are no timeouts in v1. On assistant rotation the dying session's subscriptions move to the successor session (holder changes, subscription survives).

*(Amended 2026-10-04, [#83](https://github.com/theagenticage/hercule/issues/83).)* **As built.** The holder is `{ kind: "session", id }` or `{ kind: "run", id }`. A run-held subscription's target is `{ kind: "signal", triggerId }`, which is how it records its origin: the signal trigger in the run's plan. `subscription.create` never accepts that target, and `subscription.cancel` refuses a run-held subscription: it ends when its run ends ([08-events-and-connections.md](./08-events-and-connections.md) section 7.1).

Delivery is non-exclusive: one event may start new runs and signal any number of subscribers. Delivery to a run is a signal; delivery to a session is Queued Input (rendered text plus structured payload), never steering by default. Registration, listing and cancellation: [11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md).

### Trigger

Purpose: a workflow's rule for when events enter it. Triggers are queryable rows in their own table, owned by their workflow; a workflow may carry several of each kind.

Fields: owned by [07-workflows.md](./07-workflows.md) (section 2): `StartTrigger` (`on`: either an Event Selector - the event kind, an explicit `connectionId` or `"any"`, and a `filter` - or, for a cron trigger, a Schedule - `schedule` and optional `timezone`; `inputs` mapping, `spawnBound { maxRuns, windowSeconds }` defaulting to about 30 per hour, `state`) and `SignalTrigger` (`on`, an Event Selector only, as the condition shape, `correlation { event, run }`, optional `outputs` mapping). The raw event is visible to a trigger's filter and mappings, never to the plan; a signal trigger's default output is the envelope minus `raw`. A signal trigger is a source node of the graph (outgoing edges only), frozen into the plan at run start and instantiated as a Subscription; each match fires its outgoing edges and writes a step record.

Status axis (start triggers, mirrored from 07): `active` | `paused`. `paused` is set by the user or by a tripped spawn bound (breaker): matched-but-unspawned events are held visibly until the user resumes, optionally discarding the backlog. Enable/disable lives on the Workflow. Signal triggers have no status of their own; their runtime state is the Subscription.

*(Amended 2026-09-29, [#276](https://github.com/theagenticage/hercule/issues/276).)* `on` replaced `source`, and a cron trigger's `schedule` and `timezone` moved from the trigger into its `on`. No trigger names `cron.tick`: the Scheduler still emits it for cron triggers, and it reaches only the trigger its payload names ([07-workflows.md](./07-workflows.md) section 2).

Held events are rows of the one trigger-effects table (`state: held`, ~~`UNIQUE(triggerId, eventId)`~~ `UNIQUE(workflowId, triggerId, eventId)`), the same rows that become pending runs; resumed held rows are not exempt from the bound and do not re-trip it ([10-triage-intake-and-notifications.md](./10-triage-intake-and-notifications.md) section 5).

*(Amended 2026-09-23, [#78](https://github.com/theagenticage/hercule/issues/78).)* Identity: `(workflowId, triggerId)`, where `triggerId` is the id the source gives the trigger. No other id is minted, and a trigger id is unique only inside its workflow, so every key that names a trigger names its workflow too ([07-workflows.md](./07-workflows.md) section 2).

*(Amended 2026-09-28, [#82](https://github.com/theagenticage/hercule/issues/82).)* **As built.** A start trigger row also holds its `health` (`ok`, or `error` with a message and a time), and a cron trigger's row its next fire time, its last fire time and the latest stretch of scheduled times it missed ([07-workflows.md](./07-workflows.md) sections 2.1 and 2.2). ~~Only the user sets `paused`, through `trigger.pause` and `trigger.resume`. The breaker and held events arrive with spawn bounds ([#87](https://github.com/theagenticage/hercule/issues/87)), so a paused trigger holds nothing: the events it would have matched start no run.~~ *(Amended 2026-10-12, [#87](https://github.com/theagenticage/hercule/issues/87).)* A paused start trigger also records who paused it, `pausedBy`: `manual` (`trigger.pause`, by the user or an agent session) or `breaker` (a tripped spawn bound). The two differ in what happens to matches. A trigger paused manually drops them: the events it would have matched start no run, then or after it resumes. A trigger the breaker paused keeps matching and writes each match `held`. A manual pause keeps the events already matched, held, and holds no more ([10-triage-intake-and-notifications.md](./10-triage-intake-and-notifications.md) section 5).

### Workflow

Purpose: a stored, editable source of execution plans ([ADR 0008](../adr/0008-workflow-graphs-route-on-declared-outputs.md)).

Fields (pinned): `id`, `name`, `inputs` (typed declarations, including first-class Connection inputs), `triggers[]`, `steps[]`, `edges[]` (`from`, `to`, optional CEL condition, optional `maxTraversals >= 1`), `workspace` (the run's one workspace policy), ~~`runner` (placement inputs)~~, `enabled` (*amended 2026-09-23, [#78](https://github.com/theagenticage/hercule/issues/78)*: `runner` is not in the shape until the run engine places runs, and the shape as shipped is in [07-workflows.md](./07-workflows.md) section 1). Declarative data only; no user code; no versioning (runs freeze plans instead). Validation: every cycle contains at least one capped edge; no `all`-join inside a cycle; no edge into a signal trigger; every referenced action contribution exists in the persisted contribution catalog (a disabled plugin fails validation loudly); agent-step output schemas lint against the common strict subset ([07-workflows.md](./07-workflows.md)).

Status axis: `enabled` / `disabled`, plus a derived **invalid** mark when a stored workflow stops validating after the fact (plugin disabled, agent deleted): its start triggers do not match while invalid, one Notification is raised, and the mark clears on the next successful validation *(amended 2026-09-28, [#82](https://github.com/theagenticage/hercule/issues/82): the mark is not built yet, [07-workflows.md](./07-workflows.md) section 1)* *(amended 2026-10-12, [#87](https://github.com/theagenticage/hercule/issues/87): built, as `invalidSince` on the workflow; the Notification is `core.workflow-invalid`, [07-workflows.md](./07-workflows.md) section 1)*. Pausing a workflow (quiet hours, maintenance) is disabling it; a disabled workflow may still be run manually. Concurrent runs per workflow are unlimited in v1.

Relationships: owns Triggers and Steps; Runs reference it optionally.

### Step

Purpose: one node of a workflow graph.

Fields: owned by [07-workflows.md](./07-workflows.md) (section 4). Both kinds carry `id`, an optional skip `condition` (a skipped step passes through: its outgoing edges are evaluated, it has no output), `join` (`any`, the default: every firing incoming edge runs a new iteration; `all`: run once when every incoming edge has fired or is dead) and `terminal` (completing it completes the run), and `entry` (the run starts at it; *added 2026-09-23, [#78](https://github.com/theagenticage/hercule/issues/78)*, [07-workflows.md](./07-workflows.md) section 4.3). An action step names the workflow-action contribution (`action`) and its `params`; built-in actions in v1 are ~~`workflow.run`~~ `run.start`, ~~`notify`~~ `notification.create`, `task.create`, `task.update`, `task.query`, `wait` *(amended 2026-09-24, [#79](https://github.com/theagenticage/hercule/issues/79): `run.start` replaced `workflow.run`, and `wait` pauses a run for a number of seconds; [07-workflows.md](./07-workflows.md) section 8)*. An agent step names the `agent`, carries the `prompt` (a `{{ }}` template), a required `accessMode` (fallback-resolved before session start), an optional `model` override, `freshSession` (opt-out of resuming the same session across iterations) and an optional `outputSchema` (the full agent-to-graph contract; without it output is final message text plus exit status). Workspace and placement are per run, on the Workflow, not per step.

Status axis: none on the definition; runtime status lives on the Step record.

### Notification

Purpose: one persisted message from Hercule to its user ([ADR 0012](../adr/0012-notifications-are-core-routed-sinks-are-dumb.md)).

Fields: owned by [10-triage-intake-and-notifications.md](./10-triage-intake-and-notifications.md) (section 7.1): `id`, `kind`, `title`, markdown `body`, `producer` (core / run step / plugin / session), `subject` entity refs, `eventId`, `actions` (empty for informational, non-empty makes it a decision), `status`, `resolution`, `createdAt`. No read state. Kinds evidenced by the tickets: run failed, trigger paused (breaker), trigger filter error, runner unreachable, permission request, ~~the `triage.*` kinds (proposal, offer, FYI, unsure),~~ update available, plugin error, plugin-raised (e.g. an expiring OAuth token). *(Amended 2026-10-10, [#395](https://github.com/theagenticage/hercule/issues/395), [#388](https://github.com/theagenticage/hercule/issues/388).)* The `triage.*` kinds are retired: what triage prepares is a Signal (below). `core.signal-build-failed` joins the list ([10 section 7.1](./10-triage-intake-and-notifications.md#71-the-record)). A Notification is Hercule's message about itself, shown in Check-in and never on Intake.

**Bound action**: ~~`{ id, label, description?, operation: { op, input }, primary? }`~~ `{ id, label, description?, operation: { op, input } | null, primary? }`, declared at creation as a ~~public-API contract operation~~ bindable operation plus validated input, frozen, and executed by the user's click through `notification.act` as actor `user`. *(Amended 2026-09-28, [#85](https://github.com/theagenticage/hercule/issues/85).)* ~~A bindable operation is one on the curated list in 10 section 7.4.~~ *(Amended 2026-10-10, [#395](https://github.com/theagenticage/hercule/issues/395), [#391](https://github.com/theagenticage/hercule/issues/391).)* A bindable operation is one whose `usableIn` lists `notification.answer` ([11 section 2](./11-public-api-and-agent-surface.md#notification)); a Signal's answers need `signal.answer`. A `null` operation runs nothing when the answer is taken, as 10 section 7.4 already allowed. Only the user takes an answer; a session or a run gets `forbidden`. Proposing is not doing ([ADR 0022](../adr/0022-proposing-is-not-doing.md)): the producer's permission profile is never checked; the informed click is the authorisation. Shape and rules: [10-triage-intake-and-notifications.md](./10-triage-intake-and-notifications.md) section 7.4.

Status axis: `open` | `resolved` ([ADR 0027](../adr/0027-a-decision-resolves-when-its-question-is-answered-wherever.md)). A decision is born `open` and resolves exactly once, as `decided` (an answer taken, on the notification or wherever else the question is answered), `handled` (an assistant holding a subscription covered it) or `withdrawn` (the question stopped existing; producers may withdraw only their own); an informational notification is born `resolved` and never changes. The record is immutable apart from resolution. "Needs you" in check-in ~~and "Needs a call" in Intake are~~ is the `open` decisions ~~of the same records~~; the notification center shows everything. No second store. *(Amended 2026-10-10, [#395](https://github.com/theagenticage/hercule/issues/395), [#392](https://github.com/theagenticage/hercule/issues/392): "Needs a call" is retired, and Intake shows Signals, not Notifications.)*

Delivery: the notification center always records; per-sink deliveries are outbox rows to enabled channel Connections (deliver-to-all-enabled in v1). Delivery attempts are not notification fields.

### Signal

*(Added 2026-10-10, [#395](https://github.com/theagenticage/hercule/issues/395); decided by [#388](https://github.com/theagenticage/hercule/issues/388) and [#392](https://github.com/theagenticage/hercule/issues/392); [ADR 0040](../adr/0040-intake-holds-signals-notifications-are-hercules-own-messages.md).)*

Purpose: one thing a person, a system or one of Hercule's agents asks of the user, ~~shown on Intake~~ shown on the Inbox with the External Entity it is about *(amended 2026-11-21, [#1243](https://github.com/theagenticage/hercule/issues/1243): the Intake screen is deleted; a Signal with no entity is reachable with `hercule signal list` only, until follow-up [#1246](https://github.com/theagenticage/hercule/issues/1246) gives it a place on the Inbox)*. A Signal is never a Notification.

Fields: owned by [10 section 9.1](./10-triage-intake-and-notifications.md#91-the-record). A plugin kind is qualified (`github/review-requested`); the core kinds are `proposal`, `offer`, `unsure` and `fyi`. A `proposal` carries the Task that Accept would create; no Task exists until then.

Relationships: raised from one event, or through `signal.raise` by a run, an assistant or the user, naming the events behind it; resolved, optionally, by a later event on its source. The events it names stay alive under the retention rule ([04-state-store.md](./04-state-store.md#event-log-as-audit-log-and-retention)). Its answers are Bound Actions (above), allowed where an operation's `usableIn` lists `signal.answer`.

Status axis: `open` | `resolved`, resolving once as `decided` or `withdrawn` ([ADR 0027](../adr/0027-a-decision-resolves-when-its-question-is-answered-wherever.md)). There is no `handled`. Apart from its resolution, only its priority may change, when the user lowers `urgent` to `high`. *(Amended 2026-11-21, [#1243](https://github.com/theagenticage/hercule/issues/1243): nothing lowers a priority any more, since `signal.lowerPriority` is removed; a priority lowered before then stays lowered.)* No operation deletes a Signal in v1.

~~**Snooze**: a per-user hide-until on one open Signal, never an answer: the Signal stays `open` and its source is not told. One row per snoozed Signal, deleted on unsnooze and when the Signal resolves ([10 section 9.7](./10-triage-intake-and-notifications.md#97-snooze-and-not-urgent)). Notifications have no snooze.~~ *(Amended 2026-11-21, [#1243](https://github.com/theagenticage/hercule/issues/1243): Snooze is retired. A migration drops its table, so a Signal that was snoozed is live again. Neither a Signal nor a Notification can be snoozed.)*

### Screening

*(Added 2026-10-10, [#395](https://github.com/theagenticage/hercule/issues/395); decided by [#399](https://github.com/theagenticage/hercule/issues/399).)*

Purpose: the question whether one event becomes a Signal of one kind, asked when the kind's rule answers `undecided`, and answered by the shipped Screener workflow.

Fields: owned by [10 section 9.8](./10-triage-intake-and-notifications.md#98-screening-and-the-screener). Keyed by event and signal kind.

Status axis: `pending` -> `yes` | `no` | `failed`. Pruned with its event, and never keeps that event alive.

### Ignore Rule

*(Added 2026-10-10, [#395](https://github.com/theagenticage/hercule/issues/395); decided by [#398](https://github.com/theagenticage/hercule/issues/398).)*

Purpose: the user's rule that keeps Signals of one plugin kind, with given field values, from being raised. It never applies to a core kind.

Fields: owned by [10 section 9.9](./10-triage-intake-and-notifications.md#99-ignore-rules). Each event it stops leaves one **catch** row naming the rule~~, so Intake's Everything still says why~~ *(amended 2026-11-21, [#1243](https://github.com/theagenticage/hercule/issues/1243): Everything is retired; `ignoreRule.query` still counts the catches)*.

Status axis: none. A rule is never edited or paused: only the user creates or deletes one, and deleting it works forward only. A catch is pruned with its event, and never keeps that event alive.

## Extension

### Plugin state

Purpose: what the controller persists about each installed plugin ([ADR 0006](../adr/0006-plugins-request-capabilities-and-register-contributions-in-code.md)).

Per plugin (pinned): `id` (from the manifest), `enabled` flag, `config` (validated against the manifest's config schema; change or toggle = deactivate plus reactivate), the persisted **contribution catalog** written by `register()` at every boot for every installed plugin regardless of `enabled` (contribution ids per extension point: ~~provider,~~ harness, provider *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)*, channel, event source, workflow action, MCP server *(Amended 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)*), a namespaced **KV store** (string key to JSON value) inside the controller DB, and plugin-owned secrets (owner `plugin`).

Status axis: `enabled` / `disabled`. Disabling removes the plugin's contributions from use everywhere; workflows referencing them fail validation loudly.

Identity: plugin id from the manifest; contributions are referenced by id across the system (a step names an action contribution, a binding names a channel contribution, a Connection names a connection type). A contribution id is the **qualified id** `<pluginId>/<word>`, minted by the host at registration ([ADR 0034](../adr/0034-a-catalog-contribution-is-identified-by-its-qualified-id.md)).

### MCP Server

*(Added 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)* Purpose: a remote MCP server that offers tools to sessions, and what the controller reaches it with: a plugin's Connection, or its own sign-in when the user added it by URL ([GLOSSARY.md](../../GLOSSARY.md) MCP Server). It is a record on the controller and knows nothing about Projects or Threads: they name it, it does not name them. Sessions reach its tools through the MCP Gateway, never directly. The gateway, the status of a server, credentials for calls to it and its upstream sessions are in [21-mcp.md](./21-mcp.md); the operations are in [11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md); the plugin side is in [05-plugins.md](./05-plugins.md) section 4.5. [ADR 0059](../adr/0059-sessions-reach-mcp-servers-through-a-gateway-in-the-controller.md) holds the reasons.

Fields:

| Field | Notes |
|---|---|
| `id` | Hercule id |
| `name` | an `McpServerName`, fixed at creation and never renamed. The rule is below |
| `source` | where the server is reached from, one of two kinds: `{ kind: "plugin", contributionId, connectionId }`, a server a plugin offers, reached with the credential of one of its Connections; `contributionId` is the qualified id of the plugin's MCP server contribution ([05-plugins.md](./05-plugins.md) section 4.5). Or `{ kind: "url", url, signIn }`, a server the user added by its address, with `signIn` one of `"none"`, `"token"` or `"oauth"`. Servers added by URL are built by [#1210](https://github.com/theagenticage/hercule/issues/1210). *(Amended 2026-11-21, [#1210](https://github.com/theagenticage/hercule/issues/1210).)* The URL source also has `signInOffered`: `"oauth"`, `"token"` or `null`, what the server's last 401 asked for (`oauth` for a `Bearer` challenge that names OAuth metadata), so a client knows which sign-in to offer ([21-mcp.md](./21-mcp.md#52-a-url-servers-sign-in)). `url` is the address the server is called at, as the URL standard writes it with a trailing host dot and escaped unreserved characters folded; ~~the record shows it with every query value hidden (`?api_key=…`)~~ ([21-mcp.md](./21-mcp.md#23-one-server-per-address-and-account)) *(Amended 2026-11-22, [#1210](https://github.com/theagenticage/hercule/issues/1210).)* Decided by Rogier, 2026-11-22: (c). An address is not a secret: it is shown whole in the record to every reader with `mcp.read`, and in the audit entry to every reader with `event.read`, and nothing of it is removed from answers. A key belongs in the token. |
| `enabled` | the user's switch. Off is `enabled: false`, never a delete |
| `status` | `checking`, `ready`, `needs-sign-in`, `unreachable` or `error`. There is no `disabled` status: `enabled` says it, and a client shows "Off" when `enabled` is false. What each value means and what sets it is in [21-mcp.md](./21-mcp.md) |
| `statusDetail` | `null`, or the reason for the status in words a person can act on |
| `tools` | what the server listed when it was last checked successfully: an array of `{ name, title?, description }`. Read only |
| `checkedAt` | `null`, or the time of the last successful list |
| `createdAt`, `updatedAt` | |

Two things are stored with the record but are not on it:

- **Each tool's full definition** (input schema, output schema, annotations). The gateway answers `tools/list` from them.
- **A URL server's sign-in** (a pasted token, or OAuth tokens). It is a secret owned by the MCP Server and is never part of the record (Secret, below).

**The name.** An `McpServerName` is lowercase letters and digits with a single `_` between them (`^[a-z0-9]+(_[a-z0-9]+)*$`), 1 to 16 characters, and not `hercule`, which is kept for Hercule's own tools (not in v1). It has no `-` or `.`: Codex turns them into `_`, and a double underscore separates the name from the tool's name in the gateway's tool names. The default is the contribution's bare word for a plugin server (`sentry`), and for a URL server the name the user gives, or else the first label of the host that is not `mcp`, `www` or `api` (`notion`). Two servers may share a name, because a user may have a work and a hobby Sentry. One list never holds two servers of one name (Thread, above).

**One server per address and external account:**

- **A plugin server:** one per contribution and external account. The account is the Connection's `accountId` ([08-events-and-connections.md](./08-events-and-connections.md) section 8.1), not its id. A second one is refused with `conflict`, naming the existing server.
- **A URL server:** one per normalized URL: the scheme and host in lower case, the default port dropped and a trailing `/` dropped, the path and the query kept. A second account at the same URL is not possible in v1.
- **An address on a plugin's origin:** adding by URL an address on the `origin` of a plugin's MCP server contribution, such as any URL on `https://mcp.sentry.dev`, is refused with `conflict`. The message points at that Connection's row in Settings > MCP servers. ~~When the user has no Connection of that plugin, or the plugin is switched off, there is no such row: that case is open ([./21-mcp.md](./21-mcp.md#23-one-server-per-address-and-account), [#1210](https://github.com/theagenticage/hercule/issues/1210)).~~ *(Amended 2026-11-21, [#1210](https://github.com/theagenticage/hercule/issues/1210).)* It is refused in every case. With no row, the message points at what makes one: Settings > Connections to connect, reconnect or switch on a Connection, or Settings > Plugins for a plugin that is switched off or failed to start ([./21-mcp.md](./21-mcp.md#23-one-server-per-address-and-account)).
- **Replace:** when the user switches on a plugin's server while a URL server on the contribution's origin exists, the client offers "Replace". Replace is `mcpServer.update` with `source: { kind: "plugin", ... }` on the URL server. The record keeps its id, its name and every list that names it. It moves to the plugin's Connection, and its own sign-in secrets are deleted. When several URL servers sit on the plugin's origin, the Replace dialog lets the user pick one ([#1210](https://github.com/theagenticage/hercule/issues/1210)).

**Open:** a second account at the same URL. Rogier made it a required follow-up: [#1218](https://github.com/theagenticage/hercule/issues/1218).

Status axis: the `status` above; the owner of the behaviour is [21-mcp.md](./21-mcp.md).

Relationships: a plugin server requires a Connection and the plugin's contribution; a URL server has neither. Named by Projects (`mcpServerIds`), by Sessions (`mcpServers`) and by the setting `thread.mcpServerIds`. Deleting one is in Deletion rules, below.

Identity: Hercule id. The name is a label that can repeat; the uniqueness rule above is on the address and the account.

### Secret

Purpose: one encrypted value in the owner-scoped secrets table ([ADR 0015](../adr/0015-secrets-are-encrypted-per-value-under-a-keychain-held-master-key.md)).

Fields: `id`, `owner {kind: connection | plugin | runner | core | provider-account, id}` *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)*, `name`, ciphertext (encrypted per value under the machine's Master Key), `createdAt`, `rotatedAt?`. Entities reference secrets by id; values never leave the secrets service except to the consumer that needs them. Enumerable and extractable by the running controller for promotion export. Runner credentials are hashed tokens, not secrets rows; the `runner` owner kind is reserved for runner-scoped secrets. ~~The owner kind for provider-instance secrets is Open in [06-providers.md](./06-providers.md).~~ *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)* A Provider Account's key or token is a secret of owner kind `provider-account` ([13-security.md](./13-security.md)). *(Amended 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)* A URL MCP Server's sign-in is a secret owned by that server, under the owner kind `mcp-server`, and is refused by the generic `secret.set` and `secret.delete` ([21-mcp.md](./21-mcp.md), [13-security.md](./13-security.md)).

## Deletion rules

Resolved 2026-09-01, [Domain model residue](https://github.com/theagenticage/hercule/issues/46).

- **Initiative soft-delete.** *(Added 2026-11-08, [#1036](https://github.com/theagenticage/hercule/issues/1036), [ADR 0056](../adr/0056-initiatives-and-blockers-are-thin-structure-over-tasks.md).)* `initiative.delete` sets `deletedAt`; `read` answers `not_found` and `query` never lists it. In the same transaction it clears `initiativeId` on each of its Tasks. Closing is not deleting: a closed Initiative stays listed on request and keeps its Tasks.
- **Task and Project soft-delete.** `task.delete` / `project.delete` set `deletedAt`; `read` answers `not_found`, `query` excludes the row (no include-deleted option in v1), provenance and links stay (*amended 2026-11-08, [#1036](https://github.com/theagenticage/hercule/issues/1036): a Task's blocker edges are removed with it*), and `task.deleted { taskId, snapshot }` is emitted. The core withdraws open Notifications whose subject is the deleted task; Runs, Sessions and Tasks keep their `taskId` / `projectId`. A soft-deleted task no longer protects its events from pruning ([04-state-store.md](./04-state-store.md) Retention). These are the two entities whose history the user reads back (Intake, provenance, "why did this exist"), hence soft. Pruning them outright, with their runs and events, after something like a year, is post-v1 fog on the map.
- **Everything else hard-deletes**, refused with `invalid_state` while something live references the row; historical references keep the id and render as "deleted <entity>". Resource: while a Workspace referencing it is not `deleted | lost`. Workflow: while a Run is non-terminal; runs keep `workflowId` (enforced since [#79](https://github.com/theagenticage/hercule/issues/79): `workflow.delete` is refused while a run of the workflow is `pending` or `running`, and a run that has ended keeps the id and its own plan). Agent: while a Session is not `exited`. Connection: while a Resource, Channel Binding or enabled trigger names it. Assistant: the confirmed cascade of memory, bindings and conversations ([12-assistants.md](./12-assistants.md)); its sessions survive. Runner: never deleted, retired.

*(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)* Provider Account joins that list: deleting one is refused with `invalid_state` while an Agent, an Assistant, the Text Generation setting, the thread defaults, or a `queued`, `starting`, `idle` or `busy` session names it; the message lists them. Model Profiles do not block it: the account leaves every profile that holds it. Exited sessions keep the id, and continuing one says the account was deleted. A Model Profile hard-deletes, except the last one, which is refused with `invalid_state`; a Project that named it falls back to the thread defaults ([06-providers.md](./06-providers.md)).

*(Added 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)* **MCP Server** hard-deletes, and nothing refuses it. In the same transaction it is removed from every Project's `mcpServerIds` and every Session's `mcpServers`. The default list `thread.mcpServerIds` is not rewritten: it drops ids that no longer exist when it is read. Running sessions are told that their tool list changed ([21-mcp.md](./21-mcp.md)). *(Amended 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)* **Connection** is also refused while an MCP Server uses it: the reference kind is `mcpServer`, and the message tells the user to remove the server first ([08-events-and-connections.md](./08-events-and-connections.md) section 8.3).

*(Amended 2026-09-19, [#76](https://github.com/theagenticage/hercule/issues/76).)* Permission Profile joins that list: deleting one is refused with `invalid_state` while an Agent names it, because an Agent without a profile has nothing to bound the sessions it spawns.

*(Added 2026-10-10, [#395](https://github.com/theagenticage/hercule/issues/395).)* The Intake records:

- **Signal**: no operation deletes one in v1. A Signal leaves the user's list by resolving.
- ~~**Snooze**: deleted on unsnooze and when its Signal resolves.~~ *(Amended 2026-11-21, [#1243](https://github.com/theagenticage/hercule/issues/1243): Snooze is retired.)*
- **Ignore Rule**: hard-deleted by the user, with nothing to refuse it; its catches stay and keep the rule's text.
- **Screening** and **Ignore Rule catch**: pruned with their event ([04-state-store.md](./04-state-store.md#event-log-as-audit-log-and-retention)).

*(Added 2026-10-14, [#665](https://github.com/theagenticage/hercule/issues/665).)* Discussions, Posts, Wiki Pages and their revisions are never deleted, not even with their Resource: they keep its `resourceId` and `repository` and stay readable ([19-agent-coordination.md](./19-agent-coordination.md) section 3.2). *(Amended 2026-11-20, [#1223](https://github.com/theagenticage/hercule/issues/1223).)* An archived Wiki Page is not deleted either: archiving only takes it out of the listing ([19-agent-coordination.md](./19-agent-coordination.md) section 2.3).

*(Added 2026-12-03, [#1390](https://github.com/theagenticage/hercule/issues/1390).)* **Review Comment** hard-deletes by `reviewComment.delete`, by its author or the user, except a `sent` one, which is refused with `invalid_state`. It is not deleted with its session's archive, nor with an External Entity it points at (Review Comment, above).

*(Added 2026-10-18, [#312](https://github.com/theagenticage/hercule/issues/312).)* The Skill Library:

- **Skill**: hard-deleted with all its Skill Revisions by `skill.delete`, and nothing refuses it. No row references a Skill, and a running session keeps the copies its runner made at start ([06-providers.md](./06-providers.md) section 9.4). A Skill whose `currentRevisionHash` is `null` is also deleted when `skill.reject` rejects its last proposed revision, because nothing is left of it. The files leave the Data Root after the transaction commits ([04-state-store.md](./04-state-store.md)).
- **Skill Revision**: a revision that was ever applied is deleted only with its Skill. Two kinds of never-applied revision are deleted before that:
  - A proposed revision is deleted by `skill.reject`. When it is also the Skill's available revision, the reject clears `availableRevisionHash` too.
  - A never-applied `github` revision that neither of the Skill's hashes names is deleted. That happens when an update check points `availableRevisionHash` at newer content or clears it, and when a `skill.import` changes the Skill's source.

## Status axes at a glance

| Entity | Axis | Terminal | Owner of the enum |
|---|---|---|---|
| Task *(stage added 2026-11-07, [#1029](https://github.com/theagenticage/hercule/issues/1029))* | `stage`: `exploring`, `planned`, `building`, `in-review`, `landed`, `done`, `dropped` (any-to-any). `status`: `open`, `in-progress`, `done`, `cancelled`, read from the stage | none enforced | this document |
| Run | `pending`, `running`, `completed`, `failed`, `cancelled` | `completed`, `failed`, `cancelled` | 07 |
| Step record | `pending`, `running`, `completed`, `failed`, `skipped`, `cancelled` | last four | 07 |
| Session | `queued`, `starting`, `idle`, `busy`, `exited` (+ derived `resumable`) | ~~`exited`~~ `exited` only where `resumable` is false *(amended 2026-09-12, [#162](https://github.com/theagenticage/hercule/issues/162))* | 06 |
| Turn | `completed`, `failed`, `interrupted` | all | 06 |
| Queued Input | ~~`queued`, `delivered`, `cancelled`~~ `queued`, `sent`, `delivered`, `cancelled` *(amended 2026-10-05, [#83](https://github.com/theagenticage/hercule/issues/83))* | `delivered`, `cancelled`, and `sent` except for a late confirmation, which moves it to `delivered` | this document |
| Review Comment *(added 2026-12-03, [#1390](https://github.com/theagenticage/hercule/issues/1390))* | `open`, `included`, `sent`, `dismissed` | none: `sent` returns to `included` (a user's input) or `open` (a session's), or to `dismissed` on a collision, when its input is cancelled | this document |
| Subscription | `live`, `ended` | `ended` | this document |
| Reminder | `pending`, `fired`, `cancelled` | `fired`, `cancelled` | this document |
| Trigger (start) | `active`, `paused` | none | 07 |
| Workflow | `enabled`, `disabled` | none | this document |
| Runner | `online`, `offline`, `unreachable`, `draining`, `retired` | `retired` | 03 |
| Workspace | `provisioning`, `ready`, `failed`, `disposing`, `deleted`, `lost` | `deleted`, `lost` | 03 |
| Connection | `connected`, `needs-reauth`, `error`, `disabled` | none | 08 |
| Notification | `open`, `resolved` (resolution kind `decided` / `handled` / `withdrawn`; informational born `resolved`) | `resolved` | 10 |
| Signal *(added 2026-10-10, [#395](https://github.com/theagenticage/hercule/issues/395))* | `open`, `resolved` (resolution kind `decided` / `withdrawn`; no `handled`) | `resolved` | 10 |
| Screening *(added 2026-10-10, [#395](https://github.com/theagenticage/hercule/issues/395))* | `pending`, `yes`, `no`, `failed` | `yes`, `no`, `failed` | 10 |
| Plugin | `enabled`, `disabled` | none | this document |
| MCP Server *(added 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207))* | `checking`, `ready`, `needs-sign-in`, `unreachable`, `error`; the user's switch is the separate field `enabled` | none | this document (behaviour in 21) |
| Agent, Assistant, Conversation, Conversation message, Platform Identity, Project, Initiative, Resource, Checkout, ~~Provider instance~~ Provider Account, Model Profile *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)*, Event, Memory document, Permission Profile, Ignore Rule *(added 2026-10-10, [#395](https://github.com/theagenticage/hercule/issues/395))*, Discussion, Post, Wiki Page *(added 2026-10-14, [#665](https://github.com/theagenticage/hercule/issues/665))*, Skill, Skill Revision *(added 2026-10-18, [#312](https://github.com/theagenticage/hercule/issues/312))* | no status axis | | |

## Identity rules at a glance

- **Hercule ids are the only ids used across the system.** API, CLI, actor stamps, step records, subscriptions and provenance all reference Hercule ids: UUIDv7, full on the wire, last-eight-characters tail where a human reads or types one. The event `id` is the integer log position ([08-events-and-connections.md](./08-events-and-connections.md)).
- **A repo Resource is unique on its canonical remote** (`host/owner/repo`); the remote is a constraint, the Hercule id is the key.
- **A Wiki Page's slug is unique in its repository's Wiki** and never changes; the Hercule id is the key ([19-agent-coordination.md](./19-agent-coordination.md) section 2.3). *(Added 2026-10-14, [#665](https://github.com/theagenticage/hercule/issues/665).)*
- **A Skill is named by its `name`** on the wire, unique in the Skill Library; its Hercule id stays inside the controller. **A Skill Revision is identified by the hash of its content** (Skill, above). *(Added 2026-10-18, [#312](https://github.com/theagenticage/hercule/issues/312).)*
- **Sessions copy, never reference** (rule 9): a session's profile and spec are its own; `agentId` is lineage, and `null` means a Thread.
- **Harness-native ids** (Claude Code session, Codex thread, pi session; native turn ids where they exist) appear only inside the Session Binding and as `harnessRefs` on normalized session events. *(Amended 2026-11-25, [#1278](https://github.com/theagenticage/hercule/issues/1278).)* Antigravity's is its ACP session id.
- **External Refs** are `<type>:<kind>:<identity>`, canonicalized by the plugin that owns the type, with the Connection excluded from the identity and no uniqueness across tasks.
- **A blocker edge is unique on its pair.** *(Added 2026-11-08, [#1036](https://github.com/theagenticage/hercule/issues/1036), [ADR 0056](../adr/0056-initiatives-and-blockers-are-thin-structure-over-tasks.md).)* `(task_id, blocked_by_task_id)` is the key of `task_blockers`, and a Task is never its own blocker.
- **An External Entity is unique on its ref.** *(Added 2026-11-07, [#1032](https://github.com/theagenticage/hercule/issues/1032).)* One row per canonical ref, so two Connections that see one thing share one record. This is about entities only: the same ref is still carried by many Tasks. Observations, claims and Task links key on the ref, not on the entity's id.
- ~~**`instanceId`, not provider id,** routes sessions; a Capability Snapshot is keyed by (instance, runner).~~ *(Amended 2026-10-30, [#406](https://github.com/theagenticage/hercule/issues/406).)* **`providerAccountId` with `harnessId`** routes sessions; a Capability Snapshot is keyed by (Provider Account, harness, runner). Harness and provider ids are qualified ids `<pluginId>/<word>` ([ADR 0034](../adr/0034-a-catalog-contribution-is-identified-by-its-qualified-id.md)).
- **Runner identity** is per enrollment: a re-enlisted machine is a new Runner; retired runners keep their records.
- **Controller identity** is logical (id plus key material), never an address.
- **Connection types and contributions** are identified by their qualified id `<pluginId>/<word>`, minted by the host ([ADR 0034](../adr/0034-a-catalog-contribution-is-identified-by-its-qualified-id.md)); the Connection itself is a Hercule id.
- **An MCP Server is a Hercule id; its name is a label that can repeat.** *(Added 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)* A plugin server is unique on its contribution and the Connection's `accountId`, and a URL server on its normalized URL (MCP Server, above). No list holds two servers of one name.
- **Workspace ids** are controller-side; the path behind a workspace id is a runner-owned fact.
- **`dedupKey`** is a plugin-supplied idempotency key per Connection, not an identity.

## Platform events by entity

| Entity | Kinds | Payload |
|---|---|---|
| Task | `task.created` | full snapshot (actor on the envelope) |
| Task | `task.updated` | `{taskId, changes}`; `{old, new}` per scalar (`stage`, and `status` when the coarse status changes), `{added, removed}` per array; one event per update op |
| Task | `task.deleted` | `{taskId, snapshot}`, the final row |
| Run | `run.completed`, `run.failed`, `run.cancelled` | owned by [08-events-and-connections.md](./08-events-and-connections.md) |
| Cron trigger (core emitter) | `cron.tick` | `{workflowId, triggerId, scheduledFor}` *(amended 2026-09-28, [#82](https://github.com/theagenticage/hercule/issues/82): and `previousFiredAt`, [08-events-and-connections.md](./08-events-and-connections.md) section 5.3)* |
| Signal (core emitter) *(added 2026-10-10, [#395](https://github.com/theagenticage/hercule/issues/395))* | `signal.screening-requested` | owned by [08-events-and-connections.md](./08-events-and-connections.md#55-platform-events-core) |
| Permission Request *(added 2026-10-10, [#86](https://github.com/theagenticage/hercule/issues/86))* | `permission.decided` | `{requestId, sessionId, grant, outcome, operation?}`; a platform event, not an audit entry only, so the asking session's `request` subscription receives it ([13-security.md](./13-security.md) section 11) |
| Security (audit kinds) | login success/failure, token minted/revoked, permission request raised~~/decided~~ *(amended 2026-10-10, [#86](https://github.com/theagenticage/hercule/issues/86): decided is the platform event above)*, secret created/rotated | [13-security.md](./13-security.md) |

No other entity emits platform events in v1; the set grows additively. *(Added 2026-11-07, [#1032](https://github.com/theagenticage/hercule/issues/1032).)* External Entities emit none: `reconcile` writes records and announces on the live topic only. *(Added 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)* MCP Servers emit none either: a write announces on the live topic `mcpServer` ([11-public-api-and-agent-surface.md](./11-public-api-and-agent-surface.md)). *(Added 2026-12-03, [#1390](https://github.com/theagenticage/hercule/issues/1390).)* Review Comments emit none: a write announces on the live topic `reviewComment`, and leaves an audit entry ([13-security.md](./13-security.md) section 11). Sessions emit into their own normalized stream, not the domain event log. Inbound chat messages are not pipeline events in v1 (Open in [12-assistants.md](./12-assistants.md)).

## Post-v1

- Assistant paused state that preserves bindings (v1: remove bindings). Nothing in the Assistant shape forecloses it.
- Assistant memory version history (v1: none; retrofit is a history table beside the live document). Flagged for reconsideration by [#31](https://github.com/theagenticage/hercule/issues/31) after a cap-triggered rewrite dropped content; the cheaper v1-shaped guard on record is rejecting a write that shrinks a document by more than N% unless confirmed.
- Per-agent git identity (an Agent to Connection association on unchanged plumbing).
- Multi-user: widen `actor` and add ownership; no entity assumes "the user" beyond the login record.
- Folder-resource workspaces (needs a versioning story for non-git materials); the Resource kind exists, Checkout stays git-only.
- Artifact storage held by the controller; must live inside the Data Root.
- Human-gate step, sub-workflow step, graduation ("save as workflow"), per-workflow concurrency controls, automatic retries, partial re-run.
- Subscription timeouts (v1: a forever-waiting run is visible and cancelable).
- Platform-auto subscription detection (v1: explicit registration is the primitive).
- Presentation-layer groupings over the task status axis (kanban columns); never domain states.
- Presence-aware notification routing; the sink contract grows additively (device class, presence, receipts).
- Feedback-driven triage learning feeding assistant memory.
- Cross-assistant recall as agent-to-agent communication, never shared memory.
- Custom tools on the Agent: when the agent-tools extension point arrives, custom tools become an Agent field copied into the `SessionSpec` and delivered as in-process MCP on Claude, `dynamicTools` / MCP on Codex, `registerTool` on pi. No v1 writer exists, so no v1 field. *(Amended 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)* The MCP half of the agent-tools extension point is built by [#1207](https://github.com/theagenticage/hercule/issues/1207) and [#1208](https://github.com/theagenticage/hercule/issues/1208): a plugin offers an MCP server, and sessions reach its tools through the MCP Gateway ([05-plugins.md](./05-plugins.md) section 4.5, [21-mcp.md](./21-mcp.md)). An Agent naming MCP Servers is [#222](https://github.com/theagenticage/hercule/issues/222) (Agent, above). Plugin-written custom tools and the skills half stay deferred.
- Chat: a non-agentic conversation surface (talk to a model, no ability to change anything), distinct from a Thread.
- Pruning soft-deleted Tasks and Projects outright, with their runs and events, after something like a year.

## Sources

Tickets:

- [Domain model & ubiquitous language](https://github.com/theagenticage/hercule/issues/6)
- [Controller/runner architecture: registration, placement, scheduling](https://github.com/theagenticage/hercule/issues/7)
- [Runner execution substrate](https://github.com/theagenticage/hercule/issues/8)
- [Controller state store](https://github.com/theagenticage/hercule/issues/9)
- [Controller promotion & portability](https://github.com/theagenticage/hercule/issues/10)
- [Plugin architecture: API shape, loading, dogfooding](https://github.com/theagenticage/hercule/issues/11)
- [Provider adapter interface](https://github.com/theagenticage/hercule/issues/12)
- [Workflow model: recipes, triggers, human gates](https://github.com/theagenticage/hercule/issues/13)
- [Event & trigger ingress design](https://github.com/theagenticage/hercule/issues/14)
- [Triage engine & user-set bounds](https://github.com/theagenticage/hercule/issues/15)
- [Agent-operates-system surface](https://github.com/theagenticage/hercule/issues/16)
- [Assistant design: memory, identity, channel binding](https://github.com/theagenticage/hercule/issues/17)
- [Security & secrets model](https://github.com/theagenticage/hercule/issues/18)
- [Web app architecture: observability-first, desktop-shell-ready](https://github.com/theagenticage/hercule/issues/19)
- [Prototype: the check-in view](https://github.com/theagenticage/hercule/issues/20)
- [Assemble the v1 spec](https://github.com/theagenticage/hercule/issues/21) (Intake and memory handoffs)
- [Controller packaging & install story](https://github.com/theagenticage/hercule/issues/24)
- [Task model: shape, status axis, lifecycle, provenance](https://github.com/theagenticage/hercule/issues/29)
- [Prototype: the Intake view](https://github.com/theagenticage/hercule/issues/30)
- [Prototype: assistant memory interface](https://github.com/theagenticage/hercule/issues/31)
- [Domain model residue: id format, remaining status axes, identity rules](https://github.com/theagenticage/hercule/issues/46)
- [Write the Intake changes and the build tickets](https://github.com/theagenticage/hercule/issues/395), deciding tickets #388, #391, #392, #398 and #399
- [Agent coordination: spec 19, ADR and glossary](https://github.com/theagenticage/hercule/issues/665)
- [Hercule manages the user's skills, and every runner gets them](https://github.com/theagenticage/hercule/issues/312), written into the spec by [#731](https://github.com/theagenticage/hercule/issues/731)
- [Write the provider remodel into the specs, CONTEXT.md and an ADR, and its build tickets](https://github.com/theagenticage/hercule/issues/406), deciding [#404](https://github.com/theagenticage/hercule/issues/404) and [#405](https://github.com/theagenticage/hercule/issues/405)
- [MCP support through a gateway in the controller](https://github.com/theagenticage/hercule/issues/1207)

ADRs:

- [ADR 0001 Runs freeze an execution plan](../adr/0001-runs-freeze-an-execution-plan.md)
- [ADR 0002 Orchestration stays on the controller](../adr/0002-orchestration-stays-on-the-controller.md)
- [ADR 0003 Sessions run as bare processes](../adr/0003-sessions-run-as-bare-processes.md)
- [ADR 0004 Controller state lives in one SQLite database](../adr/0004-controller-state-lives-in-one-sqlite-database.md)
- [ADR 0005 Promotion is migration behind a stable controller identity](../adr/0005-promotion-is-migration-behind-a-stable-controller-identity.md)
- [ADR 0006 Plugins request capabilities and register contributions in code](../adr/0006-plugins-request-capabilities-and-register-contributions-in-code.md)
- [ADR 0007 Provider adapter is a thin interface behind a normalized event stream](../adr/0007-provider-adapter-is-a-thin-interface-behind-a-normalized-event-stream.md)
- [ADR 0008 Workflow graphs route on declared outputs](../adr/0008-workflow-graphs-route-on-declared-outputs.md)
- [ADR 0009 All events flow through one persisted pipeline](../adr/0009-all-events-flow-through-one-persisted-pipeline.md)
- [ADR 0010 External accounts are core-owned Connections](../adr/0010-external-accounts-are-core-owned-connections.md)
- [ADR 0011 Triage is a workflow pattern inside core-enforced bounds](../adr/0011-triage-is-a-workflow-pattern-inside-core-enforced-bounds.md)
- [ADR 0012 Notifications are core-routed; sinks are dumb](../adr/0012-notifications-are-core-routed-sinks-are-dumb.md)
- [ADR 0027 A decision resolves when its question is answered, wherever](../adr/0027-a-decision-resolves-when-its-question-is-answered-wherever.md)
- [ADR 0013 Agents operate Hercule through the public API](../adr/0013-agents-operate-hercule-through-the-public-api.md)
- [ADR 0014 Assistants remember through distilled memory, not merged sessions](../adr/0014-assistants-remember-through-distilled-memory-not-merged-sessions.md)
- [ADR 0015 Secrets are encrypted per-value under a keychain-held master key](../adr/0015-secrets-are-encrypted-per-value-under-a-keychain-held-master-key.md)
- [ADR 0016 Git credentials derive from Connections](../adr/0016-git-credentials-derive-from-connections.md)
- [ADR 0017 The web app is a static pure client of the public API](../adr/0017-the-web-app-is-a-static-pure-client-of-the-public-api.md)
- [ADR 0019 The task model is thin; workflows own task semantics](../adr/0019-the-task-model-is-thin-workflows-own-task-semantics.md)
- [ADR 0056 Initiatives and blockers are thin structure over Tasks](../adr/0056-initiatives-and-blockers-are-thin-structure-over-tasks.md)
- [ADR 0020 Assistant memory is reached only through the API](../adr/0020-assistant-memory-is-reached-only-through-the-api.md)
- [ADR 0030 Sessions copy their configuration, and a Thread has no Agent](../adr/0030-sessions-copy-their-configuration-and-a-thread-has-no-agent.md)
- [ADR 0032 Threads link the user's own material, live and wholesale](../adr/0032-threads-link-the-users-own-material.md)
- [ADR 0034 A catalog contribution is identified by its qualified id](../adr/0034-a-catalog-contribution-is-identified-by-its-qualified-id.md)
- [ADR 0040 Intake holds Signals; Notifications are Hercule's own messages](../adr/0040-intake-holds-signals-notifications-are-hercules-own-messages.md)
- [ADR 0043 Agents coordinate through shared Discussions and a per-repo Wiki](../adr/0043-agents-coordinate-through-discussions-and-a-wiki.md)
- [ADR 0045 Hercule owns the user's skills](../adr/0045-hercule-owns-the-users-skills.md)
- [ADR 0048 Harnesses and provider accounts are separate](../adr/0048-harnesses-and-provider-accounts-are-separate.md)
- [ADR 0059 Sessions reach MCP Servers through a gateway in the controller](../adr/0059-sessions-reach-mcp-servers-through-a-gateway-in-the-controller.md)
