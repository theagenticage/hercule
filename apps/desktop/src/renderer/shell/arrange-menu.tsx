import { useId, type JSX } from "react";
import type { SidebarPreferences } from "@hercule/client-core";
import type { SidebarGrouping, SidebarShow } from "@hercule/contract";
import { joinClassNames } from "../app/join-class-names";
import { FilterIcon } from "../icons/filter";
import { MenuHeading, MenuLine, MenuPick, ToolMenu } from "../screens/desk/tool-menu";
import { usePopoverMenu } from "../screens/use-popover-menu";
import type { SidebarChoice } from "./use-save-sidebar-choice";

const GROUPINGS: ReadonlyArray<{ readonly value: SidebarGrouping; readonly name: string }> = [
  { value: "state", name: "By state" },
  { value: "project", name: "By project" },
];

const SHOWS: ReadonlyArray<{ readonly value: SidebarShow; readonly name: string }> = [
  { value: "all", name: "Everything" },
  { value: "hideWorking", name: "Hide working" },
  { value: "needsMe", name: "Only what needs me" },
];

/** What the menu shows when the user has chosen nothing, which the button does not mark. */
const DEFAULT_CHOICES = { grouping: "state", show: "all" } as const;

/**
 * Renders the button that arranges the thread list, and the menu it opens.
 * The menu has two groups of choices, "Group by" (By state, By project) and
 * "Show" (Everything, Hide working, Only what needs me), with the current
 * choice of each checked from `preferences`.
 *
 * Taking a choice closes the menu and calls `onChoose` with the one setting
 * it writes. Taking the checked choice calls nothing. Esc and a click outside
 * close the menu, and the focus returns to the button.
 *
 * The button is drawn selected while a choice other than the default is on,
 * so the user can tell the list is narrowed or arranged their way.
 */
export function ArrangeMenu({
  preferences,
  onChoose,
}: {
  readonly preferences: SidebarPreferences;
  readonly onChoose: (choice: SidebarChoice) => void;
}): JSX.Element {
  const { triggerProps, menuProps, buildItemProps, close } = usePopoverMenu();
  const groupingHeadingId = useId();
  const showHeadingId = useId();
  const isArranged =
    preferences.grouping !== DEFAULT_CHOICES.grouping || preferences.show !== DEFAULT_CHOICES.show;

  const pick = (name: string, checked: boolean, choice: SidebarChoice): JSX.Element => (
    <MenuPick
      key={name}
      itemProps={buildItemProps(name, { checked })}
      kind="choice"
      name={name}
      isOn={checked}
      onPick={() => {
        close();
        if (!checked) onChoose(choice);
      }}
    />
  );

  return (
    <>
      <button
        {...triggerProps}
        type="button"
        className={joinClassNames("icon-btn", isArranged && "is-on")}
        title="Arrange threads"
        aria-label="Arrange threads"
      >
        <FilterIcon />
      </button>
      <ToolMenu menuProps={menuProps} label="Arrange threads" edge="button-end">
        <div role="group" aria-labelledby={groupingHeadingId}>
          <MenuHeading id={groupingHeadingId}>Group by</MenuHeading>
          {GROUPINGS.map(({ value, name }) =>
            pick(name, preferences.grouping === value, { "ui.sidebar.grouping": value }),
          )}
        </div>
        <MenuLine />
        <div role="group" aria-labelledby={showHeadingId}>
          <MenuHeading id={showHeadingId}>Show</MenuHeading>
          {SHOWS.map(({ value, name }) =>
            pick(name, preferences.show === value, { "ui.sidebar.show": value }),
          )}
        </div>
      </ToolMenu>
    </>
  );
}
