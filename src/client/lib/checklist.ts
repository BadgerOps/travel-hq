import { useState, type Dispatch, type SetStateAction } from "react";
import type { api as defaultApi } from "../api/client.js";
import type { ChecklistItem } from "../api/types.js";

/**
 * Sorts checklist items without mutating the input array: incomplete items
 * first, then completed; within each group, soonest due date first and
 * undated items last.
 */
export function sortChecklistItems(items: readonly ChecklistItem[]): ChecklistItem[] {
  return items.slice().sort((a, b) => {
    const aDone = a.doneAt !== null;
    const bDone = b.doneAt !== null;
    if (aDone !== bDone) return aDone ? 1 : -1;
    if (a.dueOn === null) return b.dueOn === null ? 0 : 1;
    if (b.dueOn === null) return -1;
    return a.dueOn.localeCompare(b.dueOn);
  });
}

/**
 * Shared toggle/remove mutation handlers and write-error state for checklist
 * views. Supports both nullable (`ChecklistItem[] | null`) and non-null
 * (`ChecklistItem[]`) item state and exposes `setWriteError` for callers with
 * additional write flows (such as packing templates).
 */
export function useChecklistMutations<T extends ChecklistItem[] | null>(
  api: typeof defaultApi,
  setItems: Dispatch<SetStateAction<T>>,
) {
  const [writeError, setWriteError] = useState(false);

  async function toggle(item: ChecklistItem) {
    const done = item.doneAt === null;
    setWriteError(false);
    try {
      await api.checklist.setDone(item.id, done);
    } catch {
      // Leave the list exactly as it was -- a transient write failure must
      // not unmount the view or optimistically flip server-rejected state.
      setWriteError(true);
      return;
    }
    setItems(
      (prev) =>
        (prev ?? []).map((i) =>
          i.id === item.id ? { ...i, doneAt: done ? new Date().toISOString() : null } : i,
        ) as T,
    );
  }

  async function remove(item: ChecklistItem) {
    setWriteError(false);
    try {
      await api.checklist.remove(item.id);
    } catch {
      setWriteError(true);
      return;
    }
    setItems((prev) => (prev ?? []).filter((i) => i.id !== item.id) as T);
  }

  return { writeError, setWriteError, toggle, remove };
}
