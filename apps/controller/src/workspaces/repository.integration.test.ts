import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { CheckoutReport, WorkspaceProvision } from "@hercule/protocol";
import { inTransaction, TestDatabase } from "../db/testing";
import { uuidFromString } from "../db/id";
import { workspaceRepository } from "./repository";

describe("freezing legacy preparation instructions", () => {
  it("returns the same stored instruction to concurrent first resend callers", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const repository = yield* workspaceRepository;
        const runnerId = "0199e0e7-0000-7000-8000-0000000000a1";
        const workspace = yield* inTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO runners (id, name, connectivity, lifecycle, reserved, labels,
                                   credential_hash, created_at, updated_at)
              VALUES (${uuidFromString(runnerId)}, 'laptop', 'online', 'active', 0, '{}',
                      'hash', 'old', 'old')`;
            return yield* repository.insert({
              runnerId,
              kind: "primary",
              designatedConnectionId: null,
              at: "old",
            });
          }),
        );
        const frame: WorkspaceProvision = {
          _tag: "workspaceProvision",
          workspaceId: workspace.id,
          kind: "primary",
          checkouts: [
            {
              checkoutId: "0199e0e7-0000-7000-8000-0000000000c1",
              resourceId: "0199e0e7-0000-7000-8000-0000000000d1",
              remote: "https://github.com/acme/repo",
              subdirectory: null,
              branch: null,
              baseBranch: null,
              setupCommand: "echo original",
              workspaceInclude: false,
            },
          ],
        };
        const edited: WorkspaceProvision = {
          ...frame,
          checkouts: frame.checkouts.map((checkout) => ({
            ...checkout,
            setupCommand: "echo edited",
          })),
        };
        const delivered = yield* Effect.all(
          [
            inTransaction(repository.freezePreparationInstruction(workspace.id, frame)),
            inTransaction(repository.freezePreparationInstruction(workspace.id, edited)),
          ],
          { concurrency: "unbounded" },
        );
        const stored = yield* repository.readPreparationInstruction(workspace.id);
        return { delivered, stored };
      }).pipe(Effect.provide(TestDatabase), Effect.orDie),
    );
    expect(result.delivered[0]).toEqual(result.delivered[1]);
    expect(result.stored).toMatchObject({ _tag: "Some", value: result.delivered[0] });
  });
});

/**
 * Whether a checkout's branch is on its remote is all the controller keeps of
 * the remote's branches: the link from a branch to a task reads it (spec 20
 * §14.5). A current runner reports it; a runner older than the branch list
 * capability reports the remote's branches, and the controller derives it.
 */
describe("recording whether a checkout's branch is on its remote", () => {
  it("stores what the runner reports, derives it for an older runner, and keeps it only for the same branch when a report says neither", async () => {
    const stored = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const repository = yield* workspaceRepository;
        const runnerId = "0199e0e7-0000-7000-8000-0000000000a1";
        const resourceId = "0199e0e7-0000-7000-8000-0000000000d1";
        const { workspace, checkout } = yield* inTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO runners (id, name, connectivity, lifecycle, reserved, labels,
                                   credential_hash, created_at, updated_at)
              VALUES (${uuidFromString(runnerId)}, 'laptop', 'online', 'active', 0, '{}',
                      'hash', 'old', 'old')`;
            yield* sql`
              INSERT INTO resources (id, kind, remote, canonical_remote, workspace_include,
                                     created_at, updated_at)
              VALUES (${uuidFromString(resourceId)}, 'repo', 'https://github.com/acme/repo',
                      'github.com/acme/repo', 0, 'old', 'old')`;
            const workspace = yield* repository.insert({
              runnerId,
              kind: "primary",
              designatedConnectionId: null,
              at: "old",
            });
            const [checkout] = yield* repository.insertCheckouts(
              workspace.id,
              [
                {
                  resourceId,
                  form: "clone",
                  subdirectory: null,
                  branch: "feature",
                  baseBranch: null,
                },
              ],
              "old",
            );
            return { workspace, checkout: checkout! };
          }),
        );
        const observe = (minute: number, facts: Partial<CheckoutReport>) =>
          Effect.gen(function* () {
            yield* inTransaction(
              repository.recordObservation(workspace.id, {
                _tag: "workspaceReport",
                workspaceId: workspace.id,
                status: "ready",
                observedAt: `2026-12-05T10:0${minute}:00.000Z`,
                checkouts: [
                  { checkoutId: checkout.id, branch: "feature", defaultBranch: "main", ...facts },
                ],
              }),
            );
            const [row] = yield* sql<{ readonly branch_on_remote: number }>`
              SELECT branch_on_remote FROM checkouts WHERE id = ${uuidFromString(checkout.id)}`;
            return row!.branch_on_remote;
          });
        return [
          yield* observe(1, { branchOnRemote: true }),
          yield* observe(2, {}),
          yield* observe(3, { remoteBranches: ["main"] }),
          yield* observe(4, { remoteBranches: ["main", "feature"] }),
          yield* observe(5, { branchOnRemote: false }),
          yield* observe(6, { branchOnRemote: true }),
          // The stored flag was about `feature`, not the branch now checked out.
          yield* observe(7, { branch: "spike" }),
        ];
      }).pipe(Effect.provide(TestDatabase), Effect.orDie),
    );
    expect(stored).toEqual([1, 1, 0, 1, 0, 1, 0]);
  });
});
