# #1418 agents list - visual evidence

"before" = origin/main at a4b25d8aa, worktree /tmp/agents-1205/main-wt (pnpm install done).

## Re-run (same script for main and the branch)

    cd /tmp/agents-1205
    LD_LIBRARY_PATH=$HOME/.cache/chromium-libs/root/usr/lib/x86_64-linux-gnu \
      /tmp/orch-1205/heavy node evidence/render.mjs <repo path> <out dir>
    # before: render.mjs /tmp/agents-1205/main-wt /tmp/agents-1205/evidence/before
    # after:  render.mjs <repo path> /tmp/agents-1205/evidence/after

The <repo> needs node_modules installed. Delete <out dir> first (stale files are not removed).

## How it works

- No controller, no Electron, no build. render.mjs starts the repo's own renderer Vite server
  (apps/desktop/vite.renderer.config.ts) on a free port and drives Playwright Chromium (2x, UTC, 1440x900).
- The page is specimen/agents-entry.template.tsx (fake records, nothing from a real install). render.mjs fills in
  the repo path, writes specimen/generated/agents-entry.tsx and serves it at /specimens/agents-evidence.html.
  Nothing is written into the repo (Vite may rewrite routeTree.gen.ts if it is out of date).
- It reuses the repo's specimen machinery: mountThreadSpecimen (shell-page.tsx), thread-card-fixture.ts
  (CARD_RECORDS, CARD_THREAD: task, linked entities, Fix thread) and sidebar-fixture.ts builders.
  If those exports change on the branch, adjust the template.
- A Vite transform patches shell-page.tsx IN MEMORY so the fake controller answers sibling threads' subagent
  reads (the specimen refuses every request otherwise). It fails loudly if that line changes (HOOK_FROM).
- Siblings that have subagents need UUIDv7 ids, or the response decode drops them silently.
- Query options in the page: ?theme=whitehaven|orient-express, ?siblings=4|8, ?pane=subagents, ?motion=1.

## Fake data

Work "EU cards fail 3-D Secure at checkout" (acme/webshop), thread "Fix 3-D Secure checkout for EU cards".
Siblings (4 from the template + the fixture's own "research" thread = 5 rows): review (waiting, Question, 2 findings),
tests (working, 3 subagents: 2 running, 1 done), config (working), research (rest), docs (rest, 2 subagents done).
?siblings=8 adds audit, logs, copy, a11y, so the card folds four ("4 at rest").
Own subagents: "Read the 3-D Secure guide" (completed), "Find where checkout confirms the payment" (running),
its child "Update the retry helper" (failed), "Write the EU card tests" (running).

## Files (before/)

light/ and dark/ (Whitehaven, Orient Express), PNG 2x:
01-card-folds-closed, 01-window-folds-closed, 02-card-own-subagents-unfolded, 03-card-sibling-subagents-unfolded,
04-card-linked-open, 05-card-eight-siblings-folded, 06-card-eight-siblings-fold-open,
07-window-subagents-pane, 08-subagents-pane.
folds-card.webm: card region only (560 px wide, light), own fold, tests fold, Linked fold each open then closed.
folds-full-window.webm: the same, whole 1440x900 window at 1x. video-card-box.json: card box used for the crop.
