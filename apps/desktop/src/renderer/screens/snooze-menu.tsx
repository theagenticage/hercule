/**
 * The pieces of the Snooze menu that a row's context menu and a thread's More
 * menu share: the "Snooze" item that opens the choices in the same menu, and
 * the choices with a Back row over them, as the Filter menu opens a facet's
 * values (`MenuBack`).
 */
import { useEffect, useState, type JSX, type RefObject } from "react";
import { flushSync } from "react-dom";
import { listSnoozeChoices, type SnoozeChoice } from "@hercule/client-core";
import { formatWake } from "../app/snooze-wake";
import { ChevronLeftIcon } from "../icons/chevron-left";
import { ChevronRightIcon } from "../icons/chevron-right";
import { ClockIcon } from "../icons/clock";
import { FOCUSABLE_MENU_ITEM_SELECTOR } from "./move-menu-focus";
import type { PopoverMenu } from "./use-popover-menu";
import "./snooze-menu.css";

const MINUTE = 60_000;

/** What each way to snooze is called, by `SnoozeChoice.id`. */
const CHOICE_NAMES: Readonly<Record<SnoozeChoice["id"], string>> = {
  news: "Until there's news",
  hour: "In 1 hour",
  threeHours: "In 3 hours",
  evening: "This evening",
  tomorrow: "Tomorrow",
  nextWeek: "Next week",
};

/**
 * Returns whether the menu shows the choices (`snoozing`), `showChoices` and
 * `showItems` to switch between the two, and `reset`, which a menu calls
 * when it closes so it opens on its items again. A switch puts the focus on
 * what the user can act on: the first choice, or the "Snooze" item the user
 * came from. `menu` is the menu's `menuProps.ref`.
 *
 * `eligible` says whether the target can still be snoozed. When it turns
 * false the view goes back to the items for good, so the choices do not come
 * back when it turns true again, and the focus moves to an item that is
 * still there if the choice it was on is gone.
 */
export function useSnoozeView(
  menu: RefObject<HTMLDivElement | null>,
  eligible: boolean,
): {
  readonly snoozing: boolean;
  readonly showChoices: () => void;
  readonly showItems: () => void;
  readonly reset: () => void;
} {
  const [snoozing, setSnoozing] = useState(false);
  if (!eligible && snoozing) setSnoozing(false);
  useEffect(() => {
    const open = menu.current;
    if (eligible || open === null) return;
    if (!open.contains(document.activeElement) || document.activeElement === open) {
      open.querySelector<HTMLElement>(FOCUSABLE_MENU_ITEM_SELECTOR)?.focus({ preventScroll: true });
    }
  }, [menu, eligible]);
  const show = (choices: boolean, focusSelector: string): void => {
    flushSync(() => {
      setSnoozing(choices);
    });
    menu.current?.querySelector<HTMLElement>(focusSelector)?.focus({ preventScroll: true });
  };
  return {
    snoozing,
    showChoices: () => {
      show(true, FOCUSABLE_MENU_ITEM_SELECTOR);
    },
    showItems: () => {
      show(false, '[data-item="snooze"]');
    },
    reset: () => {
      setSnoozing(false);
    },
  };
}

/** Renders the "Snooze" item, which calls `onOpen` to show the choices. `itemProps` is `buildItemProps("snooze")`. */
export function SnoozeItem({
  itemProps,
  onOpen,
}: {
  readonly itemProps: ReturnType<PopoverMenu["buildItemProps"]>;
  readonly onOpen: () => void;
}): JSX.Element {
  return (
    <button {...itemProps} type="button" onClick={onOpen}>
      <ClockIcon size={14} />
      <span className="snooze-name">Snooze</span>
      <ChevronRightIcon size={12} />
    </button>
  );
}

/**
 * Renders the choices (`listSnoozeChoices`) under a Back row that calls
 * `onBack`. A choice shows when it wakes the row, in the faint ink, except
 * "Until there's news", which has no time. The list is worked out again at
 * every minute boundary while it is shown, so a time read here is a time that
 * holds, and pressing a choice calls `onPick` with exactly the `until` it
 * shows, `null` for until news.
 */
export function SnoozeChoices({
  buildItemProps,
  onBack,
  onPick,
}: {
  readonly buildItemProps: PopoverMenu["buildItemProps"];
  readonly onBack: () => void;
  readonly onPick: (until: Date | null) => void;
}): JSX.Element {
  const [{ now, choices }, setShown] = useState(() => {
    const at = new Date();
    return { now: at, choices: listSnoozeChoices(at) };
  });
  useEffect(() => {
    const timer = setTimeout(
      () => {
        const at = new Date();
        setShown({ now: at, choices: listSnoozeChoices(at) });
      },
      MINUTE - (now.getTime() % MINUTE),
    );
    return () => {
      clearTimeout(timer);
    };
  }, [now]);
  return (
    <>
      <button {...buildItemProps("back")} type="button" className="snooze-back" onClick={onBack}>
        <ChevronLeftIcon size={12} />
        <b>Snooze</b>
      </button>
      {choices.map((choice) => (
        <button
          key={choice.id}
          {...buildItemProps(`snooze:${choice.id}`)}
          type="button"
          onClick={() => {
            onPick(choice.until);
          }}
        >
          <span className="snooze-name">{CHOICE_NAMES[choice.id]}</span>
          {choice.until === null ? null : <small>{formatWake(choice.until, now, false)}</small>}
        </button>
      ))}
    </>
  );
}
