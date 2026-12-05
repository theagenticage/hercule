/**
 * Holds a list still under the user's hand: while the pointer is over a
 * group of rows, a press is in progress, or the keyboard focus is inside it,
 * the rows keep the order they showed, so a row never moves away as it is
 * about to be pressed. What a row says stays live; the new order comes when
 * the hold ends.
 */
import { useEffect, useState, type FocusEvent } from "react";

/** What holds a group: the pointer over it, a press that began on it, and keyboard focus inside it. */
interface HoldReasons {
  readonly over: boolean;
  readonly pressing: boolean;
  readonly focused: boolean;
}

/**
 * Returns whether the group is held, and the handlers to spread on its
 * element. A press holds until the pointer is released, wherever it is
 * released, so a press dragged out of the group holds too. Another window
 * taking the focus (a native menu, a window switch) may leave no
 * `pointerup` or `pointerleave`, so it ends the press and the pointer's hold. Focus holds only
 * while it is a keyboard's (`:focus-visible`): a press on a button leaves
 * focus there, and that is no wish to keep the rows still.
 */
export const useHold = () => {
  const [reasons, setReasons] = useState<HoldReasons>({
    over: false,
    pressing: false,
    focused: false,
  });
  const { pressing } = reasons;
  useEffect(() => {
    if (!pressing) return;
    const release = (): void => {
      setReasons((current) => ({ ...current, pressing: false }));
    };
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
    };
  }, [pressing]);
  useEffect(() => {
    const release = (): void => {
      setReasons((current) => ({ ...current, over: false, pressing: false }));
    };
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("blur", release);
    };
  }, []);
  return {
    holding: reasons.over || reasons.pressing || reasons.focused,
    handlers: {
      onPointerEnter: () => {
        setReasons((current) => ({ ...current, over: true }));
      },
      onPointerLeave: () => {
        setReasons((current) => ({ ...current, over: false }));
      },
      onPointerDown: () => {
        setReasons((current) => ({ ...current, pressing: true }));
      },
      onFocus: (event: FocusEvent<HTMLElement>) => {
        const keyboard = event.target.matches(":focus-visible");
        setReasons((current) => ({ ...current, focused: keyboard }));
      },
      onBlur: (event: FocusEvent<HTMLElement>) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        setReasons((current) => ({ ...current, focused: false }));
      },
    },
  };
};

/**
 * Returns the value `value` had when `holding` began, and undefined while it
 * is false. The caller keeps its rows as that value says (`splitSiblings`,
 * `listSiblingSubagents`, `nestSubagents`).
 */
export const useHeldValue = <T>(value: T, holding: boolean): T | undefined => {
  const [held, setHeld] = useState<{ readonly value: T } | null>(null);
  if (holding && held === null) setHeld({ value });
  if (!holding && held !== null) setHeld(null);
  return holding && held !== null ? held.value : undefined;
};

/**
 * Returns the keys `keys` had when `holding` began, and undefined while it
 * is false. The caller orders its rows by them (`nestSubagents`).
 */
export const useHeldKeys = (
  keys: readonly string[],
  holding: boolean,
): readonly string[] | undefined => useHeldValue(keys, holding);
