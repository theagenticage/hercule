/**
 * Tests the sign-in drawer on its own, against a stubbed API. It covers two
 * flows:
 *
 * - the vendor gives the user a code in the browser, which the user pastes
 *   back here;
 * - the vendor printed a one-time code, and the browser completes the login
 *   on its own. The drawer shows the code, sends nothing, and closes once a
 *   snapshot taken after the login started says the account is signed in.
 *
 * It also checks that the login address is a link only when it is a web
 * address.
 */
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import {
  createClient,
  queryKeys,
  type Live,
  type LiveInvalidatePush,
  type LiveQueryKey,
} from "@hercule/client-core";
import { OPENAI_IDENTITY, buildProviderAccount } from "@hercule/client-core/testing";
import type { CapabilitySnapshot } from "@hercule/contract";
import { useLiveInvalidation } from "../app/live-invalidation";
import { ProviderLogin } from "./provider-login";
import { expectInDocumentOrder, readPageText, stubApi, type Handler } from "../app/testing";

const BASE = "http://controller.test";

const ACCOUNT = "01a06d02-1000-7000-8000-000000000001";
const RUNNER = "01a06d02-1000-7000-8000-0000000000aa";

const PASTE_URL = "https://claude.ai/oauth/authorize?code=challenge";
const DEVICE_URL = "https://auth.openai.com/codex/device";
const USER_CODE = "CH61-0FI2N";

const LOGIN = `POST /api/v1/provider-accounts/${ACCOUNT}/sign-in`;
const LOGIN_CODE = `POST /api/v1/provider-accounts/${ACCOUNT}/sign-in-code`;
const ACCOUNTS = "GET /api/v1/provider-accounts";

/** A snapshot of the account; the drawer only needs it to be valid. */
const SNAPSHOT: CapabilitySnapshot = {
  runnerId: RUNNER,
  harnessId: "codex/codex",
  probedAt: "2026-09-14T09:10:00.000Z",
  harnessVersion: "0.171.0",
  versionVerdict: "ok",
  auth: { status: "ok", identity: "rogier@example.com" },
  models: [],
};

const listSentCodes = (api: ReturnType<typeof stubApi>) =>
  api.calls.filter((call) => call.path.endsWith("/sign-in-code"));

/** Returns the OpenAI account as the controller lists it, with `snapshot` as its only snapshot. */
const buildCodex = (snapshot: CapabilitySnapshot) =>
  buildProviderAccount({ ...OPENAI_IDENTITY, id: ACCOUNT }, [snapshot]);

/** The snapshot from before the login started: the account is signed out. */
const SIGNED_OUT: CapabilitySnapshot = { ...SNAPSHOT, auth: { status: "unauthenticated" } };
/** The snapshot the probe takes after the vendor's login ended. */
const SIGNED_IN = { ...SNAPSHOT, probedAt: "2026-09-14T09:12:00.000Z" };

/**
 * Returns a live connection that only records subscriptions. `announce`
 * delivers a push that lists `keys`, with the push itself, as the controller
 * does when a topic's records change.
 */
const buildFakeLive = (): { live: Live; announce: (keys: readonly LiveQueryKey[]) => void } => {
  type PushHandler = (keys: readonly LiveQueryKey[], push: LiveInvalidatePush) => void;
  const handlers = new Set<PushHandler>();
  const subscribe = (_topic: string, handler: PushHandler) => {
    handlers.add(handler);
    return () => {
      handlers.delete(handler);
    };
  };
  const live: Live = {
    start: () => undefined,
    stop: () => Promise.resolve(),
    subscribe: subscribe as Live["subscribe"],
    onStatus: () => () => undefined,
    serverVersion: null,
  };
  return {
    live,
    announce: (keys) => {
      for (const handler of handlers) handler(keys, { ids: [], kind: "updated", derived: false });
    },
  };
};

/** Stands in for the shell, which holds the `provider` topic on every screen. */
function ShellStandIn({ live, children }: { live: Live; children: ReactNode }): ReactNode {
  useLiveInvalidation(live, useQueryClient(), "provider");
  return children;
}

/** Renders the Sign in button and clicks it to start a sign-in. */
const openLoginPanel = async (handlers: Readonly<Record<string, Handler>>) => {
  const api = stubApi(handlers);
  const { live, announce } = buildFakeLive();
  const onSignedIn = vi.fn();
  const user = userEvent.setup();
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ShellStandIn live={live}>
        <ProviderLogin
          client={createClient({ baseUrl: BASE, fetch: api.fetch, token: "held" })}
          providerAccountId={ACCOUNT}
          runnerId={RUNNER}
          subject="Codex on moss"
          label="Sign in"
          onSignedIn={onSignedIn}
        />
      </ShellStandIn>
    </QueryClientProvider>,
  );
  if (vi.isFakeTimers()) {
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  } else {
    await user.click(screen.getByRole("button", { name: "Sign in" }));
  }
  return { api, user, onSignedIn, announce };
};

/** Returns the instant a code expires, `minutesFromNow` minutes from now; negative is in the past. */
const buildExpiresAt = (minutesFromNow: number): string =>
  new Date(Date.now() + minutesFromNow * 60_000).toISOString();

/**
 * Answers the accounts read with the `before` snapshot, signed out unless
 * given, until `signedIn` is called, and with the fresh signed-in one after
 * that.
 */
const stubProviderAccounts = (
  before: CapabilitySnapshot = SIGNED_OUT,
): { handler: Handler; signedIn: () => void } => {
  let snapshot = before;
  return {
    handler: () => ({ body: [buildCodex(snapshot)] }),
    signedIn: () => {
      snapshot = SIGNED_IN;
    },
  };
};

