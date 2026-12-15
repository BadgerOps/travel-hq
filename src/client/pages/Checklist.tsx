import { Fragment, useEffect, useState } from "react";
import { Plus } from "@phosphor-icons/react";
import { Link } from "wouter";
import { api as defaultApi } from "../api/client.js";
import type { ChecklistItem, Person, Trip } from "../api/types.js";
import { errorMessage } from "../lib/errors.js";
import { useCanWrite } from "../api/identity.js";
import { ChecklistItemRow } from "../components/ChecklistItemRow.js";
import { ChecklistTaskDialog } from "../components/ChecklistTaskDialog.js";
import { ChecklistWriteErrorBanner } from "../components/ChecklistWriteErrorBanner.js";
import { LoadingState } from "../components/StatusMessage.js";
import { sortChecklistItems, useChecklistMutations } from "../lib/checklist.js";
import "./checklist.css";

/**
 * Cross-trip checklist: every family task, across every trip, grouped by
 * trip so a family can see what's left on each one at a glance. Each trip
 * is a card in the 1b right-rail checklist idiom: title + "n of m done"
 * kicker, rows split by fading rules, check squares, right-aligned due
 * dates (warning amber once overdue) and assignee chips.
 *
 * Load vs. write failure are kept distinct on purpose — see ChecklistTab,
 * which is the pattern this page copies. A rejected setDone must not
 * unmount the whole page just because one toggle bounced.
 */
