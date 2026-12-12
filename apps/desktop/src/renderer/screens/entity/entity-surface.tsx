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
import { Suspense, type JSX } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import { explainEntityReadFailure, explainUnreadableEntity } from "@hercule/client-core/changes";
import type { TaskLinkedEntity } from "@hercule/contract";
import { ageClock } from "../../app/age-clock";
import { useWindowVisible } from "../../app/window-visibility";
import { entitySurfaceBlocksQuery, readSourceAgain } from "../changes/changes-queries";
import { useEntityPush } from "../changes/use-entity-push";
import { InboxBlocks } from "../inbox/inbox-blocks";
import { createSurfaceLoader } from "../side-pane/surface-loader";
import { SurfaceLoadFailure } from "../side-pane/surface-load-failure";
import { EntityHead, EntityNotice } from "./entity-head";
import { useDisplayTimezone } from "./use-display-timezone";
import "../changes/changes.css";
import "./entity.css";

/**
 * Review mode, loaded the first time a change review opens, together with
 * the diff's highlighter, so a diff is coloured in its first paint and
 * Reference mode never loads the diff library.
 */
const useEntityReview = createSurfaceLoader(async () => {
  const module = await import("./entity-review");
  await module.preloadDiffHighlighter();
  return module;
});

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
 * `onClose` closes the tab, which the surface offers when Review mode's code
 * failed to load.
 */
export function EntitySurface({
  entityId,
  linked,
  sessionId,
  onClose,
}: {
  readonly entityId: string;
  readonly linked: LinkedEntityRead;
  readonly sessionId: string;
  readonly onClose: () => void;
}): JSX.Element {
  const entity = linked.kind === "linked" ? linked.entity : undefined;
  return (
    <section className="changes entity" aria-label="Entity" data-entity-id={entityId}>
      {linked.kind === "reading" ? (
        <EntityNotice title="Reading what this work links…" />
      ) : linked.kind === "failed" ? (
        <EntityNotice
          title="Could not read what this work links"
          detail={readErrorMessage(linked.error)}
          alert
          action={
            <button type="button" className="btn btn--sm btn--quiet" onClick={linked.retry}>
              Retry
            </button>
          }
        />
      ) : entity === undefined ? (
        <EntityNotice
          title="Not linked to this work"
          detail="The work's Task no longer links this thing, so it cannot be shown here. Close the tab."
        />
      ) : entity.hasChangeReview ? (
        <EntityReviewMode entity={entity} sessionId={sessionId} onClose={onClose} />
      ) : (
        <EntityReference entity={entity} />
      )}
    </section>
  );
}

/**
 * Renders Review mode once its code has loaded, and nothing before, which
 * happens once. The Suspense boundary is for Review mode's own reads, never
 * for its code (see surface-loader.ts). When the code failed to load, it
 * says so, with a button that closes the tab with `onClose`.
 */
function EntityReviewMode({
  entity,
  sessionId,
  onClose,
}: {
  readonly entity: TaskLinkedEntity;
  readonly sessionId: string;
  readonly onClose: () => void;
}): JSX.Element | null {
  const load = useEntityReview();
  if (load.status === "loading") return null;
  if (load.status === "failed") {
    return <SurfaceLoadFailure part="tab" error={load.error} onClose={onClose} />;
  }
  return (
    <Suspense fallback={null}>
      <load.value.EntityReview entity={entity} sessionId={sessionId} />
    </Suspense>
  );
}

/**
 * Renders Reference mode: the head from what Hercule stores of `entity`, then
 * the blocks its source shows of it (`externalEntity.readBlocks`), in the
 * plugin's order, drawn by the Inbox's blocks. The blocks are read when the
 * tab opens, on Refresh, and when a push names the thing, after a first read
 * still on its way when that happens (`readSourceAgain`); a thing no
 * Connection can read is not read at all. A read that fails says why, and
 * how long to wait when the source asked to, and is not tried again on its
 * own.
 */
function EntityReference({ entity }: { readonly entity: TaskLinkedEntity }): JSX.Element {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const queryClient = useQueryClient();
  const visible = useWindowVisible();
  const timezone = useDisplayTimezone();
  const unreadable = explainUnreadableEntity(entity);
  const blocksQuery = entitySurfaceBlocksQuery(client, entity.id);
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
