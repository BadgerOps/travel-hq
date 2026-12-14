import { useEffect, useState } from "react";
import { LockSimple, Plus } from "@phosphor-icons/react";
import type { api as defaultApi } from "../api/client.js";
import type { ChecklistItem, Person } from "../api/types.js";
import { ChecklistItemRow } from "../components/ChecklistItemRow.js";
import { ChecklistTaskDialog } from "../components/ChecklistTaskDialog.js";
import { ChecklistWriteErrorBanner } from "../components/ChecklistWriteErrorBanner.js";
import { useCanWrite } from "../api/identity.js";
import { sortChecklistItems, useChecklistMutations } from "../lib/checklist.js";
import { PACKING_TEMPLATES, missingTemplateLabels } from "./packingTemplates.js";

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
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<ChecklistItem | null>(null);
  const [applyingTemplate, setApplyingTemplate] = useState(false);
  const canWrite = useCanWrite();
  const { writeError, setWriteError, toggle, remove } = useChecklistMutations(api, setItems);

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

  const ordered = sortChecklistItems(items);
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
        <ChecklistWriteErrorBanner marginBottom={8} onDismiss={() => setWriteError(false)} />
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
        <ChecklistTaskDialog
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
        <ChecklistTaskDialog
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
