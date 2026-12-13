import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChecklistItemRow } from "../../../src/client/components/ChecklistItemRow.js";
import type { ChecklistItem } from "../../../src/client/api/types.js";

function makeItem(overrides: Partial<ChecklistItem> = {}): ChecklistItem {
  return {
    id: "c1",
    tripId: "t1",
    personId: null,
    label: "Pack passports",
    dueOn: null,
    doneAt: null,
    ...overrides,
  };
}

describe("ChecklistItemRow", () => {
  it("exposes aria-pressed on writer toggle buttons for both row and card variants", async () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <ChecklistItemRow
        item={makeItem({ doneAt: null })}
        canWrite
        today="2026-12-09"
        onToggle={onToggle}
        showEveryoneFallback
      />,
    );

    const rowBtn = screen.getByRole("button", { name: /Pack passports/ });
    expect(rowBtn).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(rowBtn);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(
      <ChecklistItemRow
        item={makeItem({ doneAt: "2026-12-09T10:00:00Z" })}
        canWrite
        today="2026-12-09"
        onToggle={onToggle}
        variant="card"
      />,
    );

    const cardBtn = screen.getByRole("button", { name: /Pack passports/ });
    expect(cardBtn).toHaveAttribute("aria-pressed", "true");
  });

  it("exposes visually hidden completion text for read-only viewers", () => {
    const { rerender } = render(
      <ChecklistItemRow
        item={makeItem({ doneAt: null })}
        canWrite={false}
        today="2026-12-09"
        onToggle={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.getByText("Not completed")).toHaveClass("sr-only");

    rerender(
      <ChecklistItemRow
        item={makeItem({ doneAt: "2026-12-09T10:00:00Z" })}
        canWrite={false}
        today="2026-12-09"
        onToggle={vi.fn()}
        variant="card"
      />,
    );

    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.getByText("Completed")).toHaveClass("sr-only");
  });

  it("renders sibling edit and delete buttons for writers without triggering toggle", async () => {
    const onToggle = vi.fn();
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    const item = makeItem();

    const { rerender } = render(
      <ChecklistItemRow
        item={item}
        canWrite
        today="2026-12-09"
        onToggle={onToggle}
        onEdit={onEdit}
        onDelete={onDelete}
        variant="card"
      />,
    );

    const toggleBtn = screen.getByRole("button", { name: /Pack passports/ });
    expect(toggleBtn).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(screen.getByRole("button", { name: "Edit task" }));
    await userEvent.click(screen.getByRole("button", { name: "Delete task" }));
    expect(onEdit).toHaveBeenCalledWith(item);
    expect(onDelete).toHaveBeenCalledWith(item);
    expect(onToggle).not.toHaveBeenCalled();

    // Viewers never see edit or delete buttons even when callbacks are supplied.
    rerender(
      <ChecklistItemRow
        item={item}
        canWrite={false}
        today="2026-12-09"
        onToggle={onToggle}
        onEdit={onEdit}
        onDelete={onDelete}
        variant="card"
      />,
    );
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
