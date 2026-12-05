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
 * released, so a press dragged out of the group holds too. Focus holds only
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
 * Returns the keys `keys` had when `holding` began, and undefined while it is
 * false. The caller orders its rows by them (`keepOrder`, `nestSubagents`).
 */
export const useHeldKeys = (
  keys: readonly string[],
  holding: boolean,
): readonly string[] | undefined => {
  const [heldKeys, setHeldKeys] = useState<readonly string[] | null>(null);
  if (holding && heldKeys === null) setHeldKeys(keys);
  if (!holding && heldKeys !== null) setHeldKeys(null);
  return holding && heldKeys !== null ? heldKeys : undefined;
};
