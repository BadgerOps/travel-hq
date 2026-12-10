import { CheckSquare, Square } from "@phosphor-icons/react";
import type { ChecklistItem, Person } from "../api/types.js";
import { formatDateRange } from "../lib/dates.js";
import { PersonChip } from "./PersonChip.js";

/**
 * Accessible checklist item row shared by pages/Checklist.tsx and
 * trip/ChecklistTab.tsx.
 *
 * Writers get a real `<button type="button">` with `aria-pressed={done}` so
 * screen readers announce completion state before and after activation.
 * Read-only viewers get a non-interactive container with visually hidden text
 * ("Completed" / "Not completed") so completion is never conveyed only by
 * strikethrough or opacity.
 */
export function ChecklistItemRow({
  item,
  assignee,
  canWrite,
  today,
  onToggle,
  variant = "row",
  showEveryoneFallback = false,
}: {
  item: ChecklistItem;
  assignee?: Person;
  canWrite: boolean;
  today: string;
  onToggle: (item: ChecklistItem) => void;
  variant?: "row" | "card";
  showEveryoneFallback?: boolean;
}) {
  const done = item.doneAt !== null;
  const overdue = !done && item.dueOn !== null && item.dueOn < today;
  const icon = done ? (
    <CheckSquare size={17} weight="fill" color="var(--color-accent-600)" aria-hidden="true" />
  ) : (
    <Square size={17} color="var(--color-neutral-500)" aria-hidden="true" />
  );

  if (variant === "card") {
    const content = (
      <>
        {icon}
        <span style={{ fontSize: 13 }}>{item.label}</span>
        {!canWrite && (
          <span className="sr-only">{done ? "Completed" : "Not completed"}</span>
        )}
        {item.dueOn && (
          <span className={overdue ? "card-meta warning" : "card-meta"}>
            due {formatDateRange(item.dueOn, null, today)}
          </span>
        )}
        <span style={{ marginLeft: "auto" }}>
          {assignee ? (
            <PersonChip person={assignee} />
          ) : showEveryoneFallback ? (
            <span className="card-meta">Everyone</span>
          ) : null}
        </span>
      </>
    );

    const style = {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 10,
      textAlign: "left" as const,
      opacity: done ? 0.45 : 1,
      textDecoration: done ? "line-through" : "none",
    };

    if (!canWrite) {
      return (
        <div className="card" style={style}>
          {content}
        </div>
      );
    }

    return (
      <button
        type="button"
        aria-pressed={done}
        onClick={() => onToggle(item)}
        className="card"
        style={{ ...style, cursor: "pointer" }}
      >
        {content}
      </button>
    );
  }

  const rowClass = done ? "checklist-row is-done" : "checklist-row";
  const content = (
    <>
      {icon}
      <span
        className="row-label"
        style={done ? { textDecoration: "line-through" } : undefined}
      >
        {item.label}
      </span>
      {!canWrite && (
        <span className="sr-only">{done ? "Completed" : "Not completed"}</span>
      )}
      <span className="row-side">
        {item.dueOn && (
          <span className={overdue ? "row-due warning" : "row-due"}>
            due {formatDateRange(item.dueOn, null, today)}
          </span>
        )}
        {assignee ? (
          <PersonChip person={assignee} />
        ) : showEveryoneFallback ? (
          <span className="card-meta">Everyone</span>
        ) : null}
      </span>
    </>
  );

  if (!canWrite) {
    return <div className={rowClass}>{content}</div>;
  }

  return (
    <button
      type="button"
      aria-pressed={done}
      onClick={() => onToggle(item)}
      className={rowClass}
    >
      {content}
    </button>
  );
}
