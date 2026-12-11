/**
 * Tests Artifacts over HTTP, against a real controller and one fake runner
 * (spec 11, "artifact"):
 *
 * - a put creates revision 1 in the caller's session, and a put with an id
 *   adds the next, copying the title and data left out, keeping input on
 *   once a revision had it; every revision stays readable;
 * - only a session creates an artifact, and a new one needs a title; a
 *   refused put writes no file;
 * - each distinct HTML and data is one file in the Data Root;
 * - a script that does not parse is refused, naming the script and its line
 *   in the HTML;
 * - a listing by session or by workspace, newest first, still answers after
 *   the workspace was disposed;
 * - a message an artifact's page sent reaches the agent with the artifact
 *   line, stores the revision's title, keeps both when its words are edited,
 *   and is refused from another session's artifact or from a revision put
 *   without input;
 * - the `artifact` grants.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SessionInput } from "@hercule/protocol";
import {
  MAX_PROMPT_LENGTH,
  splitPromptContext,
  type ArtifactSummary,
  type ArtifactWithRevision,
  type Grant,
} from "@hercule/contract";
import { withTransaction } from "../db";
import { get, post, readErrorBody, send } from "../http/testing";
import {
  WAIT_DEADLINE_MS,
  listInputs,
  reportTurnCompleted,
  createProfile,
  readSession,
  readSessionToken,
  spawnThreadWithGrants,
  waitForFrames,
  type Arranged,
} from "../sessions/testing";
import { createRepo, spawnWithCheckouts, withFleet } from "../workspaces/testing";

vi.setConfig({ testTimeout: WAIT_DEADLINE_MS * 2 + 10_000 });

const ARTIFACT_GRANTS: ReadonlyArray<Grant> = ["artifact.read", "artifact.write"];

const requestPut = (arranged: Arranged, body: unknown, token: string) =>
  post(arranged.harness.base, "/api/v1/artifacts", body, token);

const put = async (arranged: Arranged, body: unknown, token: string): Promise<ArtifactSummary> => {
  const response = await requestPut(arranged, body, token);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as ArtifactSummary;
};

const read = async (arranged: Arranged, id: string, search = ""): Promise<ArtifactWithRevision> => {
  const response = await get(
    arranged.harness.base,
    `/api/v1/artifacts/${id}${search}`,
    arranged.token,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as ArtifactWithRevision;
};

/** Lists artifacts with the query string `search`, and returns their ids in order. */
const listIds = async (arranged: Arranged, search: string): Promise<ReadonlyArray<string>> => {
  const response = await get(arranged.harness.base, `/api/v1/artifacts${search}`, arranged.token);
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { items: ReadonlyArray<ArtifactSummary> }).items.map(
    (artifact) => artifact.id,
  );
};

const runSql = (
  arranged: Arranged,
  statement: Effect.Effect<unknown, unknown, SqlClient.SqlClient>,
) =>
  Effect.runPromise(
    withTransaction(arranged.harness.sql, statement).pipe(
      Effect.provideService(SqlClient.SqlClient, arranged.harness.sql),
      Effect.orDie,
    ),
  );

/** Returns the names of the files in the Data Root's `artifacts/` folder. */
const listArtifactFiles = (arranged: Arranged): ReadonlyArray<string> => {
  const folder = join(arranged.harness.home, "data", "artifacts");
  return existsSync(folder) ? readdirSync(folder) : [];
};

/** Spawns a busy Thread whose session holds `grants`, and returns its id and token. */
const spawnArtist = async (arranged: Arranged, grants = ARTIFACT_GRANTS) => {
  const { session, token } = await spawnThreadWithGrants(
    arranged,
    `artist-${crypto.randomUUID()}`,
    grants,
  );
  return { sessionId: session.id, token };
};

/** Sends a message as the page of `artifactId`'s revision would, to the session `sessionId`. */
const sendFromPage = (
  arranged: Arranged,
  sessionId: string,
  artifactId: string,
  revision: number,
  text = "Option B",
) =>
  post(
    arranged.harness.base,
    `/api/v1/sessions/${sessionId}/input`,
    {
      text,
      steer: false,
      context: [{ kind: "artifact", artifactId, revision, title: "A title the page made up" }],
    },
    arranged.token,
  );

