import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MachineSummary } from "@hercule/client-core/fleet";
import { BUSY_MACHINE, NEARLY_FULL_DISK_MACHINE, OFFLINE_MACHINE } from "./fleet.testing";
import { MachineList, MachineRow } from "./machine-list";
import { buildMachineTransitionName } from "./machine-transition";

const renderList = (machines: readonly MachineSummary[]) => {
  const onOpen = vi.fn();
  render(
    <MachineList>
      {machines.map((machine) => (
        <MachineRow
          key={machine.runnerId}
          machine={machine}
          updatesText={undefined}
          allow={null}
          cleanUp={<button type="button">Clean up…</button>}
          onOpen={onOpen}
        />
      ))}
    </MachineList>,
  );
  return { onOpen, rows: () => screen.getAllByRole("row").slice(1) };
};

describe("MachineList", () => {
  it("sets view-transition-name on each row and opens a machine on click", async () => {
    const { onOpen, rows } = renderList([BUSY_MACHINE, OFFLINE_MACHINE]);
    expect(rows().map((row) => row.style.getPropertyValue("view-transition-name"))).toEqual([
      buildMachineTransitionName("runner-busy"),
      buildMachineTransitionName("runner-off"),
    ]);

    await userEvent.click(within(rows()[0]!).getByRole("button", { name: "atlas" }));
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("runner-busy");
  });

  it("renders Clean up only on disk-need rows and omits extra buttons on offline rows", () => {
    const { rows } = renderList([NEARLY_FULL_DISK_MACHINE, OFFLINE_MACHINE]);
    const [diskRow, offlineRow] = rows();
    expect(within(diskRow!).getByRole("button", { name: "Clean up…" })).toBeTruthy();
    expect(within(offlineRow!).getAllByRole("button")).toHaveLength(1);
  });
});
