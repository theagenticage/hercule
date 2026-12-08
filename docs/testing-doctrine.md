# Test Quality Doctrine & Anti-Flake Policy

This document is normative for every test in Hercule. It applies alongside `CODING_STANDARDS.md`, `GLOSSARY.md`, and `AGENTS.md`.

A test suite is a liability until it earns its keep. Every test adds runtime, maintenance cost, and refactor friction. We keep only tests that catch real defects in production code deterministically.

---

## Part 1: Test Quality Doctrine

### 1. One contract, one owner
Every rule, invariant, or formatting decision has **one** primary test owner: the module that computes it.
- Domain rules live in controller services/repositories or `packages/client-core`.
- Upper layers (HTTP handlers, desktop/web screens, routes, harness adapters) test **only what they add**: wiring, transport, lifecycle, or interaction.
- A screen test verifies that the owner's output is rendered and wired to user actions, never re-testing every edge case of wording or formatting computed in `packages/client-core`.
- A harness adapter test verifies adapter-specific normalization and wire protocol, never re-testing shared helpers (`edited-paths`, `gateway-tool-name`, etc.).

### 2. A failing test must mean production is broken
A test that breaks under a behavior-preserving refactor is a false alarm. The following are banned:
- **CSS class, inline style, and DOM structure assertions** (`toHaveClass`, `className`, `classList.contains`, `querySelector(".foo")`, `.style.x`) except for computed layout/motion values (`view-transition-name`, virtualization heights, resizable pane widths, motion transforms). Assert observable semantics instead: `role`, accessible name, `aria-*`, `data-state`, or `inert`. Visual appearance is owned by desktop goldens.
- **Constant pins**: asserting `expect(SOME_CONST).toBe(literal)` or tautologies derived from the same constant.
- **Copied inventories**: duplicating a production list/union/table into a test file and asserting equality. Write generic invariant tests over the exported table instead (e.g., walking `OPERATIONS` from `@hercule/contract`).
- **Multi-layer wording duplication**: asserting the exact same copy across `client-core`, `screens/`, `routes/`, and `e2e/`.

### 3. Test our code, not third-party code
Never write tests whose only purpose is verifying:
- **Basic DOM / HTML / React / Radix mechanics**: `<button onClick>` fires, `<button disabled>` is inert, `<label htmlFor>` focuses `<input id>`, `<input>` holds typed text, a popover opens when clicked.
- **Effect Schema built-in behavior**: omitting a required field fails decode, or a plain struct round-trips unchanged. Schema tests cover only **our** logic: custom refinements, length/character caps, grammars, defaults, secret stripping, and backward-compatible decoding of stored/wire data.
- **SQLite DDL mechanics**: `ADD COLUMN` sets existing rows to `NULL`, `CREATE TABLE` creates columns visible in `pragma_table_info` / `sqlite_master`. Migration tests live beside `NNNN-*.ts` **only** when the migration rewrites existing rows (`UPDATE`, `INSERT INTO`, `DELETE FROM`, or a table rebuild that copies rows) or enforces a migration refusal. Query-plan (`EXPLAIN QUERY PLAN`) and constraint invariants belong in the owning repository test (one per hot query), not duplicated per migration.
- **Vendored upstream code**: vendored directories (e.g., `packages/acp/vendor/**`) are excluded from test runs; we test our own boundary wrapper (`packages/acp/src/`).
- **Static plugin metadata echoes**: deep-equaling literal titles, IDs, or kinds registered by a plugin manifest. Test plugin logic (parsing, quota, pagination, auth), not static declarations.

### 4. Never restate the type system
TypeScript (`bun check`) and Effect Schema own static structure. Do not write runtime tests that check required fields, union exhaustiveness, or return types already guaranteed by the compiler. (Exception: explicit `expectTypeOf` boundary tests that enforce architectural fences, such as `packages/client-core/src/client.test.ts` proving Effect types never leak to browser clients.)

### 5. Independent oracles and honest fakes
- Expected values must be literals or derived from an independent oracle, never computed by calling the function or renderer under test.
- Fakes speak the wire protocol; they do not re-implement controller business logic. Any fake that mirrors controller rules must pass the controller's own contract test table.

