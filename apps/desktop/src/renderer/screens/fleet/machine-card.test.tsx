import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MachineSummary } from "@hercule/client-core/fleet";
import type { MachineFaces, WorkFace } from "@hercule/client-core/machine-work";
import { BUSY_MACHINE, NEARLY_FULL_DISK_MACHINE, OFFLINE_MACHINE } from "./fleet.testing";
import { MachineCard } from "./machine-card";
import { buildMachineTransitionName } from "./machine-transition";

const renderCard = (
  machine: MachineSummary,
  onOpen = vi.fn(),
  faces?: MachineFaces,
  updatesText?: string,
) => {
  const view = render(
    <MachineCard
      machine={machine}
      faces={faces}
      updatesText={updatesText}
      allow={null}
      cleanUp={<button type="button">Clean up…</button>}
      onOpen={onOpen}
    />,
  );
  return { card: view.container.firstElementChild as HTMLElement, ...view };
};

const buildFaces = (shown: number, moreCount: number): MachineFaces => ({
  faces: Array.from({ length: shown }, (_, index): WorkFace => ({
    kind: "thread",
    seed: `session-${String(index)}`,
    pose: "working",
  })),
  moreCount,
});

describe("MachineCard", () => {
  it("sets view-transition-name, opens machine on click, and renders disk Clean up action", async () => {
    const onOpen = vi.fn();
    const { card } = renderCard(NEARLY_FULL_DISK_MACHINE, onOpen, undefined, "2 updates");

    expect(card.style.getPropertyValue("view-transition-name")).toBe(
      buildMachineTransitionName(NEARLY_FULL_DISK_MACHINE.runnerId),
    );
    expect(within(card).getByText("Disk 87% full")).toBeTruthy();
    expect(within(card).getByText("2 updates")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Clean up…" })).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: NEARLY_FULL_DISK_MACHINE.name }));
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(NEARLY_FULL_DISK_MACHINE.runnerId);
  });

  it("nests Runner Problem dot inside the machine button and preserves keyboard focus across toggles", async () => {
    const FLAGGED: MachineSummary = { ...BUSY_MACHINE, hasProblem: true };
    const DOT = { name: "This machine needs attention. Its page says why." };
    const onOpen = vi.fn();
    const { rerender } = render(
      <MachineCard
        machine={BUSY_MACHINE}
        faces={undefined}
        updatesText={undefined}
        allow={null}
        cleanUp={null}
        onOpen={onOpen}
      />,
    );
    const button = screen.getByRole("button", { name: "atlas" });
    button.focus();

    for (const machine of [FLAGGED, BUSY_MACHINE]) {
      rerender(
        <MachineCard
          machine={machine}
          faces={undefined}
          updatesText={undefined}
          allow={null}
          cleanUp={null}
          onOpen={onOpen}
        />,
      );
      expect(document.activeElement).toBe(button);
      expect(button.isConnected).toBe(true);
    }

    rerender(
      <MachineCard
        machine={FLAGGED}
        faces={undefined}
        updatesText={undefined}
        allow={null}
        cleanUp={null}
        onOpen={onOpen}
      />,
    );
    await userEvent.click(screen.getByRole("img", DOT));
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("runner-busy");
  });

  it("omits extra actions for offline machines and labels work faces with singular/plural counts", () => {
    const offline = renderCard(OFFLINE_MACHINE);
    expect(within(offline.card).getByText("Offline since 09:12")).toBeTruthy();
    expect(within(offline.card).getAllByRole("button")).toHaveLength(1);
    offline.unmount();

    const many = renderCard(BUSY_MACHINE, vi.fn(), buildFaces(5, 2));
    expect(within(many.card).getByRole("img", { name: "7 groups at work here" })).toBeTruthy();
    expect(within(many.card).getByText("+2")).toBeTruthy();
    many.unmount();

    const lone = renderCard(BUSY_MACHINE, vi.fn(), buildFaces(1, 0));
    expect(within(lone.card).getByRole("img", { name: "1 group at work here" })).toBeTruthy();
  });
});
