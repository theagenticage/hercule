import { useState, type FormEvent } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Button } from "./button";
import { SegmentedControl, SegmentedControlItem } from "./segmented-control";
import { StringList } from "./string-list";
import { Switch } from "./switch";

describe("Button", () => {
  it("never submits a form unless asked to", () => {
    render(<Button>Allow</Button>);
    expect(screen.getByRole("button", { name: "Allow" })).toHaveProperty("type", "button");
  });

  // A Save button keeps focus while its save is in flight, so a keyboard user
  // does not lose their place.
  it("ignores clicks, does not submit and keeps focus while aria-disabled", async () => {
    const onClick = vi.fn();
    const onSubmit = vi.fn((event: FormEvent) => {
      event.preventDefault();
    });
    render(
      <form onSubmit={onSubmit}>
        <Button type="submit" aria-disabled onClick={onClick}>
          Save
        </Button>
      </form>,
    );
    await userEvent.tab();
    await userEvent.keyboard("{Enter}");
    await userEvent.click(screen.getByRole("button"));

    expect(onClick).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole("button"));
  });

  it("uses the quiet variant unless another variant is given", () => {
    const { rerender } = render(<Button>Deny</Button>);
    expect(screen.getByRole("button").dataset.variant).toBe("quiet");
    rerender(<Button variant="primary">Allow</Button>);
    expect(screen.getByRole("button").dataset.variant).toBe("primary");
  });
});

describe("SegmentedControl", () => {
  function Example() {
    const [face, setFace] = useState("threads");
    return (
      <SegmentedControl value={face} onValueChange={setFace} aria-label="Sidebar face">
        <SegmentedControlItem value="threads">Threads</SegmentedControlItem>
        <SegmentedControlItem value="hercule">Hercule</SegmentedControlItem>
      </SegmentedControl>
    );
  }

  it("shows exactly one option as selected", async () => {
    render(<Example />);
    expect(screen.getByRole("radio", { name: "Threads" }).dataset.state).toBe("on");
    await userEvent.click(screen.getByRole("radio", { name: "Hercule" }));
    expect(screen.getByRole("radio", { name: "Hercule" }).dataset.state).toBe("on");
    expect(screen.getByRole("radio", { name: "Threads" }).dataset.state).toBe("off");
  });

  it("has no off state: pressing the selected option keeps it selected", async () => {
    render(<Example />);
    await userEvent.click(screen.getByRole("radio", { name: "Threads" }));
    expect(screen.getByRole("radio", { name: "Threads" }).dataset.state).toBe("on");
  });
});

describe("StringList", () => {
  function Example({ initial = ["alpha"] }: { readonly initial?: readonly string[] }) {
    const [values, setValues] = useState<readonly string[]>(initial);
    return <StringList label="Tag" values={values} onChange={setValues} />;
  }

  it("names each entry by its position, so a screen reader can tell them apart", () => {
    render(<Example initial={["alpha", "beta"]} />);
    expect(screen.getByLabelText<HTMLInputElement>("Tag entry 1").value).toBe("alpha");
    expect(screen.getByLabelText<HTMLInputElement>("Tag entry 2").value).toBe("beta");
  });

  it("keeps the rest of the list unchanged when one entry is edited", async () => {
    render(<Example initial={["alpha", "beta"]} />);
    await userEvent.type(screen.getByLabelText("Tag entry 1"), "!");
    expect(screen.getByLabelText<HTMLInputElement>("Tag entry 1").value).toBe("alpha!");
    expect(screen.getByLabelText<HTMLInputElement>("Tag entry 2").value).toBe("beta");
  });

  it("adds an empty entry, and removes the chosen entry", async () => {
    render(<Example initial={["alpha", "beta"]} />);
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(screen.getByLabelText<HTMLInputElement>("Tag entry 3").value).toBe("");

    await userEvent.click(screen.getByRole("button", { name: "Remove Tag entry 1" }));
    expect(screen.getByLabelText<HTMLInputElement>("Tag entry 1").value).toBe("beta");
    expect(screen.queryByLabelText("Tag entry 3")).toBeNull();
  });

  it("shows each entry's error and marks only that entry invalid", () => {
    render(
      <StringList
        label="Tag"
        values={["alpha", "beta", "gamma"]}
        errors={{ 1: "must be lower case" }}
        onChange={() => {}}
      />,
    );

    expect(screen.getByRole("alert").textContent).toBe("must be lower case");
    expect(screen.getByLabelText("Tag entry 2").getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByLabelText("Tag entry 1").getAttribute("aria-invalid")).toBeNull();
    expect(screen.getByLabelText("Tag entry 3").getAttribute("aria-invalid")).toBeNull();
  });

  it("shows only the Add button when the list is empty", () => {
    render(<Example initial={[]} />);
    expect(screen.queryByLabelText("Tag entry 1")).toBeNull();
    expect(screen.getByRole("button", { name: "Add" })).toBeTruthy();
  });
});

describe("Switch", () => {
  function Example() {
    const [on, setOn] = useState(false);
    return <Switch aria-label="Enabled" checked={on} onCheckedChange={setOn} />;
  }

  it("is not a submit button and toggles aria-checked on click", async () => {
    render(<Example />);
    const control = screen.getByRole("switch", { name: "Enabled" });
    expect(control).toHaveProperty("type", "button");
    expect(control.getAttribute("aria-checked")).toBe("false");
    await userEvent.click(control);
    expect(control.getAttribute("aria-checked")).toBe("true");
  });

  // A switch keeps focus while its save is in flight, so a keyboard user does
  // not lose their place.
  it("ignores clicks and keys and keeps focus while aria-disabled", async () => {
    const onCheckedChange = vi.fn();
    render(
      <Switch
        aria-label="Enabled"
        checked={false}
        onCheckedChange={onCheckedChange}
        aria-disabled
      />,
    );
    await userEvent.tab();
    await userEvent.keyboard(" ");
    await userEvent.click(screen.getByRole("switch"));

    expect(onCheckedChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole("switch"));
  });
});