### 6. Bug regressions
A bug regression test must:
1. Live at the owning boundary (one regression test, not replayed across every layer the bug crossed).
2. Demonstrably fail on the pre-fix code for the intended reason and pass after the fix.

### 7. Shared setup, not per-file boilerplate
Use the domain's `testing.ts` row builders and the app's shared world/render builders (`renderApp`). Do not scatter raw `INSERT INTO` SQL or hand-rolled `openScreen()` wrappers across dozens of test files.

### 8. Performance is measured by work, not wall clock
Ordinary tests may assert deterministic work counts (SQL statement counts, render counts, request counts, DOM node counts). Wall-clock timing assertions (`performance.now()`, `Date.now()` elapsed checks, `< 20ms`) are banned in unit/integration tests; they belong only in opt-in `*.speed.test.ts` suites.

---

## Part 2: Anti-Flake Policy ("Wait for an event, never for time")

Flaky tests erode trust in CI and waste engineering time. Determinism is a hard requirement.

### P1. Real-time waits are banned
No test, test helper, or fake may wait on wall-clock time:
- Banned: `setTimeout(resolve, ms > 0)`, `setInterval`, `Bun.sleep`, live `Effect.sleep`, `page.waitForTimeout`, custom `sleep()` / `delay()` helpers, and polling loops with sleeps (`while (!ready) await sleep(1)`).

### P2. Wait for a controlled signal instead
| Pattern | Deterministic replacement |
|---|---|
| Polling until a fake receives a frame/request | Fake pushes to an Effect `Queue` (or resolves a `Deferred`); test awaits `Queue.take` / `Deferred.await`. |
| Waiting for a forked fiber to reach a point | Fake completes a `Deferred` at that hook point. |
| Waiting for a lock holder or concurrent workers | `Deferred` or `Latch` released once N workers enter. |
| Intervals, sweeps, grace periods, retries, timeouts | `TestClock.adjust(duration)` via `@effect/vitest` (`it.effect`). |
| File mtime differences | `fs.utimesSync`. |

### P3. "Nothing happened" requires a causal barrier
"Sleep N ms, then assert nothing happened" is banned: under CPU load it passes vacuously, and on fast machines it wastes time. Always assert absence **after an event causally ordered after the thing that could have happened**:
- A later frame on the same socket (e.g., `pingAndWaitForPong`).
- `TestClock.adjust` past the deadline followed by fiber completion.
- Flushing fake timers past a debounce window and checking `queryClient.isFetching() === 0`.
- Against a real child process, sending a sentinel request/prompt and asserting after its reply.

### P4. React & jsdom determinism
- Prefer synchronous rendering after `await renderApp()` (which awaits `router.load()`).
- Use `vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })` + `await act(() => vi.advanceTimersByTimeAsync(ms))` for debounces and typing pauses.
- Do not add new `waitFor(...)` / `findBy*(...)` calls with custom `{ timeout }` overrides or `asyncUtilTimeout` hacks. Drain queued microtasks/fetches deterministically via an iteration-bounded `settle()` helper rather than wall-clock polling.

### P5. Playwright & E2E
- Web-first assertions and `expect.poll` on observable UI/process state are permitted under the global hang limit (they wait for an event, not a fixed duration).
- `page.waitForTimeout(n)` and `sleep(n)` are banned.

### P6. Real processes and Git
Wait on process exit, stdout/stderr markers, or OS file events — never `sleep(1000)` in `afterAll` or after spawning a subprocess.

### P7. Zero retries, zero `.only`, zero unconditional `.skip`
- `retry: 0` everywhere. Retries hide flakes instead of fixing them.
- `.only` is rejected in CI.
- Unconditional `.skip` is banned; `skipIf` is permitted only for documented platform/binary preconditions.

### P8. Order independence
Tests must pass in any execution order, including under shared module caches (`isolate: false`). CI shuffles file and test order with a logged seed so any order-dependence bug is immediately reproducible.
