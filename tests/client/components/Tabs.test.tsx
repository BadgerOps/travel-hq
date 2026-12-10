import { useState } from "react";
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Tab, TabList, TabPanel, Tabs } from "../../../src/client/components/Tabs.js";

function TestTabs() {
  const [tab, setTab] = useState("first");
  return (
    <Tabs value={tab} onChange={setTab}>
      <TabList aria-label="Sample sections">
        <Tab value="first">First</Tab>
        <Tab value="second">Second</Tab>
        <Tab value="third">Third</Tab>
      </TabList>
      <TabPanel value="first">First content</TabPanel>
      <TabPanel value="second">Second content</TabPanel>
      <TabPanel value="third">Third content</TabPanel>
    </Tabs>
  );
}

describe("Tabs primitive", () => {
  it("wires tablist, tab, aria-selected, aria-controls, tabpanel, aria-labelledby, and roving tabIndex", () => {
    render(<TestTabs />);

    expect(screen.getByRole("tablist", { name: "Sample sections" })).toBeInTheDocument();
    const first = screen.getByRole("tab", { name: "First" });
    const second = screen.getByRole("tab", { name: "Second" });
    const third = screen.getByRole("tab", { name: "Third" });
    const panel = screen.getByRole("tabpanel", { name: "First" });

    expect(first).toHaveAttribute("aria-selected", "true");
    expect(first).toHaveAttribute("tabindex", "0");
    expect(second).toHaveAttribute("aria-selected", "false");
    expect(second).toHaveAttribute("tabindex", "-1");
    expect(third).toHaveAttribute("aria-selected", "false");
    expect(third).toHaveAttribute("tabindex", "-1");

    expect(first).toHaveAttribute("aria-controls", panel.id);
    expect(panel).toHaveAttribute("aria-labelledby", first.id);
    expect(panel).toHaveTextContent("First content");
  });

  it("supports ArrowRight, ArrowLeft, Home, End, and Tab directly into the linked tabpanel", async () => {
    const user = userEvent.setup();
    render(<TestTabs />);

    const first = screen.getByRole("tab", { name: "First" });
    const second = screen.getByRole("tab", { name: "Second" });
    const third = screen.getByRole("tab", { name: "Third" });

    first.focus();
    await user.keyboard("{ArrowRight}");
    expect(second).toHaveFocus();
    expect(second).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel", { name: "Second" })).toHaveTextContent("Second content");

    await user.keyboard("{End}");
    expect(third).toHaveFocus();
    expect(third).toHaveAttribute("aria-selected", "true");

    // Wraps from last to first on ArrowRight
    await user.keyboard("{ArrowRight}");
    expect(first).toHaveFocus();
    expect(first).toHaveAttribute("aria-selected", "true");

    // Wraps from first to last on ArrowLeft
    await user.keyboard("{ArrowLeft}");
    expect(third).toHaveFocus();
    expect(third).toHaveAttribute("aria-selected", "true");

    await user.keyboard("{Home}");
    expect(first).toHaveFocus();
    expect(first).toHaveAttribute("aria-selected", "true");

    // Tab moves directly from the active tab into its linked tabpanel
    await user.tab();
    expect(screen.getByRole("tabpanel", { name: "First" })).toHaveFocus();
  });
});
