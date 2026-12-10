import { useId, useRef, useState } from "react";
import { api as defaultApi } from "../api/client.js";
import type { Person, Trip, TripStatus, UpdateTripInput } from "../api/types.js";
import { errorMessage, isUpgradeRequiredError } from "../lib/errors.js";
import { useOpenUpgradeModal } from "../api/billing.js";
import { PRO_FEATURES, type ProFeature } from "../../shared/billing.js";
import { Dialog } from "./Dialog.js";
import { FieldGroup, focusFirstInvalid, FormField } from "./FormField.js";
import { TravelerToggles } from "./TravelerToggles.js";

function toProFeature(value: string | undefined, fallback: ProFeature): ProFeature {
  return value && (PRO_FEATURES as readonly string[]).includes(value)
    ? (value as ProFeature)
    : fallback;
}

/**
 * The status choices the form offers. `cancelled` is deliberately absent:
 * cancelling is an explicit action with its own confirm (the trip-detail
 * footer), not a value to stumble into while editing a title. "Auto" is the
 * stored `planning` default — the state derives from the dates until someone
 * forces it (see resolveTripState in lib/dates.ts).
 */
const STATUS_OPTIONS = [
  { value: "planning", label: "Auto (planning)" },
  { value: "active", label: "Active" },
  { value: "complete", label: "Complete" },
] as const satisfies readonly { value: TripStatus; label: string }[];

/**
 * Create when `trip` is absent, edit when present — the PersonForm
 * convention, including remount-per-trip via `key` at the call site.
 *
 * Creating a trip is two API calls: POST /api/trips, then one
 * PUT /api/trips/:tripId/people/:personId per selected traveller. There is no
 * bulk-roster endpoint and this plan does not add one — four PUTs for a
 * family of four is not worth an endpoint.
 *
 * `onSaved` is called with the created trip even if the roster calls fail,
 * and `onRosterError` reports the failure separately: the trip genuinely
 * exists once the POST returns, and hiding it would invite the operator to
 * create it a second time.
 *
 * Edit mode sends a partial PUT: emptied nullable fields go as explicit
 * `null` (clear), and `status` is included ONLY when the operator changed
 * the control — a cancelled trip's control seeds to Auto, and silently
 * sending `planning` with an unrelated title edit would un-cancel it.
 * The traveller toggles are create-only; the roster is managed from the
 * trip's Travelers tab.
 */
