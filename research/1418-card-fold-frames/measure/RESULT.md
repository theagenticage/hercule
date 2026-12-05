# The Thread Card's fold: frame cost (#1418, spec 17 rule 2)

Measured 2026-12-05. Branch = `41b35b82e` (fold commit, worktree `/tmp/agents-1205/fold-wt`). Before = main `a4b25d8aa` (`/tmp/agents-1205/main-wt`).

## Machine

Linux 6.8, AMD Ryzen 7 255 (16 threads), 27 GB, Radeon 780M but **no display and no GPU raster in this session**. Shared with about 15 other sessions: one-minute load average at the start of each run was 8 to 11, except the first inline run, which started at 24 (the repeat of it started at 11; both are given). Playwright's Chromium 153.0.8010.12, **headless** (headless shell, no X server here, so no shown window), software compositing. 60 Hz frame clock (16.7 ms).

## Method

- The real desktop renderer's thread screen in Vite, no controller (`/tmp/agents-1205/evidence/render.mjs` plus `measure.mjs`). 1440x900 at 1x. Inline run: 1440 wide, card inline. Floating run: 1000 wide, card opened with its toggle (`Thread card` button), a popover.
- Transcript: 669 events (the Fix thread's own steps plus 300 extra file reads and messages as the long history); 167 DOM nodes under `.transcript` at any time.
- Card: 8-sibling fixture, 13 rows, 426 px tall closed. Folds measured: the thread's own subagents (4 rows), the sibling "tests" subagents (3 rows), the sibling "docs" subagents (2 rows), Linked (4 rows), the folded threads ("4 at rest").
- Per fold, one CDP trace (`devtools.timeline`, `disabled-by-default-devtools.timeline(.frame)`, `blink.user_timing`, `cc`, `gpu`, `viz`, `benchmark`): 10 open/close cycles (20 presses, 500 ms apart, clicked from the page after a `performance.mark`), then 5 reversals (second press 90 ms into the fold). A `requestAnimationFrame` loop ran throughout.
- Frames: `BeginMainThreadFrame` events cut the trace. The click frame is the first frame after the press. The fold frames are the frames after it up to 200 ms after the press (`--dur-2`). Per frame, style recalculation (`UpdateLayoutTree`) plus `Layout`, as a union of intervals so nested events count once. Paint = `PrePaint`+`Paint`+`Layerize`+`Commit` (main thread). Raster = `RasterTask`. Composite = `Display::DrawAndSwap` (viz). Raster and composite run off the main thread and are attributed to the frame window their start falls in, so they are approximate by one frame.
- Dropped frames: gaps between `requestAnimationFrame` callbacks in the 250 ms after each press; a gap of 33.3 ms counts as 1 dropped, 50 ms as 2, and so on. Reversals counted apart.
- Click frame: same trace, branch with `prefers-reduced-motion: reduce` emulated (the fold snaps), and main (the fold snaps, no `.thread-card-fold`).
- Control: the branch inline with `backdrop-filter: none` forced on `.thread-card`, to find out what the glass costs.
- Raw data: `runs/*.json` (trace slices), `runs/*.sum.json` (per-fold numbers), `table.mjs` prints the per-fold tables.

## Result

All times in ms. "S+L" = style recalculation + layout. Numbers are pooled over the five folds (20 presses each, 100 per run, plus 25 reversals).

| What | Budget (rule 2) | Inline (1440 wide) | Floating (1000 wide) | Within |
|---|---|---|---|---|
| Dropped frames during the fold, 100 presses | none | 400 (run at load 24) and 247 (repeat at load 11) of about 1500 frames; per fold 2 to 122; longest gap 83 ms. The same run with the glass off: 4. Main (snaps): 3. Reduced motion: 49 | 308; per fold 39 to 100; longest gap 67 ms. Main: 40. Reduced motion: 12 | **no** |
| S+L in a frame of the fold, median | - | 0.2 to 0.3 per fold | 0.6 to 0.9 per fold | - |
| S+L in a frame of the fold, worst, over 2 ms | at most 2 ms | worst 3.4 (1 of 726 frames over 2 ms) and 3.8 (4 of 857) | worst 8.4 (5 of 799 over 2 ms): docs 3 frames up to 8.4, own 1 at 3.5, Linked 1 at 2.6 | **no, in a few frames** (see notes) |
| S+L in the frame that ends the fold, worst | at most 2 ms | 0.3 to 0.5 (glass off: 2.9, once) | 0.8 to 2.6 (Linked 2.6, own 1.3) | inline yes; floating **no, once** (2.6) |
| S+L in a frame of a reversal (press again mid-fold) | at most 2 ms | worst 3.9 (2 of 284 frames over) and 0.9 (0 of 322) | worst 1.3 (0 of 339) | **no, in 2 frames, in the loaded run** |
| Paint (main thread) per fold frame | - | median 0.2 to 0.3; worst 1.1 to 15.6 (the large ones are in the loaded run and also occur with the glass off: 6.8) | median 0.2 to 0.3; worst 1.2 to 8.3 | - |
| Raster per fold frame | - | median 0.0; worst 1.5 to 6.6 | median 0.0; worst 1.9 to 4.0 | - |
| Composite (viz `DrawAndSwap`) per fold frame | - | **median 13 to 27**; worst 22 to 106. Glass off: median 0.3 to 0.4, worst 18 to 36 | **median 16 to 23**; worst 26 to 59 | the median is over the 16.7 ms frame |
| Frame of the click, S+L, branch | not a fold frame | median 0.5 to 0.9; worst 1.0 to 7.5; 7 of 300 frames over 2 ms | median 0.9 to 1.1; worst 1.2 to 5.3; 2 of 150 over | - |
| Frame of the click, S+L, branch, Reduce motion | - | median 0.6; worst 0.8 to 9.0; 3 of 150 over 2 ms | median 0.9 to 1.0; worst 1.3 to 4.7; 1 of 150 over | - |
| Frame of the click, S+L, main (snaps) | - | median 0.4 to 0.5; worst 0.6 to 1.4; 0 of 150 over 2 ms | median 0.9 to 1.2; worst 1.4 to 8.1; 9 of 150 over | - |

Per fold (inline, repeat run at load 11, the cleaner one): own S+L median 0.3, worst 0.6, 0 of 178 over 2 ms, composite median 17.8; tests 0.2 / 0.6 / 0 of 190, 16.1; docs 0.3 / 0.6 / 0 of 216, 13.3; Linked 0.3 / 3.8 / 2 of 138, 22.8; folded threads 0.3 / 2.5 / 2 of 135, 24.2. Floating (load 9): own 0.7 / 3.5 / 1 of 156; tests 0.6 / 1.3 / 0 of 181; docs 0.9 / 8.4 / 3 of 128; Linked 0.8 / 2.6 / 1 of 164; folded threads 0.6 / 1.2 / 0 of 170.

## Reading it

- **Style and layout hold the bar except in a few frames.** The median is 0.2 to 0.3 ms inline and 0.6 to 0.9 ms floating. The frames over 2 ms are 5 of 726 inline in the first run, 4 of 857 in the repeat, 5 of 799 floating. The same spikes show with the glass off (6 of 1098, worst 5.6), and on main the click frame has them too (floating: 9 of 150, up to 8.1), so on this machine at this load they look like scheduling noise, not the fold. I cannot prove that from one trace. The floating card costs about 0.4 ms more per frame than the inline one; the popover is placed by anchor, which is the likely reason (not isolated).
- **The bar's other half, no dropped frames, fails here, and the glass is why.** During the fold the compositor spends a median 13 to 27 ms per frame on `DrawAndSwap` (inline and floating alike), more than the 16.7 ms frame, and the rAF gaps follow: 33 to 83 ms gaps, 247 to 400 dropped frames in 100 presses inline, 308 floating. With the card's `backdrop-filter` forced off, the composite median falls to 0.3 to 0.4 ms and the dropped frames to 4 in 100 presses. On main and under Reduce motion, where the card does not move, almost none are dropped (3 and 49, the latter in the loaded run). So the cost is the glass being blurred again on every frame of the fold, as suspected: the card's height changes, so the blurred backdrop is invalid every frame.
- **This is a software-compositing measurement.** No GPU raster or display was available (headless, software), so the blur is on the CPU here. It says the glass dominates the fold's cost and that the main thread is not the problem. It does not say what a GPU machine drops. The model menu's numbers were taken on a Mac with a shown window. Repeat on a Mac before accepting the dropped-frame row.
- **Click frame.** Branch 0.5 to 0.9 ms inline against main's 0.4 to 0.5, so about 0.1 to 0.4 ms more, the same under Reduce motion (0.6): it is the extra markup of the fold, not the animation. Floating, branch, Reduce motion and main are equal (0.9 to 1.2 median).
- **Not measured:** a shown window, a GPU, the device pixel ratio 2 of a Retina screen (this was 1x, which halves each dimension of the blurred area), memory and idle work.

## Entry text for spec 17, Measured

**The Thread Card's fold,** measured 2026-12-05 for [#1418](https://github.com/theagenticage/hercule/issues/1418) on Linux (AMD Ryzen 7 255, 16 threads) with a 60 Hz frame clock, in Playwright's Chromium 153 in a headless window of 1440x900 with software compositing (no display and no GPU raster were available), against the thread screen of the real renderer with a scratch fixture: the Fix thread with a transcript of 669 events, and a card of 13 rows beside it with five folds (the thread's own 4 subagents, two siblings' subagents, Linked, and the 4 folded threads). The card ran inline at 1440 px and floating at 1000 px, opened with its toggle. Each fold was pressed 20 times (10 open and close cycles) and reversed mid-fold 5 times. Each fold was traced (`devtools.timeline`), the style and layout of each frame summed between `BeginMainThreadFrame` events through the 200 ms of the fold, the paint, raster and composite time of each frame kept beside it, and the gaps between `requestAnimationFrame` callbacks recorded. The machine was shared: the one-minute load average read 8 to 11, and 24 at the start of the first inline run.

| What | Budget (rule 2) | Measured | Within |
|---|---|---|---|
| Dropped frames during the fold | none | **dropped, inline and floating**: 247 to 400 in 100 presses inline, 308 floating, gaps up to 83 ms; with the card's glass off, 4; on main and under Reduce motion, where the card does not move, almost none | **no** |
| Style and layout in a frame of the fold, inline | at most 2 ms | median 0.2 to 0.3 ms; 5 of 726 frames over 2 ms in one run and 4 of 857 in a second, the longest 3.8 ms | **no, by up to 1.8 ms in about 0.5 percent of frames** |
| Style and layout in a frame of the fold, floating | at most 2 ms | median 0.6 to 0.9 ms; 5 of 799 frames over 2 ms, the longest 8.4 ms | **no, by up to 6.4 ms in about 0.6 percent of frames** |
| Style and layout in the frame that ends the fold | at most 2 ms | at most 0.5 ms inline and 2.6 ms floating (once) | inline yes; floating no, once |
| Composite (viz) per frame of the fold | - | median 13 to 27 ms inline and 16 to 23 ms floating, over the 16.7 ms frame; 0.3 to 0.4 ms with the glass off | - |
| Paint and raster per frame of the fold | - | paint median 0.2 to 0.3 ms; raster median 0 | - |
| The frame of the click | not a frame of the fold | median 0.5 to 0.9 ms (inline) and 0.9 to 1.1 ms (floating), against 0.4 to 0.5 and 0.9 to 1.2 on main and 0.6 and 0.9 to 1.0 under Reduce motion | - |
| Processes, idle work, work per streamed token | none added | no process, no timer, no listener; a fold runs after a press only | yes |

- **The fold fails the bar's dropped-frame half in software compositing, and the glass is the cause.** The card's `backdrop-filter` blurs again on every frame in which the card's height changes. With the filter forced off, the same fold dropped 4 frames in 100 presses. A GPU was not available; the number must be repeated on a Mac with a shown window before the fold is accepted or its glass is changed (a fold that holds the card's height and fades, or a glass that stays out of the animated box, are the two ways out).
- **The few style and layout frames over 2 ms also occur with the glass off and in the click frame on main**, which points at the machine's load, not the fold; the floating card costs about 0.4 ms more per frame than the inline card, which is likely its anchor placement and is not isolated.

