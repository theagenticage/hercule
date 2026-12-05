import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import type { SettingsPatch } from "@hercule/contract";
import { useDoneMoves } from "../app/done-moves";
import { settingsQuery } from "../app/queries";

/** The `ui.sidebar.*` settings a save can write, each named by its key. */
export type SidebarChoice = Pick<
  NonNullable<SettingsPatch["user"]>,
  "ui.sidebar.grouping" | "ui.sidebar.show" | "ui.sidebar.workingOpen"
>;

/**
 * Returns the function that saves one of the user's sidebar choices
 * (`SidebarChoice`) as a user setting, so it follows the user to every
 * device. It keeps its identity across renders.
 *
 * - The cached settings change at once, so the sidebar draws the choice
 *   before the controller has answered. A read already on its way is
 *   cancelled, because it could carry the older value back.
 * - Saves run one after another, in the order they were made, in the scope
 *   every settings save shares.
 * - When a save fails, the settings are read again, which puts the sidebar
 *   back to what the controller holds, and the sidebar's toast names the
 *   error.
 */
export function useSaveSidebarChoice(): (choice: SidebarChoice) => void {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const queryClient = useQueryClient();
  const { toasts } = useDoneMoves();
  const { queryKey } = settingsQuery(client);
  const { mutate } = useMutation({
    scope: { id: "settings" },
    mutationFn: (choice: SidebarChoice) => client.settings.update({ payload: { user: choice } }),
    onMutate: async (choice) => {
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, (cached) =>
        cached === undefined ? cached : { ...cached, user: { ...cached.user, ...choice } },
      );
    },
    onError: async (error) => {
      toasts.showFailure(`Couldn't save the sidebar choice: ${readErrorMessage(error)}`, null);
      await queryClient.invalidateQueries({ queryKey });
    },
  });
  return mutate;
}
