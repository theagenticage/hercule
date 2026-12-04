/**
 * The layout every diff is drawn in, stacked or split, saved as the user's
 * `ui.diff.layout` setting, so it follows them to every device (spec 17
 * §Change views, Toolbar). The Changes surface and Review mode share it.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import type { DiffLayout } from "@hercule/contract";
import { settingsQuery } from "../../app/queries";

/**
 * Returns the layout diffs are drawn in, stacked until the user picks one,
 * the one picked at once while its save is on its way, a function that picks
 * and saves another, and why the last save failed, or null.
 */
export function useDiffLayout(): {
  readonly layout: DiffLayout;
  readonly pickLayout: (layout: DiffLayout) => void;
  readonly saveError: Error | null;
} {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const queryClient = useQueryClient();
  const storedLayout = useQuery({
    ...settingsQuery(client),
    select: (settings): DiffLayout => settings.user["ui.diff.layout"] ?? "stacked",
  }).data;
  const saveLayout = useMutation({
    // One scope for every settings save, so they run in the order they were made.
    scope: { id: "settings" },
    mutationFn: (layout: DiffLayout) =>
      client.settings.update({ payload: { user: { "ui.diff.layout": layout } } }),
    onSuccess: (updated) => {
      queryClient.setQueryData(settingsQuery(client).queryKey, updated);
    },
  });
  return {
    layout: saveLayout.isPending ? saveLayout.variables : (storedLayout ?? "stacked"),
    pickLayout: (layout) => {
      saveLayout.mutate(layout);
    },
    saveError: saveLayout.error,
  };
}
