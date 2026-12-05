# #1418: the Thread Card's fold, frame measurement

Scripts and results behind spec 17's Measured entry "The Thread Card's fold".
The run on 2026-12-05 was headless on Linux with software compositing, which
cannot judge dropped frames under the card's glass. Repeat it on a Mac with a
shown window (Playwright `headless: false`) before the glide is accepted.

- `measure/measure.mjs`: drives the renderer specimen and traces each fold; `analyze.mjs` and `table.mjs` summarise `runs/` (not committed: 117 MB of traces).
- `evidence/render.mjs`: the screenshot and video harness the measurement reuses; `evidence/README.md` says how to run it.
- Paths in the scripts point at `/tmp/agents-1205/`; change them to the checkout you run from.
- Every fixture is fake data.
