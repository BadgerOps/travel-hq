import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { PersonChip, PersonChips } from "../../../src/client/components/PersonChip.js";

describe("PersonChip", () => {
  it("announces the full displayName via sr-only and hides the single initial by default", () => {
    const { container } = render(
      <PersonChip person={{ id: "p1", displayName: "Badger" }} />,
    );

    const chip = container.querySelector(".person-chip") as HTMLElement;
    expect(chip).not.toHaveAttribute("aria-hidden");
    expect(chip).toHaveAttribute("title", "Badger");

    const visualInitial = chip.querySelector('span[aria-hidden="true"]');
    expect(visualInitial).toHaveTextContent("B");

    const srName = screen.getByText("Badger");
    expect(srName).toHaveClass("sr-only");
    expect(chip).toContainElement(srName);
  });

  it("hides the chip from assistive technology and omits title when decorative", () => {
    const { container } = render(
      <PersonChip person={{ id: "p1", displayName: "Badger" }} decorative />,
    );

    const chip = container.querySelector(".person-chip") as HTMLElement;
    expect(chip).toHaveAttribute("aria-hidden", "true");
    expect(chip).not.toHaveAttribute("title");
    expect(chip).toHaveTextContent("B");
    expect(screen.queryByText("Badger")).not.toBeInTheDocument();
  });

  it("renders standalone accessible chips for every person in PersonChips", () => {
    render(
      <PersonChips
        people={[
          { id: "p1", displayName: "Badger" },
          { id: "p2", displayName: "Ava" },
        ]}
      />,
    );

    expect(screen.getByText("Badger")).toHaveClass("sr-only");
    expect(screen.getByText("Ava")).toHaveClass("sr-only");
  });
});
