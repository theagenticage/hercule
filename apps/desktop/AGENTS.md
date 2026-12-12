# The desktop app

Measure a change's performance cost with `pnpm --filter @hercule/desktop perf:counts --write-baseline` on `main`, then `perf:counts` on your branch (`perf:counts:container` on Linux without Chromium's libraries), and explain in the PR any count that went up.
CI runs the same check on every desktop PR and posts its report as a PR comment; it never fails on a count.

## The full perf run

The counts check cannot see everything. Run the full perf script as well, on the platform you have, for:

- a change to the process model, main, preload or the IPC contract;
- a change to streaming, the transcript, or anything drawn per frame (animation, glass, faces);
- memory, launch time, frame times and wakeups, which the counts check does not measure;
- once per map, after its last slice, and before a release, to calibrate the counts against the real app.

```
pnpm build:desktop && pnpm build:binary
pnpm --filter @hercule/desktop perf                                     # macOS, or Linux with Chromium's libraries
node apps/desktop/container/run.ts -- pnpm --filter @hercule/desktop perf  # a headless Linux machine
```

It launches the packaged app against the compiled controller in a scratch Hercule Home and prints the budget table from `scripts/perf.ts`. A reading over budget is marked "over" and does not fail the run. How each platform's readings are judged (ADR 0051):

- **On a Mac,** against the budgets: launch and paint times, the summed footprint and the renderer's, wakeups and CPU. A Linux reading is never compared with them; the script prints it and does not judge it.
- **On both,** the counts: the process count (zygotes listed, not counted), bundle bytes, work per streamed token, and no idle timers.
- **On Linux, before against after.** Memory and time have no budget there. Compare the change with the same tree without it, on the same machine and setup, back to back in the same container image, with the host's load recorded. The tolerance is about 5 MB of PSS summed and 3 MB for the renderer; a time needs repeats. Memory on Linux is PSS (`/proc/<pid>/smaps_rollup`), not footprint, and Electron's `idleWakeupsPerSecond` there counts voluntary context switches, not wakeups.
- **When the machine is too busy** for reliable Linux timings, the PR holds instead the bundle bytes (`bun run scripts/compare-bundle.ts`), a written cost review reasoned from the code (processes, idle work, work per streamed token, memory), and each row that was not measured, named as such with the reason. A cost review is never presented as a measurement.

## Renderer layout

The renderer (`src/renderer`) follows the root `AGENTS.md` §Web app layout, with its own components in place of `@hercule/ui` and `screens/`: it never imports `@hercule/ui`. Every read `ensureShellData` loads uses `SHELL_READ_OPTIONS`, and a test fails when one does not.

## The React Compiler

The renderer is built with the React Compiler, which skips a component it cannot compile without a word: the component then runs without the compiler's memoization (a draft composer without it redraws on every keystroke). `src/renderer/react-compiler.test.ts` runs the compiler over every renderer source file and fails on any skipped function, with the file, the line and the compiler's reason:

```
pnpm test:react apps/desktop/src/renderer/react-compiler.test.ts
```

- The usual cause is a default value in a destructuring, in the props (`function Chip({ size = 16 })`) or in the body (`const { data = [] } = useQuery()`). The Babel 8 the build uses makes the compiler refuse it. Take the value without the default and apply it in the body: `{ size: sizeProp }`, then `const size = sizeProp ?? 16`.
- A `"use no memo"` directive must stay the first statement of the function body, so new lines go after it.
- A skip that cannot be fixed, such as a function that calls `useVirtualizer` or that disables a React lint rule on purpose, goes in `ALLOWED_SKIPS` in that test with the compiler's message and the reason. The test also fails when an entry matches no skip. A function that opts out with `"use no memo"` is not a skip.

## Checks

The desktop pair is the desktop app's counterpart of the root's packaging pair, on macOS or on Linux. `pnpm test:desktop` launches the packaged app, so it needs `pnpm build:desktop` before it, and `pnpm build:binary` too, because the app signs in to the compiled controller. With Docker, on a headless Linux machine or on a Mac, `pnpm test:desktop:container` builds both in a container, as unpacked folders only, and runs the suite on a virtual screen (`apps/desktop/container`). Its arguments go to `vitest`, such as test files or `--shard=2/6`.

**A desktop PR needs these checks on one platform, Linux or Mac, never both** (Rogier, 2026-11-04, ADR 0051). Use the one you have. A headless Linux machine is enough. CI covers the other:

- macOS runs `pnpm build:desktop`, `pnpm compare:bureau` and the end-to-end files that do not depend on a screen, timing or focus. `compare:bureau` runs only there, and nobody needs a Mac to run it.
- Linux runs the whole end-to-end suite in the container, split over parallel runners by recorded run time (`desktop-e2e-linux`), installs the `.deb` on a real Ubuntu 24.04 host and starts it with the sandbox on, and runs `ui:metrics`.
- On `main`, `edge-build` also runs `e2e/desktop/package.test.ts` on the signed app it builds for the `edge` prerelease.

```
pnpm build:desktop           # vite build of main, preload and renderer, the bundle budget check, then the release and test packages
pnpm build:desktop:unpacked  # the same, but on Linux the release package is the unpacked folder only: no .deb or Arch package, which no test reads
pnpm test:desktop            # Playwright drives the test package: window, security, fuses, IPC
pnpm test:desktop:container  # the same in Docker on a virtual screen, on Linux or a Mac
```

The desktop app's looks are checked in two places. The app is its own pixel reference (ADR 0047):

- **The goldens** are 606 PNGs in `apps/desktop/ui-goldens/`: the 101 screens of `capture:ui` at 1x, in the six themes. `ui:metrics` records them on Linux and compares every pixel exactly, in the same pass as its metrics and their ratchet. When a golden fails on a screen you meant to change, re-record with `--write-goldens`, then look at every golden that moved in the diff before committing it, as for the Android goldens (`docs/agents/checks.md`). Rendering that only a Mac shows, such as font smoothing, is not in them. Rogier checks it by eye on his Mac; it is not a step of your PR.
- **The piece sheet** (faces, marks, icons) is compared with the frozen Crew Bureau book by `pnpm compare:bureau`, in CI on macOS. The book is not edited.

```
pnpm --filter @hercule/desktop ui:metrics                   # the metrics, the ratchet, and the goldens
pnpm --filter @hercule/desktop ui:metrics --write-goldens   # re-record the goldens (never bypasses the ratchet)
pnpm --filter @hercule/desktop ui:metrics --write-baseline  # re-write the metrics baseline; a worse number needs its reason in the PR body
pnpm --filter @hercule/desktop ui:metrics --write-goldens --write-baseline  # both in one run, when both moved
pnpm --filter @hercule/desktop ui:metrics --screens inbox --no-goldens      # one screen, no pixels: for while coding
```

`--screens inbox --no-goldens` runs on the host in seconds, with no container. Use it per slice, to see the numbers of the screen you are changing. It checks only that screen's keys against the baseline and skips the goldens, so it is never the check: the full run above stays the check before a PR. It cannot write the baseline or the goldens. On the host, pixel-based numbers (contrast, clipping) can differ from the linux/amd64 baseline, so a difference there is a hint, and the container run decides.

On a Mac, or a Linux machine without Chromium's libraries, run `pnpm --filter @hercule/desktop ui:metrics:container`, which takes the same flags. It runs on linux/amd64, the platform the goldens are recorded on, which a Mac emulates (several minutes). On a Mac it works in a copy of the checkout and copies the goldens, the baseline and the report back. Any other command runs in the container with `node apps/desktop/container/run.ts -- <command>`.