describe("artifact.put and artifact.read", () => {
  it("creates revision 1, and each revision copies what it leaves out", async () => {
    await withFleet(async (arranged) => {
      const { sessionId, token } = await spawnArtist(arranged);
      const created = await put(
        arranged,
        { title: "Commits", html: "<p>one</p>", data: { weeks: [3, 5] } },
        token,
      );
      expect(created).toMatchObject({
        sessionId,
        kind: "html",
        createdBy: `session:${sessionId}`,
        newest: { revision: 1, title: "Commits", takesInput: false, hasData: true },
      });

      // Any caller holding the grant revises; the artifact keeps its session.
      const second = await put(
        arranged,
        { id: created.id, html: "<p>two</p>", input: true, note: "log scale" },
        arranged.token,
      );
      expect(second).toMatchObject({
        sessionId,
        newest: { revision: 2, title: "Commits", takesInput: true, hasData: true, actor: "user" },
      });
      const third = await put(
        arranged,
        { id: created.id, title: "Commits per week", html: "<p>three</p>", data: null },
        token,
      );
      expect(third.newest).toMatchObject({ revision: 3, takesInput: true, hasData: false });

      const newest = await read(arranged, created.id);
      expect(newest.revisions.map((one) => one.revision)).toEqual([3, 2, 1]);
      expect(newest.revision).toMatchObject({ revision: 3, html: "<p>three</p>", data: null });
      expect((await read(arranged, created.id, "?revision=2")).revision).toMatchObject({
        html: "<p>two</p>",
        data: { weeks: [3, 5] },
        note: "log scale",
      });
      // Revision 1 never gains the input revision 2 was put with.
      expect((await read(arranged, created.id, "?revision=1")).revision.takesInput).toBe(false);

      const missing = await get(
        arranged.harness.base,
        `/api/v1/artifacts/${created.id}?revision=4`,
        arranged.token,
      );
      expect(missing.status).toBe(404);
      const written = await arranged.harness.audit("artifact.put");
      expect(written.map(({ payload }) => payload)).toEqual(
        [1, 2, 3].map((revision) => ({ artifactId: created.id, sessionId, revision })),
      );
    });
  });

  it("creates only from a session, and only with a title", async () => {
    await withFleet(async (arranged) => {
      const { token } = await spawnArtist(arranged);

      const fromUser = await requestPut(
        arranged,
        { title: "Mine", html: "<p>x</p>" },
        arranged.token,
      );
      expect(fromUser.status).toBe(400);
      expect((await readErrorBody(fromUser)).text).toContain("put it from a session");

      const untitled = await requestPut(arranged, { html: "<p>x</p>" }, token);
      expect(untitled.status).toBe(400);
      expect((await readErrorBody(untitled)).issues).toEqual([["title"]]);
      const unknown = await requestPut(
        arranged,
        { id: "0199e0e7-7b21-7000-8000-000000000001", html: "<p>x</p>" },
        token,
      );
      expect(unknown.status).toBe(404);
      // A refused put writes no file.
      expect(listArtifactFiles(arranged)).toEqual([]);
    });
  });

  it("stores each distinct HTML and data once, across revisions and artifacts", async () => {
    await withFleet(async (arranged) => {
      const { token } = await spawnArtist(arranged);
      const page = { html: "<p>same</p>", data: { weeks: [3, 5] } };

      const first = await put(arranged, { title: "One", ...page }, token);
      await put(arranged, { id: first.id, ...page, note: "again" }, token);
      await put(arranged, { title: "Two", ...page }, token);

      expect(listArtifactFiles(arranged)).toHaveLength(2);
    });
  });

  it("refuses a script that does not parse, naming the script and its line in the HTML", async () => {
    await withFleet(async (arranged) => {
      const { token } = await spawnArtist(arranged);
      const html = [
        "<h1>Open time</h1>",
        "<script>const ok = 1;</script>",
        '<script type="application/json">{ not: javascript</script>',
        '<script type="module">',
        "const rows = hercule.data;",
        "const total = ;",
        "</script>",
      ].join("\n");

      const response = await requestPut(arranged, { title: "Open time", html }, token);

      expect(response.status).toBe(400);
      expect((await readErrorBody(response)).text).toContain("script 3, line 6: Unexpected ;");
    });
  });
});

describe("artifact.query", () => {
  it("lists a session's and a workspace's artifacts newest first, also after disposal", async () => {
    await withFleet(async (arranged) => {
      // A thread in a workspace of its own, which the listing by workspace finds.
      const repo = await createRepo(arranged, "https://github.com/acme/web.git");
      const profile = await createProfile(arranged, "artist", ARTIFACT_GRANTS);
      const frame = await spawnWithCheckouts(arranged, profile.id, [repo]);
      const { sessionId } = frame;
      const workspaceId = String((await readSession(arranged, sessionId)).workspaceId);
      const token = readSessionToken(frame);
      const older = await put(arranged, { title: "Older", html: "<p>1</p>" }, token);
      const newer = await put(arranged, { title: "Newer", html: "<p>2</p>" }, token);
      const sql = arranged.harness.sql;
      // Fixed times, so the order does not depend on two puts in one millisecond.
      for (const [artifact, at] of [
        [older, "2026-01-01T00:00:00.000Z"],
        [newer, "2026-01-02T00:00:00.000Z"],
      ] as const) {
        await runSql(
          arranged,
          sql`UPDATE artifact_revisions SET created_at = ${at}
              WHERE artifact_id = unhex(${artifact.id.replaceAll("-", "")})`,
        );
      }
      expect(await listIds(arranged, `?sessionId=${sessionId}`)).toEqual([newer.id, older.id]);

      // A revision moves its artifact to the top.
      await put(arranged, { id: older.id, html: "<p>1b</p>" }, token);
      // Disposal marks the workspace deleted; its sessions keep their workspace id.
      await runSql(
        arranged,
        sql`UPDATE workspaces SET status = 'deleted'
            WHERE id = unhex(${workspaceId.replaceAll("-", "")})`,
      );
      expect(await listIds(arranged, `?workspaceId=${workspaceId}`)).toEqual([older.id, newer.id]);

      const unknown = await get(
        arranged.harness.base,
        `/api/v1/artifacts?sessionId=0199e0e7-0000-7000-8000-00000000dead`,
        arranged.token,
      );
      expect(unknown.status).toBe(404);
    });
  });
});