describe("a login with a one-time code from the vendor", () => {
  it("shows the code, asks for no input, and closes once a fresh snapshot is signed in", async () => {
    const accounts = stubProviderAccounts();
    const { api, onSignedIn, announce } = await openLoginPanel({
      [LOGIN]: { body: { url: DEVICE_URL, userCode: USER_CODE, expiresAt: buildExpiresAt(15) } },
      [LOGIN_CODE]: { body: SNAPSHOT },
      [ACCOUNTS]: accounts.handler,
    });

    await waitFor(() => {
      expect(readPageText()).toContain(USER_CODE);
    });
    expect(readPageText()).toContain(DEVICE_URL);
    // The fallback instructions for when the browser cannot reach this machine at all.
    expect(readPageText()).toContain("ssh -L 1455:localhost:1455");
    expect(readPageText()).toContain("auth.json");
    // Both are long enough to mistype, so both get a copy button.
    expect(screen.getByRole("button", { name: "Copy code" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Copy address" })).toBeDefined();
    // The code is typed into the browser, never back into Hercule.
    expect(screen.queryByLabelText("Code", { exact: true })).toBeNull();
    expect(screen.queryByRole("button", { name: /submit/i })).toBeNull();
    // A second login would kill the process whose code is on screen.
    expect(screen.getByRole("button", { name: "Sign in" })).toHaveProperty("disabled", true);

    // Nothing is sent: the browser and the vendor complete the login between
    // them. The drawer waits for the controller to announce the result.
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toBe(
        "Waiting for you to finish signing in. The code expires in 15 minutes. This closes by itself once you have.",
      );
    });
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    expect(listSentCodes(api)).toEqual([]);
    expect(onSignedIn).not.toHaveBeenCalled();

    // An announcement while the account is still signed out keeps the drawer open.
    const countProviderReads = () =>
      api.calls.filter((call) => call.path === "/api/v1/provider-accounts").length;
    const before = countProviderReads();
    act(() => {
      announce([queryKeys.providerAccounts()]);
    });
    await waitFor(() => {
      expect(countProviderReads()).toBeGreaterThan(before);
    });
    expect(screen.getByRole("dialog")).toBeDefined();

    accounts.signedIn();
    act(() => {
      announce([queryKeys.providerAccounts()]);
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(onSignedIn).toHaveBeenCalledTimes(1);
    expect(listSentCodes(api)).toEqual([]);
  });

  it("counts the minutes the code has left down", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      await openLoginPanel({
        [LOGIN]: { body: { url: DEVICE_URL, userCode: USER_CODE, expiresAt: buildExpiresAt(2) } },
        [ACCOUNTS]: stubProviderAccounts().handler,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("status").textContent).toContain("The code expires in 2 minutes.");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(screen.getByRole("status").textContent).toContain("The code expires in 1 minute.");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(screen.getByRole("alert").textContent).toBe(
        "The code expired before the sign-in finished.",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays open when the user signs in again, since no snapshot can tell the login ended", async () => {
    // Signed in before the login started: the old credential still checks as
    // signed in, so a fresh snapshot that says so proves nothing.
    const accounts = stubProviderAccounts(SNAPSHOT);
    const { onSignedIn, announce } = await openLoginPanel({
      [LOGIN]: { body: { url: DEVICE_URL, userCode: USER_CODE, expiresAt: buildExpiresAt(15) } },
      [ACCOUNTS]: accounts.handler,
    });
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toBe(
        "Waiting for you to finish signing in. The code expires in 15 minutes. You were signed in already, so Hercule cannot tell when you finish. Close this once you have.",
      );
    });

    accounts.signedIn();
    act(() => {
      announce([queryKeys.providerAccounts()]);
    });
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("Close this once you have.");
    });
    expect(screen.getByRole("dialog")).toBeDefined();
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it("says the code expired and offers to start again", async () => {
    const accounts = stubProviderAccounts();
    const { user, api } = await openLoginPanel({
      [LOGIN]: { body: { url: DEVICE_URL, userCode: USER_CODE, expiresAt: buildExpiresAt(-1) } },
      [ACCOUNTS]: accounts.handler,
    });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("The code expired before the sign-in finished.");
    await user.click(screen.getByRole("button", { name: "Start again" }));
    await waitFor(() => {
      expect(api.calls.filter((call) => call.path.endsWith("/sign-in"))).toHaveLength(2);
    });
  });
});

describe("a login where the user pastes back a code", () => {
  it("asks for the code and waits for the user to submit it", async () => {
    const { api } = await openLoginPanel({
      [LOGIN]: { body: { url: PASTE_URL } },
      [LOGIN_CODE]: { body: SNAPSHOT },
    });

    await waitFor(() => {
      expect(screen.getByLabelText("Code", { exact: true })).toBeDefined();
    });
    // Cancel comes first and Submit last, as everywhere in the app.
    expectInDocumentOrder([
      screen.getByRole("button", { name: "Cancel" }),
      screen.getByRole("button", { name: /submit/i }),
    ]);
    expect(listSentCodes(api)).toEqual([]);
  });
});

describe("the login address", () => {
  it("is a link when it is a web address", async () => {
    await openLoginPanel({ [LOGIN]: { body: { url: PASTE_URL } } });

    const link = await screen.findByRole("link", { name: PASTE_URL });
    expect(link.getAttribute("href")).toBe(PASTE_URL);
  });

  it("is shown as text, not a link, when it is not a web address", async () => {
    const dataUrl = "data:text/html,<h1>Sign in</h1>";
    await openLoginPanel({ [LOGIN]: { body: { url: dataUrl } } });

    await waitFor(() => {
      expect(readPageText()).toContain(dataUrl);
    });
    expect(screen.queryByRole("link")).toBeNull();
  });
});
