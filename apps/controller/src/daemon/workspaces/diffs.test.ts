/**
 * Tests the one step of `workspace.readFileDiffs` a scripted runner socket
 * cannot reach: the runner reconnects on an older build between the check of
 * its capability and the send of the batch frame.
 */
import { expect, it } from "vitest";
import { Effect, Layer } from "effect";
import type { WorkspaceFileDiffRequest } from "@hercule/protocol";
import { CurrentActor, type Actor } from "../../actor";
import { RunnerConnections } from "../../runners";
import { WorkspaceService } from "../../workspaces";
import { WorkspaceDiffs, WorkspaceDiffsLayer } from "./diffs";

const USER: Actor = {
  _tag: "user",
  userId: "0199e0e7-0000-7000-8000-000000000000",
  credential: { kind: "login", id: "0199e0e7-0001-7000-8000-000000000000", tokenHash: "x" },
};

const WORKSPACE = {
  id: "workspace",
  runnerId: "runner",
  status: "ready",
  checkouts: [{ checkoutId: "checkout" }],
};

/** Reads `src/a.ts` and `src/b.ts` from a runner whose batch frame is refused at send. */
const readAfterRefusedBatch = async (stillConnected: boolean) => {
  const sent: Array<string> = [];
  let checks = 0;
  const connections = {
    // Connected when the target is found, and as `stillConnected` says after the refused send.
    holdsConnection: () => Effect.sync(() => (checks += 1) === 1 || stillConnected),
    holdsCapability: () => Effect.succeed(true),
    sendRequest: (_runnerId: string, frame: { readonly _tag: string }) => {
      sent.push(frame._tag);
      return Effect.succeed(
        frame._tag === "workspaceFileDiffsRequest"
          ? { _tag: "notSent" as const }
          : {
              _tag: "sent" as const,
              answer: {
                _tag: "Some" as const,
                value: {
                  _tag: "workspaceFileDiffReport",
                  requestId: (frame as WorkspaceFileDiffRequest).requestId,
                  result: { _tag: "failed", message: "It did not change in this scope." },
                },
              },
            },
      );
    },
  };
  const layer = WorkspaceDiffsLayer.pipe(
    Layer.provide(
      Layer.succeed(WorkspaceService)({ read: () => Effect.succeed(WORKSPACE) } as never),
    ),
    Layer.provide(Layer.succeed(RunnerConnections)(connections as never)),
  );
  const result = await Effect.gen(function* () {
    const diffs = yield* WorkspaceDiffs;
    return yield* Effect.exit(
      diffs.readFileDiffs({ id: "workspace", paths: ["src/a.ts", "src/b.ts"] }),
    );
  }).pipe(Effect.provideService(CurrentActor, USER), Effect.provide(layer), Effect.runPromise);
  return { result, sent };
};

it("reads the first path alone when the batch frame is refused at send to a runner still connected", async () => {
  const { result, sent } = await readAfterRefusedBatch(true);

  expect(sent).toEqual(["workspaceFileDiffsRequest", "workspaceFileDiffRequest"]);
  expect(result).toMatchObject({
    _tag: "Success",
    value: {
      results: [{ _tag: "failed", path: "src/a.ts", message: "It did not change in this scope." }],
    },
  });
});

it("says the runner is offline when the batch frame is refused at send to a runner that is gone", async () => {
  const { result, sent } = await readAfterRefusedBatch(false);

  expect(sent).toEqual(["workspaceFileDiffsRequest"]);
  expect(JSON.stringify(result)).toContain("The workspace's runner is offline");
});
