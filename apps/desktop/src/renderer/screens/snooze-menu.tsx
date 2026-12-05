/**
 * The pieces of the Snooze menu that a row's context menu and a thread's More
 * menu share: the item that opens the choices in the same menu or ends a snooze, and the choices with a Back row over them, as the Filter menu opens a facet's
 * values (`MenuBack`).
 */
import { useEffect, useRef, useState, type JSX, type RefObject } from "react";
import { flushSync } from "react-dom";
import { listSnoozeChoices, type SnoozeChoice } from "@hercule/client-core";
import { formatWake } from "../app/snooze-wake";
import { ChevronLeftIcon } from "../icons/chevron-left";
import { ChevronRightIcon } from "../icons/chevron-right";
import { ClockIcon } from "../icons/clock";
import { UndoIcon } from "../icons/undo";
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
    // Focus that is lost (on the page, or on the menu itself) comes back; focus elsewhere is left alone.
    if (document.activeElement === document.body || document.activeElement === open) {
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

/**
 * Renders the item that starts a snooze or ends one, or nothing: "Unsnooze"
 * while the row is `snoozed`, else "Snooze" while it `canSnooze`. "Snooze"
 * calls `onOpen` to show the choices, "Unsnooze" calls `onUnsnooze`.
 * `buildItemProps` is the menu's.
 */
export function SnoozeToggleItem({
  snoozed,
  canSnooze,
  buildItemProps,
  onOpen,
  onUnsnooze,
}: {
  readonly snoozed: boolean;
  readonly canSnooze: boolean;
  readonly buildItemProps: PopoverMenu["buildItemProps"];
  readonly onOpen: () => void;
  readonly onUnsnooze: () => void;
}): JSX.Element | null {
  // One menu identity for both states ("snooze"), so the highlight follows the button when the
  // wake flips it; `data-item` still names what it does now.
  if (snoozed) {
    return (
      <button {...buildItemProps("snooze")} data-item="unsnooze" type="button" onClick={onUnsnooze}>
        <UndoIcon size={14} />
        <span>Unsnooze</span>
      </button>
    );
  }
  if (!canSnooze) return null;
  return (
    <button {...buildItemProps("snooze")} type="button" onClick={onOpen}>
      <ClockIcon size={14} />
      <span className="snooze-name">Snooze</span>
      <ChevronRightIcon size={12} />
    </button>
  );
}

/**
 * Returns where the focus must go when the list changes from `shown` to
 * `next`, or null when it need not move: the focused choice is gone, so the
 * one that took its place (the next that survives), else the previous that
 * survives, else the Back row gets it. Without this the focus would leave
 * the menu and the arrow keys would stop working.
 */
const findFocusAfter = (
  shown: readonly SnoozeChoice[],
  next: readonly SnoozeChoice[],
): { readonly menu: HTMLElement; readonly item: string } | null => {
  const active = document.activeElement;
  const menu = active?.closest<HTMLElement>('[role="menu"]');
  const item = active?.getAttribute("data-item");
  if (menu === null || menu === undefined || item === null || item === undefined) return null;
  const names = shown.map((choice) => `snooze:${choice.id}`);
  const at = names.indexOf(item);
  const survives = (name: string): boolean => next.some((choice) => `snooze:${choice.id}` === name);
  if (at === -1 || survives(item)) return null;
  const target =
    names.slice(at + 1).find(survives) ?? names.slice(0, at).reverse().find(survives) ?? "back";
  return { menu, item: target };
};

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
  // Where the focus goes once the list is drawn again: a menu and the name of an item in it.
  const refocus = useRef<{ readonly menu: HTMLElement; readonly item: string } | null>(null);
  useEffect(() => {
    const timer = setTimeout(
      () => {
        const at = new Date();
        const next = listSnoozeChoices(at);
        refocus.current = findFocusAfter(choices, next);
        setShown({ now: at, choices: next });
      },
      MINUTE - (now.getTime() % MINUTE),
    );
    return () => {
      clearTimeout(timer);
    };
  }, [now, choices]);
  useEffect(() => {
    const target = refocus.current;
    refocus.current = null;
    target?.menu
      .querySelector<HTMLElement>(`[data-item="${target.item}"]`)
      ?.focus({ preventScroll: true });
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
