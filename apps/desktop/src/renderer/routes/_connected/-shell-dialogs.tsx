import { lazy, Suspense, type Dispatch, type JSX, type SetStateAction } from "react";

// Each dialog is loaded the first time it opens, so its code is not part of
// the first screen's scripts (spec 17 §Performance).
const Palette = lazy(() =>
  import("../../screens/palette/palette").then((module) => ({ default: module.Palette })),
);
const ProjectPicker = lazy(() =>
  import("../../screens/new-thread/project-picker").then((module) => ({
    default: module.ProjectPicker,
  })),
);
const NewProjectDialog = lazy(() =>
  import("../../screens/new-project").then((module) => ({ default: module.NewProjectDialog })),
);

/**
 * The dialog the shell has open. Only one is open at a time, so the palette
 * never stacks with the project picker.
 *
 * - `palette`: the command palette.
 * - `picker`: the project picker, which New thread opens.
 * - `new-project`: the New project dialog, which the picker's last row opens.
 *
 * The picker and the New project dialog carry the `prompt` the palette's
 * "New thread: …" row was typed with: the project the user picks or adds gets
 * a Draft Thread that holds it.
 */
export type ShellDialog =
  | { readonly kind: "palette" }
  | { readonly kind: "picker"; readonly prompt?: string }
  | { readonly kind: "new-project"; readonly prompt?: string };

/**
 * Renders the dialog that `dialog` names, or nothing when it is `null`.
 * `setDialog` changes which one is open. A project picked in the picker, or
 * added in the New project dialog, is passed to `onDraft` with the dialog's
 * prompt. The palette's actions are the `onNewThread`, `onStartThread`,
 * `onDraft`, `onOpenThread` and `onToggleSidebar` the shell passes it.
 */
export function ShellDialogs({
  dialog,
  setDialog,
  onDraft,
  onNewThread,
  onStartThread,
  onOpenThread,
  onToggleSidebar,
}: {
  readonly dialog: ShellDialog | null;
  readonly setDialog: Dispatch<SetStateAction<ShellDialog | null>>;
  readonly onDraft: (projectId: string | undefined, prompt?: string) => void;
  readonly onNewThread: () => void;
  readonly onStartThread: (prompt: string) => void;
  readonly onOpenThread: (sessionId: string) => void;
  readonly onToggleSidebar: () => void;
}): JSX.Element {
  // Without a boundary of their own, a dialog's load would suspend the shell
  // behind it.
  return (
    <Suspense fallback={null}>
      {dialog?.kind === "palette" ? (
        <Palette
          onNewThread={onNewThread}
          onStartThread={onStartThread}
          onOpenDraft={onDraft}
          onOpenThread={onOpenThread}
          onToggleSidebar={onToggleSidebar}
          onClose={() => {
            // The palette's close event fires after a row has already asked
            // for the next dialog, which must stay.
            setDialog((current) => (current?.kind === "palette" ? null : current));
          }}
        />
      ) : null}
      {dialog?.kind === "picker" ? (
        <ProjectPicker
          onPick={(projectId) => {
            onDraft(projectId, dialog.prompt);
          }}
          onNewProject={() => {
            setDialog({ kind: "new-project", ...promptOf(dialog) });
          }}
          onClose={() => {
            // The picker's close event fires after New project has already
            // asked for the next dialog, which must stay.
            setDialog((current) => (current?.kind === "picker" ? null : current));
          }}
        />
      ) : null}
      {dialog?.kind === "new-project" ? (
        <NewProjectDialog
          onAdded={(projectId) => {
            onDraft(projectId, dialog.prompt);
          }}
          onClose={() => {
            setDialog(null);
          }}
        />
      ) : null}
    </Suspense>
  );
}

/** Returns `{ prompt }` for a dialog that carries one, so it can be spread without an `undefined` prompt. */
const promptOf = (dialog: { readonly prompt?: string }): { readonly prompt?: string } =>
  dialog.prompt === undefined ? {} : { prompt: dialog.prompt };
