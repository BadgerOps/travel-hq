import { useEffect, useState } from "react";
import { LockSimple, Plus } from "@phosphor-icons/react";
import type { api as defaultApi } from "../api/client.js";
import type { ChecklistItem, Person } from "../api/types.js";
import { ChecklistItemRow } from "../components/ChecklistItemRow.js";
import { Dialog } from "../components/Dialog.js";
import { useCanWrite } from "../api/identity.js";
import { errorMessage } from "../lib/errors.js";
import { PACKING_TEMPLATES, missingTemplateLabels } from "./packingTemplates.js";

function sortItems(items: ChecklistItem[]): ChecklistItem[] {
  return items.slice().sort((a, b) => {
    const aDone = a.doneAt !== null;
    const bDone = b.doneAt !== null;
    if (aDone !== bDone) return aDone ? 1 : -1;
    if (a.dueOn === null) return b.dueOn === null ? 0 : 1;
    if (b.dueOn === null) return -1;
    return a.dueOn.localeCompare(b.dueOn);
  });
}

export function ChecklistTab({
  tripId,
  people,
  api,
  sharedTrip = false,
  householdName,
}: {
  tripId: string;
  people: Person[];
  api: typeof defaultApi;
  sharedTrip?: boolean;
  householdName?: string;
}) {
  const [items, setItems] = useState<ChecklistItem[]>([]);
  // Distinct from writeError below: a failed *load* means we never have a
  // list to show at all, so the whole tab is replaced. A failed *write*
  // means we already have a list — losing it because one toggle bounced
  // would be strictly worse than leaving the stale-but-correct state on
  // screen.
  const [loadFailed, setLoadFailed] = useState(false);
  const [writeError, setWriteError] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<ChecklistItem | null>(null);
  const [applyingTemplate, setApplyingTemplate] = useState(false);
  const canWrite = useCanWrite();

  useEffect(() => {
    let cancelled = false;
    api.checklist
      .list(tripId)
      .then((all) => {
        if (!cancelled) setItems(all.filter((i) => i.tripId === tripId));
      })
      // Same rule as TripDetail: an unhandled rejection here would leave the
      // tab looking like an empty checklist, which is a lie — "nothing to do"
      // and "we could not find out" must not render identically.
      .catch(() => {
        if (!cancelled) setLoadFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [api, tripId]);

  async function toggle(item: ChecklistItem) {
    const done = item.doneAt === null;
    setWriteError(false);
    try {
      await api.checklist.setDone(item.id, done);
    } catch {
      // The write failed (403 for a viewer whose only path here is a stale
      // client-side check racing a role change, 404 for an item deleted in
      // another tab). Leave the item as it was rather than optimistically
      // showing a state the server rejected — and leave the rest of the list
      // exactly as it was too: a transient write failure must not unmount
      // the tab.
      setWriteError(true);
      return;
    }
    setItems((prev) =>
      prev.map((i) =>
        i.id === item.id ? { ...i, doneAt: done ? new Date().toISOString() : null } : i,
      ),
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
    setItems((prev) => prev.filter((i) => i.id !== item.id));
  }

  async function applyTemplate(templateId: string) {
    const template = PACKING_TEMPLATES.find((t) => t.id === templateId);
    if (!template) return;
    const labels = missingTemplateLabels(template, items);
    if (labels.length === 0) return;

    setWriteError(false);
    setApplyingTemplate(true);
    let failed = false;
    const created: ChecklistItem[] = [];
    try {
      for (const label of labels) {
        try {
          const next = await api.checklist.create({ tripId, label });
          created.push(next);
        } catch {
          failed = true;
          break;
        }
      }
    } finally {
      if (created.length > 0) {
        setItems((prev) => [...prev, ...created]);
      }
      if (failed) {
        setWriteError(true);
      }
      setApplyingTemplate(false);
    }
  }

  const ordered = sortItems(items);
  const doneCount = items.filter((i) => i.doneAt !== null).length;
  // Only feeds formatDateRange's "append the year?" decision, so computing it
  // per render (rather than plumbing a prop like pages/Checklist.tsx does) is
  // fine here.
  const today = new Intl.DateTimeFormat("en-CA").format(new Date());

  if (loadFailed) {
    return (
      <p className="text-muted" role="alert">
        Couldn't load this trip's checklist.
      </p>
    );
  }

  return (
    <section>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          marginBottom: 12,
        }}
      >
        <div>
          {items.length > 0 && (
            <h2 className="card-kicker" style={{ margin: 0 }}>
              {doneCount} of {items.length} done
            </h2>
          )}
          {sharedTrip && (
            <p
              className="text-muted"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                margin: items.length > 0 ? "4px 0 0" : 0,
                fontSize: 12.5,
              }}
            >
              <LockSimple size={13} aria-hidden="true" />
              Private to {householdName ?? "your household"} — other households on this trip can't
              see these items.
            </p>
          )}
        </div>
        {canWrite && (
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <select
              aria-label="Add packing template"
              className="input"
              value=""
              disabled={applyingTemplate}
              style={{ width: "auto", minWidth: 180 }}
              onChange={(e) => {
                const value = e.target.value;
                if (value) void applyTemplate(value);
              }}
            >
              <option value="">
                {applyingTemplate ? "Adding template…" : "Add packing template…"}
              </option>
              {PACKING_TEMPLATES.map((template) => (
                <option key={template.id} value={template.id}>
                  {template.name} ({template.items.length})
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-primary"
              disabled={applyingTemplate}
              onClick={() => setAdding(true)}
            >
              <Plus size={14} aria-hidden="true" /> Add task
            </button>
          </div>
        )}
      </div>

      {writeError && (
        <div className="card-meta warning" role="alert" style={{ marginBottom: 8 }}>
          <span>That change didn't save. Try again.</span>
          <button
            type="button"
            className="btn btn-secondary btn-icon"
            aria-label="dismiss"
            onClick={() => setWriteError(false)}
          >
            ×
          </button>
        </div>
      )}

      {items.length === 0 ? (
        <p className="text-muted">No checklist items for this trip yet.</p>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {ordered.map((item) => {
            const assignee = people.find((p) => p.id === item.personId);
            return (
              <ChecklistItemRow
                key={item.id}
                item={item}
                assignee={assignee}
                canWrite={canWrite}
                today={today}
                onToggle={toggle}
                onEdit={(target) => setEditing(target)}
                onDelete={remove}
                variant="card"
              />
            );
          })}
        </div>
      )}

      {adding && (
        <TripTaskDialog
          tripId={tripId}
          people={people}
          api={api}
          onSaved={(created) => {
            setItems((prev) => [...prev, created]);
            setAdding(false);
          }}
          onClose={() => setAdding(false)}
        />
      )}

      {editing && (
        <TripTaskDialog
          tripId={tripId}
          item={editing}
          people={people}
          api={api}
          onSaved={(updated) => {
            setItems((prev) => prev.map((i) => (i.id === updated.id ? updated : i)));
            setEditing(null);
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  );
}

function TripTaskDialog({
  tripId,
  item,
  people,
  api,
  onSaved,
  onClose,
}: {
  tripId: string;
  item?: ChecklistItem;
  people: Person[];
  api: typeof defaultApi;
  onSaved: (saved: ChecklistItem) => void;
  onClose: () => void;
}) {
  const [label, setLabel] = useState(item?.label ?? "");
  const [personId, setPersonId] = useState(item?.personId ?? "");
  const [dueOn, setDueOn] = useState(item?.dueOn ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = label.trim();
    if (trimmed === "") {
      setError("A label is required.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const saved = item
        ? await api.checklist.update(item.id, {
            label: trimmed,
            personId: personId === "" ? null : personId,
            dueOn: dueOn === "" ? null : dueOn,
          })
        : await api.checklist.create({
            tripId,
            label: trimmed,
            ...(personId === "" ? {} : { personId }),
            ...(dueOn === "" ? {} : { dueOn }),
          });
      onSaved(saved);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Dialog title={item ? "Edit task" : "Add task"} onClose={onClose}>
      <form onSubmit={submit} style={{ display: "grid", gap: 14 }}>
        {error && (
          <p className="warning" role="alert" style={{ margin: 0 }}>
            {error}
          </p>
        )}

        <div className="field">
          <label htmlFor="trip-ct-label">Label</label>
          <input
            id="trip-ct-label"
            className="input"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div className="field">
            <label htmlFor="trip-ct-person">Assignee</label>
            <select
              id="trip-ct-person"
              className="input"
              value={personId}
              onChange={(e) => setPersonId(e.target.value)}
            >
              <option value="">Everyone</option>
              {people.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.displayName}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="trip-ct-due">Due on</label>
            <input
              id="trip-ct-due"
              className="input"
              type="date"
              value={dueOn}
              onChange={(e) => setDueOn(e.target.value)}
            />
          </div>
        </div>

        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            Save task
          </button>
        </div>
      </form>
    </Dialog>
  );
}
