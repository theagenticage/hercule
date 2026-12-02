/**
 * Helpers for the tests of the GitHub workflow actions: the context a step
 * passes, a way to read the output of an action that succeeded, and a way to
 * read back the JSON body of a request the stub received. An action's
 * `perform` runs against a stub client with `runAgainstStub` from
 * `../testing`.
 */
import { Result } from "effect";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import type { ActionContext, ActionError } from "@hercule/plugin-host";

/** The token every test's Connection holds. */
export const TEST_TOKEN = "ghp_a-real-looking-token";

/** How many Connections the tests built, so each gets an id of its own. */
let connectionsBuilt = 0;

/**
 * Builds the context a step passes to an action that acts through a
 * Connection with these credentials. The credentials default to a pasted
 * token. Each context's Connection has an id of its own, and so a rate-limit
 * governor of its own: what one test's GitHub answered never holds another
 * test back.
 */
export const buildActionContext = (
  credentials: Readonly<Record<string, string>> = { pat: TEST_TOKEN },
): ActionContext => ({
  connection: {
    id: `conn_github_${String((connectionsBuilt += 1))}`,
    credentials: { ...credentials },
    config: {},
  },
  run: { runId: "run_1", stepId: "step_1" },
  signal: new AbortController().signal,
});

/** Returns the output of an action that succeeded. Throws when it failed, with its error. */
export const readSuccess = <A>(outcome: Result.Result<A, ActionError>): A => {
  if (Result.isFailure(outcome)) {
    throw new Error(`the action failed: ${outcome.failure.code}: ${outcome.failure.message}`);
  }
  return outcome.success;
};

/** Parses the JSON body of a request. Returns undefined when the request has no body. */
export const readJsonBody = (request: HttpClientRequest.HttpClientRequest | undefined): unknown =>
  request?.body._tag === "Uint8Array"
    ? JSON.parse(new TextDecoder().decode(request.body.body))
    : undefined;
