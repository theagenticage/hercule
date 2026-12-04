import type { JSX, ReactNode } from "react";
import { cn } from "@hercule/ui";

/**
 * Renders the content column below a screen's header row: up to 800px wide
 * and centred. The thread screen, the new thread screen and an assistant's
 * conversation screen all use it. Spec 14 §The thread surface sets the width.
 *
 * Beside a Thread Card that sits inline (`data-inline-card`, set by
 * `ThreadCardHost`), the column stays centred while that leaves it 32px clear
 * of the card, which is from 800px + 2 * (24px + 264px + 32px) = 1440px of
 * main pane. In a narrower pane it moves left by only as much as it must:
 * the padding is twice the move, since what it leaves is centred, and it
 * narrows when even that is not enough.
 */
export function ContentColumn({
  className,
  children,
}: {
  readonly className?: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div className="flex flex-1 flex-col px-6 pt-2 pb-16 group-data-[inline-card]/thread:pr-[max(24px,1464px_-_100%)]">
      <div className={cn("mx-auto flex w-full max-w-[800px] flex-1 flex-col", className)}>
        {children}
      </div>
    </div>
  );
}
