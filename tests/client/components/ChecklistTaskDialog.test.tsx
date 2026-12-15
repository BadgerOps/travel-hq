import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChecklistTaskDialog } from "../../../src/client/components/ChecklistTaskDialog.js";
import type { ChecklistItem, Person, Trip } from "../../../src/client/api/types.js";

const TRIPS: Trip[] = [
  {
    id: "t1",
    title: "Mary & Winter Wedding",
    destination: "Guerneville, CA",
    startsOn: "2026-10-09",
    endsOn: "2026-10-11",
    status: "planning",
    notes: null,
    photoUrl: null,
  },
  {
    id: "t2",
    title: "Kauai",
    destination: "Kauai, HI",
    startsOn: "2026-12-01",
    endsOn: "2026-12-08",
    status: "planning",
    notes: null,
    photoUrl: null,
  },
];

const PEOPLE: Person[] = [
  { id: "p1", displayName: "Badger" } as Person,
  { id: "p2", displayName: "Ava" } as Person,
];

function makeItem(over: Partial<ChecklistItem> = {}): ChecklistItem {
  return {
    id: "c1",
    tripId: "t1",
    personId: "p1",
    label: "Pack passports",
    dueOn: "2026-10-08",
    doneAt: null,
    ...over,
  };
}

describe("ChecklistTaskDialog", () => {
  it("renders a trip selector when given trips, validates missing trip/label, and omits empty optional fields on create", async () => {
    const create = vi.fn(async (input: Record<string, unknown>) =>
      makeItem({
        id: "c-new",
        tripId: String(input.tripId),
        label: String(input.label),
        personId: (input.personId as string | undefined) ?? null,
        dueOn: (input.dueOn as string | undefined) ?? null,
      }),
    );
    const onSaved = vi.fn();

    const { rerender } = render(
      <ChecklistTaskDialog
        trips={[]}
        people={PEOPLE}
        api={{ checklist: { create } } as never}
        onSaved={onSaved}
        onClose={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Save task" }));
    expect(screen.getByRole("alert")).toHaveTextContent("A trip is required.");
    expect(create).not.toHaveBeenCalled();

    rerender(
      <ChecklistTaskDialog
        key="with-trips"
        trips={TRIPS}
        people={PEOPLE}
        api={{ checklist: { create } } as never}
        onSaved={onSaved}
        onClose={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Save task" }));
    expect(screen.getByRole("alert")).toHaveTextContent("A label is required.");
    expect(create).not.toHaveBeenCalled();

    await userEvent.selectOptions(screen.getByLabelText("Trip"), "t2");
    await userEvent.type(screen.getByLabelText("Label"), "  Book snorkel gear  ");
    await userEvent.click(screen.getByRole("button", { name: "Save task" }));

    expect(create).toHaveBeenCalledWith({
      tripId: "t2",
      label: "Book snorkel gear",
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("omits the trip selector when bound to a fixed tripId and includes optional fields when filled", async () => {
    const create = vi.fn(async (input: Record<string, unknown>) =>
      makeItem({
        id: "c-new",
        tripId: String(input.tripId),
        label: String(input.label),
        personId: (input.personId as string | undefined) ?? null,
        dueOn: (input.dueOn as string | undefined) ?? null,
      }),
    );
    const onSaved = vi.fn();

    render(
      <ChecklistTaskDialog
        tripId="t1"
        people={PEOPLE}
        api={{ checklist: { create } } as never}
        onSaved={onSaved}
        onClose={vi.fn()}
      />,
    );

    expect(screen.queryByLabelText("Trip")).not.toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Label"), "Buy train tickets");
    await userEvent.selectOptions(screen.getByLabelText("Assignee"), "p2");
    await userEvent.type(screen.getByLabelText("Due on"), "2026-10-05");
    await userEvent.click(screen.getByRole("button", { name: "Save task" }));

    expect(create).toHaveBeenCalledWith({
      tripId: "t1",
      label: "Buy train tickets",
      personId: "p2",
      dueOn: "2026-10-05",
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("edits an existing item without a trip selector and sends null for cleared optional fields", async () => {
    const update = vi.fn(async (id: string, input: Record<string, unknown>) =>
      makeItem({ id, ...input }),
    );
    const onSaved = vi.fn();

    render(
      <ChecklistTaskDialog
        item={makeItem()}
        people={PEOPLE}
        api={{ checklist: { update } } as never}
        onSaved={onSaved}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole("heading", { name: "Edit task" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Trip")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Label")).toHaveValue("Pack passports");

    await userEvent.clear(screen.getByLabelText("Label"));
    await userEvent.type(screen.getByLabelText("Label"), "Renew passports");
    await userEvent.selectOptions(screen.getByLabelText("Assignee"), "");
    await userEvent.clear(screen.getByLabelText("Due on"));
    await userEvent.click(screen.getByRole("button", { name: "Save task" }));

    expect(update).toHaveBeenCalledWith("c1", {
      label: "Renew passports",
      personId: null,
      dueOn: null,
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("preserves typed values and shows an alert when save fails", async () => {
    const update = vi.fn(async () => {
      throw new Error("Save failed");
    });

    render(
      <ChecklistTaskDialog
        item={makeItem()}
        people={PEOPLE}
        api={{ checklist: { update } } as never}
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const labelInput = screen.getByLabelText("Label");
    await userEvent.clear(labelInput);
    await userEvent.type(labelInput, "Updated label");
    await userEvent.click(screen.getByRole("button", { name: "Save task" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Something went wrong reaching Travel HQ. Try again in a moment.",
    );
    expect(labelInput).toHaveValue("Updated label");
    expect(screen.getByRole("button", { name: "Save task" })).not.toBeDisabled();
  });
});
