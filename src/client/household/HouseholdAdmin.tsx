import { useEffect, useId, useState } from "react";
import { FloppyDisk, Trash } from "@phosphor-icons/react";
import { api as defaultApi } from "../api/client.js";
import { errorMessage } from "../lib/errors.js";

/**
 * Owner-only household administration (#92): rename, and delete. Rendered
 * only for owners -- the server refuses everyone else regardless.
 *
 * Delete asks for the household's name to be typed back. It is irreversible
 * (the household's data key goes with it, so even backups become unreadable),
 * and an owner of two households must not delete the wrong one because the
 * switcher was on the other.
 */
export function HouseholdAdmin({
  api = defaultApi,
  onDeleted = () => window.location.assign("/"),
}: {
  api?: Pick<typeof defaultApi, "household">;
  onDeleted?: () => void;
}) {
  const [current, setCurrent] = useState<{ id: string; name: string } | null>(null);
  const [name, setName] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.household.current().then(
      (h) => {
        if (cancelled) return;
        setCurrent(h);
        setName(h.name);
      },
      (err) => {
        if (!cancelled) setError(errorMessage(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api]);

  async function rename() {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const next = await api.household.rename(name.trim());
      setCurrent(next);
      setName(next.name);
      setSaved(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await api.household.remove(confirm);
      onDeleted();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const deleteHintId = useId();

  return (
    <section className="card settings-form" aria-label="Household">
      <h2 className="heading-section" style={{ margin: 0 }}>
        Household
      </h2>
      {error && (
        <p className="warning" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      )}
      {saved && (
        <p className="text-muted" role="status" style={{ margin: 0 }}>
          Household renamed.
        </p>
      )}
      <div className="field">
        <label htmlFor="hh-name">Household name</label>
        <input
          id="hh-name"
          className="input"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      <div>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy || current === null || name.trim() === "" || name.trim() === current.name}
          onClick={() => void rename()}
        >
          <FloppyDisk size={14} /> Rename
        </button>
      </div>

      <hr className="hr" />
      <h3 className="section-kicker">Delete household</h3>
      <p id={deleteHintId} className="text-muted field-hint" style={{ margin: 0 }}>
        Deletes every trip, booking, person and setting in this household, for everyone in it. This
        cannot be undone. Type the household's name to confirm.
      </p>
      <div className="field">
        <label htmlFor="hh-delete-confirm">Household name to confirm</label>
        <input
          id="hh-delete-confirm"
          className="input"
          value={confirm}
          placeholder={current?.name ?? ""}
          aria-describedby={deleteHintId}
          onChange={(e) => setConfirm(e.target.value)}
        />
      </div>
      <div>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy || current === null || confirm.trim() !== current.name}
          onClick={() => void remove()}
        >
          <Trash size={14} /> Delete household
        </button>
      </div>
    </section>
  );
}