## Controls

Same harness, branch `41b35b82e`, inline at 1440x900, headless, software compositing, 300 extra transcript rows. Own subagents and Linked only, 10 cycles (20 presses) each, no reversals, 250 ms rAF window per press. Load average (1, 5, 15 min) at the start of each run is given. Dropped frames are per fold over its 20 presses; "composite" is the median of `Display::DrawAndSwap` per frame of the first 200 ms (ms). Files: `runs/ctl-*.json`.

| Run | Load at start | Dropped, own | Dropped, Linked | Composite median, own | Composite median, Linked |
|---|---|---|---|---|---|
| Height fold (as shipped), run 1 | 8.8 / 10.4 / 12.2 | 71 | 76 | 21.4 | 20.3 |
| Height fold (as shipped), run 2 | 13.2 / 12.0 / 12.5 | 108 | 104 | 23.7 | 23.7 |
| (A) Snap plus fade: `.thread-card-fold` transitions only `opacity` and `content-visibility`, run 1 | 14.2 / 11.7 / 12.5 | 41 | 45 | 16.6 | 17.6 |
| (A) Snap plus fade, run 2 | 13.0 / 12.1 / 12.5 | 43 | 44 | 17.7 | 17.9 |
| (B0) Hover in and out of a row, no transition (what ships: the row's hover fill is instant) | 13.3 / 11.8 / 12.5 | 25 over 20 moves | - | 0.0 | - |
| (B) Hover in and out of a row with a paint-only transition added by injected CSS (`background` over `--dur-2`, 200 ms) | 15.4 / 12.9 / 12.7 | 55 over 20 moves | - | 18.9 | - |

Style and layout in a fade frame: median 0.10 ms, worst 0.85 (height fold: median 0.27 to 0.31, worst 0.85 to 4.0). Paint in a fade frame: median 0.5 (height: 0.2 to 0.3).

- **No colour or paint transition ships inside the card.** The only animated things in it are the five chevrons (`transform`, 120 ms, compositor-only). A row's hover fill has no transition (computed `transition-duration` 0s). So (B) as asked could not be run on shipped motion. (B0) is the same hover with no motion: its 25 dropped frames, with the compositor idle (composite 0), are the noise floor of this loaded machine over 20 windows. For (B) I injected a 200 ms `background` transition on the row press, which is the smallest paint-only motion that can be added.
- **Any motion inside the glass card drops frames here.** A 200 ms background fade on one row, with no layout at all, takes the composite median to 18.9 ms (over the 16.7 ms frame) and drops 55 frames in 20 moves, 30 above the noise floor. The glass is re-blurred under every animated frame, whatever moves. So the software environment, not the height transition, explains most of the drops.
- **The fade costs less than the height fold, but not clearly below the frame budget.** Snap plus fade: 41 to 45 dropped against 71 to 108 for the height fold (the two height runs bracket the load of the fade runs), composite median 16.6 to 17.9 against 20.3 to 23.7, and style and layout about a third. The fade still sits at the 16.7 ms frame, like the row fade, so it too drops frames in software compositing. The height fold adds about 3 to 6 ms of composite per frame (the blurred backdrop also changes size) and about 30 to 60 dropped frames per 20 presses over a paint-only fade.
- Caveats: one run each for (B); load 9 to 15 and no repeat of the (B0) noise floor; no GPU.
