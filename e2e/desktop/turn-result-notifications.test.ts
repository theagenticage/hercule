/**
 * Tests the native notification of a Thread's turn end in the packaged app,
 * signed in to a real controller whose threads run on a scripted runner
 * (#1566):
 *
 * - a turn that completes while the window is hidden shows "Finished" under
 *   the Thread's title, and a click shows the window and opens the Thread;
 * - a turn that fails shows "Failed", and a turn the user stops shows
 *   nothing.
 *
 * The harness records main's notifications instead of showing them (see
 * `launchForTest`), so no banner reaches the desktop the suite runs on.
 *
 * Run `pnpm build:desktop` and `pnpm build:binary` first.
 */
import { describe, expect, it } from "vitest";
import { isWindowVisible } from "../../apps/desktop/scripts/packaged-app";
import {
  arrangeFleet,
  clickWaitingNotification,
  hideWindow,
  openSignedIn,
  readOpenThreadTitle,
  readWaitingNotifications,
} from "./harness";

/**
 * Starts a controller with `count` busy threads, "Thread 1" on, on a scripted
 * runner, and the app signed in to it with its window hidden.
 */
async function arrangeHiddenApp(count: number) {
  const arranged = await arrangeFleet();
  const runner = await arranged.fleet.enlistRunner("studio");
  const threads = await arranged.fleet.spawnThreads(count, { runner });
  for (const thread of threads) await arranged.waitForStatus(thread.id, "busy");
  const launched = await openSignedIn(arranged.url);
  await hideWindow(launched.app);
  return { ...arranged, ...launched, runner, threads };
}

describe("the notifications of the Threads' turn ends", () => {
  it("shows Finished for a turn that completes while the window is hidden, and opens the Thread when it is clicked", async () => {
    const { app, page, runner, threads } = await arrangeHiddenApp(1);
    expect(await readWaitingNotifications(app)).toEqual([]);

    runner.completeTurn(threads[0]!.id);

    await expect
      .poll(() => readWaitingNotifications(app))
      .toEqual([{ title: "Thread 1", body: "Finished", state: "shown" }]);

    await clickWaitingNotification(app, 0);

    await page.locator('section[aria-label="Transcript"]').waitFor();
    expect(await isWindowVisible(app)).toBe(true);
    expect(await readOpenThreadTitle(page)).toBe("Thread 1");
  });

  it("shows Failed for a turn that fails, and nothing for a turn the user stops", async () => {
    const { app, client, runner, threads, waitForStatus } = await arrangeHiddenApp(2);
    const [stopped, failing] = threads;

    await client.session.interrupt({ params: { id: stopped!.id }, payload: {} });
    await waitForStatus(stopped!.id, "idle");
    await runner.playScript(failing!.id, [{ kind: "end", state: "failed" }]);

    // The list that carries the failure carries the stop too, so nothing
    // more can come of the stop once the failure's notification is shown.
    await expect
      .poll(() => readWaitingNotifications(app))
      .toEqual([{ title: "Thread 2", body: "Failed", state: "shown" }]);
  });
});
