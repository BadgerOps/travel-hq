import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { FieldGroup, FormField } from "../../../src/client/components/FormField.js";

describe("FormField", () => {
  it("generates deterministic IDs via useId and binds label to control", () => {
    render(
      <FormField label="Email">
        {(props) => <input {...props} type="email" />}
      </FormField>,
    );

    const input = screen.getByLabelText("Email");
    expect(input.id).toBeTruthy();
    expect(input).not.toHaveAttribute("aria-describedby");
    expect(input).not.toHaveAttribute("aria-invalid");
    expect(input).not.toHaveAttribute("required");
    expect(input).not.toHaveAttribute("aria-required");
  });

  it("links hint text via aria-describedby", () => {
    render(
      <FormField label="Allowlist" hint="One address per line.">
        {(props) => <textarea {...props} />}
      </FormField>,
    );

    const textarea = screen.getByLabelText("Allowlist");
    const hint = screen.getByText("One address per line.");
    expect(hint.id).toBeTruthy();
    expect(textarea).toHaveAttribute("aria-describedby", hint.id);
    expect(textarea).toHaveAccessibleDescription("One address per line.");
  });

  it("sets aria-invalid and orders error ID before hint ID in aria-describedby", () => {
    render(
      <FormField
        label="Maximum output tokens"
        required
        error="Must be an integer."
        hint="Use 4096 for itineraries."
      >
        {(props) => <input {...props} type="number" />}
      </FormField>,
    );

    const input = screen.getByLabelText("Maximum output tokens");
    const error = screen.getByText("Must be an integer.");
    const hint = screen.getByText("Use 4096 for itineraries.");

    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAttribute("required");
    expect(input).toHaveAttribute("aria-required", "true");
    expect(input).toHaveAttribute("aria-describedby", `${error.id} ${hint.id}`);
  });
});

describe("FieldGroup", () => {
  it("renders a semantic fieldset with legend and optional hint/error", () => {
    render(
      <FieldGroup
        legend="Who's on it"
        hint="Pick everyone on this booking."
        error="Select at least one person."
      >
        <button type="button">Ava</button>
      </FieldGroup>,
    );

    const group = screen.getByRole("group", { name: "Who's on it" });
    const error = screen.getByText("Select at least one person.");
    const hint = screen.getByText("Pick everyone on this booking.");
    expect(group.tagName).toBe("FIELDSET");
    expect(group).toHaveAttribute("aria-describedby", `${error.id} ${hint.id}`);
  });
});
