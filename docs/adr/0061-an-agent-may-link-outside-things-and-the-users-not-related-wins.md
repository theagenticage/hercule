# 61. An agent may link outside things, and the user's "Not related" wins

Date: 2026-12-12

## Status

Accepted by [Triage, slice 1 (#1184)](https://github.com/theagenticage/hercule/issues/1184), part of the Triage map [#1176](https://github.com/theagenticage/hercule/issues/1176). Rogier delegated the calls of this slice to its coordinating session on 2026-12-12. This ADR records the rationale for what this slice ships, in place of the document rewrite that [#1183](https://github.com/theagenticage/hercule/issues/1183) asked for. The acceptance criteria are on its pull request, and the permission rules are executable tests. Amends [ADR 0054](./0054-external-entities-are-durable-records-kept-true-by-polls.md), which carries a dated note: a claim from an agent now joins too. Keeps [ADR 0022](./0022-proposing-is-not-doing.md) and [ADR 0040](./0040-intake-holds-signals-notifications-are-hercules-own-messages.md) whole: a link is not work, and this slice creates no Task.

## Context

The Inbox draws things that a source or the user linked as one group ([ADR 0058](./0058-the-inbox-is-a-list-queried-on-the-controller-over-fields-plugins-declare.md)). A pull request, the Sentry issue it fixes and the ticket that asked for it arrive from three systems, and often no system links them. The user links them by hand today, one pair at a time. Triage ([#1176](https://github.com/theagenticage/hercule/issues/1176)) wants an agent to do that before the user looks.

Until now a link was the user's alone: `externalEntity.link` and `externalEntity.unlink` refused every session and run. The facts that shaped the change:

- **A wrong link hides work.** A grouped thing stands under its group's label. An agent that links two unrelated things moves one of them out of sight, so the user must see who linked a pair and be able to take it back in one act.
- **An agent's judgment is weaker than the user's.** When the user says two things are not related, an agent that reads the same text next run would link them again. The user would fight the agent.
- **An agent reads outside text.** Titles, descriptions and comments are written by anyone who can open an issue. A session that may link reads text that may try to steer it. The grant is the hard limit. What the session is told to do is a softer one.
- **A Thread runs as the user's general helper.** The seeded `unrestricted` profile is what most Threads run under. A Thread that regroups the Inbox as a side effect of other work would surprise the user.

## Decision

1. **An agent's link is a claim of its own type, `agent`.** It sits between `person` and `text` in firmness, and it joins and groups like a `person` claim. It is stamped with the session that made it (`session:<id>`) and keeps the id of the Agent the session ran as (null for a Thread), so the Inbox names who linked the pair ("Triage linked these") after the session is pruned. It has no foreign key: a deleted Agent leaves its links, which then read as an agent's. One agent claim per pair and direction is kept, whichever session made it.
2. **Linking is the grant `entity.link`, and only the user gives it.** A session may link and unlink when its profile holds `entity.link`. The grant is in `GRANTS_ONLY_THE_USER_GIVES`, so the seeded `unrestricted` profile does not hold it, and no session can give it to another. A run is refused: a step acts as its session, and a run actor has no profile to hold the grant.
3. **A session takes back only an agent's link.** An unlink by a session deletes the current agent claims of the pair and nothing else. A link the user made, or one a source reports, stays.
4. **The user's "Not related" wins.** When the user unlinks a pair that an agent linked, the agent claim is kept with the state `refused`. A refused claim joins nothing and is never read as a link. An agent that links the pair again writes nothing, and the answer names the pair in `refused`, so the agent learns the user decided. The user takes it back by linking the pair again, which is what Undo after "Not related" does: the agent's claim is current again and no `person` claim is written, so the pair reads "<Agent> linked these" as it did.
5. **The Inbox shows the difference.** A pair linked by an agent reads "<Agent> linked these", and its button reads "Not related". A pair the user linked keeps "You linked these" and "Unlink". Both buttons are in the group pane and in the Linked section of a thing's pane, because an agent may link an Inbox thing to one outside the Inbox, and that thing has no group pane. The CLI's `entity group` prints `agent <name>` beside such a pair.

## Considered options

- **Agent links as `person` claims stamped with the session.** Rejected: the user's own link and an agent's would read alike, and "Not related" could not stick without a second table.
- **Delete the agent's claim on "Not related".** Rejected: the next run links the pair again. Keeping it refused is the record that the user decided.
- **Let `unrestricted` hold `entity.link`.** Rejected: every Thread could regroup the Inbox. The user gives the grant to the one profile that should link.
- **Let a run actor link.** Rejected: a run has no profile, so nothing the user chose would limit it.
- **Undo after "Not related" writes the user's own link.** Rejected: the pair would then read "You linked these", a claim the user never made, and a later Not related would be an Unlink.

## Consequences

- Migration 0153 rebuilds `external_entity_relation_claims` with the `agent` type, the `refused` state and the `agent_id` column. It keeps every id and the counter, and rewrites no row, so the upgrade test needs no fixture.
- `entity.link` appears in the permission profile editor under "Inbox things". An existing profile does not hold it until the user adds it.
- `externalEntity.link` may return `refused` beside `created`; it is absent when empty, so a client still reads an older controller's answer. `EntityLink.claim.type` may be `agent`, with `agentName`.

### The triage run

*(Added 2026-12-12, [#1184](https://github.com/theagenticage/hercule/issues/1184).)* The first agent that links is the user's triage, which `triage.setUp` makes and Settings › Triage shows. It owns no table. It is read from three records that setting up makes, each named by a user setting (`triage.workflowId`, `triage.agentId`, `triage.profileId`), and each stays visible and editable where it always is:

- **A workflow** with one schedule trigger, `0 8-18/2 * * 1-5` in the user's time zone (a time zone the user writes on the trigger stays through a schedule change and setting up again, and Settings names it), and one agent step with no workspace. Setting up leaves the schedule off, so nothing runs until the user turns it on or presses Run now.
- **An Agent named Triage**, on the account, harness and model setting up is sent. Settings sends what a new Thread outside a project would start on, by the same rule the composer uses, so a fresh install with a Model Profile and no stored thread setting can set triage up, and what Settings showed is what is made. Its system prompt is the **Playbook**, the user's own text, which Hercule writes once and never overwrites. The step's prompt is Hercule's instructions, which change by release. The Agent runs in `auto` access mode, because a scheduled run has nobody to approve a tool call, and without the `edit`, `write`, `web-search` and `web-fetch` tools: it needs only the shell, to run `hercule`. A harness that does not enforce that list (Codex today) says so in the Agent's `unenforced`, and Settings shows it.
- **A permission profile of its own**, holding the reads a run needs (`task.read`, `signal.read`, `workflow.read`, `connection.read`, `run.read`) and `entity.link`. Those reads are account-wide: a run may read any Task, Signal, workflow, run (with its input and plan) and Connection, not only the Inbox and its own runs, and each grant covers more than the record it is named for (`task.read` also reads initiatives, `signal.read` ignore rules). Its instructions tell it to read only those; the grants do not, and no narrower grant exists today, so Settings names the wider reach next to what the instructions ask. The **Link things** switch takes `entity.link` out of the profile and puts it back. That is the hard side of the switch: with it off, a run's link is `Forbidden`, whatever a text tells the run. A session's grants are its profile's at each call, so the switch reaches every session on that profile at once, a running one too. It touches only `entity.link`: a grant the user added to the profile stays.

Settings › Triage shows, before Set up, the schedule switch or Run now: the account and model, every account the Inbox holds and that one connected later is read too, and what holds a run back, each marked enforced or not. Hercule's grants are enforced; the tool limits are enforced when the harness enforces them; the shell on the runner's machine is not. These words follow what the records hold now, not what setting up made: a grant the user added to the profile, or a tool taken off the Agent's list, is named as changed, and the grants line names the added grant. An Agent or profile someone removed is described as missing, with what setting up again makes in its place, never as holding a run back.

**Setting up again keeps what survived.** Each record is found by its own id, so a renamed step, a removed schedule trigger, a deleted workflow or a deleted Agent leaves the rest found. Setting up again keeps the surviving Agent with its Playbook, the surviving profile with the user's linking choice, and the schedule. What is gone is made anew, and Settings names it before the press: an Agent with the starting Playbook (which needs an account), a profile with linking off, the default schedule, the step. Repairing a changed triage turns the schedule off, since what it would run is not what the user last saw. Only the very first set-up makes a profile with linking on. Setting up again neither stops a run nor moves its session: a run that started while the Agent pointed at another profile keeps that profile, and its grants, until it ends, and Settings says so.

**A run reads in arrival order.** The Inbox numbers a thing when it arrives on it (new, back after a dismissal, or beginning to ask). The `arrivals` mode of `externalEntity.queryInbox` reads things oldest arrival first after a position (an arrival and a ref), bounded, and says whether more wait. A run judges at most 40 things in that order and records the position of the last as `judgedThrough`, so a thing that arrives late with an old change time at its source is read, and none is skipped. A controller that predates the mode refuses it, so a reader never gets another order in its place. A change to a thing already judged is not judged again in this slice.

**A run's record, and what happens when there is none.** A run answers with a record: a summary, `judgedThrough`, and one line per decision (`linked`, `noted` or `left`) with its reason. The step's output schema checks what its subset can say (types, required fields, the move's values, no extra fields). It cannot say how many, how long, or a position's form, so the controller decodes the step's output as a `TriageRunRecord` and shows one that is not a record as rejected, with why, instead of as no record. An output the schema refuses fails the run with `schema-failure`, which Settings shows. The next run starts from the newest finished run's `judgedThrough`; a position the Inbox refuses sends it to the run before. That holds for a rejected record too, on purpose: what fails the decode is usually its decisions (too many, too long), while a position the Inbox accepts still says how far it judged, so starting there skips nothing. A failed run's links stay.

Every triage operation is the user's: a session is `Forbidden`, so no agent can set triage up, turn linking on or change its Playbook. The Settings list draws Triage under Crew, after Assistants: it is an Agent the user set up.

What the grants cannot bound: a run needs the shell to run `hercule`, and a step's session gets no `GH_TOKEN` from Hercule, but a command line tool on the runner's machine may hold its own login. Only the instructions keep a run from acting at a source through that, and Settings says so. A runner that hosts triage should hold no source login it must not use.

### What #1183 and #1176 asked, and what this slice settles

Superseded on 2026-12-12: #1183's document rewrite and its review gate before any build. The rules this slice ships are recorded here, and its operations carry their CLI rows in `packages/contract/src/cli.ts`.

Settled here: who may link and unlink (#1183's item on that, in part), the agent claim type and that it joins a group, and the grant that is the hard side of the linking switch (#1183's permissions item, for linking only).

Outstanding, for later slices of #1176: whether a session may dismiss, restore or hand off; "nothing an agent prepares exists as work until the user says yes" (ADR 0022, ADR 0040), which this slice leaves whole; a core signal that attaches to things; the Inbox's Triage entry, "wants you" and who started a Task on Work; Playbook offers; the cap on work in flight; how a triage's accounts limit what it reads, so that one triage reads one account only; judging again a thing already judged when it changes; editing the schedule in the app (the CLI's `hercule triage update --schedule` edits it today); and the glossary's Triage, Playbook, Proposal, Offer, Intake and Topic.
