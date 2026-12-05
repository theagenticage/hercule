/** Tests the palette commands that act on the open thread's row. */
import { describe, expect, it, vi } from "vitest";
import type { GroupRow } from "@hercule/client-core";
import { buildPaletteCommands } from "./palette-commands";

/** Returns a row with the given open and all thread ids, the only fields these commands read. */
const buildRow = (doneIds: readonly string[], threadIds: readonly string[]): GroupRow =>
  ({ doneIds, threadIds }) as GroupRow;

/** Builds the commands for an open thread whose row is `shown` when the palette opens and `live` when a command runs. */
const buildCommands = (shown: GroupRow, live: GroupRow | undefined) => {
  const markDone = vi.fn();
  const reopen = vi.fn();
  const commands = buildPaletteCommands({
    navigate: vi.fn(),
    openNewThread: vi.fn(),
    toggleSidebar: vi.fn(),
    showFace: vi.fn(),
    saveTheme: vi.fn(),
    openThread: { row: shown, readRow: () => live, markDone, reopen },
  });
  return { commands, markDone, reopen };
};

describe("Mark done", () => {
  it("marks the threads the row has open when it runs, as the header does", () => {
    const { commands, markDone } = buildCommands(
      buildRow(["a", "b"], ["a", "b"]),
      buildRow(["b"], ["a", "b"]),
    );
    void commands.find((command) => command.key === "mark-done")!.run();
    expect(markDone).toHaveBeenCalledExactlyOnceWith(["b"]);
  });

  it("leaves out a thread that joined the row after the palette opened", () => {
    const { commands, markDone } = buildCommands(
      buildRow(["a"], ["a"]),
      buildRow(["a", "c"], ["a", "c"]),
    );
    void commands.find((command) => command.key === "mark-done")!.run();
    expect(markDone).toHaveBeenCalledExactlyOnceWith(["a"]);
  });

  it("does nothing once every thread of the row is done", () => {
    const { commands, markDone } = buildCommands(buildRow(["a"], ["a"]), buildRow([], ["a"]));
    void commands.find((command) => command.key === "mark-done")!.run();
    expect(markDone).not.toHaveBeenCalled();
  });

  it("does nothing once the thread has no row", () => {
    const { commands, markDone } = buildCommands(buildRow(["a"], ["a"]), undefined);
    void commands.find((command) => command.key === "mark-done")!.run();
    expect(markDone).not.toHaveBeenCalled();
  });
});

describe("Reopen", () => {
  it("reopens every thread of the row while they are all done", () => {
    const { commands, reopen } = buildCommands(buildRow([], ["a", "b"]), buildRow([], ["a", "b"]));
    void commands.find((command) => command.key === "reopen")!.run();
    expect(reopen).toHaveBeenCalledExactlyOnceWith(["a", "b"]);
  });

  it("leaves out a thread that joined the row after the palette opened", () => {
    const { commands, reopen } = buildCommands(buildRow([], ["a"]), buildRow([], ["a", "c"]));
    void commands.find((command) => command.key === "reopen")!.run();
    expect(reopen).toHaveBeenCalledExactlyOnceWith(["a"]);
  });

  it("does nothing once the thread was reopened elsewhere", () => {
    const { commands, reopen } = buildCommands(buildRow([], ["a"]), buildRow(["a"], ["a"]));
    void commands.find((command) => command.key === "reopen")!.run();
    expect(reopen).not.toHaveBeenCalled();
  });
});
