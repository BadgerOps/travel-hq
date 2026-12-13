import { CheckSquare, PencilSimple, Square, Trash } from "@phosphor-icons/react";
import type { ChecklistItem, Person } from "../api/types.js";
import { formatDateRange } from "../lib/dates.js";
import { PersonChip } from "./PersonChip.js";

/**
 * Accessible checklist item row shared by pages/Checklist.tsx and
 * trip/ChecklistTab.tsx.
 *
 * Writers get a real `<button type="button">` with `aria-pressed={done}` so
 * screen readers announce completion state before and after activation, plus
 * optional sibling edit and delete icon buttons.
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
  onEdit,
  onDelete,
  variant = "row",
  showEveryoneFallback = false,
}: {
  item: ChecklistItem;
  assignee?: Person;
  canWrite: boolean;
  today: string;
  onToggle: (item: ChecklistItem) => void;
  onEdit?: (item: ChecklistItem) => void;
  onDelete?: (item: ChecklistItem) => void;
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

  const actions =
    canWrite && (onEdit || onDelete) ? (
      <span
        className="checklist-row-actions"
        style={{ display: "inline-flex", alignItems: "center", gap: 4, flex: "none" }}
      >
        {onEdit && (
          <button
            type="button"
            className="btn btn-secondary btn-icon"
            aria-label="Edit task"
            title="Edit task"
            onClick={() => onEdit(item)}
          >
            <PencilSimple size={14} aria-hidden="true" />
          </button>
        )}
        {onDelete && (
          <button
            type="button"
            className="btn btn-secondary btn-icon"
            aria-label="Delete task"
            title="Delete task"
            onClick={() => onDelete(item)}
          >
            <Trash size={14} aria-hidden="true" />
          </button>
        )}
      </span>
    ) : null;

  if (variant === "card") {
    const content = (
      <>
        {icon}
        <span style={{ fontSize: 13 }}>{item.label}</span>
        {!canWrite && <span className="sr-only">{done ? "Completed" : "Not completed"}</span>}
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
      color: done ? "var(--color-text-muted)" : undefined,
      textDecoration: done ? "line-through" : "none",
    };

    if (!canWrite) {
      return (
        <div className="card" style={style}>
          {content}
        </div>
      );
    }

    if (actions) {
      return (
        <div
          className="card"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
          }}
        >
          <button
            type="button"
            aria-pressed={done}
            onClick={() => onToggle(item)}
            style={{
              display: "flex",
              flex: 1,
              minWidth: 0,
              flexDirection: "row",
              alignItems: "center",
              gap: 10,
              textAlign: "left",
              background: "none",
              border: 0,
              padding: 0,
              font: "inherit",
              color: done ? "var(--color-text-muted)" : "inherit",
              textDecoration: done ? "line-through" : "none",
              cursor: "pointer",
            }}
          >
            {content}
          </button>
          {actions}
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
      <span className="row-label" style={done ? { textDecoration: "line-through" } : undefined}>
        {item.label}
      </span>
      {!canWrite && <span className="sr-only">{done ? "Completed" : "Not completed"}</span>}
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

  if (actions) {
    return (
      <div className="checklist-row-wrap">
        <button
          type="button"
          aria-pressed={done}
          onClick={() => onToggle(item)}
          className={rowClass}
        >
          {content}
        </button>
        {actions}
      </div>
    );
  }

  return (
    <button type="button" aria-pressed={done} onClick={() => onToggle(item)} className={rowClass}>
      {content}
    </button>
  );
}