describe("session.input from an artifact's page", () => {
  it("sends the artifact line after the words and stores the revision's title", async () => {
    await withFleet(async (arranged) => {
      const { sessionId, token } = await spawnArtist(arranged);
      const artifact = await put(
        arranged,
        { title: "Empty Inbox: three directions", html: "<p>pick</p>", input: true },
        token,
      );

      const sent = await sendFromPage(arranged, sessionId, artifact.id, 1);
      expect(sent.status, await sent.clone().text()).toBe(200);
      const { inputId } = (await sent.json()) as { inputId: string };
      const reference = {
        kind: "artifact",
        artifactId: artifact.id,
        revision: 1,
        title: "Empty Inbox: three directions",
      };
      const stored = (await listInputs(arranged, sessionId)).find((input) => input.id === inputId);
      expect(stored).toMatchObject({ text: "Option B", context: [reference] });

      // An edit changes the words only: the message still came from the page.
      const edited = await send(
        "PATCH",
        arranged.harness.base,
        `/api/v1/sessions/${sessionId}/inputs/${inputId}`,
        { body: { text: "Option C" }, token: arranged.token },
      );
      expect(edited.status, await edited.clone().text()).toBe(200);

      reportTurnCompleted(arranged, sessionId, 2);
      const [frame] = await waitForFrames<SessionInput>(arranged.wire, "sessionInput", 1);
      expect(splitPromptContext(frame!.input.text)).toEqual({
        words: "Option C",
        artifact: { artifactId: artifact.id, revision: 1, title: "Empty Inbox: three directions" },
      });
    });
  });

  it("refuses another session's artifact, and a revision put without input", async () => {
    await withFleet(async (arranged) => {
      const mine = await spawnArtist(arranged);
      const other = await spawnArtist(arranged);
      const plain = await put(arranged, { title: "Plain", html: "<p>x</p>" }, mine.token);
      await put(arranged, { id: plain.id, html: "<p>y</p>", input: true }, mine.token);

      const elsewhere = await sendFromPage(arranged, other.sessionId, plain.id, 2);
      expect(elsewhere.status).toBe(400);
      expect((await readErrorBody(elsewhere)).text).toContain("belongs to another thread");

      const withoutInput = await sendFromPage(arranged, mine.sessionId, plain.id, 1);
      expect(withoutInput.status).toBe(400);
      expect((await readErrorBody(withoutInput)).text).toContain("put without --input true");
    });
  });
});

describe("the prompt limit with an artifact line", () => {
  it("refuses words that pass it with the line, when sent and when edited", async () => {
    await withFleet(async (arranged) => {
      const { sessionId, token } = await spawnArtist(arranged);
      const artifact = await put(arranged, { title: "Pick", html: "<p>x</p>", input: true }, token);
      const longest = "x".repeat(MAX_PROMPT_LENGTH);

      const sent = await sendFromPage(arranged, sessionId, artifact.id, 1, longest);
      expect(sent.status).toBe(400);
      const refusal = await readErrorBody(sent);
      expect(refusal.issues).toEqual([["text"]]);
      expect(refusal.text).toContain("the artifact line together pass");

      const short = await sendFromPage(arranged, sessionId, artifact.id, 1);
      const { inputId } = (await short.json()) as { inputId: string };
      const edited = await send(
        "PATCH",
        arranged.harness.base,
        `/api/v1/sessions/${sessionId}/inputs/${inputId}`,
        { body: { text: longest }, token: arranged.token },
      );
      expect(edited.status).toBe(400);
      expect((await readErrorBody(edited)).text).toContain("the artifact line the input carries");
    });
  });
});

describe("the artifact grants", () => {
  it("refuses a put without artifact.write and a listing without artifact.read", async () => {
    await withFleet(async (arranged) => {
      const { sessionId, token } = await spawnArtist(arranged, []);

      const putting = await requestPut(arranged, { title: "T", html: "<p>x</p>" }, token);
      expect(putting.status).toBe(403);
      expect((await readErrorBody(putting)).grant).toBe("artifact.write");

      const listing = await get(
        arranged.harness.base,
        `/api/v1/artifacts?sessionId=${sessionId}`,
        token,
      );
      expect(listing.status).toBe(403);
      expect((await readErrorBody(listing)).grant).toBe("artifact.read");
    });
  });
});
