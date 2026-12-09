/**
 * Tests that a checkout is recognized as the resource's repository when its
 * remote is an SSH alias, using the real `ssh` program with an SSH
 * configuration written for the test. The machine's own `~/.ssh/config` is
 * never read: a wrapper called `ssh`, first on the PATH given to the runner's
 * git environment, always adds `-F <test configuration>`.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { afterAll, describe, expect, it } from "vitest";
import { inspectCheckoutIdentity } from "./identity";
import { describeRemoteMismatch } from "./remote-match";
import {
  cleanTemporaries,
  cloneUserCheckout,
  createTemporaryDir,
  makeRemote,
  runGitOrThrow,
} from "./testing";

afterAll(cleanTemporaries);

const REAL_SSH = Bun.which("ssh");

/**
 * Returns a git environment whose `ssh` reads only `sshConfig`. The wrapper
 * calls the real `ssh` by its full path, so production code needs no test hook.
 */
const makeSshEnvironment = (sshConfig: string): Record<string, string> => {
  const directory = createTemporaryDir("hercule-ssh-config-");
  const configPath = join(directory, "config");
  writeFileSync(configPath, sshConfig);
  const wrapper = join(directory, "ssh");
  // Each start of ssh leaves a line in `calls`, so a test can tell whether ssh ran.
  writeFileSync(
    wrapper,
    `#!/bin/sh\necho started >> "${join(directory, "calls")}"\nexec "${REAL_SSH}" -F "${configPath}" "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  return { PATH: `${directory}:${process.env["PATH"] ?? "/usr/bin:/bin"}` };
};

/** Returns how many times ssh was started with an environment from `makeSshEnvironment`. */
const countSshStarts = (env: Record<string, string>): number => {
  const calls = join(env["PATH"]!.split(":")[0]!, "calls");
  return existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean).length : 0;
};

/** Creates a checkout whose `origin` is `checkoutRemote` and returns its path. */
const makeCheckoutWithOrigin = (checkoutRemote: string): string => {
  const path = cloneUserCheckout(makeRemote());
  runGitOrThrow(path, "remote", "set-url", "origin", checkoutRemote);
  return path;
};

/** Inspects the checkout at `path` against `resourceRemote`, returning the outcome. */
const inspectCheckout = (path: string, resourceRemote: string, env: Record<string, string>) =>
  Effect.runPromise(Effect.result(inspectCheckoutIdentity(path, "origin", resourceRemote, env)));

/** Inspects a fresh checkout whose `origin` is `checkoutRemote` against `resourceRemote`. */
const inspectWithOrigin = (
  checkoutRemote: string,
  resourceRemote: string,
  env: Record<string, string>,
) => inspectCheckout(makeCheckoutWithOrigin(checkoutRemote), resourceRemote, env);

const RESOURCE = "https://github.com/acme/web";

describe.skipIf(REAL_SSH === null)("a checkout remote that is an SSH alias", () => {
  it("accepts matching SSH alias spellings, IPv6 targets, and user-matched configs", async () => {
    const githubEnv = makeSshEnvironment("Host work-github\n  HostName github.com\n");
    for (const checkoutRemote of [
      "git@work-github:Acme/web.git",
      "work-github:Acme/web.git",
      "ssh://git@work-github:2222/Acme/web.git",
      "ssh://work-github/Acme/web.git",
      "git+ssh://git@work-github/Acme/web.git",
    ]) {
      const result = await inspectWithOrigin(checkoutRemote, RESOURCE, githubEnv);
      expect(result._tag, checkoutRemote).toBe("Success");
    }

    const ipv6Env = makeSshEnvironment("Host review-ipv6\n  HostName 2001:db8::1\n");
    expect(
      (
        await inspectWithOrigin(
          "git@review-ipv6:acme/web.git",
          "https://[2001:db8::1]/acme/web",
          ipv6Env,
        )
      )._tag,
      "IPv6 alias",
    ).toBe("Success");

    const userEnv = makeSshEnvironment(
      "Match originalhost user-alias user git\n  HostName github.com\n",
    );
    expect(
      (await inspectWithOrigin("git@user-alias:Acme/web.git", RESOURCE, userEnv))._tag,
      "user-matched alias",
    ).toBe("Success");
  });

  it("rejects aliases pointing to a different host or repository", async () => {
    const wrongHost = await inspectWithOrigin(
      "git@work-github:Acme/web.git",
      RESOURCE,
      makeSshEnvironment("Host work-github\n  HostName gitlab.com\n"),
    );
    expect(wrongHost._tag, "wrong host").toBe("Failure");
    if (wrongHost._tag === "Failure") {
      expect(wrongHost.failure.message).toContain("work-github/acme/web");
      expect(wrongHost.failure.message).toContain("github.com/acme/web");
    }

    const wrongRepo = await inspectWithOrigin(
      "git@work-github:Acme/api.git",
      RESOURCE,
      makeSshEnvironment("Host work-github\n  HostName github.com\n"),
    );
    expect(wrongRepo._tag, "wrong repo").toBe("Failure");
  });
});

describe.skipIf(REAL_SSH === null)("an SSH configuration that depends on the directory", () => {
  const CONFIG = [
    'Match originalhost review-cwd exec "test ! -f review-private-marker"',
    "  HostName github.com",
    'Match originalhost review-cwd exec "test -f review-private-marker"',
    "  HostName gitlab.com",
    "",
  ].join("\n");

  it("evaluates Match exec at the checkout root (even from a subdirectory)", async () => {
    const env = makeSshEnvironment(CONFIG);
    const clean = await inspectWithOrigin("git@review-cwd:acme/web.git", RESOURCE, env);
    expect(clean._tag, "without marker").toBe("Success");

    const markedPath = makeCheckoutWithOrigin("git@review-cwd:acme/web.git");
    writeFileSync(join(markedPath, "review-private-marker"), "");
    expect((await inspectCheckout(markedPath, RESOURCE, env))._tag, "with marker").toBe("Failure");

    const subEnv = makeSshEnvironment(
      [
        'Match originalhost review-sub exec "test -f review-root-marker"',
        "  HostName github.com",
        'Match originalhost review-sub exec "test ! -f review-root-marker"',
        "  HostName gitlab.com",
        "",
      ].join("\n"),
    );
    const subPath = makeCheckoutWithOrigin("git@review-sub:acme/web.git");
    writeFileSync(join(subPath, "review-root-marker"), "");
    mkdirSync(join(subPath, "src"));
    expect(
      (await inspectCheckout(join(subPath, "src"), RESOURCE, subEnv))._tag,
      "from subdir",
    ).toBe("Success");
  });
});

describe.skipIf(REAL_SSH === null)("when SSH config is bypassed or resolves IPv6", () => {
  it("skips ssh for matching hostnames and never resolves HTTPS remotes via SSH config", async () => {
    const sameHostEnv = makeSshEnvironment("Host github.com\n  HostName gitlab.com\n");
    const sameHost = await inspectWithOrigin("git@github.com:Acme/web.git", RESOURCE, sameHostEnv);
    expect(sameHost._tag, "same host").toBe("Success");
    expect(countSshStarts(sameHostEnv), "ssh not started").toBe(0);

    const httpsEnv = makeSshEnvironment("Host review-internal.example\n  HostName github.com\n");
    const https = await inspectWithOrigin(
      "https://review-internal.example/acme/web",
      RESOURCE,
      httpsEnv,
    );
    expect(https._tag, "HTTPS not resolved via SSH").toBe("Failure");
  });

  it("resolves bracketed ssh:// IPv6 addresses through SSH config", async () => {
    const mismatchEnv = makeSshEnvironment(
      ["Host review-alias", "  HostName ::1", "Host ::1", "  HostName different.invalid", ""].join(
        "\n",
      ),
    );
    expect(
      (
        await inspectWithOrigin(
          "ssh://git@[::1]/acme/web.git",
          "git@review-alias:acme/web.git",
          mismatchEnv,
        )
      )._tag,
      "IPv6 redirected elsewhere",
    ).toBe("Failure");

    const matchEnv = makeSshEnvironment("Host ::1\n  HostName github.com\n");
    expect(
      (await inspectWithOrigin("ssh://git@[::1]/acme/web.git", RESOURCE, matchEnv))._tag,
      "IPv6 resolved to resource host",
    ).toBe("Success");
  });
});

describe.skipIf(REAL_SSH === null)("a slow or hanging SSH resolution", () => {
  it("times out cleanly and never falls back to matching raw hostnames", async () => {
    const [unresolvable, hanging] = await Promise.all([
      inspectWithOrigin(
        "git@review-slow.invalid:acme/web.git",
        "git@review-fast:acme/web.git",
        makeSshEnvironment(
          [
            "Host review-slow.invalid",
            "  HostName gitlab.com",
            "Host review-fast",
            "  HostName review-slow.invalid",
            'Match originalhost review-slow.invalid exec "sleep 60"',
            "  User git",
            "",
          ].join("\n"),
        ),
      ),
      inspectWithOrigin(
        "git@work-github:Acme/web.git",
        RESOURCE,
        makeSshEnvironment(
          'Host work-github\n  HostName github.com\nMatch host github.com exec "sleep 60"\n  User x\n',
        ),
      ),
    ]);
    expect(unresolvable._tag, "timed-out alias").toBe("Failure");
    expect(hanging._tag, "hanging ssh").toBe("Failure");
  }, 20_000);
});

describe("describeRemoteMismatch and inspectCheckoutIdentity errors", () => {
  const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin" };

  it("names both repositories, scrubs credentials/queries/fragments, and reports missing remotes", async () => {
    const message = describeRemoteMismatch(
      "origin",
      "git@gh-mws:MatchWornShirt/monorepo.git",
      "https://github.com/Acme/web",
    );
    expect(message).toContain('"origin"');
    expect(message).toContain("gh-mws/matchwornshirt/monorepo");
    expect(message).toContain("github.com/acme/web");

    for (const [label, remote] of [
      ["password", "https://user:s3cret-token@github.com/acme/api.git"],
      ["query string", "https://github.com/acme/api?access_token=s3cret-token"],
      ["fragment", "https://github.com/acme/api#s3cret-token"],
    ] as const) {
      const scrubbed = describeRemoteMismatch("origin", remote, "https://github.com/acme/web");
      expect(scrubbed, label).not.toContain("s3cret-token");
      expect(scrubbed, label).toContain("github.com/acme/api");
    }

    const secretFail = await inspectWithOrigin(
      "https://github.com/acme/api?access_token=s3cret-token",
      RESOURCE,
      env,
    );
    expect(secretFail._tag).toBe("Failure");
    if (secretFail._tag === "Failure") {
      expect(secretFail.failure.message).not.toContain("s3cret-token");
    }

    const path = cloneUserCheckout(makeRemote());
    const missingRemote = await Effect.runPromise(
      Effect.flip(inspectCheckoutIdentity(path, "upstream", RESOURCE, env)),
    );
    expect(missingRemote.message).toContain('"upstream"');
  });
});
