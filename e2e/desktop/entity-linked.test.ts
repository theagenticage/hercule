/**
 * Tests that `hercule entity linked <task-id>` answers a session's token as it
 * answers the user's (spec 11, `externalEntity.listForTask`): the read needs
 * `task.read` only, so a thread reads the things its own Task links. The test
 * starts no window: it lives with the packaged app's suite only because a
 * session needs a scripted runner, which the suites in `e2e/` cannot import.
 * That the list holds a linked pull request is tested in
 * `e2e/card-follows-pull-request.test.ts`, against a stand-in for GitHub.
 *
 * Run `pnpm build:desktop` and `pnpm build:binary` first.
 */
import { describe, expect, it } from "vitest";
import { findCompiledBinary, runCli } from "../../scripts/controller-process";
import { arrangeFleet } from "./harness";

describe("hercule entity linked", () => {
  it("answers a session's token and the user's alike, and fails not_found for an unknown task", async () => {
    const arranged = await arrangeFleet();
    const runner = await arranged.fleet.enlistRunner("linked-runner");
    const [thread] = await arranged.fleet.spawnThreads(1, { runner });
    // The runner holds the thread, and so its token, once the controller has
    // started it there; a thread joins a Task of its own when it starts.
    await arranged.waitForStatus(thread!.id, "busy");
    const { taskId } = await arranged.client.session.read({ params: { id: thread!.id } });
    expect(taskId).toBeDefined();
    const readAs = (token: string, id: string) =>
      runCli(["entity", "linked", id, "--json"], {
        home: arranged.home,
        binary: findCompiledBinary(),
        env: { HERCULE_API_URL: arranged.url, HERCULE_TOKEN: token },
      });

    const asSession = await readAs(runner.readSessionToken(thread!.id), taskId!);
    const asUser = await readAs(arranged.fleet.token, taskId!);
    const unknown = await readAs(arranged.fleet.token, "0199f0b7-0000-7000-8000-00000000dead");

    expect(asSession.code, asSession.stderr).toBe(0);
    expect(JSON.parse(asSession.stdout)).toEqual({ items: [] });
    expect(asUser.code, asUser.stderr).toBe(0);
    expect(JSON.parse(asUser.stdout)).toEqual({ items: [] });
    expect(unknown.code).not.toBe(0);
    expect(unknown.stderr).toMatch(/not.found|no such task/i);
  }, 120_000);
});
