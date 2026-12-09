/**
 * Tests the thread's lines about MCP servers against the stubbed controller:
 * the button each server with a fix gets (Reconnect, Sign in…, Open server),
 * and no button for a reason with no fix or a server deleted since.
 * Reason-to-action mapping lives in client-core; this tests screen wiring.
 */
import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { McpServer } from "@hercule/contract";
import { buildNextRows, THREAD_FIXTURES, type ThreadRecords } from "../../app/testing";
import {
  LINEAR,
  LINEAR_ID,
  NOTION,
  SENTRY_HOBBY,
  SENTRY_WORK,
  SENTRY_WORK_ID,
} from "../settings/mcp-servers/mcp-servers.testing";
import { openComposerApp } from "./thread-servers.testing";

type Reason = NonNullable<
  Extract<ThreadRecords["transcript"][number]["event"], { _tag: "runtime.warning" }>["mcpServers"]
>[number]["reason"];

/** An id that names no server, as a server deleted since the line was written. */
const DELETED_ID = "01a06d02-8300-7000-8000-0000000000ff";

/** The idle fixture thread with a warning line after its transcript, naming `entries`. */
const threadWithLine = (
  entries: ReadonlyArray<{ readonly mcpServerId: string; readonly reason: Reason }>,
): ThreadRecords => {
  const { session, transcript } = THREAD_FIXTURES.finished;
  return {
    ...THREAD_FIXTURES.finished,
    transcript: [
      ...transcript,
      ...buildNextRows(session.id, transcript, {
        _tag: "runtime.warning",
        message: "The servers were not reached.",
        mcpServers: entries.map((entry) => ({ ...entry })),
      }),
    ],
  };
};

/**
 * Opens the thread with a line naming `entries`, over `servers`, and returns
 * `readNote`, which finds the line. The line is drawn as a plain warning
 * until its code has loaded and then replaced, so a test reads it again
 * rather than keep the element.
 */
const openLine = async (
  entries: Parameters<typeof threadWithLine>[0],
  servers: readonly McpServer[],
) => {
  const thread = threadWithLine(entries);
  const app = await openComposerApp(`/threads/${thread.session.id}`, { thread, servers });
  const readNote = (): HTMLElement =>
    screen.getByText("The servers were not reached.").closest<HTMLElement>("div")!;
  await waitFor(() => {
    expect(readNote()).not.toBeNull();
  });
  return { ...app, readNote };
};

const SIGNED_OUT: McpServer = { ...SENTRY_WORK, status: "needs-sign-in" };

describe("a thread's line about MCP servers", () => {
  it("opens the Connection Reconnect dialog for a server that needs sign-in", async () => {
    const { readNote } = await openLine(
      [{ mcpServerId: SENTRY_WORK_ID, reason: "needs-sign-in" }],
      [SIGNED_OUT],
    );

    const button = await waitFor(() =>
      within(readNote()).getByRole("button", { name: "Reconnect Sentry · work" }),
    );
    expect(within(readNote()).getByRole("img", { name: "Warning" })).toBeTruthy();

    fireEvent.click(button);

    expect(await screen.findByRole("dialog", { name: "Reconnect Sentry · work" })).toBeTruthy();
  });

  it("opens the token dialog for a URL server that needs sign-in and saves the token", async () => {
    const signedOut: McpServer = { ...NOTION, status: "needs-sign-in" };
    const { readNote, world } = await openLine(
      [{ mcpServerId: NOTION.id, reason: "needs-sign-in" }],
      [signedOut],
    );

    const button = await waitFor(() =>
      within(readNote()).getByRole("button", { name: "Sign in…" }),
    );
    fireEvent.click(button);

    const dialog = await screen.findByRole("dialog", { name: "Sign in to notion" });
    await userEvent.type(within(dialog).getByLabelText("Token"), "abcd1234efgh5678");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save token" }));
    await waitFor(() => {
      expect(world.tokens).toEqual([{ id: NOTION.id, token: "abcd1234efgh5678" }]);
    });
  });

  it("navigates to the server's settings page from Open server", async () => {
    const { readNote, router } = await openLine(
      [{ mcpServerId: LINEAR_ID, reason: "unreachable" }],
      [LINEAR],
    );

    const button = await waitFor(() =>
      within(readNote()).getByRole("button", { name: "Open server" }),
    );
    fireEvent.click(button);

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/settings/mcp-servers/${LINEAR_ID}`);
    });
  });

  it("renders buttons only for actionable existing servers, omitting unfixable reasons and deleted servers", async () => {
    const { readNote } = await openLine(
      [
        { mcpServerId: SENTRY_WORK_ID, reason: "needs-sign-in" },
        { mcpServerId: LINEAR_ID, reason: "unreachable" },
        { mcpServerId: DELETED_ID, reason: "error" },
        { mcpServerId: SENTRY_HOBBY.id, reason: "runner-too-old" },
      ],
      [SIGNED_OUT, LINEAR, SENTRY_HOBBY],
    );

    await waitFor(() =>
      within(readNote()).getByRole("button", { name: "Reconnect Sentry · work" }),
    );

    expect(
      within(readNote())
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Reconnect Sentry · work", "Open server"]);
  });
});
