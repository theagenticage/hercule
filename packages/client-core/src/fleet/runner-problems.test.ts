import { describe, expect, it } from "vitest";
import { MAX_FOLDER_PROBLEMS, type Runner } from "@hercule/contract";
import { describeRunnerProblems } from "./runner-problems";

const TIMEZONE = "UTC";
const TODAY = new Date("2026-11-02T14:00:00.000Z");
const LOCAL_ID = "01a06d02-beff-7037-9f5b-042822015952";
const FOLDER = "/home/mara/.hercule/runner/scratch/01a1c4f9-7b2e-7c31-9d0a-5e8b2f61a3d4";
const OTHER_FOLDER = "/home/mara/.hercule/runner/attachments/01a1c5e0";

type Problem = Runner["problems"][number];

const EXITED: Problem = {
  kind: "exited",
  since: "2026-11-02T12:14:00.000Z",
  error: "Could not listen on 127.0.0.1:4939 (EADDRINUSE).",
};
const FOLDER_WITH_FIX: Problem = {
  kind: "folderNotRemoved",
  since: "2026-11-02T12:14:00.000Z",
  path: FOLDER,
  reason: "It holds folders owned by root, such as bin/Debug.",
  fix: `sudo rm -rf -- '${FOLDER}'`,
};
const FOLDER_WITHOUT_FIX: Problem = {
  kind: "folderNotRemoved",
  since: "2026-11-02T13:30:00.000Z",
  path: OTHER_FOLDER,
  reason: "EPERM: operation not permitted, unlink 'invoice.pdf'",
  fix: null,
};

const buildRunner = (problems: readonly Problem[], id = LOCAL_ID): Runner => ({
  id,
  name: "beelink",
  connectivity: "offline",
  lifecycle: "active",
  reserved: false,
  version: "0.9.3",
  labels: [],
  facts: null,
  metrics: null,
  diskUsage: null,
  problems,
  maxConcurrentSessions: 16,
  diskWatermarkBytes: 10 * 1024 ** 3,
  lastSeenAt: "2026-11-02T12:14:00.000Z",
});

const describeProblems = (
  problems: readonly Problem[],
  localRunnerId: string | null = null,
  timezone = TIMEZONE,
) => describeRunnerProblems(buildRunner(problems), localRunnerId, timezone, TODAY);

describe("describeRunnerProblems", () => {
  it("has no block for a machine with no problem", () => {
    expect(describeProblems([])).toEqual([]);
  });

  describe("the runner that stopped", () => {
    it("says when it stopped, shows its last error, and names its log", () => {
      expect(describeProblems([EXITED])).toEqual([
        {
          kind: "exited",
          title: "The runner stopped",
          text: "It stopped at 12:14 and has not connected since. Its last error:",
          error: "Could not listen on 127.0.0.1:4939 (EADDRINUSE).",
          foot: [
            { text: "Its log has more: ", kind: "plain" },
            { text: "logs/runner.log", kind: "code" },
            { text: " in this machine's Hercule folder.", kind: "plain" },
          ],
        },
      ]);
    });

    it("says Hercule starts it again only for the runner this controller supervises", () => {
      const [supervised] = describeProblems([EXITED], LOCAL_ID);
      const [other] = describeProblems([EXITED], "01a06d02-0000-7000-8000-000000000009");

      expect(supervised).toMatchObject({
        text: "It stopped at 12:14 and has not connected since. Hercule keeps starting it again. Its last error:",
      });
      expect(other).toMatchObject({
        text: "It stopped at 12:14 and has not connected since. Its last error:",
      });
    });

    it("words the time as the page does, in the user's time zone and by its distance from today", () => {
      expect(describeProblems([EXITED], null, "Asia/Tokyo")[0]).toMatchObject({
        text: "It stopped at 21:14 and has not connected since. Its last error:",
      });
      expect(describeProblems([{ ...EXITED, since: "2026-10-30T12:14:00.000Z" }])[0]).toMatchObject(
        {
          text: "It stopped at Fri 12:14 and has not connected since. Its last error:",
        },
      );
    });
  });

  describe("the folders it could not remove", () => {
    it("names one folder, with the command that removes it, for the machine to run", () => {
      expect(describeProblems([FOLDER_WITH_FIX])).toEqual([
        {
          kind: "folders",
          title: "Hercule could not remove a folder",
          rows: [
            {
              path: FOLDER,
              reason: "It holds folders owned by root, such as bin/Debug.",
              action: {
                kind: "run",
                intro: "Run this on beelink:",
                command: `sudo rm -rf -- '${FOLDER}'`,
              },
            },
          ],
          foot: [
            {
              text: "Since 12:14. This goes away by itself once the folder is gone.",
              kind: "plain",
            },
          ],
        },
      ]);
    });

    it("tells the user to remove a folder by hand when there is no command", () => {
      const [block] = describeProblems([FOLDER_WITHOUT_FIX]);

      expect(block).toMatchObject({
        kind: "folders",
        rows: [{ action: { kind: "by-hand", text: "Remove it by hand." } }],
      });
    });

    it("counts several folders, oldest first, and dates the block by the oldest", () => {
      expect(describeProblems([FOLDER_WITH_FIX, FOLDER_WITHOUT_FIX])).toMatchObject([
        {
          title: "Hercule could not remove 2 folders",
          rows: [{ path: FOLDER }, { path: OTHER_FOLDER }],
          foot: [
            {
              text: "Since 12:14. This goes away by itself once the folders are gone.",
              kind: "plain",
            },
          ],
        },
      ]);
    });
  });

  it("says more may show when the runner reports as many folders as it ever does", () => {
    const folders = (count: number) =>
      Array.from({ length: count }, (_, index): Problem => ({
        ...FOLDER_WITHOUT_FIX,
        path: `${OTHER_FOLDER}-${String(index)}`,
      }));
    const readFoot = (problems: readonly Problem[]) => {
      const [block] = describeProblems(problems);
      return block?.foot.map((part) => part.text).join("");
    };

    expect(readFoot(folders(MAX_FOLDER_PROBLEMS))).toBe(
      "Since 13:30. This goes away by itself once the folders are gone. More may show once these are gone.",
    );
    expect(readFoot(folders(MAX_FOLDER_PROBLEMS - 1))).toBe(
      "Since 13:30. This goes away by itself once the folders are gone.",
    );
  });

  it("puts the exit before the folders", () => {
    expect(describeProblems([EXITED, FOLDER_WITH_FIX]).map((block) => block.kind)).toEqual([
      "exited",
      "folders",
    ]);
  });
});
