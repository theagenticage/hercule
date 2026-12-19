import {
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
  type ToggleEvent,
} from "react";
import { FOCUSABLE_MENU_ITEM_SELECTOR, isMenuFocusKey, moveMenuFocus } from "./move-menu-focus";

/** What `usePopoverMenu` returns: the props of the trigger, the menu and each item. */
export interface PopoverMenu {
  /** Spread on the button that opens the menu. */
  readonly triggerProps: {
    readonly popoverTarget: string;
    readonly "aria-haspopup": "menu";
    readonly onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  };
  /** Spread on the menu's element, together with `popover="auto"` and `role="menu"`. */
  readonly menuProps: {
    readonly ref: RefObject<HTMLDivElement | null>;
    readonly id: string;
    readonly onBeforeToggle: (event: ToggleEvent<HTMLDivElement>) => void;
    readonly onToggle: (event: ToggleEvent<HTMLDivElement>) => void;
    readonly onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  };
  /**
   * Returns the props of the item named `item`: its role, its name in
   * `data-item`, and the class that draws it active. A `disabled` item is
   * marked `aria-disabled`, and the pointer and the keys that move the focus
   * pass over it.
   * An item that is one of a group of choices passes `checked`, whether it is
   * the chosen one: its role is then `menuitemradio` and it carries
   * `aria-checked`.
   */
  readonly buildItemProps: (
    item: string,
    options?: { readonly disabled?: boolean; readonly checked?: boolean },
  ) => {
    readonly role: "menuitem" | "menuitemradio";
    readonly className: string | undefined;
    readonly "data-item": string;
    readonly "aria-disabled"?: true;
    readonly "aria-checked"?: boolean;
    readonly onFocus: () => void;
    readonly onPointerEnter: (event: PointerEvent<HTMLElement>) => void;
  };
  /** Closes the menu. An item calls it before it acts. */
  readonly close: () => void;
  /**
   * Whether the menu is open. It turns true before the menu shows, so a menu
   * that draws its items only while open never shows empty.
   */
  readonly isOpen: boolean;
}

/**
 * Returns the props that make a button and an element a popover menu, as
 * the Inbox's pane menu and the Connections menus draw it.
 *
 * The menu is the browser's own popover (`popover="auto"`): the browser
 * closes it on Esc and on a click outside it, and CSS places it beside its
 * button by anchor positioning. A closed menu holds no state of its own, so
 * its items may be rendered open or not; a menu that is always on screen
 * renders them only while `isOpen`, so they cost nothing while it is closed.
 * Its items are stepped through as the snooze menu's are:
 *
 * - the first item that can be taken gets the focus when the menu opens, so
 *   the arrow keys work at once, and it is drawn active when the menu was
 *   opened by a key;
 * - the arrow keys move the focus, wrapping around at either end, and Home
 *   and End move it to the first and the last item;
 * - the item with the focus is drawn active, whether Tab, the arrow keys or
 *   the pointer moved it there, and a disabled item is never drawn active.
 *   The pointer moves the focus to the item it enters, so Enter always takes
 *   the item drawn active, and two items are never highlighted at once.
 */
export function usePopoverMenu(): PopoverMenu {
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const openedByKey = useRef(false);
  const [activeItem, setActiveItem] = useState<string | null>(null);
  const [isOpen, setIsOpen] = useState(false);

  // React draws an update from this event before the browser paints the
  // menu, and before the toggle event below looks for the first item.
  const handleBeforeToggle = (event: ToggleEvent<HTMLDivElement>): void => {
    setIsOpen(event.newState === "open");
  };

  const handleToggle = (event: ToggleEvent<HTMLDivElement>): void => {
    if (event.newState !== "open") {
      setActiveItem(null);
      return;
    }
    const first = event.currentTarget.querySelector<HTMLElement>(FOCUSABLE_MENU_ITEM_SELECTOR);
    first?.focus({ preventScroll: true });
    // The focus above makes the first item active. A menu opened by the
    // pointer starts with no item active, so this replaces that state.
    setActiveItem(openedByKey.current && first !== null ? (first.dataset.item ?? null) : null);
  };

  const handleKeys = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!isMenuFocusKey(event.key)) return;
    event.preventDefault();
    moveMenuFocus(event.currentTarget, event.key);
  };

  return {
    triggerProps: {
      popoverTarget: menuId,
      "aria-haspopup": "menu",
      onClick: (event) => {
        // A click from the keyboard, Enter or Space, has no pointer press.
        openedByKey.current = event.detail === 0;
      },
    },
    menuProps: {
      ref: menuRef,
      id: menuId,
      onBeforeToggle: handleBeforeToggle,
      onToggle: handleToggle,
      onKeyDown: handleKeys,
    },
    buildItemProps: (item, options) => {
      const disabled = options?.disabled ?? false;
      const checked = options?.checked;
      return {
        role: checked === undefined ? "menuitem" : "menuitemradio",
        className: item === activeItem ? "is-active" : undefined,
        "data-item": item,
        ...(disabled ? { "aria-disabled": true } : {}),
        ...(checked === undefined ? {} : { "aria-checked": checked }),
        onFocus: () => {
          setActiveItem(disabled ? null : item);
        },
        onPointerEnter: (event) => {
          event.currentTarget.focus({ preventScroll: true });
        },
      };
    },
    close: () => {
      menuRef.current?.hidePopover();
    },
    isOpen,
  };
}
