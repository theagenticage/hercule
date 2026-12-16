/** Tests which threads and projects the command palette finds, and by what words. */
import { assert, describe, it } from "vitest";
import { buildProject, buildSession } from "../threads/workspaces.testing";
import { buildPaletteThreadAndProjectItems, rankPaletteItems } from "./index";

const NOW = Date.UTC(2026, 11, 12, 12);

const projects = [buildProject("p-web", "Webshop"), buildProject("p-ops", "Ops")];
const sessions = [
  buildSession({ id: "s-login", title: "Fix the login redirect", projectId: "p-web" }),
  buildSession({ id: "s-role", title: "Untitled", role: "release notes", projectId: "p-ops" }),
  buildSession({
    id: "s-gone",
    title: "Fix the old login form",
    archived: { at: "2026-12-01T09:00:00.000Z", by: "user" },
  }),
  buildSession({ id: "s-step", title: "Fix the login step", agentId: "a-1", runId: "r-1" }),
  buildSession({ id: "s-lost", title: "Fix a lost project", projectId: "p-deleted" }),
];

const findKeys = (query: string): ReadonlyArray<string> =>
  rankPaletteItems(buildPaletteThreadAndProjectItems(sessions, projects), query, NOW).flatMap(
    (section) => section.matches.map((match) => match.item.key),
  );

describe("buildPaletteThreadAndProjectItems", () => {
  it("finds open Threads by title, role and project name, and never an archived or step session", () => {
    assert.deepStrictEqual(findKeys("fix login"), ["thread:s-login"]);
    assert.deepStrictEqual(findKeys("release"), ["thread:s-role"]);
    assert.deepStrictEqual(findKeys("webshop"), ["project:p-web", "thread:s-login"]);
    // A project the read does not hold leaves the thread findable, by its own words only.
    assert.deepStrictEqual(findKeys("lost"), ["thread:s-lost"]);
  });
});
