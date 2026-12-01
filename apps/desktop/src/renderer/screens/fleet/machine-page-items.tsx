import type { JSX } from "react";
import type { MachinePageItem } from "@hercule/client-core/machine-page";
import { MachinePageBanner } from "./machine-page-banner";
import { MachinePageRoomLine } from "./machine-page-head";
import { MachinePageProblems } from "./machine-page-problems";

/**
 * Renders the items of a machine's page that sit between its head and its
 * instruments, in the order `items` holds them: the room line, the offline
 * banner, and the blocks of the machine's Runner Problems. Which items there
 * are and where they go is decided by `describeMachinePage`; this draws them.
 * Pressing the banner's Retire… calls `onRetire`.
 */
export function MachinePageItems({
  items,
  onRetire,
}: {
  readonly items: readonly MachinePageItem[];
  readonly onRetire: () => void;
}): JSX.Element {
  return (
    <>
      {items.map((item) => {
        switch (item.kind) {
          case "room":
            return <MachinePageRoomLine key={item.kind} line={item.line} />;
          case "banner":
            return <MachinePageBanner key={item.kind} banner={item.banner} onRetire={onRetire} />;
          case "problems":
            return <MachinePageProblems key={item.kind} blocks={item.blocks} />;
        }
      })}
    </>
  );
}
