# Hercule

Ubiquitous language for Hercule, a self-hosted agent orchestration platform. This glossary is the vocabulary the tickets, the ADRs and the code are written in.

## Language

### Product

**Hercule**:
The product. A controller-plus-runners platform that orchestrates agents doing work on the user's behalf.
_Avoid_: agentick, agentick-next

**Operation**:
One named thing the public API can do (`task.create`, `session.spawn`), the same name in the contract, the HTTP route table and the built-in workflow action. The `hercule` CLI spells it for a terminal (`hercule task list`) and names it in `--help`.
_Avoid_: endpoint, command (bare), method

**Subscription Target**:
What a session-held subscription waits on: a run, a session, an External Ref, or a Permission Request. The shorthand an agent types (`run:r_3`). A run-held subscription's target is the signal trigger it serves, which no session can register.
_Avoid_: filter, topic

### Work

**Task**:
A unit of human intent: a described piece of work someone wants done. Work-type-agnostic; a task is not itself an execution. Every Thread belongs to one Task, which the core makes for the Thread when it has none to join; an Agent's session may join one, and an Assistant's session never does. A Task has a Stage.
_Avoid_: ticket, issue (reserved for external trackers)

**Stage**:
Where a Task stands: one of `exploring`, `planned`, `building`, `in-review`, `landed`, `done` or `dropped`. The list is fixed and any stage can follow any other. Only an explicit update moves a Task's stage; the core never does, and a Task Summary never does. A shipped workflow may write the stage when a Fact arrives, and the Task's fence makes a person's drag win until a newer Fact arrives. Landed means finished from the agents' side and waiting for the user to look; Done is the user's sign-off. No shipped workflow sets `done`. A Task's status is a coarse reading of its stage. Done on a Task and Done on a Thread are separate acts: a Task at `done` leaves its Threads as they are, and marking a Thread Done leaves its Task where it is.
_Avoid_: step (a workflow's, see Step), status (the coarse reading of the stage, not the stage itself), column (how a board draws a stage), reviewing (the stage is `in-review`)

**Fact (Stage)**:
A record that a thing a live Task links changed its lifecycle (`open`, `completed` or `abandoned`), or was just linked or first observed with a link. It comes from the External Entity kept true by polls, not from a raw event, so a merge that no event reported is still a Fact. A Fact is a row with an integer id, and that id is its order: never a time. The core writes it, in the transaction of the change, with the Platform Event `task.entityChanged`, and decides nothing about the stage. A workflow acts on it by passing its id to `task.update` as `stageFactId`; the Task's fence refuses a Fact at or below the highest one already accounted for, so a late or repeated Fact never undoes a drag. An unlink voids the Facts of that Task and ref. A Fact is not an outside change shown on a timeline, and not a Runner Fact.
_Avoid_: event (the Platform Event is what carries a Fact, not the Fact), signal (a **Signal** asks the user for a move), update, change (bare), fence (bare: it is the Task's counter, not the Fact)

**Lead**:
The Thread that speaks for a Task: the only session whose Stage Report is accepted. Only a Thread can lead; an Agent's session or a run is a helper. A new Thread's Task is led by that Thread, a filed Task by the first Thread to join it, and a fork or a move can pass it on. The user does not choose it.
_Avoid_: owner, primary, assignee (a Task has none)

**Stage Report**:
A lead's claim of where its Task stands (`task.reportStage`, `hercule task report`). The weakest way to move a card: a Fact beats it, and a repeat of it never undoes the user's drag. It is counted by the audit entry `task.stageReported`.
_Avoid_: status update, check-in, progress report

**Provenance**:
A task's record of what created or touched it: entries pointing at events, runs, external refs, the signals handed off onto it, and the Tasks merged into it. Entries are only appended, and an entry is never edited or removed; the one thing that can happen to one is that a Merge moves it, unchanged, to the surviving Task. What lets a later event about the same thing find its existing task.
_Avoid_: history, audit trail (reserved for the event log)

**Task Summary**:
A description of a Task that a Text Generation writes after the Task's work changes: a line of about six words for the card, where the Task stands, and what is left. It describes and never decides. It holds no question, answer or judgement, never moves a card or changes the Task, and is kept in a table of its own, not on the Task. A card's open question and failure come from real rows, never from a summary. Stale when something changed since it was written or the last attempt failed.
_Avoid_: description (the Task's own markdown, written by people and agents), status (the coarse reading of the stage), AI summary, digest

**Merge (Task)**:
The user's act of making two Tasks one (`task.merge`). The Task they name survives, keeping its title, stage, project, priority and place on the board; the other, the merged Task, gives its labels, description, Threads, runs, workspaces, provenance and any failure to the survivor, and its old id then reads as the survivor. A merge is the user's correction of how work is grouped; a session or a workflow never merges. Moving one Thread to another Task is a different act (`session.moveToTask`).
_Avoid_: combine, join (a Thread joins a Task), dedupe, close as duplicate

**Initiative**:
A lasting intent of the user's own, such as "Gift card refunds": a name, what it is for, an optional target and target date, a colour, and an optional project whose lane it draws in. Only the user creates, changes, closes, reopens or deletes one; a session may put a Task on one that exists. A Task belongs to at most one Initiative, and an Initiative may hold Tasks from several projects. Closing keeps its Tasks; deleting clears them. Its Tasks are the whole count of its progress ("2 of 8 landed"; Done counts as landed, Dropped leaves the total). It decides nothing and gates nothing ([ADR 0056](./docs/adr/0056-initiatives-and-blockers-are-thin-structure-over-tasks.md)). An initiative that lives in an outside tool, such as a Linear initiative, is an **External Entity**: it is only ever a lane or a filter on Work, under its own caption, and filtering by one never sets a Task's Initiative.
_Avoid_: plan (as the name of a record; the design drawings drew Initiatives under "Plans"), epic, project (a **Project** groups materials and is the lane a card sits in), goal, objective

**Blocker**:
A Task that another Task waits on. One stored direction: the edge says "this Task waits on that one", and **blocks** is the inverse read of the same rows, never a second relation. The edges always form a DAG, checked in one writer transaction, and a refusal names the path. A Blocker at `landed`, `done` or `dropped` no longer blocks, and the edge stays as history. A blocked card goes quiet and says why; the core gates nothing on a blocker, so a blocked Task can still be moved, started and finished. A Blocker may be in another project. A Follow-up relation between Tasks ("do this after") is not a Blocker, and is not built.
_Avoid_: dependency, subtask, parent, gate

**External Ref**:
A fully-qualified canonical identifier for a thing outside Hercule (`github:issue:owner/repo#42`, `gmail:thread:<id>`). The plugin defining the type owns canonicalization; the connection an event arrived through is not part of the identity. Not unique across tasks.
_Avoid_: link, URL (a ref is an identity, not a location)

**External Entity**:
A durable record of one outside thing, such as a pull request, an issue or a repository, kept true by a plugin's polls and not by events. One record per External Ref, shared by every Connection that sees the thing. It holds what a card draws and is never a copy of the thing. A record of a kind with no card, such as a repository, is a place that things belong to. The Signals about it attach to it by its ref, on read, and it keeps a short timeline of what changed at its source, which Hercule shows and never acts on. A word for code and docs only: the UI says the kind's noun, "Pull request", and "entity" never reaches a screen.
_Avoid_: item, object, mirror, copy, resource (a **Resource** is something Hercule works in); "entity" in any text the user reads

**Entity Kind**:
One kind of External Entity that a plugin's event source declares as data: its noun, ref prefix, card size, pace and patience, the templates for its identifier, person and facts, its statuses and the sentence for each reason a card is here. The core renders every card from it and keeps copies of its nouns, status words and templates on the row, so a card still draws after its plugin is gone; the Card Face is the exception, drawn on read from the declared fields. A kind with `pace: context` is a place and has no card. A kind is not a signal kind: `linear/issue` can be both, in two namespaces.
_Avoid_: entity type, schema, template (the kind holds templates), signal kind

**Facet**:
A field a plugin marks as browsable on an Entity Kind, such as a Linear issue's team or project, or a pull request's repository. Browse lists its values and Narrow offers them, each with a count, and a click adds the same clause the search bar would. A Facet may name a context kind whose stored records are every value the source knows of, so Browse can list a Linear project that holds nothing of the user's yet. Then the field holds the record's ref, not its name. A plugin declares Facets as plain data, and the controller counts them.
_Avoid_: filter (a Facet is declared by the plugin and is a way to browse; the user sets no filter), category, tag, label (a source's own labels are plain fields)

**Card Face**:
What a kind's row shows, drawn on read from the field values stored for the thing and the kind's declaration: the status glyph, the identifier, the place, the context and the fact. A plugin declares which declared fields fill the place, the context and the fact, and nothing is stored per thing. A thing whose plugin is inactive has no Card Face and draws the generic card from the title, identifier, status and noun the record holds.
_Avoid_: card template, layout, bundle, renderer (a plugin never draws), view

**Observation**:
What one Connection says about one External Ref: the Concerns it reported, whether it can read the ref, and when it last tried. Kept per ref and Connection, so one account's failure never hides another account's good read. An entity's concerns, access and freshness are worked out from its observations. Also what a plugin hands to `reconcile`: one thing it read from its source.
_Avoid_: snapshot, sync, poll result

**Concern**:
Why an External Entity matters to the user: `assigned`, `opened`, `review-requested` or `mentioned`, each reported by a plugin for one Connection, or `following`, which is worked out from a live Task the user added to Work from nothing that concerned them. An entity's concerns are the union over its Connections plus `following`. When a complete read no longer lists a thing, its concerns become empty and its card leaves the Inbox, and the record stays.
_Avoid_: reason (a card's *reason* is the sentence it shows; the concern is the fact behind it), interest, watch, subscription (reserved for events)

**Relation Claim**:
One reporter's word that two External Refs are related: `part-of`, from a child to a parent, or `linked`, between peers. A source (a Connection), a person, an agent or a piece of text makes it, and the core stamps which. An agent's claim is made by a session whose profile holds `entity.link`, a grant only the user gives, and it joins like a person's. The user's "Not related" leaves it refused, so no agent links that pair again. `part-of` is a graph, not a chain: a thing can have many parents, and a claim that would close a loop is stored as conflicted and shown. Two reporters of one relation make two claims, and the pair shows once, under the firmest. A claim made from text is a hint: it joins and groups nothing until a person links the two. A claim grants no permission and creates no Concern. A claim written while its thing was not yet a full record is baseline: what a thing arrived with is not news, so it never writes a change on the timeline, not even when it resolves later.
_Avoid_: edge (the drawn step of a path), link (bare), hierarchy, parent (bare: there can be many)

**Session**:
One run of a harness-backed agent: its process, context and transcript, resumable and forkable. When its process has exited and its transcript is still on its runner it is resumed in place, under its own id, by the next input; forking mints a new session. Maps onto a Claude Code session, a Codex thread or a pi session. A session copies its configuration from an Agent at spawn and never reads through it afterwards, or has no Agent at all and is a Thread. *(Amended 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)* A session also has its own list of MCP Servers, which the MCP Gateway serves it; only a Thread's list can hold servers until [#222](https://github.com/theagenticage/hercule/issues/222). Every session has exactly one kind, the field `kind`: a Thread, an Agent's session, a run's step or an assistant's. Not required to belong to a task or workspace: an assistant's session never belongs to a Task, and an Agent's session belongs to one only when it joins one.
_Avoid_: execution, chat, conversation (reserved for an assistant's exchange in one channel container); "new session on resume", "continue to resume", "exited = unrecoverable" (an exited session whose transcript is still on its runner is resumed in place, under its own id, by the next input)

**Thread**:
A session with no Agent behind it, driven by hand. The user starts it, or a session holding the `thread.start` grant starts it for the user. A Thread the user starts takes the user's thread defaults; one a session starts copies the calling session. One exception, for both: a Thread started in a Project whose Model Profile has a default entry starts on that entry when the call names no model. *(Amended 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)* Its list of MCP Servers starts the same way: one the user starts takes the list chosen on its Draft Thread, else its Project's, else the default list in Settings; one a session starts copies the calling session's list. Nothing outlives it, nothing about it is named or reusable. A Thread always belongs to a Task. The bare word always means this; a Codex thread or a Slack thread is always qualified.
_Avoid_: interactive session, chat-first session, chat (reserved for a possible non-agentic conversation surface); thread for a pull request's discussion of lines (that is a Review Thread)

**Role**:
A session's one- or two-word name for what it does, such as review, tests or migration. Not a permission. It is given at spawn, or generated with a Thread's title; clients show it in place of the title, except the desktop Thread Card's agents list, which names a Thread by its title and shows the role beside it *(amended 2026-12-05, [#1418](https://github.com/theagenticage/hercule/issues/1418))*.

**Subagent**:
An agent a session's harness delegated work to while the session runs. It works inside that session's process and settings, has turns and a transcript of its own within the session's, and may start subagents of its own. It is not a Session: it is never resumed or forked on its own, and it does not outlive its session's process.
_Avoid_: task (Task is a unit of human intent, not Claude Code's word for a subagent), child session, sub-session, collab agent, child agent

**User Material**:
The user's own knowledge and configuration from a local harness installation - subagent definitions, instructions, commands, settings. Seen live by Threads on the controller's local runner; never seen by assistant sessions or workflow steps themselves, though a Thread one of them starts with `thread.start` does see it. Skills are not User Material: they are in the Skill Library. UI copy may say "personal config".
_Avoid_: user config (ambiguous with instance config), user knowledge, dotfiles; skills (they are in the Skill Library)

**Run**:
One execution of an execution plan, usually stamped from a workflow. Nothing else in the system is called a run.
_Avoid_: job, execution, workflow instance

**Pinned (Run)**:
A run is pinned to one runner and one workspace when its first Workspace Step starts. Every later Workspace Step of the run goes there. Retiring that runner fails the run.
_Avoid_: bound, assigned, sticky

**Execution Plan**:
The executable content a run executes: triggers, graph, actions. Frozen at run start; immutable thereafter. Usually stamped from a workflow, but may be generated ad-hoc by an agent and never stored.
_Avoid_: recipe, definition (for this), workflow instance

**Re-run**:
A new run started from a run that has ended, with the ended run's resolved inputs. The ended run is the new run's original run, and the new run names it in `originalRunId`. Always the whole run, in one of two modes: Re-stamp or Replay. The ended run is never changed or resumed.
_Avoid_: retry (nothing in a run is retried; a re-run starts over from the entry steps), resume, "re-run failed steps" (partial re-run is post-v1)

**Re-stamp**:
The default Re-run mode: the new run's plan is stamped from the workflow as it is stored now, so a fix made since takes effect. A run with no stored workflow, because its workflow was sent with `run.start` or has been deleted since, cannot be re-stamped, only replayed.
_Avoid_: refresh, rebuild

**Replay**:
The Re-run mode that starts the ended run's frozen Execution Plan again. The new run is meant to do what the ended one was meant to do; its agents and the outside world may still answer differently.
_Avoid_: re-execute; bare "replay" for a live topic or a runner outbox catching up after a reconnect (say cursor replay, outbox replay)

**Run Executor**:
The port through which the runs domain hands a run's execution to be carried out apart from the request that started it, and stops it when the run is cancelled. The runs domain describes the run's execution as an effect and never decides where it runs; the controller daemon implements the port with one fiber per run. "The run's execution" is that effect, never a name for the run itself.
_Avoid_: the run's scheduler (the Scheduler is the core component that fires `cron.tick` and scheduled wakes)

**Turn**:
One user-visible episode of a session's own agent or of one of its subagents: from an input (the user's, or for a subagent its parent agent's) until that agent goes idle. Contains any number of model calls and tool executions; ends by stopping (completed, failed, interrupted), never by replying once. A session's status follows its own agent's turns only.
_Avoid_: exchange, round, iteration

**Token Usage**:
The tokens an agent's model calls have used over a session's whole life. It only grows: compaction does not lower it. A session's covers its own agent and every subagent; a subagent's covers itself alone.
_Avoid_: context usage, context fill (how full the model's window is right now, which drops on compaction), cost (money, not tokens)

**Request**:
A harness-held question that one agent of a session - its own agent or one of its subagents - is parked on until an answer arrives, except an **Async question**, which the agent does not wait on. A session can have several open at once, each from its own asker and each answered on its own, in any order; they are surfaced on the card docked on the thread's composer. A request is one of two different things. An **approval** (`command_approval`, `file_change_approval`, `file_read_approval`, `tool_approval`) names what would be run and is resolved by `session.respondToApprovalRequest` with one of the four `ApprovalDecision` values - allow / allow always / deny / cancel - and never by free text. Every approval a session waits on also raises a decision Notification whose Bound Actions are those same answers, so it can be answered from the notification center too. A **question** (kind `question`) carries one to many structured questions (chip, prose, options, whether several may be chosen) and is resolved by `session.respondToQuestion` with answers, each either one or more of the offered options or a custom string the user types. A question takes no decision: to turn it down, the user stops the asking agent's turn. Only the rendering is alike.
_Avoid_: user input (the old name for the `question` kind), permission request (reserved for grant escalation), approval prompt, tool prompt

**Async question**:
A question Request (`async: true`) that the asking agent does not wait on. The agent keeps working while the question is shown, and the Request stays open after the agent's turn ends. It closes when the harness accepts an answer, when the asking agent is stopped, when the session exits (an idle session unloads like any other, so an unanswered one does not keep it loaded), or when it is the oldest of more than eight open ones. Only Codex asks them today.
_Avoid_: non-blocking question, background question (a question in a background session or subagent is an ordinary question)

**Steering**:
Delivering user input into a session's running turn, folding it into that turn instead of opening a new one. A guarantee every session gives: where the harness cannot steer natively, the running turn is interrupted and the input is sent as the next turn. An owner's message to a busy assistant is steered without being asked, and so is one session's message to another session, unless it names itself or says `steer: false`.
_Avoid_: interrupt (that's stopping a turn), inject

**Queued Input**:
User input held by the controller for delivery when the session's running turn completes. A session's first input is held until the session starts, and the start carries it. Editable and cancelable until delivered, with two exceptions:

- inputs to an assistant's conversation session are the owner's messages and go in unchanged;
- a session's first input cannot be cancelled before the session starts: stop the session instead.

A conversation's session keeps its queued input through any exit and is resumed for it. An agent step's session keeps its step prompt through an exit that is no fault of the session (an idle unload, a runner restart) and is resumed for it. Any other session, a Thread included, keeps it through an idle unload or a runner restart and is resumed for it, and has it cancelled at any other exit. An input's status is `queued`, `sent`, `delivered` or `cancelled`. Only an agent step's prompt becomes `sent`: it left the controller, the runner never confirmed it, and it is never sent again. A step prompt that never left the controller, because the runner had no connection, stays `queued`. An input with the source `discussion` is a Discussion Input, which the controller writes to tell a session about Discussions. It is written already claimed for its send, so it never waits in the queue.
_Avoid_: follow-up (harness-native term), pending message

**Draft Thread**:
A thread the user is still composing: it does not exist on the controller yet, and its config and first message are held by the client until the first submission starts it.
_Avoid_: new-thread mode, create form, pending thread

**Active Thread**:
A thread that exists as a Session on the controller, whatever its status. Everything a draft could set is fixed except the model and its options.
_Avoid_: existing thread, materialized thread, live thread

**Done (Thread)**:
A mark the user puts on a Thread they have finished with (`session.markDone`), recording when and by whom. It is not the Task's `done` stage: the two are separate acts, and neither changes the other. A Done Thread leaves its project's list for the Done shelf; nothing about the session itself changes, and a running one keeps running. It is taken off by `session.reopen`, or by any new input to the Thread, and the Thread then sorts as if started at that moment. Only a Thread can be Done; a session spawned from an Agent cannot.
_Avoid_: settled (a client's derived reading of a session that has exited and cannot be resumed, whoever marked it), a Task at stage `done`, archived (a separate, final state: see Archived; a Done Thread is listed, readable and takes input), closed, resolved; a Signal marked done (a different record with its own `signal.markDone`, and it leaves the Inbox rather than a project list)

**Unread (Session)**:
A session is unread when its own agent ended a turn after the point the user has seen it through (`seenThroughAt`, set by `session.markSeen`). A Thread the user starts counts as seen at its creation. The point is absent until the user first marks the session seen (`session.markSeen`) or unread, so a session an agent or a run started, or any session from before the field existed, is never unread until then. *(Added 2026-12-05, [#1420](https://github.com/theagenticage/hercule/issues/1420).)* The user can mark a session unread again (`session.markUnread`), which sets `seenThroughAt` to one millisecond before the end of its latest turn, whether or not it had a point before. *(Added 2026-12-05, [#1473](https://github.com/theagenticage/hercule/issues/1473).)*
_Avoid_: unseen, new

**Archived (Thread)**:
A final state the user puts a Thread in when they want it gone (`session.archive`), recording when and by whom. An archived Thread can never be resumed, sent input or reopened; its transcript stays readable on the controller. Archiving marks the Thread Done first. Once every Thread of a workspace is archived, its Agent sessions are archived too, so a sidebar row goes whole, and automatic cleanup may remove the workspace. An archived Thread leaves the sidebar and the Done shelf. Only the user archives, and a working Thread (queued, starting or busy) cannot be archived. There is no undo.
_Avoid_: Done (reversible and changes nothing about the session), deleted (the transcript stays), closed, hidden

**Thread Config**:
What a thread runs with: Provider Account, harness, model and its options, access mode, runner, permission profile, workspace, checkout and branch. Set by the draft at start.
_Avoid_: settings (reserved for the settings store), spec (reserved for the session spec), setup

**Message Draft**:
The unsent content the composer holds for one thread or one assistant's Conversation: its text, and on a thread the Attachments on its shelf; context later. One per thread, draft or active, and one per assistant. It lives in the client's memory only, so a reload loses it. While the composer answers a question Request, it shows that question's answer instead; the Message Draft is kept and comes back when the composer stops answering. Typed text that picking an option displaces from an answer is moved, exactly as typed, to the end of the Message Draft where the app has one; on a secret question it is erased instead.
_Avoid_: prompt (the first message as the spawn carries it), composer state

**Submission**:
What the composer hands the system when the user sends: the message draft plus every config pick made since the last submission. On a draft thread it starts the thread; on an active thread it is one input, the picks applied to the session before the input is stored.
_Avoid_: send, payload, message (bare)

**Artifact**:
An HTML page a session puts with `hercule artifact put` to show the user something seeing explains better than reading: UI mockups and design options, diagrams, tables, charts, small tools. It belongs to the session that put it and keeps every Artifact Revision. A reply shows one revision where `![title](artifact:<id>@<revision>)` stands, in a sandboxed frame that wears the app's theme and has no network; the thread's Artifacts pane shows the newest and lists the artifacts of every thread of the workspace. Its rows live in the controller's database and its HTML and data in files in the Data Root, named by their content's hash, so it outlives its workspace and every client on every machine shows it. Only `html` artifacts exist in v1.
_Avoid_: attachment (an Attachment is an image in a prompt or a tool result, not an Artifact), visualization, viz, widget, canvas, preview

**Artifact Revision**:
One immutable version of an Artifact: its title, its HTML, the data its page reads as `hercule.data`, whether its page may send messages to its thread (put with `--input true`), and a note on what changed. Revision 1 is the first put; `put --id` adds the next. A reply keeps showing the revision it was written with.
_Avoid_: version, draft

**Attachment**:
An image the controller stores and a transcript references by id. It has one of two owners: an input, when the user attaches the image to a prompt, or a tool result, when an agent's tool returned the image (a `Read` of a screenshot). Its bytes are a file in the Data Root and its metadata a row; an input, a fork, a frame and the stream carry only its id and metadata, never its bytes. An upload no input references is swept after 24 hours; one an input references, and every tool result's image, lives as long as the session. PNG, JPEG, GIF or WebP, at most 10 MiB, at most 10 per input.
_Avoid_: file, upload (the act, not the thing), blob, tool image or screenshot as a separate concept (it is an Attachment owned by a tool result), image chip (there is no chip; images sit on the composer's shelf); attachment for a checkout registered with `workspace.attach` (that is an adopted checkout)

**Review Comment**:
*(Added 2026-12-03, [#1390](https://github.com/theagenticage/hercule/issues/1390).)* A comment on lines of a diff, kept by the controller for one session and sent to it with an input. It is anchored to a checkout's diff or to an External Entity's diff, and keeps an excerpt of the lines it is about, so it can be placed again after the lines move. The user or a session writes it; a Review Comment a session wrote is a **Finding**. It may quote an outside Review Thread, which it then names as its origin. *(Amended 2026-12-05, [#1417](https://github.com/theagenticage/hercule/issues/1417).)* The user can post their own comment to the outside review, after which it is shown as that Review Thread. It is `open`, `included` (in the user's next message), `sent` (carried by an input) or `dismissed`; only the user includes one. *(Amended 2026-12-05, [#1419](https://github.com/theagenticage/hercule/issues/1419).)* A comment starts `open`, the user's too, and stays on the diff, `open`, until the user includes it; it stays there after the message is sent too, as `sent`.
_Avoid_: annotation, note (an assistant's memory has notes), PR comment (that is a comment in a Review Thread), comment (bare, when a Post or a Review Thread's comment could be meant)

**Review Thread**:
*(Added 2026-12-03, [#1390](https://github.com/theagenticage/hercule/issues/1390).)* A discussion of lines in an outside change review, such as the comments on one place of a GitHub pull request, read from the source when asked and never stored. Adding it to a message makes a Review Comment that quotes it.
_Avoid_: thread (bare: a Thread is a session), conversation, PR thread

### Actors

**Agent**:
A named, reusable configuration and identity for work: prompt, Provider Account and model (and optionally a harness), permission profile and session defaults. Supplies values to a session at spawn; the session never reads through it afterwards. Owned by the controller, not by any repo.
_Avoid_: persona, worker (as a noun)

**Assistant**:
An agent with persistent memory, oriented toward delegating work rather than doing it. Reachable through channel bindings and directly in the web app; a specialization of agent, not a separate concept. Different personas are different assistants, never one assistant with per-channel variants.
_Avoid_: persona

**Actor**:
Who performed an operation against the API: the user, a session, a run's built-in action step, or a plugin. Stamped on every mutation; widened, never restructured, when multi-user arrives.
_Avoid_: principal, subject

**Permission Profile**:
The named bundle of operation grants attached to an agent and copied onto each of its sessions (a thread takes the user's thread default, or the calling session's profile when a session starts it), bounding what the session may do through the API. Parity with the user is the ceiling, not the default.
_Avoid_: role, scope set

**Session Token**:
The credential minted per session whose subject is that Session: injected into the session's environment by the runner, carrying the session's permission profile, dead when the session ends.
_Avoid_: API key (reserved for user credentials), auth session

**API Key**:
A long-lived user credential: an opaque revocable token minted via login, used by the ops CLI and scripts. Always the user's identity, never an agent's.
_Avoid_: personal access token, service token

**Grant**:
One operation-family permission inside a permission profile, written family-dot-verb (`task.delete`, `infra.write`); the unit a 403 names and an escalation asks for. Families are coarser than the operations they cover.
_Avoid_: scope, right

**Permission Request**:
An agent's ask for a grant its profile lacks, optionally naming the operation it wanted to make, surfaced as a notification the user approves for the session, bakes into the profile, or denies.
_Avoid_: escalation (as a noun for the record), override

**Platform Identity**:
One person's account on one chat platform, recorded with a role: an owner (the user; may command an assistant and decide bound actions) or a trusted person (may command, never decides). Claimed by a pairing code; anyone without one is context in groups and ignored in DMs.
_Avoid_: allowlist entry, member, user (reserved for the future Hercule user concept)

**Master Key**:
The per-machine key that encrypts secret values in the controller database; held in the OS keychain and never leaves its machine, even during promotion.
_Avoid_: root key, database key

### Assistants

**Channel Binding**:
A rule mapping part of a channel connection (all its DMs, or a nested place: a server, a channel, a thread) to exactly one assistant; the most specific binding wins. How channels reach an assistant, not what makes it one.
_Avoid_: registration, route (bare)

**Conversation**:
One continuous exchange with an assistant inside one platform container: a Discord channel, thread or DM, a Slack thread or DM, or the assistant's one conversation on the web channel. Each conversation has its own session lineage and is never merged with another; continuity across conversations comes from memory and recall. The lineage is derived, not stored: it is the sessions that carry the conversation's id, and the current session is the newest of them. Its messages are conversation input, never events.
_Avoid_: chat, thread (reserved for harness-native objects)

**Conversation Message**:
One line of a conversation, stored in order with its sender's role and label: what the owner said, the assistant's reply, or a notice. A reply or a notice links to the session that wrote it, and a reply names the turn that wrote it and the assistant text it holds. The owner's words reach the assistant only as a conversation message, so the conversation is the record of what was said; channels add third-party and bot lines. Input to an assistant, never an event.
_Avoid_: chat message, event, input (bare; a Queued Input is the session-side delivery of an owner's message)

**Notice**:
A conversation message the system writes in one of three forms: "<name> was interrupted: <reason>" when the session exits while a turn runs, or when a turn fails or is stopped while the session lives; "<name> can't be reached: <why>" when a message cannot be delivered and waits, because no session could take it or the crash-loop guard holds that session; and "There was a problem delivering your message to <name>: <reason>" when a message is given up on for good, because its session cannot be resumed or the runner failed it in a way that sending it again would not mend. No other event writes one. It lives in the conversation it explains and is read there. Not a Notification: it is never recorded centrally, never delivered through other channels, and never carries a decision.
_Avoid_: notification (Hercule's central message to its user), error message, alert, runtime notice (a neutral report from a harness adapter or the controller, a **Runtime Notice**)

**Runtime Notice**:
Neutral information a harness adapter, or the controller, reports about a session that is neither a problem nor a failure, such as "Conversation was cleared", "Recalled 3 memories", or the controller's "Runs in Auto-accept edits, because this harness does not support Auto." when the access-mode fallback applies. It is the `runtime.notice` event. A client draws it as a plain note in the thread, where it happened, and it never opens a turn or ends one. Not a Notice, which is a conversation message the system writes, and not a warning, which tells the user something went wrong or may.
_Avoid_: notice (bare; a **Notice** is a conversation message), warning, alert

**Idle Unload**:
Stopping the process of a session after it has sat idle for a while: an assistant's conversation session, a Thread or an Agent's session after `session.idleUnloadMinutes` (15 by default), and an agent step's session after five seconds, so a finished step frees its runner slot for the run's next step. The wait is counted from the end of the session's last turn, or from an input refused while no turn was open. A Thread or an Agent's session whose harness reports background work, such as a shell moved to the background, is held loaded until the wait has passed again since that work ended, and for 24 hours between turns at the most; an unload at that limit writes a warning into the session, because it ends the work. Only Claude Code reports background work today. A Thread or an Agent's session with no workspace is never unloaded, because every exit removes the scratch directory it works in. The session exits with reason `idle_unload`, and the next input resumes it in place under its own id. An assistant's conversation session keeps any input still waiting, as it does at every exit, and so does a Thread or an Agent's session at an idle unload or a runner restart, so a message that met the unload resumes it. Such a session also keeps its open Permission Requests through those exits, and the decision resumes it. An agent step's session keeps only its waiting step prompt, unless the crash-loop guard holds the session. That makes the idle unload a special exit for it: any exit other than an idle unload or a runner restart cancels the step prompt and fails the step. Frees the machine without changing anything the session remembers, but ends any background process the session started, such as a dev server; not a rotation. It writes no notice, because no turn runs at an idle unload. An assistant's owner sees the assistant as "asleep", the presence word for an exited conversation session the next message resumes; that is a word on screen, not a name for the unload.
_Avoid_: sleep (as the name of the unload), hibernate, suspend, rotation

**Rotation**:
Retiring a conversation's live session by distilling what matters into memory and continuing the conversation in a fresh session. Triggered by context size, a daily timer, or the user asking to start fresh; never mid-turn; distillation is part of the contract, not an optional step. Distinct from a session's process merely stopping while idle and resuming later, which changes nothing the assistant remembers.
_Avoid_: reset, compaction (reserved for harness-native context handling)

**Memory**:
An assistant's durable notes: assistant-scoped, maintained by the assistant itself, visible and editable by the user, bounded in size, never shared between assistants. Two tiers: a single **core** note (always present in every session; what the assistant knows about the user, as opposed to the persona the user wrote for it) and named **topic** notes (each with a one-line gist, listed by name and gist, opened on demand). A note written while the assistant could see third-party messages carries a provenance mark the user can review.
_Avoid_: knowledge base, brain, journal

**Taint**:
*(Added 2026-11-17, [#736](https://github.com/theagenticage/hercule/issues/736).)* The flag on a session that says it has read third-party text. The core sets it, never the agent. It passes on to a session that a tainted session starts, forks, or puts text into, and ends when the conversation rotates. A tainted session cannot change the Skill Library, and its memory writes carry provenance. The flag is stored on the session and is not on the public Session record.
_Avoid_: dirty, untrusted session, infected, poisoned

**Heartbeat**:
An assistant's standing recurring scheduled wake with a user-editable prompt, letting it check on things and act unprompted. On by default; the main mechanism of true proactivity. A heartbeat that finds nothing to say stays silent.
_Avoid_: poll

**Scheduled Wake**:
Waking an assistant at a time rather than on an event: a prompt delivered into one of its conversations by the scheduler. Two kinds: the recurring heartbeat and one-shot reminders. Never a run, never an event.
_Avoid_: cron job (a workflow's cron trigger is the thing that fires on a cron schedule), scheduled task

**Reminder**:
A one-shot scheduled wake an assistant sets on itself (or the user sets for it), delivered back into the conversation that created it, so the assistant can act or speak at that time.
_Avoid_: timer, alarm

### Organization

**Project**:
A grouping of related work and its materials, a way to organise information inside Hercule: no behaviour, and ~~one default only, the Model Profile a new thread in it opens on~~ *(Amended 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)* two defaults only for a new thread in it: the Model Profile it opens on ([ADR 0048](./docs/adr/0048-harnesses-and-provider-accounts-are-separate.md)) and the MCP Servers it starts with ([ADR 0059](./docs/adr/0059-sessions-reach-mcp-servers-through-a-gateway-in-the-controller.md)). Changing the project's MCP Servers later never touches a thread that exists. May span multiple resources (repos, folders, mailboxes), and a resource may belong to several projects; not bound to a single git repo.
_Avoid_: workspace (as a grouping term)

**Resource**:
A durable external thing a project works with: a git repo, a folder, a mailbox. A vocabulary term, not a promise of a common code interface.
_Avoid_: source, asset, material

**Canonical remote**:
The identity of a repo resource: `host/owner/repo`, lowercased, with the scheme, the user, the port and a `.git` suffix taken off, so `git@github.com:Acme/Web.git` and `https://GitHub.com/acme/web` are one repository. A second resource on a canonical remote one already holds is a conflict, and it is what a machine's credential request is matched against.
_Avoid_: URL, origin, clone URL (for the identity; those are spellings of it)

**Workspace**:
A provisioned working area on a runner in which sessions do their work, containing zero or more checkouts. Two kinds: a **primary** workspace (exactly one checkout; at most one per resource per runner; long-lived and shared) and **ephemeral** workspaces (created for a thread or run; zero checkouts makes a scratch workspace, several makes a multi-repo workspace). A run has exactly one workspace, shared by all its Workspace Steps. A session may also run with no workspace at all.

The user-facing word for a primary is **main workspace**: `primary` is the kind in code, on the wire and in the database, and "main workspace" is what every label, menu row, help text and sentence a person reads calls it. It uses either an existing checkout explicitly registered by the user or a managed working copy. That choice belongs to one resource on one runner; it never transfers files or local commits to another runner.

**Workspace ownership** is `managed` or `adopted`. An adopted workspace registers an existing checkout, its **adopted checkout**; adoption does not transfer ownership of its files to Hercule. `workspace.attach` is the registration operation; the operation keeps its name, but the act is called adoption, never attachment. **Repository mode** is the separate choice of `managed` or `existing` storage for one Resource/Runner pair. A managed workspace may be a generated worktree of an existing repository, so ownership and repository mode are not interchangeable.
_Avoid_: worktree (reserved for the git mechanism), playground; current checkout, shared checkout, main checkout (all three named the primary before; "main workspace" replaced them); attachment, attached checkout (an Attachment is an image in a prompt; say adopted checkout and adoption); bench, crew, piece of work (for the sessions working in one workspace there is no noun: say the workspace's threads, or its sessions)

**Workspace Lease**:
A holder's use of a workspace - a session or a run - recorded on the workspace when the holder opens or joins it. It is active until the holder releases it. At release the holder picks a retention window, fixed then. Active leases protect current use; a workspace's separate retention policy decides whether automatic cleanup is allowed. A Thread makes its workspace manually retained, including after the Thread exits, until every Thread of the workspace is Archived.
_Avoid_: claim (a Subscription is a claim), pin (a run is pinned to a runner), reference count

**Checkout**:
One working copy of a single resource inside a workspace. In v1 only git repos are checkout-able.

**Change Totals**:
*(Added 2026-12-03, [#1390](https://github.com/theagenticage/hercule/issues/1390).)* How much one checkout has changed, as its runner last reported: the number of changed files, lines added, lines removed, and commits not yet pushed (none when the branch has no upstream). Counted over the checkout's default Diff Scope. It holds no path and no content, and is the only part of a diff the controller keeps.
_Avoid_: diff stats, diffstat, change summary

**Changed File**:
*(Added 2026-12-03, [#1390](https://github.com/theagenticage/hercule/issues/1390).)* One file in a diff: its path, its earlier path when it was renamed, how it changed (added, modified, removed or renamed), the lines added and removed, whether it is binary, and a revision that changes whenever its content or mode does. Read when asked, never stored.
_Avoid_: diff entry, file change (the `file_change` item a harness reports is another thing)

**Diff Scope**:
*(Added 2026-12-03, [#1390](https://github.com/theagenticage/hercule/issues/1390).)* Which two states of a checkout a diff compares: `branch` (the branch's base against the working tree), `uncommitted` (the last commit against the working tree) or `commit` (one commit against its parent). A checkout's default is `branch` when a base can be found, else `uncommitted`.
_Avoid_: range, mode, base (the base is one side of a `branch` diff)

**File Diff**:
*(Added 2026-12-03, [#1390](https://github.com/theagenticage/hercule/issues/1390).)* One Changed File with its unified patch, or with the reason the patch is left out: it is binary or too large. Read when asked, never stored.
_Avoid_: patch (bare: the patch is one part of it), hunk

**`.workspaceinclude`**:
A file in a repo listing untracked paths, one relative path per line with `#` comments, that a fresh checkout takes from the resource's primary workspace on the same machine. An existing vendor convention Hercule reads, never Hercule configuration stored in a repo; whether it is read at all is a flag on the resource.
_Avoid_: include file, copy list

**Skill**:
One skill in the Skill Library: a folder with a `SKILL.md` and the files beside it, in the Agent Skills format, that a harness loads to learn how to do something. It is identified by its name, which is unique, and has a Skill Source, a current Skill Revision, and an available one when an update check found an update that waits. A Skill whose current revision is null exists only as a proposed Skill Revision and reaches no session. The built-in `hercule` skill, which every runner adds itself, is not a Skill: it is not in the Skill Library and its name is reserved. A message names a Skill with a Skill Reference.
_Avoid_: plugin (a Plugin extends Hercule, and Claude Code's plugins are a delivery route), command, prompt, prompt template (pi's prompt templates are User Material)

**Repository Skill**:
*(Added 2026-10-19, [#768](https://github.com/theagenticage/hercule/issues/768).)* A skill folder in a checkout of a session's workspace: `.agents/skills/<name>/` or `.claude/skills/<name>/`, with a `SKILL.md` in the Agent Skills format. It is a project file, not a Skill: it is not in the Skill Library, has no Skill Revision, and the runner lists it live from the checkout. Its name is `<checkout>:<name>`, and the composer writes it `$<checkout>:<name>`. Every session with a workspace has the Repository Skills of its checkouts. The UI marks one with a Repository badge. A message names it with a Skill Reference.
_Avoid_: repo skill, project skill, workspace skill, local skill, user skill (it is not User Material)

**Skill Revision**:
One immutable version of a Skill's files, identified by a hash of its content, so the same content always has the same hash. Its `origin` says how it arrived: `import` (the user imported it), `github` (an update check found it) or `session` (a session proposed it). A proposed Skill Revision is one a session filed that was never applied; it reaches no session until someone applies it. The revision itself holds no status: the Skill points at its current revision and at its available one. Every revision records who created it and when it was last applied.
_Avoid_: version (as a record name), skill package (reserved for the skills an Agent names, [#737](https://github.com/theagenticage/hercule/issues/737)), proposal (a Proposal is a Signal; say proposed Skill Revision)

**Skill Source**:
Where a Skill comes from: a folder in a public GitHub repository, at a branch or the default branch, which an update check reads; or an upload, which changes only when the user uploads a new version.
_Avoid_: origin (a Skill Revision's `origin` says how that one revision arrived), remote, upstream (as a record name)

**Skill Library**:
All the Skills, kept by the controller as its state and delivered to sessions on every runner by revision hash. Today every Thread gets every Skill; assistant sessions and workflow steps get none. *(Amended 2026-10-19, [#768](https://github.com/theagenticage/hercule/issues/768).)* A session's skills are its library skills, the Skills the Skill Library gave it at its start, plus its Repository Skills, which the Skill Library does not hold. Skills only: instructions, agents, commands and rules stay User Material. The UI calls it Skills.
_Avoid_: skill store, skill registry, skills folder (the folder on disk an import reads), User Material (skills left it)

**Skill Reference**:
*(Added 2026-10-19, [#769](https://github.com/theagenticage/hercule/issues/769).)* The token that names a skill of a session in the plain text of an input: `$name` for a Skill, `$<checkout>:name` for a Repository Skill. It counts at the start of the text or after whitespace, never inside code, and a trailing `:` or `-` is not part of the name. The desktop composer draws it as a chip. The text stays plain text everywhere it is stored and sent through the API; the runner finds the references in an input, keeps those that name a skill the session loaded, and translates them into what the harness understands. The names it translated are recorded on the `user_message` item as `skills`, and only those are drawn as chips in the transcript. A `$name` that names no skill of the session is ordinary text.
_Avoid_: skill mention, skill tag, skill token (as a record name), slash skill, skill command (a harness's command is what the runner translates a Skill Reference into)

### Coordination

**Edit Overlap**:
Two unfinished sessions edited the same file of one repository. It is observed from the edits the harnesses report, never declared by an agent. It is advisory: nothing is ever blocked, and the sessions are told and put into one Discussion. An edit counts while its session is unfinished: a Thread until it is Done or exits, an agent step's session until its Run ends, any other session until it exits. A resumed or reopened session counts again.
_Avoid_: lock, reservation, claim (a Subscription is a claim), conflict (bare: that is a merge conflict, or the `conflict` error code)

**Discussion**:
A shared place where sessions post to each other about one repository. An Edit Overlap opens one, or an agent or the user opens one on any subject. An Edit Overlap goes to the Discussion that lists its file, else to one where its sessions already meet, else to a new one. Its participants are the sessions that posted in it or that an Edit Overlap put into it; the user reads every Discussion. A Discussion is never closed, merged or deleted.
_Avoid_: thread (a Thread is a session), topic (a Topic labels Tasks; a Live Topic is a stream), message board, channel, chat, conversation (an assistant's exchange)

**Post**:
One message in a Discussion. Its author is a session, the user, a run's action step, a plugin, or the system (the controller), and the Post carries that author as its actor. A Post is never edited or deleted.
_Avoid_: message (bare), comment, reply

**Discussion Input**:
The Queued Input, with the source `discussion`, that the controller sends to tell a session about Discussions. When an Edit Overlap first puts a session into a Discussion, the input is steered into the session, once. A new Post is never sent when it is written: when a session's turn ends, the controller drafts one Discussion Input from what the session has not been told yet, and sends it after every other waiting input. It drafts none when the turn that ended began with a Discussion Input, so a session spends at most one turn on Discussions after each turn of other work. It never opens a turn on an idle session.
_Avoid_: alert (the Android app's notification), nudge (a live topic's invalidation), ping, notification

**Wiki**:
The set of Wiki Pages of one repository, which agents keep for the agents after them: general lessons about the repository that many agents need on many tasks, one page per subject. It is not a worklog, and no page is about one ticket. The repository's own docs win over it. The Wiki is not a record of its own.
_Avoid_: knowledge base, memory (an assistant's), docs, worklog

**Wiki Page**:
One page of a Wiki: a slug, a title, a one-line summary and a Markdown body. A write creates a page or updates one, and every write is a revision stamped with its actor and time. An update names the revision it read (`expectedRevision`), and a stale update is refused. A page is never deleted. One that no longer helps is **archived**, with who archived it, when and why: it leaves the listing and takes no update, is still read by its id, and can be restored.
_Avoid_: note (an assistant's memory has notes), article, document

### Infrastructure

**Controller**:
The always-on brain: holds all state, receives events, schedules work. The single source of truth; repos hold no Hercule config.

**Controller Daemon**:
The layer above the controller's domains (`apps/controller/src/daemon/`). Domains decide *what* happens; the controller daemon decides *where and how* it runs. It owns the wire to runners (it is the only module that sends frames to runners, and the only one that handles what they report, passing each result to the domain that owns it; the providers domain and `runner.refreshFacts` are the last exceptions, tracked in [#209](https://github.com/theagenticage/hercule/issues/209)), the fibers and process lifetime behind the ports domains declare, the ports that break a cycle between two domains, the drivers that run for the life of the controller, and boot. It holds a domain's orchestration only as the last resort for breaking a cycle in the domain graph. In prose it is always the **controller daemon**, never bare "daemon".
_Avoid_: "daemon" alone (that is a runner process), orchestrator, god service

**Runner**:
A daemon on a machine that executes sessions on the controller's behalf. Bare "daemon" means this process; the layer inside the controller is always the **Controller Daemon**.
_Avoid_: bare "daemon" for the controller daemon

**Reserved**:
A runner flag: a reserved runner hosts only work explicitly placed on it (named by the user or a workflow, resolved by the "local" alias, or following a workspace already there); placement fallback never chooses it. For personal machines that should never catch scheduled work.
_Avoid_: unreliable, personal (as a state name)

**Fleet**:
All runners enrolled with a controller, viewed as a collective.

**Runner Connections**:
The controller's live wiring to the fleet (`apps/controller/src/runners/connections.ts`): the volatile map of which runner is reachable through which socket, the queues that carry what machines report and what this domain changes itself (session traffic, fleet traffic), the stream of arrivals, and the outbound `tell` and `asked` over a connection. Addresses, envelopes, mailboxes - nothing durable here. Not the registry: the durable list of runners with their facts and status is the runners table behind `RunnerService`. The controller daemon is the only reader of what it carries in and the only sender of what it carries out (the providers domain and `runner.refreshFacts` are the last exceptions, tracked in [#209](https://github.com/theagenticage/hercule/issues/209)).
_Avoid_: presence (the old name), registry

**Runner Capability**:
A fact about a runner used for placement: a probed toolchain or a user-applied label.
_Avoid_: bare "capability" where the kind isn't obvious

**Runner Facts**:
The probed facts a runner self-reports about itself: OS and architecture, RAM, disk size, toolchains, and which harnesses are on PATH. Reported at hello, refreshed hourly with a report only on change, and refreshed unconditionally on demand via `runner.refreshFacts`.
_Avoid_: re-probe

**Runner Metrics**:
What a runner measures about its machine every minute, because it changes: free disk, available memory, and CPU use (the minute's average and peak). The controller keeps a history of them with the minute's session counts, for the Fleet graphs. The disk limit a runner's free disk is checked against is its **watermark**; the metrics are not.
_Avoid_: watermark (the old name of the report; now only the disk limit), readings, stats, telemetry

**Runner Problem**:
*(Added 2026-12-01, [#1116](https://github.com/theagenticage/hercule/issues/1116).)* Something wrong on a runner's machine that Hercule cannot fix by itself and the user can: the controller's local runner stopped, or a runner could not remove a folder. Part of the runner's record (`problems`). The runner reports the folders it could not remove; the controller records its local runner's exits itself. Each clears by itself once the cause is gone: the runner says hello again, or the folder is gone. The desktop app shows it as a red dot and says what it is on the machine's page. Not a Notification and not an audit entry.
_Avoid_: alert, fault, health, warning

**Promotion**:
Moving the controller to another machine by migrating its state bundle. A migration, never a live handoff; the old controller ends up sealed.
_Avoid_: failover, handoff

**Sealed**:
The end state of a controller that has been promoted away: it refuses to serve and answers callers with a signed pointer to the controller's new address.

**Data Root**:
The single directory holding everything the controller durably owns (database, packed secrets, future blobs). The unit that promotion moves; nothing in it references its own absolute location.

**Hercule Home**:
The one directory holding everything Hercule keeps on a machine: the Data Root, runner material state, logs, backups, and bootstrap config. `~/.hercule` by default. The Data Root moves with promotion; the rest of the home is machine-bound.
_Avoid_: install dir, config dir

**Service Unit**:
The one unit per machine that the OS supervisor keeps running: a launchd LaunchAgent on macOS, a systemd user unit on Linux. It runs `hercule serve` on the controller's machine and `hercule runner` on a runner-only machine, with the machine's Hercule Home. `hercule service` installs and manages it; `hercule runner join` installs it for a runner. The controller's local runner is the controller's child process and has no Service Unit of its own.
_Avoid_: daemon (that is a runner process), LaunchAgent or systemd unit as the general term, service file, supervisor (that is launchd or systemd)

**Harness**:
An agent program Hercule runs for a Session or a Text Generation: ~~Claude Code, Codex, pi~~ *(Amended 2026-11-25, [#1278](https://github.com/theagenticage/hercule/issues/1278).)* Claude Code, Codex, pi, Antigravity. Installed on runners; one harness can run the models of several Providers, and one Provider's models can run in several harnesses.
_Avoid_: provider (its name before [ADR 0048](./docs/adr/0048-harnesses-and-provider-accounts-are-separate.md)), CLI, agent (that is a configuration)

**Harness Definition**:
A harness's static self-description: identity, declared capabilities, and which Providers and Account Kinds it can run, and how. What a harness plugin registers; distinct from the running adapter.
_Avoid_: provider definition (the old name)

**Harness Adapter**:
The runner-side code that drives one harness for a Session, and once, non-interactively, for a Text Generation, and reports what happens as normalized events.
_Avoid_: provider adapter (the old name)

**Provider**:
The company that serves models and bills for them: ~~Anthropic, OpenAI, OpenRouter, Z.ai, OpenCode, MiniMax~~ *(Amended 2026-11-25, [#1278](https://github.com/theagenticage/hercule/issues/1278).)* Anthropic, OpenAI, Google, OpenRouter, Z.ai, OpenCode, MiniMax. A provider plugin declares its Account Kinds, how to read an account's Model Catalog and Account Usage, which harnesses each kind may run in, and its Default Selection. Integrations like GitHub are event sources, not providers.
_Avoid_: vendor, model source, backend; provider for a harness (the meaning before [ADR 0048](./docs/adr/0048-harnesses-and-provider-accounts-are-separate.md))

**Account Kind**:
One way to hold an account at a Provider: an API key, a subscription signed in on each machine, or a subscription token Hercule holds for every machine. A provider declares its kinds and the setup steps each takes.
_Avoid_: sign-in method (wording for the user only), auth type, plan

**Provider Account**:
One account at one Provider, of one Account Kind, named after its provider with an optional label: "Anthropic", "Anthropic · Work". It pays for the models; a Session, an Agent and the Text Generation Model name one, with a model and optionally a harness. One account is one person at the provider, on every machine it is signed in on.
_Avoid_: account (bare; reserved for a future Hercule user concept), provider instance (the retired concept it replaces), connection (an external account for events and actions), wallet, model source

**Harness Home**:
The folder one harness runs in for one Provider Account on one runner: its login, its settings and its own session files. Kept apart per account and per harness, and never moved once used.
_Avoid_: provider home (the old name), config dir

**Model Catalog**:
The models one Provider Account may use, as last read for it, each with the date it was first seen.
_Avoid_: catalog (bare; that is the plugin catalog), model list

**Default Selection**:
The models a Provider Account brings into a Model Profile when it joins one: the provider's current models as its catalog source lists them, or none for a provider with hundreds. A model that newly enters it is announced as new. *(Amended 2026-11-25, [#1278](https://github.com/theagenticage/hercule/issues/1278).)* A provider may also say that only the current models of one maker enter it. Google does, because it resells models of other makers and its menu starts with Google's own.
_Avoid_: featured models, recommended models

**Model Profile**:
A named menu of models for the composer, picked from the Provider Accounts: accounts in order, their models in order, the harness each runs in, and a default entry. An account may sit in several profiles, and a Project may name one.
_Avoid_: profile (bare; Permission Profile and Settings › Profile exist), wallet, model set, preset

**Account Usage**:
What a Provider Account has used of its limits or credit, as last reported for it: usage windows with their reset times, or a credit balance, each with the time it was read. Never an estimate.
_Avoid_: quota, rate limit (one reason a window fills), token usage (a session's tokens)

**Secret Field**:
A credential an Account Kind asks for at setup, such as an API key: a Secret owned by the Provider Account, entered through a masked input, hidden on every read, and decrypted only as a frame to a runner is built.
_Avoid_: API key field, pi key, credential field

**Access Mode**:
The session-level permission axis a harness adapter enforces: approval-required, auto-accept-edits, auto, or full-access. A fixed vocabulary; per-harness support is declared, and a mode a harness lacks is substituted before the session starts by a hardcoded fallback chain that only ever moves to a less permissive mode, never silently.
_Avoid_: permission mode (vendor term), runtime mode

**Capability Snapshot**:
What one runner found out about one Provider Account in one harness: whether it is signed in and as whom, and the models it lists. Never obtained by creating or mutating a harness conversation. *(Amended 2026-11-25, [#1278](https://github.com/theagenticage/hercule/issues/1278).)* One exception may be needed: Antigravity's probe opens a conversation, sends no prompt and closes it, if `agy` lists its models in no other way.
_Avoid_: provider status

**Text Generation**:
One model call made on a runner: instructions, one input and an output schema go in, and a value that matches the schema comes out. It has no tools, no workspace, no transcript and no turn, and it is not a Session: it has no Session row and takes no session slot. Code inside the controller asks for one, such as for a Thread's title or a Task Summary, and so does a workflow's text generation step, as its run; agents never do.
_Avoid_: completion, LLM call, one-shot session, prompt (for the whole call), text gen

**Text Generation Model**:
The Provider Account and model, and optionally the harness, every Text Generation runs on, set by one controller setting: Automatic (the first account, in the order accounts were added, that can run now, whose harness makes text generations, and whose provider suggests a small model), one model the user chose, or Off. A chosen model never falls back to another.
_Avoid_: utility model, small model, cheap model, title model

**Purpose**:
What a Text Generation is for, such as `thread.title`, held qualified by its caller as `sessions/thread.title`. Only a name, written into the record: there is no registry, and the model never sees it.
_Avoid_: use case, kind (that is an event's), task type, job

**Channel**:
A chat surface Hercule speaks through (Discord, Slack). The web channel is the built-in one: the web app's own conversation with an assistant, with no Connection or plugin behind it.

**Live Topic**:
A named stream a connected client watches over its live connection: a session transcript, the event feed, notifications. A client viewing concern only; not a Subscription, which is a domain claim on events held by a run or session.
_Avoid_: subscription (reserved for the domain concept)

### Extension

**Plugin**:
A self-contained unit of functionality that extends Hercule by requesting plugin capabilities and registering contributions. The structuring principle of v1: channels, event sources, harnesses, providers, and workflow actions are all built as plugins.
_Avoid_: extension, addon, integration

**Extension Point**:
A typed slot plugins contribute into. The v1 set is fixed: harness, provider, channel, event source, ~~workflow action.~~ *(Amended 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)* workflow action, MCP server. Plugins cannot define new extension points.
_Avoid_: hook

**Contribution**:
A named thing a plugin provides into an extension point, referenced by its qualified id across the system: a workflow step names an action contribution, an assistant binds to a channel contribution. Registered in code, never listed in the manifest.

**Qualified Id**:
The identity of a catalog contribution: `<pluginId>/<word>`, where the plugin declares the bare word and the host prefixes its plugin id (`github/github`, `github/pr.merge`, `discord/discord`). Unique by construction, so two plugins may declare the same word; never parsed to find the owner. Not an event kind (`github.issue.opened`) and not an operation (`task.create`), which are namespaced their own way.
_Avoid_: namespaced id, fully-qualified id (reserved for External Ref), type (bare)

**Plugin Capability**:
A named slice of the host API a plugin requests in its manifest and is granted at load, scope-style. What a plugin may *call*, as opposed to a contribution, which is what it *provides*.
_Avoid_: bare "capability" where the kind isn't obvious; scope, permission

**Host API**:
The surface a plugin programs against: capability-sliced services handed to the plugin at load. A plugin never reaches controller internals directly.

**Manifest**:
A plugin's static self-description: identity, host API version, requested plugin capabilities, config schema. Deliberately coarse; contributions are not in it.

**MCP Server**:
*(Added 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)* A record on the controller: a remote MCP server that offers tools to sessions, and what it is reached with: a plugin's Connection, or its own sign-in when the user added it by URL. A plugin registers the server of its service as a contribution, and the record exists once the user switches it on. It knows nothing about projects or threads. A Project names the MCP Servers a new thread starts with, and a session keeps its own list.
_Avoid_: tool server, connector, integration. Not the MCP Gateway.

**MCP Gateway**:
*(Added 2026-11-20, [#1207](https://github.com/theagenticage/hercule/issues/1207).)* The controller's one MCP endpoint, `<controller>/mcp`, that the harness of every session on a runner and harness that support it is given as its one MCP server, with the session's own Session Token. It answers with the tools of the session's MCP Servers and forwards each call with a credential the controller holds, so no vendor token reaches a runner.
_Avoid_: proxy, bridge. Not an MCP Server (a record it serves from).

### Automation

**Connection**:
A core-owned, named link to one external account: a plugin-defined type, by its qualified id, plus label (the external account's name unless the user names it, at setup or later), credentials, and status (e.g. `gmail/gmail`/"work"). Event ingest runs per connection, every event is stamped with its connection, and outbound actions name the connection they act as.
_Avoid_: account (reserved for a future Hercule user concept), instance

**Event Source**:
An origin of external events. GitHub and Gmail are event-source plugins in v1; cron, manual, and platform events are emitted by the core into the same pipeline.
_Avoid_: integration, provider

**Platform Event**:
An event emitted by the controller itself rather than an external source (`run.completed`, `run.failed`, `run.cancelled`, `task.created`, `task.updated`, `task.entityChanged`). `task.entityChanged` carries a Fact: it is emitted once for each live Task that links a thing whose lifecycle changed, and it is the one platform event about a linked thing rather than about a row. Flows through the same pipeline as external events and is routed like them, so triggers and subscriptions can wait on it. An audit entry sits in the same log but is never routed, and is not a platform event.
_Avoid_: internal event, system event

**Core Kind**:
An event kind the core declares rather than a plugin: `cron.tick`, which the Scheduler emits for cron triggers, and the kinds of the Platform Events. A trigger on a core kind names no Connection, because its events arrive through none. No trigger names `cron.tick`: a cron trigger writes a Schedule instead, and each tick reaches only the cron trigger it was emitted for. No plugin can declare a kind with the name of a core kind.
_Avoid_: built-in kind, system kind, internal kind

**Event**:
A fact that happened, emitted by an event source ("issue #42 was labelled ready-for-agent").

**Feed**:
A named poll cadence an event-source contribution declares (`notifications`, `repos`, `checks`): the plugin declares the numbers, the core runs one timer per connection per feed. A push-driven source declares none.
_Avoid_: poller, loop

**Enrichment**:
Post-ingest amendment of an event's `system`, `url`, or `refs` (append-only) by a sender rule or the triage agent. Gives the Event Router one more idempotent look at that event; never re-delivers to consumers that already fired.
_Avoid_: editing events, reprocessing

**Event Router**:
The one consumer of the event log. It walks the events past its own durable cursor, tests each one against every routing table, and calls the table's write for every route whose condition holds. It carries nothing to anyone: a delivery reads the rows a table wrote. One consumer and one cursor, so a restart re-delivers nothing and drops nothing.
_Avoid_: matcher, dispatcher, event bus

**Routing Table**:
The routes one kind of destination owns: one per live session-held subscription, one per live run-held subscription, or one per start trigger of an enabled, valid workflow that is active or paused by the breaker. Prepared inside the routing transaction, so a subscription created or cancelled while a pass runs is wholly before it or wholly after it.

**Delivery**:
The downstream consumer of one kind of row. It reads its own rows, whoever wrote them, and acts on the ones that can act now; idempotent, so a crash between a write and its delivery loses nothing.

**Matched Input**:
The Queued Input the Event Router writes for a holder session when a route's condition holds, marked with the subscription and the event. Unique per that pair, so a second pass over the same event writes nothing.
_Avoid_: wake-up (keep that word for the one a restart lost, in text a person reads)

**Trigger Effect**:
One start trigger's match on one event, holding the inputs the trigger mapped from it. The Event Router writes it `pending`, or `held` when the trigger's Spawn Bound is spent; a delivery turns the oldest `held` rows into `pending` as the bound's window has room. A delivery starts the run of a `pending` row later, in a transaction of its own, and marks it `spawned` with the run's id and the time, or `discarded` when its event was pruned, or the user paused its trigger, or the trigger is gone, or its workflow was disabled, before then, or when its start died of a bug. Resuming a trigger with `discardHeld` marks its `held` rows `discarded`. So a routing pass only writes rows and never waits on a run. Unique per trigger and event, so a second pass over the same event writes nothing.
_Avoid_: pending run (the run does not exist until the effect is delivered)

**Expression**:
A CEL source stored on a subscription or a trigger and evaluated against one event, or against a run's inputs and steps, answering whether it matches or producing a value. Checked when it is saved, and evaluated against the context it is handed and nothing else. `condition` is the stored field on a subscription; the concept is an expression.
_Avoid_: rule, predicate string

**Workflow**:
A named, stored, editable source of execution plans. Owns its triggers; can be as small as one trigger plus one action. It declares typed inputs, and one may take an External Entity (an *entity input*: the value is its External Ref, with the signal kinds the workflow answers), so the workflow can be handed a card from the Inbox. Editing a workflow never affects in-flight runs. A stored workflow is **invalid** while it no longer validates because a plugin, Agent or Connection it uses changed after it was saved, or because a newer controller checks it more strictly: its triggers start no runs until it validates again.
_Avoid_: recipe

**Shipped Workflow**:
A workflow the core installs at boot with its source written in code, such as `card-in-review` and `card-landed`, which move a card when a Fact arrives. It is an ordinary workflow once installed: listed, editable, and it can be disabled or deleted. It is installed once per key (`shipped_workflows`) and never upgraded: an edit is never overwritten, and a deleted one never comes back. Who owns a shipped workflow is still open (#502).
_Avoid_: default workflow, template, built-in (a **Built-in Action** is an operation a step calls), system workflow, preset

**Trigger**:
A workflow's rule for when events enter it. Two kinds: a start trigger (static condition, spawns a new run) and a signal trigger (condition shape plus correlation key; a source node of the graph that fires its outgoing edges each time a matching event reaches the live run). What a trigger fires on is its `on`: an Event Selector, or for a start trigger a Schedule. A start trigger whose `on` is a Schedule is a **cron trigger**. Lives inside the workflow, not as a standalone routing entity.
_Avoid_: rule, hook

**Event Selector**:
The `on` of a trigger that fires on events: an event kind, the Connection selection (a Connection id or `any`, absent for a core kind), and an optional filter expression over `event`. Every signal trigger has one; a start trigger has one or a Schedule.
_Avoid_: trigger source, source (an Event Source is where an event comes from; the selector says which events a trigger accepts)

**Schedule**:
The `on` of a cron trigger: a five-field cron expression and an optional timezone, the user's timezone setting when absent. It has no filter, because the cron expression already sets when it fires. When it comes due, the Scheduler appends a `cron.tick` event through the one pipeline, and that event starts the run.
_Avoid_: cron job, timer, `cron.tick` trigger (no trigger names `cron.tick`)

**Step**:
One node of an execution plan's graph. Three kinds in v1: an action step (calls a Workflow Action), an agent step (drives a session and may declare an output schema for the graph to route on), and a text generation step (makes one Text Generation and declares the output schema it routes on). A step may be re-entered; each entry is an **iteration**.
_Avoid_: stage, job

**Iteration**:
One entry of a run into a step, numbered 1, 2, 3 in the order the run came to it. A loop, or an *any* join whose edges fire more than once, gives a step several iterations. Each iteration has its own step record, and `steps.<id>` in an expression reads the latest one that finished.
_Avoid_: retry (a run never retries a step), turn (a turn belongs to a session)

**Step Record**:
What one step, or one signal trigger, did in one iteration of a run: its status, times, output or error. Created `pending`, then `running` and `completed`, `failed` or `cancelled`, or `skipped`. Its status only moves forward: a step that runs again gets a new record. A signal trigger's record is written `pending` by the Event Router when an event matches, and the run marks it `completed` as it fires the trigger's edges.
_Avoid_: step run, step instance

**Workflow Action**:
What an action step calls: one piece of work with a declared input and output, in the action catalog. A plugin declares one under a bare word and it is named by its qualified id (`github/pr.merge`); the core declares the Built-in Actions. A step writes the action's input as `params`, and the action's answer is the step's output. A step cannot name the action of a plugin that does not run.
_Avoid_: action (bare, where a Bound Action could be meant), tool, command, task (reserved for Task)

**Built-in Action**:
A Workflow Action the core declares: an operation of the public API, with the operation's id (`task.create`), an input drawn from the operation's input, and the operation's output, so a step reaches nothing that an API request cannot. Owned by `core` in the catalog and never disabled.
_Avoid_: core action, native action, system action

**Controller Action**:
A Workflow Action that runs on the controller, with the run's context. Every plugin action is one, and so is every Built-in Action that is an operation.
_Avoid_: server action, local action

**Workspace Action**:
A Workflow Action that runs on the run's runner, in the run's workspace, such as `git.commit`. Built into the runner in v1; the controller keeps its catalog entry. It runs commands as argument lists, never as shell strings.
_Avoid_: runner action, remote action, exec

**Workspace Step**:
A step whose work happens on the run's runner: an action step that calls a Workspace Action, or an agent step, whose session runs there. The run is pinned to its runner when its first workspace step starts, and the runner reports how each workspace step ended.
_Avoid_: remote step, runner step

**Step Key**:
The triple `(runId, stepId, iteration)` that names one iteration of a step. Every delivery of a Workspace Step and of its outcome is idempotent by it, so either side can send it again after a restart. An agent step's prompt is the exception: it is never sent again once it may have reached the harness, because a second turn could repeat what the first one did. The runner sends the step's result when the turn ends. When the prompt goes unanswered, the controller asks the runner for the result at once, or when the runner reconnects. The request waits behind the prompt on the runner, so it never overtakes it.
_Avoid_: step id (bare, which names the step, not the iteration)

**Entry Step**:
A step where a run begins: a step with `entry: true`, or a step that no edge leads into. A run starts every entry step. A step that only a signal trigger leads into is not one, because it waits for its signal. A workflow in which an edge leads into every step needs `entry: true` on the step where a run begins.
_Avoid_: start step, root step, first step

**Join**:
How a step with several incoming edges behaves: an *any* join runs a new iteration for every incoming edge that fires (the default); an *all* join runs once, when no incoming edge can fire any more and at least one has fired.
_Avoid_: gateway, barrier (for the any case)

**Skip**:
A step not run because its author-written condition was false when its step record would have started; the record ends `skipped`. A skipped step has no output, and its outgoing edges are evaluated as if it had completed, so the steps after it are written to expect that.
_Avoid_: bypass

**Terminal Step**:
A step whose completion completes the run, ending whatever else is still running or waiting. Its output is the run's output. A skipped terminal step does not end the run.
_Avoid_: end node, exit

**Subscription**:
A live, correlated claim on future events, held by a run or a session ("deliver events about PR #87 to me"). The runtime instantiation of a signal trigger, or registered directly by a session. Dies with its holder.
_Avoid_: watch, listener

**Spawn Bound**:
A trigger's limit on how many runs it may spawn per window. Exceeding it trips the trigger into a paused state with its matched events held visibly for user review; never a silent drop. A trigger whose source sets none takes the default from Settings > Bounds. The **breaker** is what trips it: it pauses the trigger with `pausedBy: breaker`, which still matches events and holds them, unlike a pause by the user, which drops them. A **held event** is a matched event waiting, as a `held` Trigger Effect, for the user to resume the trigger.
_Avoid_: rate limit (bare), throttle

**Notification**:
A persisted message from Hercule to its user about Hercule itself ("run failed", "trigger paused", "agent needs a decision"), shown in Check-in and never on the Inbox. Produced by the core, by workflow notify steps, by sessions, or by plugins; always recorded centrally, with delivery through channels decided by the core, never claimed by plugins. A decision stays open until its question is answered, wherever that happens, and is withdrawn when the question stops existing; nothing else about it ever changes.
_Avoid_: alert, ping, notice (a conversation message saying an assistant could not answer); signal (what asks the user for a move is a **Signal**, its own record)

**Bound Action**:
One choice laid out for the user on a decision Notification or a Signal, ready to run: a label, an optional note from whoever laid it out, and at most one operation whose input is already filled in and frozen ("bound"). Laying it out does nothing. Only when the user picks it does it run, as the user; the pick is the user's answer. A choice with no operation (Dismiss, Done) closes the item and runs nothing. Each choice shows a **Describe Line**, written by the core, saying what the click will do. An operation can be bound only where it declares itself usable (`notification.answer`, `signal.answer`).
_Avoid_: answer (that is the user's pick, not the choice), proposed operation, button, callback, quick action

**Describe Line**:
The line the core writes under a Bound Action to say what taking it does to the system ("Start a run of *Bugfix*", "Send *continue* to session *Design ordering module*"), built from the frozen operation with the current names of what it acts on. The producer never writes, changes or hides it; that is what makes the user's choice an informed one.
_Avoid_: summary, preview, action description (the producer's own `description` of what an answer means)

**Intake**:
Which events can become something for the user to deal with: which event kinds triage may read, and which signal kinds are on. The plugin sets both per kind, with your overrides for the plugin and per Connection. The events triage may read are Intake's events (`event.query --intake`); the full event stream is never shown to triage. The API keeps the word (`plugin.updateIntake`, the `intake` field of a Connection), and the UI shows these settings in Settings › Signals. *(Amended 2026-11-21, [#1243](https://github.com/theagenticage/hercule/issues/1243).)* The Intake screen is retired: To do, Later, Done, Everything and Tracking are deleted. A Signal about an External Entity is seen on the Inbox; a Signal with no entity is reachable with `hercule signal list` only, until follow-up [#1246](https://github.com/theagenticage/hercule/issues/1246) gives it a place on the Inbox.
_Avoid_: command center, dashboard; Intake for a screen or a list the user works through (retired: the Inbox is that place); To do, Later, Everything and **To do clear** as screens or states (retired with the Intake screen); "considered for Intake" (retired: an event kind is *available to triage*, a signal kind is *on* or *off*)

**Inbox**:
The desktop page of everything out there that concerns the user, before they take it on: External Entities with a current Concern, an open signal or a live Task, as one list of rows with a pane beside it. What is on it is worked out on read, and its sidebar number counts what has a clock on it. A Task taken from a row is an ordinary Task on Work. Things that are linked to each other, by a source or by the user, are drawn together as one group, named after the group's most lasting thing; the UI says Link, never "bundle". A signal that lands while the page is open waits behind a bar and never moves a row. *(Amended 2026-11-21, [#1243](https://github.com/theagenticage/hercule/issues/1243).)* It is where the user sees the Signals about an External Entity; the Intake screen that listed every Signal is retired. A Signal with no entity has no place on it yet.
_Avoid_: Intake (the settings for which events triage may read), To do, queue, feed, notifications; "inbox zero" (the Inbox's own empty page is the sunrise)

**Signal**:
Something put in front of the user because a move is asked of them: a review request, a mention, an email that asks something of them, or work an agent prepared. Someone or something is waiting on the user; they may answer it, mark it done, or let it be. A plugin declares its own signal kinds and the core raises them from its events; the core's kinds (`proposal`, `offer`, `unsure`, `fyi`) are raised by workflows, assistants or the core itself. It leaves the moment the user makes their move, or when none is asked of them any more; never when the work behind it finishes. A Signal about an External Entity attaches to it by its thread ref, on read, and shows on the Inbox with that entity: one record, one resolution. *(Amended 2026-11-21, [#1243](https://github.com/theagenticage/hercule/issues/1243).)* A Signal with no entity (the core's kinds, and any signal whose entity is missing or cannot be read) has no place on the desktop for now: it is reachable with `hercule signal list` only, until follow-up [#1246](https://github.com/theagenticage/hercule/issues/1246) gives it a place on the Inbox. The Signal can end while the entity stays, and acting on the card (taking it on, dismissing it) ends no Signal it did not answer. Its own record, never a Notification.
_Avoid_: ask, item, request (a Permission Request or an agent's request); "signal" for any incoming event (that is an **Event**; a signal trigger is a workflow concept)

**Block**:
One part of a Signal's body: data a producer fills, drawn by each app in its own way.
_Avoid_: widget, card, section

**Snooze**:
Retired. *(Amended 2026-11-21, [#1243](https://github.com/theagenticage/hercule/issues/1243).)* *(Amended 2026-12-05, [#1474](https://github.com/theagenticage/hercule/issues/1474): Rogier asked for snoozing a Thread, which is **Snooze (Thread)** below.)* Snoozing hid an open Signal from Intake's To do until a chosen time. It went with the Intake screen, and a Signal that was snoozed is live again. Nothing hides a Signal for a while any more; Not urgent, which lowered a Signal's priority, is retired the same way.
_Avoid_: Later, Not urgent, remind me, defer, park

**Snooze (Thread)**:
A Thread the user hides from the sidebar until a chosen time, or until it has news: its agent ends a turn, or it opens a Request (`session.snooze`, `snoozedAt` and `snoozedUntil` on the session). News ends the snooze at once, because the controller clears all three fields (`snoozedAt`, `snoozedUntil`, `snoozeId`) when a turn ends (or the session exits in the middle of one) or a Request opens. News on one session wakes every session snoozed in the same request (`snoozeId`: the id one snooze call shares; sessions with the same id wake together), so a group never stays hidden because one member's news left the group. A chosen time that passes is not cleared; clients treat a snooze whose `snoozedUntil` is past as over. A session with an open Request cannot be snoozed, because the question must not be hidden. Not the retired Signal snooze above. *(Added 2026-12-05, [#1474](https://github.com/theagenticage/hercule/issues/1474).)*
_Avoid_: Later, remind me, defer, park, mute, hide (a snoozed Thread comes back by itself; Done and Archived do not)

**Pinned (Thread)**:
A Thread the user keeps in the Pinned section of the desktop sidebar and of the Android app's Threads tab, below Waiting on you (`session.pin`, `session.unpin`, `pinnedAt` on the session). The section is in the order the Threads were pinned, and a pinned Thread stays in it while its agent works. Pinning a row pins every Thread that shares the row. Snooze and Done outrank a pin without removing it: the Thread goes to that shelf, and is back in Pinned when it wakes or is reopened. Only the user pins, and only Threads.
_Avoid_: favourite, star, bookmark, sticky

**Screener**:
The shipped, editable workflow that reads one event when a signal kind's rule answers *undecided*, and decides whether it becomes a Signal of that kind, using the guidance the kind declares. Unlike Triage, it sees one event at a time, and it writes no content: the signal's body comes from the plugin.
_Avoid_: filter, classifier

**Screening**:
One request for the Screener to decide whether one event becomes a signal of one kind, and the decision it gets.
_Avoid_: review, check

**Ignore Rule**:
The user's rule that keeps signals of one kind, with given field values, from being raised ("review requests from dependabot in webshop"). Made by the user with `hercule ignore-rule create`, or accepted from a suggestion Hercule offers after the user marked several such signals done without answering (an `offer` Signal, answered with the CLI). Never edited, only deleted; always listed in Settings › Signals, where it can be deleted. *(Amended 2026-11-21, [#1243](https://github.com/theagenticage/hercule/issues/1243).)* The desktop no longer makes one from a signal, and Everything, which showed the events a rule caught, is retired.
_Avoid_: filter, mute (a Notification delivery setting)

**Handoff**:
Handing work to an agent, as the user, with the work put on a Task. It starts one of two ways. From a thing on the Inbox, it is the user's pick of a workflow on the thing (its *workflow offers*, not an Offer): it ends only the open signals of the kinds that workflow answers, and continues the active Task of the thing's ref, or creates one. From a Signal, it is the user's pick of a Hand to an agent answer (`signal.handOff`): it resolves the signal and continues the active Task of the signal's thread ref, or creates one. *(Amended 2026-11-21, [#1243](https://github.com/theagenticage/hercule/issues/1243).)* The desktop no longer offers the second way, because the Intake screen is retired; the CLI and stored answers still take it. The Task's provenance records it as one entry naming the run it started, and the signal too when it came from a Signal's answer. A handoff from the Inbox can be taken back (Undo) only while nothing of its run has started and nothing has joined or moved the Task. Each handoff is one leg of the Task's trip: its run and that run's re-runs. A run started any other way is not a handoff.
_Avoid_: delegation, dispatch; "handoff" for a Migration

**Tracking**:
Retired. *(Amended 2026-11-21, [#1243](https://github.com/theagenticage/hercule/issues/1243).)* Tracking was the section at the foot of Intake's To do that listed the Tasks the user handed off from Intake. It went with the Intake screen. A Task handed off from the Inbox is an ordinary Task on Work.
_Avoid_: Tracking for any view of Tasks; follow-up (the harness's word for queued input), out with agents, handed off

**Handling**:
Retired. *(Amended 2026-11-21, [#1243](https://github.com/theagenticage/hercule/issues/1243).)* A handling was what came of an event in Intake (raised a signal, ended one, caught by an Ignore Rule, and so on), worked out on read and shown on Everything as "What came of it". It went with Everything.
_Avoid_: handling, stamp, outcome (a resolved signal's line), result

**Proposal**:
A `proposal` Signal: work an agent prepared and asks the user to accept or dismiss. No Task exists until the user accepts; Accept creates the Task and leaves it in the backlog, and starting it is a separate act. Dismiss runs nothing.
_Avoid_: suggestion, recommendation, candidate; "a Task labelled `proposed`" (retired)

**Offer**:
An `offer` Signal: an immediate action proposed with no task behind it ("merge these three dependency bumps"), raised by triage or by Hercule itself (an Ignore Rule suggestion). Decided by its actions alone; leaves nothing when dismissed.
_Avoid_: quick fix, shortcut, suggestion

**Topic**:
A label that groups Tasks: a Connection may carry a topic its events file into, and triage puts a topic on the Task a proposal would create (the connection's when it has one, unless the content says otherwise). A new Connection starts with none. User-defined; a label, never a domain state.
_Avoid_: category, area, folder

### Office

**Overview**:
The place in the desktop app where the user sees all their work at once. It has two views, the Office and Work, and one pill names the place and switches between them. The sidebar's Overview row opens the view used last. Not the Office's camera button, which flies back to the whole building and reads "Whole office".
_Avoid_: dashboard, home; "overview" for the Office's camera button or for a camera position

**Work**:
The view of the Overview that draws every unfinished Task as a card, placed by Stage in a lane for each Project. A view, not a record: the cards are Tasks, and nothing is stored as a board. What a card shows (a Thread's open question, a failed run, a working session) is decided on the controller. The sidebar's section is headed Work too, and the view is only ever a tab in the Overview's pill.
_Avoid_: board as a record name, kanban

**Rail**:
*(Added 2026-12-19, [#1660](https://github.com/theagenticage/hercule/issues/1660).)* The column of tiles along the left edge of the desktop sidebar, the same on both of its faces. Its Work and Threads tiles choose the face; under them sit the tiles the user pinned, in the user's order (`ui.sidebar.rail`): Projects and Work pages, the Inbox's to begin with. A Project's tile zooms the Threads face in on that one Project, over the sidebar's saved Projects filter (`ui.sidebar.projects`). The zoom is not saved, and pressing the tile again or changing the filter ends it. ⌥⌘1 to ⌥⌘9 press the tiles by position. Not the Inbox's own column of saved queries.
_Avoid_: dock, sidebar tabs, face switch (retired with the rail); a selection of several Projects on the rail (that is the Projects filter)

**Office**:
One of the two views of the Overview. It shows the user's sessions as characters at work in one 3D place: each session at a desk in a room, queuing at the user's desk while it has an open Request. One view, whatever its Office Map makes it look like.
_Avoid_: virtual office, floor view, scene; overview (the place with the Office and Work, see Overview)

**Office Map**:
The description an Office is built from: its fixed rooms and their furniture, what a wing and a room stand for, and the named rule by which the place grows as sessions arrive. A bureau, a tower and a cave are different office maps of the same Office; inside the Office the UI says "map".
_Avoid_: map (bare, outside the Office), level, floor plan, layout, variant

### Phone

**Alert**:
An Android notification the phone app posts about an Assistant: an open Request waiting on the user, or a new message in its main Conversation. A Thread has no alert: its Live Update is its one notification. The phone decides alerts itself from the live lists of sessions and Conversations, as the desktop app decides its native notifications. An alert is never a Notification: the controller does not record it, and the phone never reads Notifications. It is never a Notice either. An assistant has at most one alert, and it is removed once nothing it shows waits any more. Android's own classes keep their names (`Notification`, `NotificationCompat`); only the phone's own code says alert.
_Avoid_: notification (bare; Hercule's central message to its user), push, ping, notice

**Live Update**:
Android's promoted ongoing notification, which the phone app posts for every Thread waiting on the user, and for the followed thread while it works: a track of the turn's done steps, the thread's face, a short text, and the Request's answers when one is open. Several can exist at once, one per Thread. It is the Thread's one notification, so a Thread gets no alert. Android's word, used as Android uses it.
_Avoid_: live activity (the iOS term the book's lock screen draws), ongoing notification (bare), Now Bar card, progress notification

**Followed Thread**:
The one Thread the phone app watches closely: the Thread open on screen, or else the Thread that was followed before. It stays followed while it works or waits on the user, or while it is on screen. Unlike any other Thread, it shows a Live Update also while it works, not only while it waits. Opening another Thread follows that one instead. Not an Active Thread: every Thread on the controller is an Active Thread, and only one is followed, on one phone.
_Avoid_: active thread (any Thread that exists on the controller), current thread, pinned thread, watched thread, subscription (a claim on future events held by a run or a session)
