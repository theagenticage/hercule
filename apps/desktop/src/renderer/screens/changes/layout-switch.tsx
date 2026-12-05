import type { JSX } from "react";
import type { DiffLayout } from "@hercule/contract";
import { SplitIcon } from "../../icons/split";
import { StackedIcon } from "../../icons/stacked";

const CHOICES = [
  { layout: "stacked", name: "Stacked", Icon: StackedIcon },
  { layout: "split", name: "Split", Icon: SplitIcon },
] as const;

/**
 * Renders how a diff is drawn as two icon buttons in one `.seg` track, the
 * one for `layout` pressed. Each is named and given a tooltip by its words.
 */
export function LayoutSwitch({
  layout,
  onPick,
}: {
  readonly layout: DiffLayout;
  readonly onPick: (layout: DiffLayout) => void;
}): JSX.Element {
  return (
    <div className="seg changes-layout" role="group" aria-label="Layout">
      {CHOICES.map(({ layout: choice, name, Icon }) => (
        <button
          key={choice}
          type="button"
          aria-pressed={layout === choice}
          aria-label={name}
          title={name}
          onClick={() => {
            onPick(choice);
          }}
        >
          <Icon size={16} />
        </button>
      ))}
    </div>
  );
}
