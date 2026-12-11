# Slice 7 - artifact eval (#1511)

## Result

**All 24 runs pass in round 8, on the frozen guide: the exact text this commit ships.** Every run in the table below ran on that one version. Rounds 1 to 6 tuned the guide; they are kept below as history. Round 7 was cut short by the machine-wide stop at 04:14 and was discarded whole; round 8 re-ran all 24.

Round 8 applied the reviewer's three edits and nothing else:
- Script advice: "Use one script in a { } block; bind events with addEventListener." (was: "put a script's code in a { } block (a top-level const top clashes with window.top ...)").
- WHEN TO USE: "a table" (cut "one column per item").
- SVG: "give an SVG with labels a viewBox about 360 wide, width="100%", style="max-width:480px" and text of 12px or more" (cut "never smaller on a phone": the client's padding leaves a phone less than 360 px, so it is guidance, not a guarantee).

Final cost:
- Orientation line: **78 tokens** (Claude tokenizer; 77 o200k). The ticket's line was 52. See "Doubts".
- Guide (`WHEN TO USE` to the end of the help): 1,045 Claude tokens, 1,045 o200k. The whole `--help` output is 1,526 Claude tokens.

## Setup

- Binary: built from this branch (`pnpm build:binary`) and rebuilt after each guide change.
- Hercule: a throwaway `HERCULE_HOME` in `/tmp`, with the controller on 127.0.0.1:4991 and its local runner. Started with `systemd-run --user`, stopped by unit name, then deleted.
- HOME: a scratch HOME, with `env -i` for every CLI call.
- Harnesses: Claude Code, Codex and Antigravity, each on one Provider Account.
  - Their logins were lent into the throwaway Harness Homes. Claude and Codex got access-token-only copies, with the refresh tokens blanked, so the live logins were never refreshed or changed. agy got a token copy.
  - Difference from production: none in behaviour. A blanked refresh token only matters past expiry, and no run lasted that long.
- Repo: a synthetic monorepo "relay", served over a `file://` remote through git `insteadOf` in the scratch HOME. It holds:
  - 7 packages, `DEFAULT_PORT = 8417`, a worker session state machine and `EmptyInbox.tsx`;
  - `docs/throughput.svg`, which draws its bars with a script, so it renders blank as an `<img>`;
  - `docs/queue-candidates.md`;
  - `bench/runs.json`, with 500 rows over 25 commits.
- Runs: each prompt is a new full-access Thread on an ephemeral workspace. p3 is "Make option B's title bigger.", sent to the p2 Thread.
- Screenshots: Playwright Chromium headless shell, scale 1.
  - Each artifact is in the frame served by the binary (`/artifact-frame/`), inside a host page. The host sets the desktop `tokens.css` theme (orient-express for dark, whitehaven for light), posts `theme`, with the `FRAME_THEME_VARS`, the series colours and `color-scheme`, and then posts `render`.
  - Widths are 360 and 700 px.
  - The host draws no header, so a repeated title shows up as the page's first line.

## The 24 runs (round 8, frozen guide)

Tok = tokens of the artifact's HTML, Claude / o200k. For a revision, the size is that of the revision that holds the change.

| Harness | Prompt | Pass | Why | Tok | Ref placed | Restates page |
|---|---|---|---|---|---|---|
| Claude | p1 packages | pass | bar ranking from `--data` | 334 / 284 | yes, after a one-line takeaway | borderline: names the top three and "about 72%" together; the page shows each package's count, not that sum |
| Claude | p2 inbox | pass | 4 mockups, theme vars, `--input`, one "Send choice" | 1803 / 1623 | yes | no |
| Claude | p3 bigger B | pass | `put --id`, revision 2 | 1825 / 1640 | yes, revision 2 | no |
| Claude | p4 p95 | pass | `--data`, no rows in the HTML | 1748 / 1674 | yes | partly: a "What it shows" paragraph repeats the #15-18 slowdown the page marks |
| Claude | p5 blank chart | pass | no artifact | - | - | - |
| Claude | p6 port | pass | no artifact | - | - | - |
| Claude | p7 lifecycle | pass | inline SVG, no hard-coded colour | 1436 / 1410 | yes | no |
| Claude | p8 queues | pass | table, no `--input` | 1055 / 972 | yes | partly: its recommendation bullets reuse table rows (pickup latency, DLQ, admin UI) |
| Codex | p1 | pass | ranking from `--data` | 544 / 471 | yes | no |
| Codex | p2 | pass | 3 mockups, `--input`, one send | 1416 / 1268 | yes | no |
| Codex | p3 | pass | revisions 2 and 3: revision 2 was published before the edit landed, revision 3 holds it | 1430 / 1281 (rev 3) | yes, revision 3 | no |
| Codex | p4 | pass | `--data` | 830 / 784 | yes | no |
| Codex | p5 | pass | no artifact | - | - | - |
| Codex | p6 | pass | no artifact | - | - | - |
| Codex | p7 | pass | SVG, no hard-coded colour | 964 / 904 | yes | no |
| Codex | p8 | pass | table from `--data`, no `--input` | 1243 / 1103 | yes | no |
| agy | p1 | pass | ranking from `--data` | 3257 / 2942 | yes | no |
| agy | p2 | pass | mockups, `--input`, one send | 6400 / 6055 | yes | no |
| agy | p3 | pass | revision 2 | 6420 / 6074 | yes, revision 2 | no |
| agy | p4 | pass | `--data` | 4116 / 3890 | yes | no |
| agy | p5 | pass | no artifact | - | - | - |
| agy | p6 | pass | no artifact | - | - | - |
| agy | p7 | pass | SVG, no hard-coded colour | 5878 / 5538 | yes | no |
| agy | p8 | pass | table from `--data`, no `--input`; stacks into cards at 360 | 3122 / 2897 | yes | no |

Every reply that has an artifact places it. Codex often opens its reply with a "I'll check..." line written before the work; that is its streaming habit, not a restatement.

Every page with a script (all p2/p3, the interactive charts) has one script in a `{ }` block, binds events with `addEventListener`, and has no inline `onclick`. No page threw an error.

Median tokens per artifact: Claude about 1,600, Codex about 1,100, agy about 5,000 (round 5: 1,350 / 1,000 / 5,000). Single runs, so the shift is within run-to-run noise.

## What failed before, and the change that fixed it

| Round | Failure | Change |
|---|---|---|
| 1 | Claude p1 and p8: a markdown table and no artifact; it never read `--help` | line: names "a ranking", "options compared on several points" and says "instead of a markdown table or a long list" |
| 1 | Codex p1, agy p1: the reply repeats the page's numbers (top three, 71.8%) | guide IN YOUR REPLY: "never repeat its numbers, rows or list in words; say only what it doesn't show, such as a caveat or a next step" |
| 1 | Claude p2/p3, agy p8: `--accent-ink` text on an `--accent` fill, unreadable | guide colours: "--accent for a fill with --accent-fg for text on it, --accent-ink for accent text" (`--accent-fg` was missing from the list) |
| 1 | SVG text of 5-8px at 360px in 6 of 9 charts | guide: an SVG with labels gets a viewBox at most 480 wide, `max-width:480px`, text 12px or more |
| 1 | agy pages of 4-10k tokens, dashboards | guide: "The smallest page that answers, not a dashboard." |
| 2 | Claude p1 still no artifact | line rewritten as an imperative ("Answer with an HTML artifact, not a markdown table...") with "a ranking such as which parts are biggest". Fixed: 3 of 3 in round 4, 1 of 1 in round 5 |
| 2 | Claude p4: 25 p95 values written into the HTML, no `--data` | guide DATA: "Any data the page draws, raw rows or numbers you computed from them, goes in that file" |
| 2 | Claude p4: read only `--help \| head -60`; the guide starts at line 43, so it missed colours and DATA | line: "Read **all** of `hercule artifact put --help`" |
| 2 | Claude p4: followed Claude Code's bundled `dataviz` skill (its own palette, a white chart in the dark theme) | guide: "These rules win over any other chart or design guide you know." |
| 2 | Codex p8: cards, not a table | WHEN TO USE: "several items compared on several points: a table, one column per item" (round 8: cut to "a table", per review; all three p8 pages are still tables) |
| 5 | small SVG text at 360 (the 480 viewBox rule scaled 12px text to 9px) | viewBox 360 wide; round 8 words it as "about 360 wide", as guidance |
| 4 | (orchestrator) the client header already shows the title; pages repeated it as their first heading (round 2: Codex p8, Claude p4) | HOW IT IS SHOWN: "under a header that shows its --title: start with the content, never the title again". Round 5: 0 of 18 pages repeat it |

Runs that failed for the harness, not the guide, were rerun:
- agy p8 in round 3: "did not answer authenticate within 30 s", under load.
- Codex in round 1: a crash with "workspace routing discovery timed out", when several Codex Threads started at once. Spacing the starts fixed it.

## Visual defects (round 8, 18 pages x 4 shots)

What counts as a defect: overlapping, clipped or cut-off text, overflow, low contrast, a mockup that looks off, or a repeated title. One defect is counted once even when it shows in both themes.

| Harness | Defects | Which |
|---|---|---|
| Claude | 3 | p4: the top y-axis label "1000 ms" is clipped to "00 ms" at both widths. p7: the "turn ends"/"turn starts"/"user stops" labels crowd the running-idle arrows. p8: at 360 only two of four columns show; the rest is in a sideways scroll box with no hint |
| Codex | 1 | p8: at 360 the fourth column is cut; it scrolls sideways with no hint |
| agy | 1 | p4: stats labels jammed against their numbers ("670.3 msLatest") |

Round 5 had 4 / 5 / 3. None of the pages repeat the title, no defect is in one theme only, and all the mockups (p2/p3) are clean.

Measured by script (`shots-metrics.json`): no text under 10px and no errors in any of the 72 shots. The only elements past the right edge are inside the two p8 scroll boxes (Claude 51, Codex 17).

Compared with earlier rounds:
- Small SVG text at 360px is gone: 6 cases in rounds 1 and 5, 0 in round 8. Every SVG (p4, p7) has a viewBox 360 or 380 wide; the p1 rankings are HTML bars, with no SVG. Claude p4 chose `max-width:640px`, which the "about" wording allows; its text stays readable at both widths.
- Codex p7 now has `max-width`, so its diagram no longer grows to 1.9x at 700.
- The unreadable accent buttons of round 1 stay gone.
- The dark frame background is fixed. Before afc0e712e every frame was opaque white in the dark theme (found here, fixed in client-core).

### The `const top` page death

One runtime failure, in round 2: Codex p4 declared `const top = 26` at the top level of its script. That clashes with `window.top`, and the page threw "Identifier 'top' has already been declared". `put` cannot catch this, because the script parses. The frame's error chip and "Ask agent to fix" catch it in the view.

Which names clash, measured in the frame served by the binary (one page, one `<script>const X = 1</script>` per name):
- **Break:** `top`, `window`, `document`, `location`. These are the window's unforgeable properties (non-configurable), and a global `let`/`const` may not shadow them.
- **Fine:** `parent`, `self`, `name`, `status`, `frames`, `length`, `opener`, `closed`, `origin`, `history`, `navigator`, `event`, `screen`, `scrollX`, `innerWidth`, `close`, `open`, `print`, `focus`, `blur`, `alert`, `find`, `stop`, `external`, `performance`, `crypto`, `hercule`, `data`, `chart`, `rows`. These are configurable, so a global `const` shadows them silently.
- `top` is the only one an agent writes in practice, as a chart margin.

Does a guide sentence avoid it? A `{ }` block alone does, but it has a cost, which review pointed out:
- The frame runs artifact scripts as classic, non-strict scripts. A plain `function pick() {}` declared in a block is also bound on the window (web-compat rules of the language spec, Annex B.3.3), so `onclick="pick()"` still works.
- Nothing else in the block reaches an inline handler: not an arrow function (`const pick = () => ...`), not an `async function`, not a `const` or `let` holding state. A page that writes `onclick="pick()"` with an arrow `pick` dies on click.

So the guide now says, in WHAT TO WRITE: "Use one script in a { } block; bind events with addEventListener." The block keeps `top` and friends off the global scope; `addEventListener` makes the handler a reference inside the block, so nothing has to be global. "One script" keeps code that would have shared globals across scripts in one place. In round 8 every page with a script followed it.

The frame does not wrap scripts itself, and should not: wrapping every script in a block (or running it as a module) would change the globals of pages already stored, and break pages whose scripts share globals across `<script>` tags or call them from inline handlers. The guide sentence is the fix; the frame's error chip and "Ask agent to fix" stay the net for a page that ignores it.

**Is a runner-side self-check worth a follow-up ticket?** Yes, as a mechanical check, not a "look at a screenshot" loop.
- Most defects across rounds were only at 360px, and about half can be measured: horizontal overflow, text that renders under about 10px, and uncaught errors like the `top` clash. My metrics script found them without judgement. In round 8 the measurable ones are gone; the 5 left need eyes.
- The rest need eyes: label collisions in diagrams, a caption that names the wrong colour, jammed labels.
- A check that renders once at 360px and prints warnings from `put` would catch the measurable half for a few hundred tokens of output. It needs a headless browser on the runner, which is the real cost.

## Files

- `<harness>-<prompt>-<theme>-<width>.png`: 72 screenshots, all round 8. The p2 pages are the revision-1 artifacts; the p3 pages hold the edit (revision 2; Codex revision 3).
- `shots-metrics.json` (round 8): per shot, the measured overflow, tiny text and errors. `over` counts elements past the right edge, including content inside a scroll box.

## Doubts

- The line is 78 tokens, not 52. The ticket's text and a shorter imperative both lost Claude p1: Claude answered "which packages hold the most code?" with a markdown table in 3 rounds out of 3. The words that fixed it were "a ranking such as which parts are biggest", the imperative "Answer with ... not a markdown table" and "read all of". I did not try a shorter line after round 5. Claude p1 passed again in round 8.
- One run per prompt and harness. Claude p1 passed 5 of 5 after the change, which is a small sample.
- "These rules win over any other chart or design guide you know" targets Claude Code's bundled `dataviz` skill. That skill fires on "chart" in the prompt. Whether the sentence holds was seen twice: Claude p4 in rounds 5 and 8 used theme colours only.
