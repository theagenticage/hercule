/**
 * Holds a list still under the user's hand: while the pointer is over a
 * group of rows, a press is in progress, or the keyboard focus is inside it,
 * the rows keep the order they showed, so a row never moves away as it is
 * about to be pressed. What a row says stays live; the new order comes when
 * the hold ends.
 */
import { useEffect, useState, type FocusEvent, type PointerEvent } from "react";

/**
 * What holds a group: the pointer over it, a press that began on it, and
 * keyboard focus inside it, which names the group element it is inside.
 */
interface HoldReasons {
  readonly over: boolean;
  readonly pressing: boolean;
  readonly focused: HTMLElement | null;
}

/**
 * Returns whether the group is held, and the handlers to spread on its
 * element. A press (the primary button) holds until the pointer is released,
 * wherever it is released, so a press dragged out of the group holds too.
 * Another window taking the focus (a native menu, a window switch) may leave
 * no `pointerup` or `pointerleave`, so it ends the press and the pointer's
 * hold; a pointer still over the group when the window returns holds again
 * at its next move. Focus holds only while it is a keyboard's
 * (`:focus-visible`): a press on a button leaves focus there, and that is no
 * wish to keep the rows still. A focused row that is removed may fire no
 * `blur`, so focus arriving anywhere outside the group ends the hold too.
 */
export const useHold = () => {
  const [reasons, setReasons] = useState<HoldReasons>({
    over: false,
    pressing: false,
    focused: null,
  });
  const { pressing, focused } = reasons;
  /** Sets one reason, keeping the state itself when it already says so, so the group does not draw again for nothing. */
  const set = <K extends keyof HoldReasons>(key: K, value: HoldReasons[K]): void => {
    setReasons((current) => (current[key] === value ? current : { ...current, [key]: value }));
  };
  useEffect(() => {
    if (!pressing) return;
    const release = (): void => {
      setReasons((current) => (current.pressing ? { ...current, pressing: false } : current));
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
      setReasons((current) =>
        current.over || current.pressing ? { ...current, over: false, pressing: false } : current,
      );
    };
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("blur", release);
    };
  }, []);
  useEffect(() => {
    if (focused === null) return;
    const check = (event: Event): void => {
      if (event.target instanceof Node && focused.contains(event.target)) return;
      setReasons((current) => (current.focused === null ? current : { ...current, focused: null }));
    };
    document.addEventListener("focusin", check);
    return () => {
      document.removeEventListener("focusin", check);
    };
  }, [focused]);
  return {
    holding: reasons.over || reasons.pressing || reasons.focused !== null,
    handlers: {
      onPointerEnter: () => {
        set("over", true);
      },
      onPointerMove: () => {
        set("over", true);
      },
      onPointerLeave: () => {
        set("over", false);
      },
      onPointerDown: (event: PointerEvent<HTMLElement>) => {
        if (event.button !== 0) return;
        set("pressing", true);
      },
      onFocus: (event: FocusEvent<HTMLElement>) => {
        const keyboard = event.target.matches(":focus-visible");
        set("focused", keyboard ? event.currentTarget : null);
      },
      onBlur: (event: FocusEvent<HTMLElement>) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        set("focused", null);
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
