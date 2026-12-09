import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildSidebarParityFixture,
  SIDEBAR_PARITY_FIXTURE_PATH,
} from "./gen-sidebar-parity-fixtures";
import { SIDEBAR_PARITY_SCENARIOS } from "./sidebar-parity-scenarios";

const root = fileURLToPath(new URL("..", import.meta.url));

describe("gen-sidebar-parity-fixtures", () => {
  it("matches the checked-in fixture; run `pnpm gen:sidebar-parity` when this fails", async () => {
    const checkedIn = await readFile(`${root}${SIDEBAR_PARITY_FIXTURE_PATH}`, "utf8");
    // Compared line by line, so that a failure names the cases that changed.
    expect(checkedIn.split("\n")).toEqual(
      buildSidebarParityFixture(SIDEBAR_PARITY_SCENARIOS).split("\n"),
    );
  });

  it("refuses scenarios that hold an id twice", () => {
    const scenario = SIDEBAR_PARITY_SCENARIOS[0]!;
    expect(() => buildSidebarParityFixture([scenario, scenario])).toThrow(scenario.id);
  });
});
