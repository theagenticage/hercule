/**
 * Proves the scripted fleet at the size of the Fleet screens' worst case,
 * against the compiled controller: 500 threads over two runners are spawned
 * and listed in one page. No app window is started. Run `pnpm build:binary`
 * first.
 */
import { describe, expect, it } from "vitest";
import { arrangeFleet } from "./harness";

describe("the scripted fleet, with many threads", () => {
  it("spawns 500 threads over two runners and lists them in one page", async () => {
    const { fleet, client } = await arrangeFleet();
    const runners = await Promise.all(
      ["scripted-1", "scripted-2"].map((name) =>
        fleet.enlistRunner(name, { maxConcurrentSessions: 250 }),
      ),
    );

    await Promise.all(runners.map((runner) => fleet.spawnThreads(250, { runner })));
    await expect
      .poll(
        async () => {
          const { items } = await client.session.query({ query: { kind: "thread", limit: 500 } });
          return items.filter((session) => session.status === "busy").length;
        },
        { timeout: 30_000 },
      )
      .toBe(500);
    const { items } = await client.session.query({ query: { kind: "thread", limit: 500 } });

    expect(items).toHaveLength(500);
  });
});
