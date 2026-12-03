/**
 * The Entity surface: one linked External Entity in the thread's side pane
 * (spec 17 §Change views, The Entity surface). The side pane loads this
 * module with `import()` the first time an Entity tab opens, so none of it
 * is in the first screen's chunk.
 *
 * It draws the thing in one of two modes, chosen by `hasChangeReview` only,
 * never by the plugin's or the kind's name: Reference mode for a thing with
 * no change to review (an issue, an error), and Review mode for one that has
 * one (a pull request).
 */
import { Suspense, lazy, type JSX } from "react";
import { useQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { explainEntityReadFailure, explainUnreadableEntity } from "@hercule/client-core/changes";
import type { TaskLinkedEntity } from "@hercule/contract";
import { ageClock } from "../../app/age-clock";
import { entityBlocksQuery } from "../../app/queries";
import { useWindowVisible } from "../../app/window-visibility";
import { useEntityPush } from "../changes/use-entity-push";
import { InboxBlocks } from "../inbox/inbox-blocks";
import { EntityHead, EntityNotice } from "./entity-head";
import { useDisplayTimezone } from "./use-display-timezone";
import "../changes/changes.css";
import "./entity.css";

/**
 * Review mode, loaded the first time a change review opens, together with
 * the diff's highlighter, so a diff is coloured in its first paint and
 * Reference mode never loads the diff library.
 */
const EntityReview = lazy(() =>
  import("./entity-review").then(async (module) => {
    await module.preloadDiffHighlighter();
    return { default: module.EntityReview };
  }),
);

/**
 * Renders the linked thing `entity`, the one the tab `entityId` opens, beside
 * the thread `sessionId`: in Review mode when it has a change review, in
 * Reference mode otherwise. When the work no longer links it, so its record
 * is not among what the Task links, the surface says so.
 */
export function EntitySurface({
  entityId,
  entity,
  sessionId,
}: {
  readonly entityId: string;
  readonly entity: TaskLinkedEntity | undefined;
  readonly sessionId: string;
}): JSX.Element {
  return (
    <section className="changes entity" aria-label="Entity" data-entity-id={entityId}>
      {entity === undefined ? (
        <EntityNotice
          title="Not linked to this work"
          detail="The work's Task no longer links this thing, so it cannot be shown here. Close the tab."
        />
      ) : entity.hasChangeReview ? (
        // Nothing is drawn while Review mode's code loads, which happens once.
        <Suspense fallback={null}>
          <EntityReview entity={entity} sessionId={sessionId} />
        </Suspense>
      ) : (
        <EntityReference entity={entity} />
      )}
    </section>
  );
}

/**
 * Renders Reference mode: the head from what Hercule stores of `entity`, then
 * the blocks its source shows of it (`externalEntity.readBlocks`), in the
 * plugin's order, drawn by the Inbox's blocks. The blocks are read when the
 * tab opens, on Refresh, and when a push names the thing; a thing no
 * Connection can read is not read at all. A read that fails says why, and
 * how long to wait when the source asked to, and is not tried again on its
 * own.
 */
function EntityReference({ entity }: { readonly entity: TaskLinkedEntity }): JSX.Element {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const visible = useWindowVisible();
  const timezone = useDisplayTimezone();
  const unreadable = explainUnreadableEntity(entity);
  const blocks = useQuery({
    ...entityBlocksQuery(client, entity.id),
    enabled: unreadable === undefined,
    subscribed: visible,
  });
  const refresh = (): void => {
    void blocks.refetch();
  };
  useEntityPush(unreadable === undefined ? [entity.id] : [], refresh);

  let body: JSX.Element;
  if (unreadable !== undefined) {
    body = <EntityNotice title={unreadable.title} detail={unreadable.detail} />;
  } else if (blocks.data !== undefined) {
    body =
      blocks.data.blocks.length === 0 ? (
        <p className="entity-cut">Its source shows nothing more of it.</p>
      ) : (
        <InboxBlocks blocks={blocks.data.blocks} timezone={timezone} now={ageClock.readNow()} />
      );
  } else if (blocks.isError) {
    const notice = explainEntityReadFailure(blocks.error);
    body = <EntityNotice title={notice.title} detail={notice.detail} alert />;
  } else {
    body = <EntityNotice title="Reading it from its source…" />;
  }
  return (
    <div className="entity-scroll">
      <EntityHead
        entity={entity}
        meta={entity.noun}
        refreshing={blocks.isRefetching}
        onRefresh={unreadable === undefined ? refresh : undefined}
      />
      {blocks.isRefetchError ? (
        <p className="entity-cut" role="alert">
          Shows an earlier read. {explainEntityReadFailure(blocks.error).detail}
        </p>
      ) : null}
      {body}
    </div>
  );
}
