# 60. Changes are read on demand, and Review Comments travel with input

Date: 2026-12-03

## Status

Accepted by [Change views for threads (#1390)](https://github.com/theagenticage/hercule/issues/1390). Decided by Rogier on 2026-12-01 and 2026-12-02 (decisions D1 to D15 and N1 to N6 of the [implementation plan](https://github.com/theagenticage/hercule/blob/50616ae7b/docs/design/change-views/plan.html), kept at one commit because it is not on `main`). Keeps [ADR 0004](./0004-controller-state-lives-in-one-sqlite-database.md) and [ADR 0031](./0031-the-backend-is-written-on-effect.md) (a transaction never spans a wait), [ADR 0033](./0033-source-is-organized-by-domain-and-tests-are-colocated.md) (the domain graph stays acyclic), [ADR 0037](./0037-the-desktop-app-is-its-own-electron-client-of-the-public-api.md) (desktop performance and resource use first) and [ADR 0054](./0054-external-entities-are-durable-records-kept-true-by-polls.md) (an External Entity is a record, read from its source on demand). The rules are in specs [02](../spec/02-domain-model.md), [03](../spec/03-controller-and-runners.md), [04](../spec/04-state-store.md), [05](../spec/05-plugins.md), [11](../spec/11-public-api-and-agent-surface.md), [13](../spec/13-security.md), [14](../spec/14-web-app.md), [17](../spec/17-desktop-app.md) and [20](../spec/20-external-entities.md).

## Context

A Thread changes files, but the user cannot see what changed without leaving Hercule. Reviewing 15 to 30 coding Threads a day means reading diffs, writing comments on lines, and sending them to the agent. The facts that shaped the answer:

- **The diff lives on the runner.** The checkout is on the runner's disk. The controller holds no working tree, and spec 06 makes the workspace's git the one source of a diff: no harness reports shell edits.
- **Git can run the repository's code.** A repository's config can name an fsmonitor, a clean or process filter, an external diff, a textconv or a `gpg.program`. Measured on git 2.43, `--no-ext-diff --no-textconv -c core.attributesfile=/dev/null` does not stop clean and process filters, nor `info/attributes`. A diff read on every turn end must run none of them.
- **A pull request is already an External Entity.** Its blocks are read from the source when asked ([ADR 0054](./0054-external-entities-are-durable-records-kept-true-by-polls.md)). Only some kinds have a diff: a pull request does, an issue does not.
- **A comment is sent with a message.** The user writes comments, then sends them with their next words. A comment queued with an input that is later cancelled must not be lost.
- **The runner frame is capped at 2 MiB.** A frame over the cap closes the socket and ends every session on the runner.

## Decision

1. **Changes are read from the runner on demand, through a hardened read-only git, and never stored.** Two operations, `workspace.readChanges` and `workspace.readFileDiff`, send a request frame and wait 10 seconds outside any transaction. The runner reads with git against a bare shadow `GIT_DIR` it owns, whose alternates point at the repository's objects, with system and global config off. The repository's config and attributes are never read, so no filter, hook or helper of the repository runs: an allow-list by construction, not a deny-list. Only **Change Totals** (files, lines added and removed, unpushed commits) are kept, on the checkout row, carried by the `workspaceReport` the runner already sends.
2. **A Review Comment is a controller record that travels with the next input.** It is anchored to lines of a diff (a checkout's or an External Entity's), keeps an excerpt of those lines, and moves through `open`, `included`, `sent` and `dismissed`. Only the user includes a comment. *(Amended 2026-12-05, [#1419](https://github.com/theagenticage/hercule/issues/1419).)* A comment starts `open` when it is written, the user's too: it stays on the diff, and the user includes it as a separate act; taking it out of the message returns it to `open`, and nothing the user wrote is deleted by that. `session.input` names the comments to send; one transaction checks them, writes the framed block beside the user's words on the input row, and marks them `sent`. Every path that cancels an input gives its comments back in the same transaction, through a port the sessions domain declares: to `included` when the user sent the input, to `open` when a session did.
3. **An entity kind declares whether it has a change review.** A kind sets `changeReview: true` and its plugin's lookup implements `changeReview` (`readFiles`, `readReviewThreads`). The Entity Surface opens any linked thing from its blocks (Reference mode) and adds checks, review threads and the diff when the kind declares it (Review mode). The choice follows the capability, never the plugin's name.
4. **The thread's surroundings are composed on the client.** The Thread Card is built in `@hercule/client-core` from reads the app already holds, plus two new facts: `externalEntity.listForTask` and `Session.subagentCounts`. No aggregate `session.readCard` is added. Syntax colours come from `@pierre/highlights` on the main thread, with no worker; the desktop CSP allows inline styles and WebAssembly compilation for it.

## Considered options

- **Store diffs on the controller.** Rejected: they go stale on the next edit and grow without bound.
- **Read diffs with a deny-list of git flags.** Rejected: filters and `info/attributes` still run (measured above).
- **A separate `CheckoutChangeTotals` frame and a 5 second poll during a turn.** Rejected: the existing `workspaceReport` already fires at every point totals change.
- **Git checkpoints per turn now.** Deferred to a later slice: three scopes (branch, uncommitted, one commit) and a per-file Viewed mark cover multi-round review.
- **Review comments as client state only.** Rejected: an agent must write findings, and the CLI must read them.
- **Write the review block into the input's text.** Rejected: editing a queued input would expose or lose the block.
- **Escape delimiter lines inside comment bodies.** Rejected: a random boundary checked absent from every body changes no character the agent reads.
- **A `session.readCard` aggregate.** Rejected: it would make `sessions` import the entity and workspace domains.
- **A Web Worker pool for syntax colours.** Rejected: 4 ms for a 4,600-line file is far under the 50 ms budget.
- **Write to GitHub (reply, resolve, submit a review).** Deferred: read-only in this build.

## Consequences

- `PROTOCOL_VERSION` goes to 21. Runners on 20 are refused at hello until upgraded.
- Files behind clean filters (Git LFS, nbstripout, git-crypt) show their working-tree bytes against the stored form, because no filter runs.
- A new grant family `review` (`read`, `write`), a new domain `review-comments`, a new live topic `reviewComment` and a new table `review_comments`.
- A Review Comment lives as long as its session. An External Entity pruned later leaves its id dangling; path, excerpt and URL stay readable.
- The desktop CSP gains `style-src 'unsafe-inline'` and `script-src 'wasm-unsafe-eval'`; the web CSP gains `'wasm-unsafe-eval'`. Scripts still load only from `'self'`.
- Text from an outside review thread reaches a prompt only inside a Review Comment the user created, quoted and attributed. Only the user creates a comment that quotes one.

## Deviations from the plan

- **Protocol version 21, not 20 (N5).** `main` shipped version 20 on 2026-12-02 (commit `4b1790cf0`) for the auto-compaction token limit and `UsageWindow.scope`, without the queued `watermarkReport` rename. Slice 2 raises it to 21 and completes the rename (`metricsReport`, key `metrics`).
- **`checkoutId`, not `resourceId` (D13).** Nothing makes a resource unique within a workspace, and `Checkout` and `CheckoutReport` already key by `checkoutId`. Every read, frame, side pane tab, anchor and column names the checkout.
- **`changeReview` is declared per entity kind (N1).** The plan put the facet on the lookup only, which would give a GitHub issue Review mode. A kind declares `changeReview: true`, and the host refuses a plugin that declares it without implementing the lookup facet.
- **A grants migration.** The `review` family is new, so Slice 4 adds it to the shipped `assistant` and `unrestricted` Permission Profiles with a migration and an upgrade-test fixture, unlike the plan's "no migration rewrites rows". `worker` gets no `review` grants, because it lacks `session.read`, so a workflow's agent step cannot file findings in v1.
- **Context references are narrowed by operation.** The plan widened `ContextReference` on every prompt call. `session.spawn` keeps entity references only and `session.input` takes Review Comment references only; the union is the read shape of `Input.context`.
- **Working files are read by the runner, not by git (Slice 2a).** Giving `git diff` the working tree lets git open a file a symbolic link was swapped in for. So no working-tree byte reaches an answer unless the runner's own safe-open read it: git lists the changed paths by name, the runner stores their bytes as a tree with `git fast-import` in its throwaway shadow repository, and the diff compares two stored trees with no working tree. A file over 1 MiB, or past 64 MiB of snapshot, stays listed without content. The Edit Watch's `diff-index` and `ls-files` move onto the same shadow repository, which fixes [#1392](https://github.com/theagenticage/hercule/issues/1392): `diff-index` ran a repository's clean filter on a racily clean file. In the checkout itself git answers only ref and path questions, because reading an object there can run a partial clone's `ext::` promisor; every object read happens in the shadow repository, which lives under the runner's storage, never in the machine's temporary folder. This is stronger than the plan's direct `GIT_WORK_TREE` diff, within what Node and Bun allow, which is no `openat` and no `F_GETPATH`: a regular file's read is anchored to its open descriptor through `/proc/self/fd` on Linux; on macOS its real path and device and inode are checked once after the open; a symbolic link's target text is read only while its parent folder's real path is unchanged before and after `readlink`; and git's listing of the live index and working tree returns names only. Spec 03 section 6.10 has the four steps.
- **Viewed keys on the list's `revision`, not a patch hash (Slice 2b).** The plan keyed a per-file Viewed mark on a hash of the patch, but the file list decides what is folded before any patch is read. So each Changed File carries an opaque `revision`, both modes and both blob ids of its `--raw` entry, which changes with the file's content or mode. A file whose content the runner left out has `revision: null` and is never kept as viewed. The field is optional on the wire, so `PROTOCOL_VERSION` stays 21.
- **`ChangeTotals.observedAt` is dropped.** `Workspace.observedAt` already carries the report's time.
- **The Inbox's code blocks stay plain in Slice 1.** A signal's `code` block (`CodeBlockView`) carries no `language`, and guessing one from an arbitrary log would colour it wrongly, so no language field is added until a source can name one. Markdown code blocks, wherever they are drawn, are coloured.
