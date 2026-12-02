import { useEffect, useState } from "react";
import { api as defaultApi } from "../api/client.js";
import type { CalendarFeed } from "../../server/repos/calendar-feed.js";
export function CalendarFeeds({
  api = defaultApi,
  canWrite = true,
}: {
  api?: typeof defaultApi;
  canWrite?: boolean;
}) {
  const [feeds, setFeeds] = useState<CalendarFeed[]>([]),
    [label, setLabel] = useState(""),
    [confirmations, setConfirmations] = useState(false),
    [url, setUrl] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [copied, setCopied] = useState(false);
  useEffect(() => {
    if (api.calendarFeeds)
      void api.calendarFeeds
        .list()
        .then(setFeeds)
        .catch((e) => setError(String(e)));
  }, [api]);
  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
      setFeeds(await api.calendarFeeds.list());
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="card">
      <h3>Calendar feeds (.ics)</h3>
      <p>
        Anyone with a feed link can read its calendar. Revoking stops future
        updates; your calendar app may retain earlier events.
      </p>
      {error && <p role="alert">{error}</p>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void act(async () => {
            const f = await api.calendarFeeds.create({
              label,
              includeConfirmations: confirmations,
            });
            setUrl(`${window.location.origin}/api/calendar/${f.token}.ics`);
            setCopied(false);
            setLabel("");
          });
        }}
      >
        <label>
          Feed label{" "}
          <input
            required
            maxLength={100}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>
        {canWrite && (
          <label>
            <input
              type="checkbox"
              checked={confirmations}
              onChange={(e) => setConfirmations(e.target.checked)}
            />
            Include confirmation numbers
          </label>
        )}
        <button disabled={busy}>Create feed</button>
      </form>
      {url && (
        <div>
          <p>
            Copy this private URL now. It will not be shown again after leaving
            this page.
          </p>
          <input aria-label="New private calendar URL" readOnly value={url} />
          <button
            onClick={() => {
              void navigator.clipboard
                .writeText(url)
                .then(() => setCopied(true))
                .catch(() => setError("Copy failed. Select and copy the URL."));
            }}
          >
            {copied ? "Copied" : "Copy URL"}
          </button>
          <button onClick={() => setUrl("")}>Hide URL</button>
        </div>
      )}
      {feeds.map((f) => (
        <div key={f.id}>
          {f.label} —{" "}
          {f.revoked_at ? "Revoked" : f.person_id ? "Personal" : "Household"}{" "}
          {!f.revoked_at && (
            <button
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await api.calendarFeeds.revoke(f.id);
                  setUrl("");
                })
              }
            >
              Revoke {f.label}
            </button>
          )}
        </div>
      ))}
    </section>
  );
}
