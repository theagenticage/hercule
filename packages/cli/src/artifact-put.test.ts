/**
 * Tests `hercule artifact put`: it sends the HTML file, and the data file
 * as JSON, and prints the reference to paste in a reply; it sends nothing
 * for data that is not JSON or a request over the controller's limit.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "./index";
import { buildId, stubFetch, stubIo, type StubRequest } from "./testing";

const ARTIFACT_ID = buildId("a7");
const AT = "2026-12-03T10:00:00.000Z";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "hercule-artifact-put-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** Writes `text` to a file named `name` in the test's home, and returns its path. */
const writeFile = (name: string, text: string): string => {
  const path = join(home, name);
  writeFileSync(path, text);
  return path;
};

/** Returns a CLI on a stub controller that answers a put with revision 2 of an artifact titled `title`. */
const createCli = (title = "Commits per week") => {
  const fetch = stubFetch(() => ({
    id: ARTIFACT_ID,
    sessionId: buildId("5e"),
    kind: "html",
    createdAt: AT,
    createdBy: "user",
    newest: {
      revision: 2,
      title,
      takesInput: true,
      hasData: true,
      at: AT,
      actor: "user",
    },
  }));
  const io = stubIo({
    env: { HERCULE_TOKEN: "test-token", HERCULE_API_URL: "http://controller.test" },
    fetch,
  });
  return {
    io,
    fetch,
    run: (...argv: ReadonlyArray<string>) => main(["--home", home, "artifact", "put", ...argv], io),
  };
};

const readPut = (calls: ReadonlyArray<StubRequest>) =>
  calls.find((call) => call.method === "POST" && call.path === "/api/v1/artifacts")?.body;

describe("hercule artifact put", () => {
  it("sends the HTML and the data, and prints the reference to paste", async () => {
    const { run, fetch, io } = createCli();
    const html = writeFile("chart.html", "<p>weeks</p>");
    const data = writeFile("weeks.json", '{ "weeks": [3, 5] }');

    const code = await run("--id", ARTIFACT_ID, html, "--data", data, "--note", "log scale");

    expect(code).toBe(0);
    expect(readPut(fetch.calls)).toEqual({
      id: ARTIFACT_ID,
      html: "<p>weeks</p>",
      data: { weeks: [3, 5] },
      note: "log scale",
    });
    expect(io.stdout).toEqual([`![Commits per week](artifact:${ARTIFACT_ID}@2)`]);
  });

  it("escapes what would end the title or turn it into markup", async () => {
    const { run, io } = createCli("A] [B] \\ *C* <d> &amp; _e_ ~f~");

    await run(writeFile("page.html", "<p>x</p>"), "--title", "anything");

    expect(io.stdout).toEqual([
      String.raw`![A\] \[B\] \\ \*C\* \<d> \&amp; \_e\_ \~f\~](artifact:${ARTIFACT_ID}@2)`,
    ]);
  });

  it("sends nothing for data that is not JSON, or for a request over 2 MiB", async () => {
    const html = writeFile("page.html", "<p>x</p>");
    const cases: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
      [[html, "--data", writeFile("rows.csv", "week,commits\n1,3")], "rows.csv is not JSON"],
      [
        [writeFile("big.html", "x".repeat(2 * 1024 * 1024)), "--title", "Big"],
        "the HTML and data together must be under 2 MiB",
      ],
      [["--title", "No file"], "give the HTML file to store"],
    ];
    for (const [argv, reason] of cases) {
      const { run, fetch, io } = createCli();
      const code = await run(...argv);
      expect(code, reason).toBe(2);
      expect(readPut(fetch.calls), reason).toBeUndefined();
      expect(io.stderr.join("\n"), reason).toContain(reason);
    }
  });
});
