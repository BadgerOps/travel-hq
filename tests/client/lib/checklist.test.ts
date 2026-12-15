import { describe, it, expect } from "vitest";
import { sortChecklistItems } from "../../../src/client/lib/checklist.js";
import type { ChecklistItem } from "../../../src/client/api/types.js";

function item(over: Partial<ChecklistItem>): ChecklistItem {
  return {
    id: "c1",
    tripId: "t1",
    personId: null,
    label: "Task",
    dueOn: null,
    doneAt: null,
    ...over,
  };
}

describe("sortChecklistItems", () => {
  it("orders incomplete items before completed items, soonest due date first, and undated last", () => {
    const input: ChecklistItem[] = [
      item({ id: "done-undated", doneAt: "2026-10-01T00:00:00Z", dueOn: null }),
      item({ id: "done-late", doneAt: "2026-10-01T00:00:00Z", dueOn: "2026-10-10" }),
      item({ id: "open-undated", doneAt: null, dueOn: null }),
      item({ id: "open-late", doneAt: null, dueOn: "2026-10-09" }),
      item({ id: "done-early", doneAt: "2026-10-01T00:00:00Z", dueOn: "2026-10-02" }),
      item({ id: "open-early", doneAt: null, dueOn: "2026-10-03" }),
    ];

    const sorted = sortChecklistItems(input);

    expect(sorted.map((i) => i.id)).toEqual([
      "open-early",
      "open-late",
      "open-undated",
      "done-early",
      "done-late",
      "done-undated",
    ]);
  });

  it("does not mutate the input array", () => {
    const input: ChecklistItem[] = [
      item({ id: "done", doneAt: "2026-10-01T00:00:00Z", dueOn: "2026-10-01" }),
      item({ id: "open", doneAt: null, dueOn: "2026-10-05" }),
    ];
    const snapshot = input.map((i) => i.id);

    const sorted = sortChecklistItems(input);

    expect(sorted).not.toBe(input);
    expect(input.map((i) => i.id)).toEqual(snapshot);
  });
});
