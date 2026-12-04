/**
 * The head of the Entity surface (spec 17 §Change views, The Entity
 * surface): what Hercule stores of the linked thing, drawn before anything
 * is read from its source, so a thing that cannot be read still says what
 * it is.
 */
import type { JSX, ReactNode } from "react";
import { isWebUrl } from "@hercule/client-core/thread-card";
import type { TaskLinkedEntity } from "@hercule/contract";
import { ExternalIcon } from "../../icons/external";
import { EntityStatusIcon } from "../desk/status-shape";

/**
 * Renders the head of `entity`: its status in its tone, its identifier and
 * title, Refresh, which reads it from its source again and says
 * "Refreshing…" while `refreshing`, and the link that opens it at its source.
 * Under them, `meta`, one quiet line, such as a pull request's branches and
 * totals. A thing Hercule cannot read now says "last known" after its status.
 */
export function EntityHead({
  entity,
  meta,
  refreshing,
  onRefresh,
}: {
  readonly entity: TaskLinkedEntity;
  readonly meta: ReactNode;
  readonly refreshing: boolean;
  readonly onRefresh: (() => void) | undefined;
}): JSX.Element {
  const { status } = entity;
  return (
    <header className="entity-head">
      <div className="entity-title-row">
        {status === undefined ? null : (
          <span className="entity-status" data-tone={status.tone}>
            <EntityStatusIcon status={status} size={14} />
            {status.label}
            {entity.access === "ok" ? null : <span className="entity-last-known">last known</span>}
          </span>
        )}
        <h2 className="entity-title">
          <span className="entity-id">{entity.identifier}</span> {entity.title}
        </h2>
        {onRefresh === undefined ? null : (
          <button
            type="button"
            className="btn btn--quiet btn--sm"
            aria-disabled={refreshing || undefined}
            onClick={() => {
              if (!refreshing) onRefresh();
            }}
          >
            {refreshing ? "Refreshing…" : "Refresh"}
          </button>
        )}
        {/* A plugin's url that is not a web address is never opened. */}
        {isWebUrl(entity.url) ? (
          <a
            className="icon-btn icon-btn--sm"
            href={entity.url}
            target="_blank"
            rel="noreferrer"
            aria-label={`Open ${entity.identifier} at its source`}
            title={`Open ${entity.identifier} at its source`}
          >
            <ExternalIcon size={14} />
          </a>
        ) : null}
      </div>
      <p className="entity-meta">{meta}</p>
    </header>
  );
}

/**
 * Renders what stands in for something the surface shows: a title, below it
 * why, and below that `action`, such as a button that tries again.
 */
export function EntityNotice({
  title,
  detail,
  alert,
  action,
}: {
  readonly title: string;
  readonly detail?: string;
  readonly alert?: boolean;
  readonly action?: ReactNode;
}): JSX.Element {
  return (
    <div className="changes-notice entity-notice" role={alert === true ? "alert" : undefined}>
      <b>{title}</b>
      {detail === undefined ? null : <span>{detail}</span>}
      {action === undefined ? null : <div className="entity-notice-action">{action}</div>}
    </div>
  );
}
