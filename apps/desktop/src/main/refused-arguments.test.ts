import { describe, expect, it } from "vitest";
import { findRefusedArgument, readBinaryPathArgument } from "./refused-arguments";

/** The arguments the end-to-end tests start the app with. */
const TEST_ARGS = ["-ApplePersistenceIgnoreState", "YES", "--user-data-dir=/tmp/hercule-e2e"];

describe("findRefusedArgument", () => {
  it("refuses unsafe Chromium switches, whitespace/case/single-dash variants, bare flags, and positional args in packaged mode", () => {
    const refused = [
      "--remote-debugging-port=0",
      "--remote-debugging-pipe",
      "--use-mock-keychain",
      "--log-net-log=/tmp/net.json",
      "--proxy-server=http://127.0.0.1:8080",
      "--ignore-certificate-errors",
      "--host-resolver-rules=MAP * 127.0.0.1",
      "--inspect=0",
      " --remote-debugging-port=9337",
      "\t--log-net-log=/tmp/x.json",
      "-remote-debugging-port=0",
      "-user-data-dir=/tmp/hercule",
      "--User-Data-Dir=/tmp/hercule",
      "--user-data-dir",
      "/Users/someone/notes.txt",
      "yes",
    ];
    for (const arg of refused) {
      expect(findRefusedArgument([...TEST_ARGS, arg], true, false), arg).toBe(arg);
    }
    expect(
      findRefusedArgument([...TEST_ARGS, "--", "--remote-debugging-port=0"], true, false),
    ).toBe("--");
    expect(findRefusedArgument(["--inspect=0", "--remote-debugging-port=0"], true, false)).toBe(
      "--inspect=0",
    );
  });

  it("allows empty args, known launch args, and anything in development or with inspector open", () => {
    expect(findRefusedArgument([], true, false)).toBeUndefined();
    expect(findRefusedArgument(TEST_ARGS, true, false)).toBeUndefined();
    expect(findRefusedArgument(["--user-data-dir=/tmp/hercule e2e"], true, false)).toBeUndefined();

    const refusedArgs = ["--remote-debugging-port=0", "--use-mock-keychain"];
    expect(findRefusedArgument(refusedArgs, true, true)).toBeUndefined();
    expect(findRefusedArgument(refusedArgs, false, false)).toBeUndefined();
  });
});

describe("readBinaryPathArgument", () => {
  const args = [...TEST_ARGS, "--hercule-binary=/tmp/stand-in/hercule"];

  it("reads the last path in development or with inspector open, and ignores/refuses it in packaged mode", () => {
    expect(readBinaryPathArgument(TEST_ARGS, false, false)).toBeUndefined();
    expect(readBinaryPathArgument(args, false, false)).toBe("/tmp/stand-in/hercule");
    expect(readBinaryPathArgument(args, true, true)).toBe("/tmp/stand-in/hercule");
    expect(
      readBinaryPathArgument(
        [...TEST_ARGS, "--hercule-binary=/tmp/first/hercule", "--hercule-binary=/tmp/last/hercule"],
        false,
        false,
      ),
    ).toBe("/tmp/last/hercule");

    expect(readBinaryPathArgument(args, true, false)).toBeUndefined();
    expect(findRefusedArgument(args, true, false)).toBe("--hercule-binary=/tmp/stand-in/hercule");
  });
});