export function Checklist({
  api = defaultApi,
  today = new Intl.DateTimeFormat("en-CA").format(new Date()),
}: {
  api?: typeof defaultApi;
  /** YYYY-MM-DD; injectable so "overdue" is deterministic under test. */
  today?: string;
}) {
  const [trips, setTrips] = useState<Trip[] | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const [items, setItems] = useState<ChecklistItem[] | null>(null);
  const [loadFailed, setLoadFailed] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<ChecklistItem | null>(null);
  const canWrite = useCanWrite();
  const { writeError, setWriteError, toggle, remove } = useChecklistMutations(api, setItems);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [t, p, c] = await Promise.all([
          api.trips.list(),
          api.people.list(),
          api.checklist.list(),
        ]);
        if (cancelled) return;
        setTrips(t);
        setPeople(p);
        setItems(c);
      } catch (err) {
        // Same rule as every other fetching page in this app: no silent
        // "Loading…" forever, and no unhandled rejection. A failed load
        // replaces the view; it must never look like "nothing to do".
        if (!cancelled) setLoadFailed(errorMessage(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api]);

  function onCreated(created: ChecklistItem) {
    setItems((prev) => [...(prev ?? []), created]);
    setAdding(false);
  }

  function onUpdated(updated: ChecklistItem) {
    setItems((prev) => (prev ?? []).map((i) => (i.id === updated.id ? updated : i)));
    setEditing(null);
  }

  if (loadFailed) {
    return (
      <p className="warning" role="alert">
        {loadFailed}
      </p>
    );
  }

  const loading = trips === null || items === null;

  return (
    <>
      <header className="page-header">
        <div className="page-title-group">
          <h1 className="heading-page">Checklist</h1>
          <p className="page-subline">Everything left to do, across every trip.</p>
        </div>
        {canWrite && trips !== null && trips.length > 0 && (
          <div className="page-actions">
            <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
              <Plus size={14} /> Add task
            </button>
          </div>
        )}
      </header>

      {writeError && (
        <ChecklistWriteErrorBanner marginBottom={12} onDismiss={() => setWriteError(false)} />
      )}

      {loading && <LoadingState />}

      {!loading && trips!.length === 0 && (
        <div className="card" style={{ alignItems: "flex-start", gap: 10 }}>
          <span className="card-title">No trips yet</span>
          <p className="card-body" style={{ margin: 0 }}>
            {canWrite
              ? "A checklist item has to belong to a trip. Create a trip first, then come back here to add tasks to it."
              : "No trips have been shared with you yet. Checklist items appear here once you have a trip."}
          </p>
          {canWrite && (
            <Link href="/trips" className="btn btn-primary">
              Go to Trips
            </Link>
          )}
        </div>
      )}

      {!loading && trips!.length > 0 && (
        <ChecklistGroups
          trips={trips!}
          items={items!}
          people={people}
          canWrite={canWrite}
          today={today}
          onToggle={toggle}
          onEdit={(item) => setEditing(item)}
          onDelete={remove}
          onAdd={() => setAdding(true)}
        />
      )}

      {adding && (
        <ChecklistTaskDialog
          trips={trips ?? []}
          people={people}
          api={api}
          onSaved={onCreated}
          onClose={() => setAdding(false)}
        />
      )}

      {editing && (
        <ChecklistTaskDialog
          item={editing}
          people={people}
          api={api}
          onSaved={onUpdated}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

function ChecklistGroups({
  trips,
  items,
  people,
  canWrite,
  today,
  onToggle,
  onEdit,
  onDelete,
  onAdd,
}: {
  trips: Trip[];
  items: ChecklistItem[];
  people: Person[];
  canWrite: boolean;
  today: string;
  onToggle: (item: ChecklistItem) => void;
  onEdit: (item: ChecklistItem) => void;
  onDelete: (item: ChecklistItem) => void;
  onAdd: () => void;
}) {
  if (items.length === 0) {
    return (
      <div className="card" style={{ alignItems: "flex-start", gap: 10 }}>
        <span className="card-title">Nothing on the list yet</span>
        <p className="card-body" style={{ margin: 0 }}>
          Add a task to any trip to start tracking what's left to do.
        </p>
        {canWrite && (
          <button type="button" className="btn btn-primary" onClick={onAdd}>
            <Plus size={14} /> Add the first task
          </button>
        )}
      </div>
    );
  }

  // Soonest-scheduled trip first, matching Trips.tsx's own ordering; only
  // trips with at least one item get a section.
  const orderedTrips = trips
    .slice()
    .sort((a, b) => {
      if (a.startsOn === null) return b.startsOn === null ? 0 : 1;
      if (b.startsOn === null) return -1;
      return a.startsOn.localeCompare(b.startsOn);
    })
    .filter((t) => items.some((i) => i.tripId === t.id));

  return (
    <div className="grid-cards">
      {orderedTrips.map((trip) => (
        <TripGroup
          key={trip.id}
          trip={trip}
          items={items.filter((i) => i.tripId === trip.id)}
          people={people}
          canWrite={canWrite}
          today={today}
          onToggle={onToggle}
          onEdit={onEdit}
          onDelete={onDelete}
        />
      ))}
    </div>
  );
}

function TripGroup({
  trip,
  items,
  people,
  canWrite,
  today,
  onToggle,
  onEdit,
  onDelete,
}: {
  trip: Trip;
  items: ChecklistItem[];
  people: Person[];
  canWrite: boolean;
  today: string;
  onToggle: (item: ChecklistItem) => void;
  onEdit: (item: ChecklistItem) => void;
  onDelete: (item: ChecklistItem) => void;
}) {
  const ordered = sortChecklistItems(items);
  const doneCount = items.filter((i) => i.doneAt !== null).length;

  return (
    <section className="card">
      <h2 className="card-title" style={{ margin: 0 }}>
        {trip.title}
      </h2>
      <h3 className="card-kicker" style={{ margin: 0 }}>
        {doneCount} of {items.length} done
      </h3>
      <div className="checklist-rows">
        {ordered.map((item, index) => {
          const assignee = people.find((p) => p.id === item.personId);
          // The fading rule sits between rows, never after the last one.
          const rule = index > 0 && <hr className="hr" style={{ margin: 0 }} />;

          return (
            <Fragment key={item.id}>
              {rule}
              <ChecklistItemRow
                item={item}
                assignee={assignee}
                canWrite={canWrite}
                today={today}
                onToggle={onToggle}
                onEdit={onEdit}
                onDelete={onDelete}
                showEveryoneFallback
              />
            </Fragment>
          );
        })}
      </div>
    </section>
  );
}
