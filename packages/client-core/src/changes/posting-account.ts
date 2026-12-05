/**
 * The GitHub account a Review Comment is posted as, named before the user
 * posts it (spec 17 §Change views, Review Comments). The app works it out
 * from what it already holds, with no call to GitHub, by the same rule the
 * controller posts by (`choosePostingConnection`), so the account the card
 * names is the account that posts.
 */
import {
  GITHUB_CONNECTION_TYPE,
  choosePostingConnection,
  type Connection,
  type Resource,
} from "@hercule/contract";

/**
 * The account a comment is posted as: its GitHub login, or why no account
 * can be chosen, as a sentence that says what to do.
 */
export type PostingAccount = { readonly login: string } | { readonly refusal: string };

/**
 * Returns the account the user's Review Comment on a pull request is posted
 * as, from the user's `connections`, the `resources`, the canonical remote of
 * the repository the pull request lands in (`repositoryRemote`, undefined
 * when its kind has none) and the user's default GitHub account
 * (`github.defaultConnectionId`, null or undefined when none is set). The
 * repository's Connection wins over the default: the `connectionId` of the
 * repo Resource with that canonical remote.
 *
 * A Connection can post when it is a GitHub Connection whose status is
 * `connected` or `error`, as the controller counts it. The controller also
 * refuses a Connection whose plugin is not active, which the app cannot see,
 * so a post can still be refused after the account was named.
 */
export const choosePostingAccount = (
  connections: readonly Connection[],
  resources: readonly Resource[],
  repositoryRemote: string | undefined,
  defaultConnectionId: string | null | undefined,
): PostingAccount => {
  const eligible = connections.filter(
    (connection) =>
      connection.type === GITHUB_CONNECTION_TYPE &&
      (connection.status === "connected" || connection.status === "error"),
  );
  const repository =
    repositoryRemote === undefined
      ? undefined
      : resources.find((resource) => resource.canonicalRemote === repositoryRemote);
  const chosen = choosePostingConnection(eligible, {
    repositoryConnectionId: repository?.connectionId ?? undefined,
    defaultConnectionId: defaultConnectionId ?? undefined,
  });
  return "refusal" in chosen ? chosen : { login: chosen.connection.displayName };
};