export function TripForm({
  people,
  trip,
  api = defaultApi,
  onSaved,
  onRosterError,
  onClose,
}: {
  people: Person[];
  trip?: Trip;
  api?: typeof defaultApi;
  onSaved: (trip: Trip) => void;
  onRosterError?: (message: string) => void;
  onClose: () => void;
}) {
  const editing = trip !== undefined;
  const openUpgradeModal = useOpenUpgradeModal();

  const [title, setTitle] = useState(trip?.title ?? "");
  const [destination, setDestination] = useState(trip?.destination ?? "");
  const [startsOn, setStartsOn] = useState(trip?.startsOn ?? "");
  const [endsOn, setEndsOn] = useState(trip?.endsOn ?? "");
  const [notes, setNotes] = useState(trip?.notes ?? "");
  const [photoUrl, setPhotoUrl] = useState(trip?.photoUrl ?? "");
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  // A cancelled trip seeds to Auto: the control cannot express `cancelled`.
  // `status` is sent only when the operator moved the control off its SEED —
  // comparing against the stored value instead would read a cancelled trip's
  // Auto seed as a change and un-cancel it on an unrelated title edit.
  const initialStatus: TripStatus =
    trip === undefined || trip.status === "cancelled" ? "planning" : trip.status;
  const [status, setStatus] = useState<TripStatus>(initialStatus);
  const formRef = useRef<HTMLFormElement>(null);
  const statusLabelId = useId();
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  function clearFieldError(field: string) {
    setFieldErrors((prev) => {
      if (!(field in prev)) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }

  function toggle(personId: string) {
    setSelected((prev) =>
      prev.includes(personId) ? prev.filter((id) => id !== personId) : [...prev, personId],
    );
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const nextErrors: Record<string, string> = {};
    if (title.trim() === "") {
      nextErrors.title = "A title is required.";
    }
    if (startsOn !== "" && endsOn !== "" && endsOn < startsOn) {
      nextErrors.endsOn = "The end date cannot be before the start date.";
    }
    const invalidFields = Object.keys(nextErrors);
    if (invalidFields.length > 0) {
      setFieldErrors(nextErrors);
      setError(nextErrors[invalidFields[0]!]!);
      focusFirstInvalid(formRef.current, invalidFields);
      return;
    }
    setBusy(true);
    setError(null);
    setFieldErrors({});

    if (editing) {
      try {
        if (photoFile) await api.trips.uploadPhoto(trip.id, photoFile);
        const updated = await api.trips.update(trip.id, {
          title: title.trim(),
          destination: destination === "" ? null : destination,
          startsOn: startsOn === "" ? null : startsOn,
          endsOn: endsOn === "" ? null : endsOn,
          notes: notes === "" ? null : notes,
          ...(!photoFile ? { photoUrl: photoUrl === "" ? null : photoUrl } : {}),
          ...(status !== initialStatus ? { status } : {}),
        } satisfies UpdateTripInput);
        onSaved(updated);
      } catch (err) {
        if (isUpgradeRequiredError(err)) {
          openUpgradeModal(toProFeature(err.feature, "unlimited_trips"));
          onClose();
          return;
        }
        // Never close on failure: a 403 (viewer racing a role change) or a
        // 400 must leave the typed values on screen, not discard them behind
        // a dialog that vanished as if it had worked.
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
      return;
    }

    let created: Trip;
    try {
      created = await api.trips.create({
        title: title.trim(),
        ...(destination === "" ? {} : { destination }),
        ...(startsOn === "" ? {} : { startsOn }),
        ...(endsOn === "" ? {} : { endsOn }),
        ...(notes === "" ? {} : { notes }),
        ...(!photoFile && photoUrl !== "" ? { photoUrl } : {}),
      });
    } catch (err) {
      if (isUpgradeRequiredError(err)) {
        setBusy(false);
        openUpgradeModal(toProFeature(err.feature, "unlimited_trips"));
        onClose();
        return;
      }
      setError(errorMessage(err));
      setBusy(false);
      return;
    }

    // The trip now exists. Photo/roster failures are reported but never undo it.
    if (photoFile) {
      try {
        created = await api.trips.uploadPhoto(created.id, photoFile);
      } catch (err) {
        onRosterError?.(
          `${created.title} was created, but its cover photo could not be uploaded. ${errorMessage(err)}`,
        );
      }
    }
    try {
      for (const personId of selected) {
        await api.trips.addTraveler(created.id, personId);
      }
    } catch (err) {
      onRosterError?.(
        `${created.title} was created, but its travellers could not be attached. ${errorMessage(err)}`,
      );
    }

    setBusy(false);
    onSaved(created);
  }

  return (
    <Dialog title={editing ? `Edit ${trip.title}` : "New trip"} onClose={onClose}>
      <form ref={formRef} noValidate onSubmit={submit} style={{ display: "grid", gap: 14 }}>
        {error && (
          <p className="warning" role="alert" style={{ margin: 0 }}>
            {error}
          </p>
        )}

        <FormField id="tf-title" label="Title" required error={fieldErrors.title}>
          {(props) => (
            <input
              {...props}
              name="title"
              className="input"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                clearFieldError("title");
              }}
            />
          )}
        </FormField>

        <FormField id="tf-destination" label="Destination">
          {(props) => (
            <input
              {...props}
              name="destination"
              className="input"
              value={destination}
              onChange={(e) => setDestination(e.target.value)}
            />
          )}
        </FormField>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <FormField id="tf-starts" label="Starts on">
            {(props) => (
              <input
                {...props}
                name="startsOn"
                className="input"
                type="date"
                value={startsOn}
                onChange={(e) => {
                  setStartsOn(e.target.value);
                  clearFieldError("endsOn");
                }}
              />
            )}
          </FormField>
          <FormField id="tf-ends" label="Ends on" error={fieldErrors.endsOn}>
            {(props) => (
              <input
                {...props}
                name="endsOn"
                className="input"
                type="date"
                value={endsOn}
                onChange={(e) => {
                  setEndsOn(e.target.value);
                  clearFieldError("endsOn");
                }}
              />
            )}
          </FormField>
        </div>

        <FormField id="tf-notes" label="Notes">
          {(props) => (
            <textarea
              {...props}
              name="notes"
              className="input"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          )}
        </FormField>

        <FormField
          id="tf-photo-file"
          label="Upload cover photo"
          error={fieldErrors.photoFile}
          hint="JPEG, PNG, WebP, GIF, or AVIF · up to 10 MB"
        >
          {(props) => (
            <input
              {...props}
              name="photoFile"
              className="input"
              type="file"
              accept="image/jpeg,image/png,image/webp,image/gif,image/avif"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0] ?? null;
                if (file && file.size > 10 * 1024 * 1024) {
                  const message = "Cover photos must be 10 MB or smaller.";
                  setPhotoFile(null);
                  setError(message);
                  setFieldErrors((prev) => ({ ...prev, photoFile: message }));
                  event.currentTarget.value = "";
                  return;
                }
                setPhotoFile(file);
                setError(null);
                clearFieldError("photoFile");
              }}
            />
          )}
        </FormField>

        <FormField id="tf-photo" label="Or use an image URL">
          {(props) => (
            <input
              {...props}
              name="photoUrl"
              className="input"
              value={photoUrl}
              disabled={photoFile !== null}
              onChange={(e) => setPhotoUrl(e.target.value)}
            />
          )}
        </FormField>

        {editing && (
          <div className="field">
            <span id={statusLabelId} className="field-label">
              Status
            </span>
            {/* The same native-radio segmented control the trip tabs use:
                arrow-key navigation and group semantics for free. */}
            <div className="seg" role="radiogroup" aria-labelledby={statusLabelId}>
              {STATUS_OPTIONS.map(({ value, label }) => (
                <label key={value} className="seg-opt">
                  <input
                    type="radio"
                    name="tf-status"
                    value={value}
                    checked={status === value}
                    onChange={() => setStatus(value)}
                  />
                  {label}
                </label>
              ))}
            </div>
          </div>
        )}

        {!editing && (
          <FieldGroup legend="Who's coming">
            <TravelerToggles people={people} selected={selected} onToggle={toggle} />
          </FieldGroup>
        )}

        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {editing ? "Save changes" : "Save trip"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
