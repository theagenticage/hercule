import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ConfigField, ConfigValue, FieldChoices } from "@hercule/client-core";
import { ConfigFieldRow } from "./config-field";

const renderField = (
  field: ConfigField,
  initial: ConfigValue,
  {
    error,
    entryErrors,
    choices,
  }: {
    readonly error?: string;
    readonly entryErrors?: Readonly<Record<number, string>>;
    readonly choices?: FieldChoices;
  } = {},
) => {
  const onChange = vi.fn<(value: ConfigValue) => void>();
  function Form() {
    const [value, setValue] = useState(initial);
    return (
      <ConfigFieldRow
        inputId="setting"
        field={field}
        value={value}
        error={error}
        entryErrors={entryErrors}
        choices={choices}
        onChange={(next) => {
          onChange(next);
          setValue(next);
        }}
      />
    );
  }
  const view = render(<Form />);
  return { onChange, unmount: view.unmount };
};

describe("ConfigFieldRow", () => {
  it("renders string, integer, boolean, and optional/required enum widgets with accessible labels and errors", async () => {
    const str = renderField(
      {
        name: "host",
        kind: "string",
        label: "Host",
        description: "Where the server runs.",
        required: false,
        defaultValue: "localhost",
      },
      "",
    );
    const input = screen.getByRole("textbox", {
      name: "Host",
      description: "Where the server runs.",
    });
    expect(input.getAttribute("placeholder")).toBe("localhost");
    await userEvent.type(input, "db");
    expect(str.onChange).toHaveBeenLastCalledWith("db");
    str.unmount();

    const int = renderField(
      { name: "limit", kind: "integer", label: "Limit", required: true },
      "",
      { error: "Enter an integer." },
    );
    const intInput = screen.getByRole("textbox", { name: "Limit" });
    await userEvent.type(intInput, "abc");
    expect(int.onChange).toHaveBeenLastCalledWith("abc");
    expect(intInput.getAttribute("aria-required")).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe("Enter an integer.");
    int.unmount();

    const bool = renderField(
      { name: "drafts", kind: "boolean", label: "Include drafts", required: false },
      false,
    );
    const toggle = screen.getByRole("switch", { name: "Include drafts" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await userEvent.click(toggle);
    expect(bool.onChange).toHaveBeenLastCalledWith(true);
    bool.unmount();

    const optEnum = renderField(
      { name: "level", kind: "enum", label: "Level", required: false, options: ["low", "high"] },
      "",
    );
    const select = screen.getByRole("combobox", { name: "Level" });
    expect(
      within(select)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["Not set", "low", "high"]);
    await userEvent.selectOptions(select, "high");
    expect(optEnum.onChange).toHaveBeenLastCalledWith("high");
    optEnum.unmount();

    renderField(
      { name: "level", kind: "enum", label: "Level", required: true, options: ["low", "high"] },
      "low",
    );
    expect(
      within(screen.getByRole("combobox", { name: "Level" }))
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["low", "high"]);
  });

  it("renders stringList entries with per-entry errors, Remove, and Add", async () => {
    const { onChange } = renderField(
      { name: "repos", kind: "stringList", label: "Repositories", required: false },
      ["acme/api", "bad name"],
      { entryErrors: { 1: "Not a repository." } },
    );
    const group = screen.getByRole("group", { name: "Repositories" });
    const second = within(group).getByRole("textbox", { name: "Repositories entry 2" });
    expect(second.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("Not a repository.")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Remove Repositories entry 1" }));
    expect(onChange).toHaveBeenLastCalledWith(["bad name"]);
    await userEvent.click(screen.getByRole("button", { name: "Add to Repositories" }));
    expect(onChange).toHaveBeenLastCalledWith(["bad name", ""]);
    expect(within(group).getAllByRole("textbox")).toHaveLength(2);
  });

  it("handles async single-select choices: loading, loaded with stale value & aria-invalid, and failed fallback", async () => {
    const team: ConfigField = {
      name: "team",
      kind: "string",
      label: "Team",
      required: true,
      loadsChoices: true,
    };
    const loading = renderField(team, "", { choices: { status: "loading" } });
    const loadingSelect = screen.getByRole<HTMLSelectElement>("combobox", { name: "Team" });
    expect(loadingSelect.disabled).toBe(true);
    expect(loadingSelect.selectedOptions[0]?.textContent).toBe("Loading choices…");
    loading.unmount();

    const loaded = renderField(team, "gone", {
      error: "Pick a team.",
      choices: {
        status: "loaded",
        choices: [
          { value: "t-1", label: "Platform" },
          { value: "t-2", label: "Web" },
        ],
      },
    });
    const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Team" });
    expect(select.getAttribute("aria-invalid")).toBe("true");
    expect(select.selectedOptions[0]?.textContent).toBe("Not found: gone");
    await userEvent.selectOptions(select, "Web");
    expect(loaded.onChange).toHaveBeenLastCalledWith("t-2");
    loaded.unmount();

    const failed = renderField(team, "", {
      choices: { status: "failed", message: "The account refused the token." },
    });
    const input = screen.getByRole("textbox", { name: "Team" });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      screen.getByText("Could not load the choices: The account refused the token."),
    ).toBeTruthy();
    await userEvent.type(input, "t-9");
    expect(failed.onChange).toHaveBeenLastCalledWith("t-9");
  });

  it("filters multi-select checkbox choices while keeping selected values visible", async () => {
    const projects: ConfigField = {
      name: "projects",
      kind: "stringList",
      label: "Projects",
      required: false,
      loadsChoices: true,
    };
    const choices = Array.from({ length: 12 }, (_, at) => ({
      value: `p-${String(at)}`,
      label: `Project ${String(at)}`,
    }));
    const { onChange } = renderField(projects, ["p-11"], {
      choices: { status: "loaded", choices },
    });
    const group = screen.getByRole("group", { name: "Projects" });
    expect(within(group).getAllByRole("checkbox")).toHaveLength(12);

    await userEvent.type(screen.getByRole("textbox", { name: "Filter Projects" }), "project 2");
    expect(
      within(group)
        .getAllByRole("checkbox")
        .map((box) => box.closest("label")?.textContent),
    ).toEqual(["Project 2", "Project 11"]);

    await userEvent.click(within(group).getByRole("checkbox", { name: "Project 2" }));
    expect(onChange).toHaveBeenLastCalledWith(["p-11", "p-2"]);
  });
});
