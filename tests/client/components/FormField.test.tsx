import { describe, it, expect } from "vitest";
import { act, render, renderHook, screen } from "@testing-library/react";
import { FieldGroup, FormField, useFieldErrors } from "../../../src/client/components/FormField.js";

describe("FormField", () => {
  it("generates deterministic IDs via useId and binds label to control", () => {
    render(<FormField label="Email">{(props) => <input {...props} type="email" />}</FormField>);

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

describe("useFieldErrors", () => {
  it("sets a single field error without clearing unrelated field errors", () => {
    const { result } = renderHook(() => useFieldErrors());

    act(() => {
      result.current.setFieldError("title", "A title is required.");
    });
    expect(result.current.fieldErrors).toEqual({ title: "A title is required." });

    act(() => {
      result.current.setFieldError("photoFile", "Cover photos must be 10 MB or smaller.");
    });
    expect(result.current.fieldErrors).toEqual({
      title: "A title is required.",
      photoFile: "Cover photos must be 10 MB or smaller.",
    });

    // Setting the same error message again keeps the same object reference.
    const stableRef = result.current.fieldErrors;
    act(() => {
      result.current.setFieldError("title", "A title is required.");
    });
    expect(result.current.fieldErrors).toBe(stableRef);
  });

  it("clears an existing field error and bails out with reference stability when key is absent", () => {
    const { result } = renderHook(() => useFieldErrors());

    const initialRef = result.current.fieldErrors;
    act(() => {
      result.current.clearFieldError("missing");
    });
    expect(result.current.fieldErrors).toBe(initialRef);

    act(() => {
      result.current.setFieldError("name", "A card name is required.");
      result.current.setFieldError("balance", "Points balance must be a whole number.");
    });
    const populatedRef = result.current.fieldErrors;

    act(() => {
      result.current.clearFieldError("nonexistent");
    });
    expect(result.current.fieldErrors).toBe(populatedRef);

    act(() => {
      result.current.clearFieldError("name");
    });
    expect(result.current.fieldErrors).toEqual({
      balance: "Points balance must be a whole number.",
    });
  });

  it("resets all field errors and preserves reference when already empty", () => {
    const { result } = renderHook(() => useFieldErrors());

    const emptyRef = result.current.fieldErrors;
    act(() => {
      result.current.resetFieldErrors();
    });
    expect(result.current.fieldErrors).toBe(emptyRef);

    act(() => {
      result.current.setFieldError("name", "A card name is required.");
      result.current.setFieldError("balance", "Points balance must be a whole number.");
    });
    expect(Object.keys(result.current.fieldErrors)).toHaveLength(2);

    act(() => {
      result.current.resetFieldErrors();
    });
    expect(result.current.fieldErrors).toEqual({});
  });

  it("applies field errors, focuses the first invalid control, and returns the first error or null", () => {
    const { container } = render(
      <form>
        <input name="name" />
        <input name="balance" />
      </form>,
    );
    const form = container.querySelector("form");
    const balanceInput = container.querySelector<HTMLInputElement>('input[name="balance"]');
    expect(form).not.toBeNull();
    expect(balanceInput).not.toBeNull();

    const { result } = renderHook(() => useFieldErrors());

    let firstError: string | null = null;
    act(() => {
      firstError = result.current.applyFieldErrors(
        {
          balance: "Points balance must be a whole number.",
          name: "A card name is required.",
        },
        form,
      );
    });

    expect(firstError).toBe("Points balance must be a whole number.");
    expect(result.current.fieldErrors).toEqual({
      balance: "Points balance must be a whole number.",
      name: "A card name is required.",
    });
    expect(document.activeElement).toBe(balanceInput);

    // Passing an empty error map clears errors and returns null.
    act(() => {
      firstError = result.current.applyFieldErrors({}, form);
    });
    expect(firstError).toBeNull();
    expect(result.current.fieldErrors).toEqual({});
  });
});
