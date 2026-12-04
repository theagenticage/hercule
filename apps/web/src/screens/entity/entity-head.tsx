/**
 * The head of the Entity surface (spec 14 §Change views on the thread
 * surface): what Hercule stores of the linked thing, drawn before anything
 * is read from its source, so a thing that cannot be read still says what
 * it is.
 */
import type { JSX, ReactNode } from "react";
import { isWebUrl } from "@hercule/client-core/thread-card";
import type { EntityStatus, TaskLinkedEntity } from "@hercule/contract";
import { Button, cn } from "@hercule/ui";
import { SourceMark } from "../source-mark";

/** The ink of a status's word and dot, by its tone: colour at word and dot scale only. */
const TONE_INKS: Readonly<Record<EntityStatus["tone"], string>> = {
  quiet: "text-muted",
  active: "text-live",
  attention: "text-attn",
  good: "text-ok",
  bad: "text-fail",
};

/**
 * Renders the head of `entity`: its status, a dot and its word in its tone;
 * its identifier and title; Refresh, which reads it from its source again
 * and says "Refreshing…" while `refreshing`, left out without `onRefresh`;
 * and the link that opens it at its source, only when its url is a web
 * address (`isWebUrl`). Under them, `meta`, one quiet line, such as a pull
 * request's branches and totals. A thing Hercule cannot read now says "last
 * known" after its status.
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
    <header className="flex flex-col gap-1 pt-1 pb-3">
      <div className="flex items-start gap-2">
        <h2 className="line-clamp-2 min-w-0 flex-1 text-row leading-6 font-emph wrap-anywhere text-ink">
          <span className="font-normal text-muted">{entity.identifier}</span> {entity.title}
        </h2>
        {onRefresh === undefined ? null : (
          <Button
            variant="quiet"
            aria-disabled={refreshing || undefined}
            onClick={() => {
              if (!refreshing) onRefresh();
            }}
            className="h-6 shrink-0 px-2 text-meta"
          >
            {refreshing ? "Refreshing…" : "Refresh"}
          </Button>
        )}
        {/* A plugin's url that is not a web address is never opened. */}
        {isWebUrl(entity.url) ? (
          <a
            href={entity.url}
            target="_blank"
            rel="noreferrer"
            aria-label={`Open ${entity.identifier} at its source`}
            title={`Open ${entity.identifier} at its source`}
            className="flex size-6 shrink-0 items-center justify-center rounded-control text-muted hover:bg-line-soft hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-live"
          >
            <SourceMark />
          </a>
        ) : null}
      </div>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-meta text-muted">
        {status === undefined ? null : (
          <span className={cn("flex shrink-0 items-center gap-1.5", TONE_INKS[status.tone])}>
            <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
            <span className="font-emph">{status.label}</span>
            {entity.access === "ok" ? null : <span className="text-faint">last known</span>}
          </span>
        )}
        <span className="flex min-w-0 flex-wrap items-center gap-x-1">{meta}</span>
      </p>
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
    <div
      role={alert === true ? "alert" : undefined}
      className="mx-auto mt-[12vh] flex max-w-[320px] flex-col items-center gap-1 px-4 text-center text-meta text-muted"
    >
      <b className="text-row font-emph text-ink">{title}</b>
      {detail === undefined ? null : <span>{detail}</span>}
      {action === undefined ? null : <div className="mt-2">{action}</div>}
    </div>
  );
}
