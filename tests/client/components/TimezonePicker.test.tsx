import { describe, expect, it, vi } from "vitest";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { FormField, focusFirstInvalid } from "../../../src/client/components/FormField.js";
import { TimezonePicker } from "../../../src/client/components/TimezonePicker.js";

function ControlledPicker({
  initial = "",
  allowClear = false,
  pinnedZones,
  onChangeSpy,
}: {
  initial?: string;
  allowClear?: boolean;
  pinnedZones?: readonly (string | null | undefined)[];
  onChangeSpy?: (tz: string) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <FormField id="tz-field" label="Timezone">
      {(props) => (
        <TimezonePicker
          {...props}
          name="timezone"
          value={value}
          pinnedZones={pinnedZones}
          allowClear={allowClear}
          onChange={(next) => {
            setValue(next);
            onChangeSpy?.(next);
          }}
        />
      )}
    </FormField>
  );
}

describe("TimezonePicker", () => {
  it("opens on focus, filters by city/offset, and emits canonical IANA id on click", async () => {
    const onChange = vi.fn();
    render(<ControlledPicker onChangeSpy={onChange} />);

    const input = screen.getByRole("combobox", { name: "Timezone" });
    expect(input).toHaveAttribute("aria-expanded", "false");

    await userEvent.click(input);
    expect(input).toHaveAttribute("aria-expanded", "true");
    const listbox = screen.getByRole("listbox");
    expect(input).toHaveAttribute("aria-controls", listbox.id);

    await userEvent.type(input, "Sing");
    const singaporeOption = within(listbox).getByRole("option", { name: /Asia\/Singapore/ });
    expect(singaporeOption).toHaveTextContent("UTC+08:00");

    await userEvent.click(singaporeOption);
    expect(onChange).toHaveBeenCalledWith("Asia/Singapore");
    expect(input).toHaveValue("Asia/Singapore");
    expect(input).toHaveAttribute("aria-expanded", "false");
  });

  it("supports keyboard navigation with ArrowDown, ArrowUp, Enter, and Escape", async () => {
    const onChange = vi.fn();
    render(<ControlledPicker onChangeSpy={onChange} />);

    const input = screen.getByRole("combobox", { name: "Timezone" });
    await userEvent.click(input);
    await userEvent.type(input, "Mexico City");

    // First matching option is highlighted by default via aria-activedescendant.
    const activeId = input.getAttribute("aria-activedescendant") ?? "";
    expect(activeId).not.toBe("");
    expect(document.getElementById(activeId)).toHaveTextContent("America/Mexico_City");

    // ArrowDown moves to the next option; ArrowUp returns to America/Mexico_City.
    await userEvent.keyboard("{ArrowDown}");
    const secondActiveId = input.getAttribute("aria-activedescendant");
    expect(secondActiveId).not.toBe(activeId);

    await userEvent.keyboard("{ArrowUp}");
    expect(input.getAttribute("aria-activedescendant")).toBe(activeId);

    await userEvent.keyboard("{Enter}");
    expect(onChange).toHaveBeenCalledWith("America/Mexico_City");
    expect(input).toHaveValue("America/Mexico_City");
    expect(input).toHaveAttribute("aria-expanded", "false");

    // Opening and pressing Escape closes and reverts without emitting.
    await userEvent.click(input);
    await userEvent.clear(input);
    await userEvent.type(input, "Tok");
    await userEvent.keyboard("{Escape}");
    expect(input).toHaveAttribute("aria-expanded", "false");
    expect(input).toHaveValue("America/Mexico_City");
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("reverts partial search text on blur without calling onChange", async () => {
    const onChange = vi.fn();
    render(
      <div>
        <ControlledPicker initial="America/Denver" onChangeSpy={onChange} />
        <button type="button">Outside</button>
      </div>,
    );

    const input = screen.getByRole("combobox", { name: "Timezone" });
    expect(input).toHaveValue("America/Denver");

    await userEvent.click(input);
    await userEvent.clear(input);
    await userEvent.type(input, "not-a-valid-zone");
    await userEvent.click(screen.getByRole("button", { name: "Outside" }));

    expect(onChange).not.toHaveBeenCalled();
    expect(input).toHaveValue("America/Denver");
    expect(input).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps legacy pinned aliases like Asia/Calcutta selectable and intact", async () => {
    const onChange = vi.fn();
    render(
      <ControlledPicker
        initial="Asia/Calcutta"
        pinnedZones={["Asia/Calcutta"]}
        onChangeSpy={onChange}
      />,
    );

    const input = screen.getByRole("combobox", { name: "Timezone" });
    expect(input).toHaveValue("Asia/Calcutta");

    await userEvent.click(input);
    const listbox = screen.getByRole("listbox");
    expect(within(listbox).getByRole("option", { name: /Asia\/Calcutta/ })).toBeInTheDocument();
  });

  it("forwards FormField accessibility props and supports focusFirstInvalid", () => {
    const { container } = render(
      <form>
        <FormField
          id="bd-starts-tz"
          label="Timezone"
          error="Pick a timezone for the start time."
          required
        >
          {(props) => <TimezonePicker {...props} name="startsAtTz" value="" onChange={vi.fn()} />}
        </FormField>
      </form>,
    );

    const input = screen.getByRole("combobox", { name: "Timezone" });
    expect(input).toHaveAttribute("id", "bd-starts-tz");
    expect(input).toHaveAttribute("name", "startsAtTz");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAttribute("aria-required", "true");
    expect(input).toBeRequired();
    expect(input).toHaveAccessibleDescription("Pick a timezone for the start time.");

    act(() => {
      focusFirstInvalid(container.querySelector("form"), ["startsAtTz"]);
    });
    expect(document.activeElement).toBe(input);
  });

  it("clears the selected value when allowClear is enabled", async () => {
    const onChange = vi.fn();
    render(<ControlledPicker initial="Europe/London" allowClear onChangeSpy={onChange} />);

    const clearBtn = screen.getByRole("button", { name: "Clear timezone" });
    await userEvent.click(clearBtn);

    expect(onChange).toHaveBeenCalledWith("");
    expect(screen.getByRole("combobox", { name: "Timezone" })).toHaveValue("");
  });
});
