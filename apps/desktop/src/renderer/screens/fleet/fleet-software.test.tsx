import { useState, type JSX } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { FleetSoftware, SoftwareCell, SoftwareRow } from "@hercule/client-core/software";
import { FleetSoftwarePanel } from "./fleet-software";

const COLUMNS = [
  { runnerId: "runner-atlas", name: "atlas", isAway: false },
  { runnerId: "runner-mini", name: "mini", isAway: true },
] as const;

const buildCell = (
  kind: SoftwareCell["kind"],
  text: string,
  over: Partial<SoftwareCell> = {},
): SoftwareCell => ({ kind, text, tooltip: null, isAway: false, ...over });

const buildRow = (key: string, name: string, cells: readonly SoftwareCell[]): SoftwareRow => ({
  key,
  name,
  latest: { text: "2.0.84", tone: "ink", note: null, tooltip: null },
  cells,
  detail: {
    description: "Runs Claude models.",
    latestLine: "Latest release 2.0.84, checked 09:00.",
    versions: [
      { text: "2.0.84", machines: ["atlas"] },
      { text: "2.0.78", machines: ["mini"] },
    ],
  },
});

const SOFTWARE: FleetSoftware = {
  columns: COLUMNS,
  groups: [
    {
      name: "Harnesses",
      rows: [
        buildRow("claude-code/claude-code", "Claude Code", [
          buildCell("latest", "2.0.84"),
          buildCell("older", "2.0.78", { isAway: true }),
        ]),
        buildRow("codex/codex", "Codex", [
          buildCell("below-floor", "0.9.0", { tooltip: "Too old for this Hercule: update it" }),
          buildCell("not-installed", "Not installed", { isAway: true }),
        ]),
      ],
    },
  ],
};

function Panel({
  software = SOFTWARE,
  onOpenMachine,
}: {
  readonly software?: FleetSoftware;
  readonly onOpenMachine: (runnerId: string) => void;
}): JSX.Element {
  const [openKey, setOpenKey] = useState<string | null>(null);
  return (
    <FleetSoftwarePanel
      software={software}
      openKey={openKey}
      onToggle={(key) => setOpenKey((current) => (current === key ? null : key))}
      onOpenMachine={onOpenMachine}
    />
  );
}

const getToolRow = (table: HTMLElement, name: string): HTMLElement =>
  within(table)
    .getAllByRole("row")
    .find((row) => within(row).queryByRole("button", { name }) !== null)!;

describe("FleetSoftwarePanel", () => {
  it("renders machine column headers, opens machine on click, and shows empty state with no machines", async () => {
    const onOpenMachine = vi.fn();
    const { unmount } = render(<Panel onOpenMachine={onOpenMachine} />);
    const table = screen.getByRole("table", { name: "Software on each machine" });
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((h) => h.textContent),
    ).toEqual(["Tool", "Latest", "atlas", "mini"]);

    await userEvent.click(within(table).getByRole("button", { name: "Open mini at Software" }));
    expect(onOpenMachine).toHaveBeenCalledExactlyOnceWith("runner-mini");
    unmount();

    render(
      <FleetSoftwarePanel
        software={{ columns: [], groups: [] }}
        openKey={null}
        onToggle={() => undefined}
        onOpenMachine={() => undefined}
      />,
    );
    expect(screen.getByText("Software shows here once a machine has joined.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("exposes accessible labels for latest check, not-installed dash, and away latest text", () => {
    render(
      <Panel
        software={{
          ...SOFTWARE,
          groups: [
            {
              name: "Harnesses",
              rows: [
                ...SOFTWARE.groups[0]!.rows,
                buildRow("pi/pi", "pi", [
                  buildCell("latest", "1.0.0", { isAway: true }),
                  buildCell("not-installed", "Not installed", { isAway: true }),
                ]),
              ],
            },
          ],
        }}
        onOpenMachine={vi.fn()}
      />,
    );
    const table = screen.getByRole("table", { name: "Software on each machine" });
    const [claudeAtlas] = within(getToolRow(table, "Claude Code")).getAllByRole("cell").slice(1);
    expect(within(claudeAtlas!).getByRole("img", { name: "2.0.84" })).toBeTruthy();

    const [, codexMini] = within(getToolRow(table, "Codex")).getAllByRole("cell").slice(1);
    expect(within(codexMini!).getByRole("img", { name: "Not installed" })).toBeTruthy();

    const [piAway] = within(getToolRow(table, "pi")).getAllByRole("cell").slice(1);
    expect(piAway!.textContent).toBe("1.0.0");
    expect(piAway!.querySelector("svg")).toBeNull();
  });

  it("expands one tool detail row at a time with aria-expanded/aria-controls and toggles closed", async () => {
    const user = userEvent.setup();
    render(<Panel onOpenMachine={vi.fn()} />);
    const table = screen.getByRole("table", { name: "Software on each machine" });
    const claude = within(table).getByRole("button", { name: "Claude Code" });
    const codex = within(table).getByRole("button", { name: "Codex" });
    expect(claude.getAttribute("aria-expanded")).toBe("false");

    await user.click(claude);
    expect(claude.getAttribute("aria-expanded")).toBe("true");
    const detail = document.getElementById(claude.getAttribute("aria-controls")!)!;
    expect(getToolRow(table, "Claude Code").nextElementSibling).toBe(detail);
    expect(within(detail).getByText("Runs Claude models.")).toBeTruthy();

    await user.click(codex);
    expect(claude.getAttribute("aria-expanded")).toBe("false");
    expect(codex.getAttribute("aria-expanded")).toBe("true");

    await user.click(codex);
    expect(codex.getAttribute("aria-expanded")).toBe("false");
    expect(within(table).queryByText("Runs Claude models.")).toBeNull();
  });
});
