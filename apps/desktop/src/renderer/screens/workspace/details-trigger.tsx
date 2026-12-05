import { lazy, Suspense, useRef, useState, type JSX, type ReactNode } from "react";

const WorkspaceDetails = lazy(() =>
  import("./workspace-details").then((module) => ({ default: module.WorkspaceDetails })),
);

/** Opens workspace details on demand and returns keyboard focus when the dialog closes. */
export function WorkspaceDetailsTrigger({
  workspaceId,
  children,
  className: classNameProp,
  label: labelProp,
  title: titleProp,
}: {
  readonly workspaceId: string;
  readonly children: ReactNode;
  readonly className?: string;
  readonly label?: string;
  /** The tooltip; "Workspace details" when left out. */
  readonly title?: string;
}): JSX.Element {
  const className = classNameProp ?? "workspace-details-trigger";
  const label = labelProp ?? "Workspace details";
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={className}
        aria-label={label}
        title={titleProp ?? "Workspace details"}
        onClick={() => setOpen(true)}
      >
        {children}
      </button>
      {open ? (
        <Suspense fallback={null}>
          <WorkspaceDetails
            key={workspaceId}
            workspaceId={workspaceId}
            onClose={() => {
              setOpen(false);
              trigger.current?.focus();
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}
