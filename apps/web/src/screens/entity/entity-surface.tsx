/**
 * The Entity surface: one linked External Entity in the thread's side pane
 * (spec 14 §Change views on the thread surface). The side pane loads this
 * module with `import()` the first time an Entity tab shows, so none of it
 * is on the first paint.
 *
 * It draws the thing in one of two modes, chosen by `hasChangeReview` only,
 * never by the plugin's or the kind's name: Reference mode for a thing with
 * no change to review (an issue, an error), and Review mode for one that has
 * one (a pull request).
 */
import { Suspense, lazy, type JSX } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import { explainEntityReadFailure, explainUnreadableEntity } from "@hercule/client-core/changes";
import type { TaskLinkedEntity } from "@hercule/contract";
import { Button } from "@hercule/ui";
import { useDocumentVisible } from "../use-document-visible";
import { EntityBlocks } from "./entity-blocks";
import { EntityHead, EntityNotice } from "./entity-head";
import { entityBlocksQuery, readSourceAgain } from "./entity-queries";
import { useDisplayTimezone } from "./use-display-timezone";
import { useEntityPush } from "./use-entity-push";

/**
 * Review mode, loaded the first time a change review shows, together with
 * the diff's library and its highlighter, so a diff is coloured in its first
 * paint and Reference mode never loads the diff library.
 */
const EntityReview = lazy(() =>
  import("./entity-review").then(async (module) => {
    await module.preloadDiffHighlighter();
    return { default: module.EntityReview };
  }),
);

/**
 * What the pane knows of the entity a tab opens, from what the work's Task
 * links (`externalEntity.listForTask`): its record, that the Task does not
 * link it, that the links are being read, or why they could not be read.
 */
export type LinkedEntityRead =
  | { readonly kind: "linked"; readonly entity: TaskLinkedEntity }
  | { readonly kind: "unlinked" }
  | { readonly kind: "reading" }
  | { readonly kind: "failed"; readonly error: Error; readonly retry: () => void };

/**
 * Renders the linked thing the tab `entityId` opens, as `linked` reads it,
 * beside the thread `sessionId`: in Review mode when it has a change review,
 * in Reference mode otherwise. Only once the Task's links are read and do
 * not hold it does the surface say the work no longer links it; while they
 * are read it says so, and when that read failed it says why, with Retry.
 */
export function EntitySurface({
  entityId,
  linked,
  sessionId,
}: {
  readonly entityId: string;
  readonly linked: LinkedEntityRead;
  readonly sessionId: string;
}): JSX.Element {
  const entity = linked.kind === "linked" ? linked.entity : undefined;
  return (
    <section aria-label="Entity" data-entity-id={entityId} className="flex min-h-0 flex-1 flex-col">
      {linked.kind === "reading" ? (
        <EntityNotice title="Reading what this work links…" />
      ) : linked.kind === "failed" ? (
        <EntityNotice
          title="Could not read what this work links"
          detail={readErrorMessage(linked.error)}
          alert
          action={
            <Button variant="quiet" onClick={linked.retry} className="h-7 px-3 text-meta">
              Retry
            </Button>
          }
        />
      ) : entity === undefined ? (
        <EntityNotice
          title="Not linked to this work"
          detail="The work's Task no longer links this thing, so it cannot be shown here. Close the tab."
        />
      ) : entity.hasChangeReview ? (
        // While Review mode's code loads, which happens once, it says what it will do.
        <Suspense fallback={<EntityNotice title="Reading…" />}>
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
 * plugin's order (`EntityBlocks`). The blocks are read when the tab opens,
 * on Refresh, and when a push names the thing, after a first read still on
 * its way when that happens (`readSourceAgain`); a thing no Connection can
 * read is not read at all. A read that fails says why, and how long to wait
 * when the source asked to, and is not tried again on its own.
 */
function EntityReference({ entity }: { readonly entity: TaskLinkedEntity }): JSX.Element {
  const { client } = useRouteContext({ from: "/_shell" });
  const queryClient = useQueryClient();
  const visible = useDocumentVisible();
  const timezone = useDisplayTimezone();
  const unreadable = explainUnreadableEntity(entity);
  const blocksQuery = entityBlocksQuery(client, entity.id);
  const blocks = useQuery({
    ...blocksQuery,
    enabled: unreadable === undefined,
    subscribed: visible,
  });
  const refresh = (): void => {
    void readSourceAgain(queryClient, blocksQuery.queryKey);
  };
  useEntityPush(unreadable === undefined ? [entity.id] : [], refresh);

  let body: JSX.Element;
  if (unreadable !== undefined) {
    body = <EntityNotice title={unreadable.title} detail={unreadable.detail} />;
  } else if (blocks.data !== undefined) {
    body =
      blocks.data.blocks.length === 0 ? (
        <p className="text-meta text-muted">Its source shows nothing more of it.</p>
      ) : (
        <EntityBlocks blocks={blocks.data.blocks} timezone={timezone} now={new Date()} />
      );
  } else if (blocks.isError) {
    const notice = explainEntityReadFailure(blocks.error);
    body = <EntityNotice title={notice.title} detail={notice.detail} alert />;
  } else {
    body = <EntityNotice title="Reading it from its source…" />;
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
      <EntityHead
        entity={entity}
        meta={entity.noun}
        refreshing={blocks.isRefetching}
        onRefresh={unreadable === undefined ? refresh : undefined}
      />
      {blocks.isRefetchError ? (
        <p role="alert" className="mb-3 text-meta text-fail">
          Shows an earlier read. {explainEntityReadFailure(blocks.error).detail}
        </p>
      ) : null}
      {body}
    </div>
  );
}
