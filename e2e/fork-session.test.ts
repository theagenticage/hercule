/**
 * Tests that a Thread forks through the release binary, on every harness that
 * declares fork (spec 06 section 2): `hercule session continue <id> --mode
 * fork` on a stopped Thread starts a new session that knows what its parent
 * was told, and the parent does not learn what the fork was told.
 *
 * Opt-in, like `session.test.ts`: it spends the developer's tokens. Set
 * `HERCULE_LIVE_SESSION_TEST=1` to run it. Each harness runs only when its
 * login is given, as `LIVE_HARNESSES` in `e2e/harness.ts` documents, and is
 * skipped with a message otherwise.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  deleteMasterKeyItem,
  findCompiledBinary,
  runCli,
  startController,
  type Controller,
} from "../scripts/controller-process";
import {
  LIVE_HARNESSES,
  LOGIN_DEADLINE_MS,
  collectAssistantText,
  completeSetupAndLogin,
  createTemporaryHome,
  isLiveSessionTestEnabled,
  parseJsonOutputOrFail,
  prepareHarness,
  sendSessionInput,
  stopSessions,
  waitForEnrolledRunner,
  waitForExit,
  waitForTurns,
  type PreparedHarness,
  type Session,
  type TemporaryHome,
} from "./harness";

/** Opt-in: `pnpm test:binary` on any machine must not silently spend a subscription. */
const wanted = isLiveSessionTestEnabled();

/** Long enough for a cold harness to start, connect and reply to one prompt. */
const TURN_DEADLINE_MS = 180_000;

let binary: string;
/** The controller's home, which the CLI is logged in from. */
let state: TemporaryHome;
/** The `HOME` of the controller and its runner. */
let userHome: TemporaryHome;
let controller: Controller;
let url: string;
let apiKey: string;
let runnerId: string;

/** The sessions started here, so the suite can stop each one before the controller goes. */
const started: Array<string> = [];

const runLoggedInCli = (args: ReadonlyArray<string>, stdin?: string) =>
  runCli(args, { home: state.home, binary, stdin });

beforeAll(async () => {
  if (!wanted) return;
  binary = findCompiledBinary();
  userHome = createTemporaryHome();
  // The Hercule Home sits inside the `HOME`, as `~/.hercule` does in a real install.
  const hercule = join(userHome.home, ".hercule");
  mkdirSync(hercule);
  state = { home: hercule, remove: () => deleteMasterKeyItem(hercule) };
  controller = await startController({
    home: state.home,
    binary,
    env: { HOME: userHome.home, GIT_CONFIG_NOSYSTEM: "1" },
  });
  url = controller.url;
  apiKey = await completeSetupAndLogin({ home: state.home, url, binary, apiKeyName: "e2e-fork" });
  runnerId = await waitForEnrolledRunner({ home: state.home, binary });
}, LOGIN_DEADLINE_MS);

afterAll(async () => {
  if (started.length > 0) await stopSessions({ home: state.home, binary, ids: started });
  await controller?.stop().catch(() => -1);
  state?.remove();
  userHome?.remove();
});

/** Starts a Thread in Full access in a scratch folder, and returns its id. */
const startThread = async (prepared: PreparedHarness, input: string): Promise<string> => {
  const session = parseJsonOutputOrFail<Session>(
    await runLoggedInCli(
      [
        "session",
        "spawn",
        "--account",
        prepared.providerAccountId,
        "--harness",
        prepared.harnessId,
        "--runner",
        runnerId,
        ...(prepared.model === undefined ? [] : ["--model", prepared.model]),
        "--workspace",
        JSON.stringify({ kind: "ephemeral", checkouts: [] }),
        "--access-mode",
        "full-access",
        "--json",
      ],
      input,
    ),
  );
  started.push(session.id);
  return session.id;
};

const readReply = async (id: string, turns: number): Promise<string> => {
  const rows = await waitForTurns({
    home: state.home,
    binary,
    id,
    count: turns,
    timeoutMs: TURN_DEADLINE_MS,
  });
  const ends = rows.flatMap((row, index) => (row.event._tag === "turn.completed" ? [index] : []));
  // Only the last turn's reply.
  return collectAssistantText(rows.slice((ends[turns - 2] ?? -1) + 1));
};

// Each harness is passed with its label first, because `%s` prints a label
// without the quotes that `$label` would add.
describe.skipIf(!wanted).each(LIVE_HARNESSES.map((harness) => [harness.label, harness] as const))(
  "Forking a %s Thread",
  (label, harness) => {
    const skipReason = harness.findSkipReason();
    let prepared: PreparedHarness | undefined;

    beforeAll(async () => {
      if (skipReason !== undefined) return;
      prepared = await prepareHarness(harness, {
        home: state.home,
        binary,
        url,
        apiKey,
        runnerId,
        // The controller's own runner keeps its storage in the controller's home.
        runnerHome: state.home,
      });
    }, LOGIN_DEADLINE_MS + 30_000);

    it(
      "starts a new session that knows the parent's past, and leaves the parent as it was",
      async (ctx) => {
        if (prepared === undefined) {
          ctx.skip(skipReason);
          return;
        }
        const parent = await startThread(
          prepared,
          "Remember the number 7. Reply with the single word OK.",
        );
        await readReply(parent, 1);
        await runLoggedInCli(["session", "stop", parent]);
        await waitForExit({ home: state.home, binary, id: parent, timeoutMs: 60_000 });

        const fork = parseJsonOutputOrFail<Session>(
          await runLoggedInCli(
            ["session", "continue", parent, "--mode", "fork", "--json"],
            "Remember the number 9 as well. Then list every number I asked you to remember, separated by commas, and nothing else.",
          ),
        );
        started.push(fork.id);
        const forkReply = await readReply(fork.id, 1);
        console.log(`[${label}] the fork: ${JSON.stringify(forkReply)}`);
        expect(fork.id).not.toBe(parent);
        expect(forkReply).toContain("7");
        expect(forkReply).toContain("9");
        await runLoggedInCli(["session", "stop", fork.id]);
        await waitForExit({ home: state.home, binary, id: fork.id, timeoutMs: 60_000 });

        await sendSessionInput({
          home: state.home,
          binary,
          id: parent,
          input:
            "List every number I asked you to remember, separated by commas, and nothing else.",
        });
        const parentReply = await readReply(parent, 2);
        console.log(`[${label}] the parent: ${JSON.stringify(parentReply)}`);
        expect(parentReply).toContain("7");
        expect(parentReply).not.toContain("9");
      },
      TURN_DEADLINE_MS * 4,
    );
  },
);
