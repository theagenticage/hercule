/** Tests for adding the setup command to a failed start's error. */
import { describe, expect, it } from "vitest";
import {
  AdapterFailed,
  HarnessLoginMissing,
  HarnessNotInstalled,
  HarnessProtocolError,
} from "@hercule/protocol";
import { appendSetupInstructions } from "./setup-instructions";

const target = { runnerId: "runner-7", harnessId: "codex/codex", providerAccountId: "account-3" };

describe("appendSetupInstructions", () => {
  it("appends install/sign-in commands for missing harness/login and returns other errors unchanged", () => {
    const missingHarness = appendSetupInstructions(
      new HarnessNotInstalled({ message: "Codex is not installed on this runner." }),
      target,
    );
    expect(missingHarness._tag).toBe("HarnessNotInstalled");
    expect(missingHarness.message).toBe(
      "Codex is not installed on this runner. Install it with: `hercule runner install-harness runner-7 --harness codex/codex`",
    );

    const missingLogin = appendSetupInstructions(
      new HarnessLoginMissing({ message: "Codex is not logged in on this runner" }),
      target,
    );
    expect(missingLogin._tag).toBe("HarnessLoginMissing");
    expect(missingLogin.message).toBe(
      "Codex is not logged in on this runner. Sign in with: `hercule provider-account sign-in account-3 --runner runner-7`",
    );

    for (const error of [
      new AdapterFailed({ message: "could not write the settings file" }),
      new HarnessProtocolError({ message: "the harness went away" }),
    ]) {
      expect(appendSetupInstructions(error, target), error._tag).toBe(error);
    }
  });
});
