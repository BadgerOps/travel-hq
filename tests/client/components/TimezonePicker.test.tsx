import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { Dialog } from "../../../src/client/components/Dialog.js";
import { FormField, focusFirstInvalid } from "../../../src/client/components/FormField.js";
import { LiveAnnouncerProvider } from "../../../src/client/components/LiveAnnouncer.js";
import { TimezonePicker } from "../../../src/client/components/TimezonePicker.js";
import * as timezonesLib from "../../../src/client/lib/timezones.js";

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

  it("does nothing on Enter when no timezones match and leaves no option active", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    render(
      <LiveAnnouncerProvider>
        <form onSubmit={onSubmit}>
          <ControlledPicker initial="Europe/Paris" onChangeSpy={onChange} />
        </form>
      </LiveAnnouncerProvider>,
    );

    const input = screen.getByRole("combobox", { name: "Timezone" });
    // The app's single persistent polite region (from LiveAnnouncerProvider).
    const liveStatus = screen.getByRole("status");
    expect(liveStatus).toHaveAttribute("aria-live", "polite");
    expect(liveStatus).toHaveTextContent("");

    await userEvent.click(input);
    await userEvent.clear(input);
    await userEvent.type(input, "Nonexistent_City_XYZ");

    const listbox = screen.getByRole("listbox");
    expect(within(listbox).getByText("No matching timezones")).toBeInTheDocument();
    // Empty matching state must not render an empty role="group" inside the listbox,
    // and must announce via the app's persistent polite region, which lives
    // outside the listbox (a listbox may own only options and groups).
    expect(within(listbox).queryByRole("group", { name: "Matching timezones" })).toBeNull();
    expect(within(listbox).queryByRole("status")).toBeNull();
    expect(listbox.contains(liveStatus)).toBe(false);
    expect(screen.getByRole("status")).toBe(liveStatus);
    await waitFor(() => expect(liveStatus).toHaveTextContent("No matching timezones"));
    // Pinned & common fallback options are still shown, but none should be active.
    expect(input).not.toHaveAttribute("aria-activedescendant");
    for (const opt of within(listbox).getAllByRole("option")) {
      expect(opt).not.toHaveAttribute("data-active");
    }

    await userEvent.keyboard("{Enter}");
    expect(onChange).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(input).toHaveAttribute("aria-expanded", "true");
  });

  it("filters timezone options once per keystroke", async () => {
    const filterSpy = vi.spyOn(timezonesLib, "filterTimezoneOptions");
    try {
      render(<ControlledPicker initial="Europe/Paris" />);

      const input = screen.getByRole("combobox", { name: "Timezone" });
      await userEvent.click(input);
      await userEvent.clear(input);
      filterSpy.mockClear();

      await userEvent.type(input, "Tok");
      expect(filterSpy).toHaveBeenCalledTimes(3);
    } finally {
      filterSpy.mockRestore();
    }
  });

  it("renders valid ARIA listbox groups without list roles or aria-hidden group labels", async () => {
    render(<ControlledPicker initial="America/Denver" />);

    const input = screen.getByRole("combobox", { name: "Timezone" });
    await userEvent.click(input);

    const listbox = screen.getByRole("listbox");
    // No implicit list/listitem roles inside role="listbox".
    expect(within(listbox).queryByRole("list")).toBeNull();
    expect(within(listbox).queryByRole("listitem")).toBeNull();

    // Idle state exposes "Pinned & common" and "All timezones" groups via aria-labelledby.
    const pinnedGroup = within(listbox).getByRole("group", { name: "Pinned & common" });
    const pinnedLabelId = pinnedGroup.getAttribute("aria-labelledby");
    expect(pinnedLabelId).toBeTruthy();
    const pinnedLabel = pinnedLabelId ? document.getElementById(pinnedLabelId) : null;
    expect(pinnedLabel).not.toBeNull();
    expect(pinnedLabel).not.toHaveAttribute("aria-hidden");

    // Searching exposes "Matching timezones" as a labelled group as well.
    await userEvent.clear(input);
    await userEvent.type(input, "Sing");
    const matchingGroup = within(listbox).getByRole("group", { name: "Matching timezones" });
    expect(within(matchingGroup).getByRole("option", { name: /Asia\/Singapore/ })).toBeVisible();
  });

  it("closes the popover on Escape without closing a surrounding Dialog", async () => {
    const onDialogClose = vi.fn();
    const onParentKeyDown = vi.fn();
    render(
      <Dialog title="Add booking" onClose={onDialogClose}>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: test wrapper verifying Escape stopPropagation */}
        <div onKeyDown={onParentKeyDown}>
          <ControlledPicker initial="America/Denver" />
        </div>
      </Dialog>,
    );

    const dialog = screen.getByRole("dialog");
    // Mirror native browser behavior: after the Escape keydown event finishes
    // dispatching (including React's root-delegated handler), an un-prevented
    // Escape inside a modal <dialog> fires the native `cancel` event.
    const dispatchEscape = (target: HTMLElement) => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        fireEvent(target, event);
        if (!event.defaultPrevented) {
          dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
        }
      });
      return event;
    };

    const input = screen.getByRole("combobox", { name: "Timezone" });
    await userEvent.click(input);
    await userEvent.clear(input);
    await userEvent.type(input, "Tok");
    expect(input).toHaveAttribute("aria-expanded", "true");

    onParentKeyDown.mockClear();
    const firstEscape = dispatchEscape(input);

    expect(firstEscape.defaultPrevented).toBe(true);
    expect(onParentKeyDown).not.toHaveBeenCalled();
    expect(input).toHaveAttribute("aria-expanded", "false");
    expect(input).toHaveValue("America/Denver");
    expect(onDialogClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // A second Escape once the popover is closed is not intercepted and closes the dialog.
    const secondEscape = dispatchEscape(input);
    expect(secondEscape.defaultPrevented).toBe(false);
    expect(onDialogClose).toHaveBeenCalledTimes(1);
  });

  it("defers buildTimezoneOptions while closed and still shows the selected offset badge", async () => {
    const buildSpy = vi.spyOn(timezonesLib, "buildTimezoneOptions");
    try {
      const { container } = render(<ControlledPicker initial="Asia/Calcutta" />);

      expect(buildSpy).not.toHaveBeenCalled();
      const badge = container.querySelector(".tz-picker-offset-badge");
      expect(badge).not.toBeNull();
      expect(badge).toHaveTextContent("UTC+05:30");

      const input = screen.getByRole("combobox", { name: "Timezone" });
      await userEvent.click(input);
      expect(buildSpy).toHaveBeenCalledTimes(1);
    } finally {
      buildSpy.mockRestore();
    }
  });

  it("window-renders large open sections with bounded DOM options and per-group ARIA setsize/posinset", async () => {
    render(<ControlledPicker initial="America/Denver" />);

    const input = screen.getByRole("combobox", { name: "Timezone" });
    await userEvent.click(input);

    const listbox = screen.getByRole("listbox");
    const renderedOptions = within(listbox).getAllByRole("option");
    const fullCount = timezonesLib.getAllTimezones().length;

    // Open empty-query listbox renders Pinned & common plus a bounded window of All timezones.
    expect(fullCount).toBeGreaterThan(100);
    expect(renderedOptions.length).toBeGreaterThan(10);
    expect(renderedOptions.length).toBeLessThan(80);

    // aria-setsize and aria-posinset are scoped per ARIA group.
    const pinnedGroup = within(listbox).getByRole("group", { name: "Pinned & common" });
    const pinnedOptions = within(pinnedGroup).getAllByRole("option");
    expect(pinnedOptions[0]).toHaveAttribute("aria-setsize", String(pinnedOptions.length));
    expect(pinnedOptions[0]).toHaveAttribute("aria-posinset", "1");
    expect(pinnedOptions[pinnedOptions.length - 1]).toHaveAttribute(
      "aria-posinset",
      String(pinnedOptions.length),
    );

    const allGroup = within(listbox).getByRole("group", { name: "All timezones" });
    const allOptions = within(allGroup).getAllByRole("option");
    const expectedAllCount = fullCount - pinnedOptions.length;
    expect(allOptions[0]).toHaveAttribute("aria-setsize", String(expectedAllCount));
    expect(allOptions[0]).toHaveAttribute("aria-posinset", "1");

    // Windowed list carries the fixed-row-height class and sizes its bottom spacer
    // as `n * (rowHeight + rowGap) - rowGap` (54 + 2 = 56px stride, 2px gap).
    const allList = allGroup.querySelector("ul");
    expect(allList).toHaveClass("tz-picker-list--windowed");
    const bottomSpacer = allList?.querySelector<HTMLLIElement>('li[aria-hidden="true"]');
    expect(bottomSpacer).not.toBeNull();
    const hiddenRows = expectedAllCount - allOptions.length;
    expect(bottomSpacer?.style.height).toBe(`${hiddenRows * 56 - 2}px`);

    // Spacer <li> elements remain presentational and do not introduce list/listitem roles.
    expect(within(listbox).queryByRole("list")).toBeNull();
    expect(within(listbox).queryByRole("listitem")).toBeNull();

    // Opening highlights the currently selected value once flatOptions populates.
    const activeId = input.getAttribute("aria-activedescendant") ?? "";
    expect(activeId).not.toBe("");
    const activeEl = document.getElementById(activeId);
    expect(activeEl).not.toBeNull();
    expect(activeEl).toHaveTextContent("America/Denver");
  });

  it("keeps aria-activedescendant mounted across Home, End, PageUp, PageDown, ArrowDown, and ArrowUp", async () => {
    const onChange = vi.fn();
    render(<ControlledPicker initial="" onChangeSpy={onChange} />);

    const input = screen.getByRole("combobox", { name: "Timezone" });
    await userEvent.click(input);

    const assertActiveMounted = () => {
      const id = input.getAttribute("aria-activedescendant") ?? "";
      expect(id).not.toBe("");
      const el = document.getElementById(id);
      expect(el).not.toBeNull();
      expect(el).toHaveAttribute("data-active", "true");
      return el as HTMLElement;
    };

    const firstEl = assertActiveMounted();
    expect(firstEl).toHaveAttribute("aria-posinset", "1");

    // PageDown advances by a visible page (floor(280 / 56) = 5) and keeps the target mounted.
    await userEvent.keyboard("{PageDown}");
    const afterPageDown = assertActiveMounted();
    expect(afterPageDown).toHaveAttribute("aria-posinset", "6");

    // PageUp retreats back to the first option and clamps at 1.
    await userEvent.keyboard("{PageUp}");
    expect(assertActiveMounted()).toHaveAttribute("aria-posinset", "1");
    await userEvent.keyboard("{PageUp}");
    expect(assertActiveMounted()).toHaveAttribute("aria-posinset", "1");

    // End jumps to the very last option in the 400+ item list and keeps it mounted.
    await userEvent.keyboard("{End}");
    const lastEl = assertActiveMounted();
    const lastGroupSize = lastEl.getAttribute("aria-setsize");
    expect(Number(lastGroupSize)).toBeGreaterThan(300);
    expect(lastEl).toHaveAttribute("aria-posinset", lastGroupSize ?? "");

    // PageDown at End clamps at the last option rather than wrapping.
    await userEvent.keyboard("{PageDown}");
    expect(assertActiveMounted()).toHaveAttribute("aria-posinset", lastGroupSize ?? "");

    // ArrowDown from End wraps back to the first option.
    await userEvent.keyboard("{ArrowDown}");
    expect(assertActiveMounted()).toHaveAttribute("aria-posinset", "1");

    // ArrowUp from the first option wraps to the last option and keeps it mounted.
    await userEvent.keyboard("{ArrowUp}");
    const wrappedLastEl = assertActiveMounted();
    expect(wrappedLastEl).toHaveAttribute("aria-posinset", lastGroupSize ?? "");

    // Home jumps back to the first option.
    await userEvent.keyboard("{Home}");
    expect(assertActiveMounted()).toHaveAttribute("aria-posinset", "1");

    // End + Enter commits the last timezone cleanly.
    await userEvent.keyboard("{End}{Enter}");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(input).toHaveAttribute("aria-expanded", "false");
  });

  it("re-windows when the popover resizes without requiring a scroll event", async () => {
    let resizeCallback: ResizeObserverCallback | null = null;
    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe = observeSpy;
      unobserve = vi.fn();
      disconnect = disconnectSpy;
    }

    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    try {
      render(<ControlledPicker initial="" />);
      const input = screen.getByRole("combobox", { name: "Timezone" });
      await userEvent.click(input);

      const listbox = screen.getByRole("listbox");
      const allGroup = within(listbox).getByRole("group", { name: "All timezones" });
      const initialCount = within(allGroup).getAllByRole("option").length;
      expect(observeSpy).toHaveBeenCalledWith(listbox);

      // Simulate the popover growing taller via ResizeObserver (without scrolling).
      Object.defineProperty(listbox, "clientHeight", { configurable: true, value: 840 });
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });

      const resizedCount = within(allGroup).getAllByRole("option").length;
      expect(resizedCount).toBeGreaterThan(initialCount);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it("searches across all unpinned IANA zones even when the idle list is windowed", async () => {
    const onChange = vi.fn();
    render(<ControlledPicker initial="" onChangeSpy={onChange} />);

    const input = screen.getByRole("combobox", { name: "Timezone" });
    await userEvent.click(input);
    await userEvent.type(input, "Pacific/Auckland");

    const listbox = screen.getByRole("listbox");
    const aucklandOption = within(listbox).getByRole("option", { name: /Pacific\/Auckland/ });
    await userEvent.click(aucklandOption);

    expect(onChange).toHaveBeenCalledWith("Pacific/Auckland");
    expect(input).toHaveValue("Pacific/Auckland");
  });
});
