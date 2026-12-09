/** Tests the registry that keeps a sign-in and running processes apart on one Harness Home. */
import { describe, expect, it } from "vitest";
import { makeHarnessHomeLeases, type LeaseResult } from "./harness-home-leases";

const HOME = "/runner/providers/homes/account-one/antigravity";
const OTHER_HOME = "/runner/providers/homes/account-two/antigravity";

const expectHeld = (result: LeaseResult): (() => void) => {
  if (!result.acquired) throw new Error(`refused: ${result.message}`);
  return result.release;
};

const expectRefused = (result: LeaseResult): string => {
  if (result.acquired) throw new Error("expected a refusal");
  return result.message;
};

describe("harness home leases", () => {
  it("allows concurrent read leases, blocks reads during exclusive lease, and normalizes paths per home", () => {
    const leases = makeHarnessHomeLeases();
    expectHeld(leases.acquireRead(HOME, "session"));
    expectHeld(leases.acquireRead(HOME, "session"));
    expectHeld(leases.acquireRead(HOME, "probe"));
    expectHeld(leases.acquireExclusive(OTHER_HOME));
    expectRefused(leases.acquireExclusive(`${HOME}/../antigravity`));

    const leases2 = makeHarnessHomeLeases();
    const release = expectHeld(leases2.acquireExclusive(HOME));
    expect(expectRefused(leases2.acquireRead(HOME, "session"))).toContain("sign-in");
    expect(expectRefused(leases2.acquireRead(HOME, "probe"))).toContain("sign-in");
    release();
    expectHeld(leases2.acquireRead(HOME, "session"));
  });

  it("reports session/probe counts on exclusive refusal, enforces idempotent release, and prevents stale releases", () => {
    const both = makeHarnessHomeLeases();
    expectHeld(both.acquireRead(HOME, "session"));
    expectHeld(both.acquireRead(HOME, "session"));
    expectHeld(both.acquireRead(HOME, "probe"));
    expect(expectRefused(both.acquireExclusive(HOME))).toBe(
      "Cannot sign in now: 2 sessions and a check of this account run on this runner. Stop the sessions, wait for the check to end, and try again.",
    );

    const oneSession = makeHarnessHomeLeases();
    expectHeld(oneSession.acquireRead(HOME, "session"));
    expect(expectRefused(oneSession.acquireExclusive(HOME))).toBe(
      "Cannot sign in now: 1 session of this account runs on this runner. Stop the session and try again.",
    );

    const oneProbe = makeHarnessHomeLeases();
    expectHeld(oneProbe.acquireRead(HOME, "probe"));
    expect(expectRefused(oneProbe.acquireExclusive(HOME))).toBe(
      "Cannot sign in now: a check of this account runs on this runner. Wait for the check to end and try again.",
    );

    const releaseTest = makeHarnessHomeLeases();
    const releaseFirst = expectHeld(releaseTest.acquireRead(HOME, "session"));
    const releaseSecond = expectHeld(releaseTest.acquireRead(HOME, "session"));
    releaseFirst();
    releaseFirst();
    expectRefused(releaseTest.acquireExclusive(HOME));
    releaseSecond();
    const releaseExcl = expectHeld(releaseTest.acquireExclusive(HOME));
    expect(expectRefused(releaseTest.acquireExclusive(HOME))).toContain("in progress");
    releaseExcl();
    expectHeld(releaseTest.acquireExclusive(HOME));
    releaseExcl();
    expectRefused(releaseTest.acquireRead(HOME, "session"));
  });
});
