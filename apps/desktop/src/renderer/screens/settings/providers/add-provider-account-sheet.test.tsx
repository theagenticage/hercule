import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { SignInRunnerOption } from "@hercule/client-core";
import {
  AddProviderAccountSheet,
  type AddAccountPrimaryButton,
  type AddProviderAccountScreen,
} from "./add-provider-account-sheet";

const PRIMARY: AddAccountPrimaryButton = {
  label: "Done",
  disabled: false,
  busy: false,
  onPress: () => undefined,
};

function draw(
  screenProp: AddProviderAccountScreen,
  props: {
    readonly primary?: AddAccountPrimaryButton | null;
    readonly onBack?: (() => void) | null;
    readonly cancelLabel?: string;
    readonly error?: string | null;
  } = {},
) {
  return render(
    <AddProviderAccountSheet
      dialogRef={createRef()}
      title="Add an account"
      mark={null}
      screen={screenProp}
      error={props.error ?? null}
      onBack={props.onBack ?? null}
      cancelLabel={props.cancelLabel ?? "Cancel"}
      primary={props.primary === undefined ? PRIMARY : props.primary}
      onClose={() => undefined}
    />,
  );
}

const credentialsScreen = (): AddProviderAccountScreen => ({
  kind: "credentials",
  lead: null,
  fields: [{ name: "apiKey", label: "API key" }],
  values: {},
  errors: {},
  busy: false,
  onChange: () => undefined,
});

const option = (
  runnerId: string,
  runnerName: string,
  overrides: Partial<SignInRunnerOption> = {},
): SignInRunnerOption => ({
  runnerId,
  runnerName,
  isController: false,
  action: { kind: "sign-in", reason: null },
  buttonLabel: "Sign in",
  ...overrides,
});

describe("AddProviderAccountSheet", () => {
  it("picks provider tiles, account-kind radios, and online sign-in runners while disabling offline ones", async () => {
    const onPickProvider = vi.fn<(providerId: string) => void>();
    const first = draw(
      {
        kind: "provider",
        providers: [
          { id: "anthropic/anthropic", name: "Anthropic", mark: null },
          { id: "zai/zai", name: "Z.ai", mark: null },
        ],
        onPick: onPickProvider,
      },
      { primary: null },
    );
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Z.ai" }));
    expect(onPickProvider).toHaveBeenCalledWith("zai/zai");
    first.unmount();

    const onPickKind = vi.fn<(kindId: string) => void>();
    const second = draw({
      kind: "account-kind",
      kinds: [
        { id: "subscription-token", title: "Every machine", description: "A token." },
        { id: "subscription-per-machine", title: "Each machine", description: "A login." },
      ],
      pickedId: "subscription-token",
      onPick: onPickKind,
    });
    expect(screen.getByRole("radio", { name: /Every machine/ })).toHaveProperty("checked", true);
    await userEvent.click(screen.getByRole("radio", { name: /Each machine/ }));
    expect(onPickKind).toHaveBeenCalledWith("subscription-per-machine");
    second.unmount();

    const onChoose = vi.fn<(runnerId: string) => void>();
    draw({
      kind: "sign-in",
      method: "sign-in",
      options: [
        option("moss", "moss", { isController: true }),
        option("kona", "kona"),
        option("atlas", "atlas", {
          action: { kind: "offline", reason: "atlas is offline." },
        }),
      ],
      chosenRunnerId: "moss",
      signedInOn: null,
      onChoose,
    });
    expect(screen.getByRole("radio", { name: /atlas/ })).toHaveProperty("disabled", true);
    await userEvent.click(screen.getByRole("radio", { name: /kona/ }));
    expect(onChoose).toHaveBeenCalledWith("kona");
  });

  it("submits credentials on Enter only when primary is enabled, and locks label input while busy", async () => {
    const onPress = vi.fn<() => void>();
    const enabled = draw(credentialsScreen(), {
      primary: { ...PRIMARY, onPress },
      onBack: vi.fn(),
      cancelLabel: "Discard",
      error: "The key was refused.",
    });
    expect(screen.getByRole("alert").textContent).toBe("The key was refused.");
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
      "",
      "Back",
      "Discard",
      "Done",
    ]);
    await userEvent.type(screen.getByLabelText("API key"), "{Enter}");
    expect(onPress).toHaveBeenCalledOnce();
    enabled.unmount();

    onPress.mockClear();
    const disabled = draw(credentialsScreen(), {
      primary: { ...PRIMARY, disabled: true, onPress },
    });
    await userEvent.type(screen.getByLabelText("API key"), "{Enter}");
    expect(onPress).not.toHaveBeenCalled();
    disabled.unmount();

    const onChange = vi.fn<(label: string) => void>();
    draw({
      kind: "label",
      prompt: "Give this one a name.",
      value: "home",
      placeholder: "Work…",
      hint: "A hint.",
      error: null,
      busy: true,
      onChange,
    });
    const input = screen.getByLabelText<HTMLInputElement>("Name");
    await userEvent.type(input, "x");
    expect(input.readOnly).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
  });
});
