import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Heartbeat } from "@hercule/contract";
import { HeartbeatSection } from "./heartbeat-section";

const HEARTBEAT: Heartbeat = {
  enabled: true,
  schedule: "0 7-23 * * *",
  timezone: "Europe/Amsterdam",
  prompt: "Check in.",
  target: "web",
};

const renderSection = (
  heartbeat: Heartbeat = HEARTBEAT,
  unknownTimezone: string | null = null,
  promptError: string | null = null,
) => {
  const onSave = vi.fn<(change: Partial<Heartbeat>) => void>();
  const onSavePrompt = vi.fn<(prompt: string) => void>();
  const view = render(
    <HeartbeatSection
      assistantName="Ada"
      heartbeat={heartbeat}
      nowMinutes={9 * 60 + 41}
      nowTimezone={unknownTimezone === null ? "Europe/Amsterdam" : "UTC"}
      unknownTimezone={unknownTimezone}
      error={null}
      onSave={onSave}
      promptError={promptError}
      onSavePrompt={onSavePrompt}
      platform="mac"
    />,
  );
  return { onSave, onSavePrompt, unmount: view.unmount };
};

const commitTime = async (name: string, text: string): Promise<void> => {
  const field = screen.getByRole("textbox", { name });
  await userEvent.clear(field);
  await userEvent.type(field, text);
  await userEvent.tab();
};

describe("the Heartbeat section", () => {
  it("saves switch, interval, From/To schedule edits, and widens a once-a-day window", async () => {
    const first = renderSection();
    await userEvent.click(screen.getByRole("switch", { name: "Heartbeat" }));
    expect(first.onSave).toHaveBeenLastCalledWith({ enabled: false });

    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Interval" }), "3 h");
    expect(first.onSave).toHaveBeenLastCalledWith({ schedule: "0 7-22/3 * * *" });

    await commitTime("From", "08:30");
    expect(first.onSave).toHaveBeenLastCalledWith({ schedule: "30 8-23 * * *" });

    await commitTime("To", "21:00");
    expect(first.onSave).toHaveBeenLastCalledWith({ schedule: "0 7-21 * * *" });
    first.unmount();

    const daily = renderSection({ ...HEARTBEAT, schedule: "0 9 * * *" });
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Interval" }), "3 h");
    expect(daily.onSave).toHaveBeenCalledWith({ schedule: "0 9-21/3 * * *" });
  });

  it("reverts invalid From/To times with an alert", async () => {
    const first = renderSection();
    await commitTime("From", "7am");
    expect(first.onSave).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "From" })).toHaveProperty("value", "07:00");
    expect(screen.getByRole("alert").textContent).toMatch(/"7am" is not a time/);

    await commitTime("To", "21:15");
    expect(first.onSave).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "To" })).toHaveProperty("value", "23:00");
    expect(screen.getByRole("alert").textContent).toMatch(/write 21:00/);
    first.unmount();

    const threeHourly = renderSection({ ...HEARTBEAT, schedule: "0 7-22/3 * * *" });
    await commitTime("To", "21:00");
    expect(threeHourly.onSave).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toMatch(/last beat before it is at 19:00/);

    await commitTime("From", "21:00");
    expect(threeHourly.onSave).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toMatch(/leaves one beat a day/);
  });

  it("clears a refused time error when the switch or prompt saves", async () => {
    const { onSave } = renderSection();
    await commitTime("From", "7am");
    expect(screen.getByRole("alert")).toBeTruthy();

    await userEvent.click(screen.getByRole("switch", { name: "Heartbeat" }));
    expect(onSave).toHaveBeenCalledWith({ enabled: false });
    expect(screen.queryByRole("alert")).toBeNull();

    await commitTime("From", "7am");
    expect(screen.getByRole("alert")).toBeTruthy();
    await userEvent.type(screen.getByRole("textbox", { name: "Prompt" }), "!");
    await userEvent.tab();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("displays an external cron schedule and replaces it when an interval is chosen", async () => {
    const { onSave } = renderSection({ ...HEARTBEAT, schedule: "0 9 * * 1-5" });
    expect(screen.getByText("0 9 * * 1-5")).toBeTruthy();
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "From" })).toBeNull();

    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Interval" }), "2 h");
    expect(onSave).toHaveBeenCalledWith({ schedule: "0 7-23/2 * * *" });
  });

  it("wires prompt saves and renders prompt errors under the Prompt row", async () => {
    const { onSavePrompt } = renderSection(
      HEARTBEAT,
      null,
      "Could not save: The database is locked.",
    );
    const error = screen.getByRole("alert");
    expect(error.textContent).toBe("Could not save: The database is locked.");
    expect(
      error.previousElementSibling?.contains(screen.getByRole("textbox", { name: "Prompt" })),
    ).toBe(true);

    const prompt = screen.getByRole("textbox", { name: "Prompt" });
    await userEvent.type(prompt, " Be brief.");
    await userEvent.tab();
    expect(onSavePrompt).toHaveBeenCalledWith("Check in. Be brief.");
  });
});
