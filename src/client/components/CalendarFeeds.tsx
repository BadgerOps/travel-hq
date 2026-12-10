import { useEffect, useState } from "react";
import { api as defaultApi } from "../api/client.js";
import type { CalendarFeed } from "../../server/repos/calendar-feed.js";
import { CalendarBlank, Check, Copy, EyeSlash, Plus, Warning } from "@phosphor-icons/react";
import { UpgradePrompt, isFeatureLocked, useBilling } from "./UpgradePrompt.js";
import { useAnnounce } from "./LiveAnnouncer.js";
import { SrOnly } from "./SrOnly.js";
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
  const announce = useAnnounce();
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
  const live = feeds.filter((f) => !f.revoked_at);
  const revoked = feeds.length - live.length;
  const billing = useBilling(api);
  const feedsLocked = isFeatureLocked(billing, "calendar_feeds");
  return (
    <section className="card calendar-feeds" aria-labelledby="calendar-feeds-title">
      <div className="calendar-feeds-head">
        <span className="card-kicker">Private .ics Calendar Feeds</span>
        <span className="tag tag-neutral tag-sm">
          {live.length} active{revoked > 0 ? ` · ${revoked} revoked` : ""}
        </span>
      </div>
      <h2 id="calendar-feeds-title" className="calendar-feeds-title heading-section">
        <CalendarBlank size={16} aria-hidden="true" /> Calendar feeds (.ics)
      </h2>
      <p className="card-body calendar-feeds-body">
        Subscribe once in Apple or Google Calendar and your trips stay in sync. Anyone with a feed
        link can read its calendar. Revoking stops future updates; your calendar app may retain
        earlier events.
      </p>
      {error && (
        <p className="warning" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      )}
      {feedsLocked ? (
        <UpgradePrompt
          compact
          feature="calendar_feeds"
          title="Private calendar feeds (.ics)"
          description="Keep Apple and Google Calendar synced automatically with Family Pro."
        />
      ) : (
        <form
          className="calendar-feed-form"
          onSubmit={(e) => {
            e.preventDefault();
            const createdLabel = label.trim();
            void act(async () => {
              const f = await api.calendarFeeds.create({
                label,
                includeConfirmations: confirmations,
              });
              setUrl(`${window.location.origin}/api/calendar/${f.token}.ics`);
              setCopied(false);
              setLabel("");
              announce(
                createdLabel ? `Calendar feed ${createdLabel} created.` : "Calendar feed created.",
              );
            });
          }}
        >
          <div className="field">
            <label htmlFor="calendar-feed-label">Feed label</label>
            <div className="calendar-feed-create">
              <input
                id="calendar-feed-label"
                className="input"
                required
                maxLength={100}
                placeholder="e.g. Ava's phone"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
              <button type="submit" className="btn btn-primary" disabled={busy}>
                <Plus size={14} aria-hidden="true" /> Create feed
              </button>
            </div>
          </div>
          {canWrite && (
            <label className="calendar-feed-check">
              <input
                type="checkbox"
                checked={confirmations}
                onChange={(e) => setConfirmations(e.target.checked)}
              />
              Include confirmation numbers
            </label>
          )}
        </form>
      )}
      {url && (
        // biome-ignore lint/a11y/useSemanticElements: non-form ARIA group container
        <div className="calendar-feed-new" role="group" aria-label="New feed link">
          <p className="calendar-feed-new-note">
            <Warning size={13} aria-hidden="true" /> Copy this private URL now. It will not be shown
            again after leaving this page.
          </p>
          <input
            className="input calendar-feed-url"
            aria-label="New private calendar URL"
            readOnly
            value={url}
            onFocus={(e) => e.currentTarget.select()}
          />
          <div className="calendar-feed-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                void navigator.clipboard
                  .writeText(url)
                  .then(() => {
                    setCopied(true);
                    announce("Calendar feed URL copied.");
                  })
                  .catch(() => setError("Copy failed. Select and copy the URL."));
              }}
            >
              {copied ? (
                <Check size={13} aria-hidden="true" />
              ) : (
                <Copy size={13} aria-hidden="true" />
              )}
              {copied ? (
                <>
                  <span aria-hidden="true">Copied</span>
                  <SrOnly>Copy URL</SrOnly>
                </>
              ) : (
                "Copy URL"
              )}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setUrl("")}>
              <EyeSlash size={13} aria-hidden="true" /> Hide URL
            </button>
          </div>
        </div>
      )}
      {feeds.length > 0 && (
        <ul className="calendar-feed-list">
          {feeds.map((f) => (
            <li key={f.id} className={`calendar-feed-row${f.revoked_at ? " is-revoked" : ""}`}>
              <div className="calendar-feed-row-main">
                <strong className="calendar-feed-label">{f.label}</strong>
                <span className="calendar-feed-tags">
                  <span className="tag tag-neutral tag-sm">
                    {f.revoked_at ? "Revoked" : f.person_id ? "Personal" : "Household"}
                  </span>
                  {!f.revoked_at &&
                    (f.include_confirmations ? (
                      <span className="tag tag-warn tag-sm">Includes confirmations</span>
                    ) : (
                      <span className="tag tag-ok tag-sm">No costs · No confirmations</span>
                    ))}
                </span>
              </div>
              {!f.revoked_at && (
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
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
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
