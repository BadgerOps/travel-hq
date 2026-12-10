import { useCallback, useEffect, useState } from "react";
import { Link } from "wouter";
import {
  ArrowClockwise,
  EnvelopeSimple,
  Eye,
  GearSix,
  Robot,
} from "@phosphor-icons/react";
import { api as defaultApi, ApiError } from "../api/client.js";
import type { FileImportResult, InboundEmailMetadata } from "../api/types.js";
import { InboundEmailDetailDialog } from "../components/InboundEmailDetailDialog.js";
import { errorMessage } from "../lib/errors.js";

type StatusFilter = "all" | InboundEmailMetadata["status"];

const FILTERS: ReadonlyArray<{ id: StatusFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "failed", label: "Failed" },
  { id: "extracted", label: "Extracted" },
  { id: "received", label: "Queued" },
  { id: "rejected", label: "Rejected" },
];

type RowFeedback =
  | { kind: "success"; message: string; bookingsCount: number }
  | { kind: "error"; message: string };

/**
 * Full-width Email extractions view: lists every forwarded or uploaded message
 * processed by the household's ingest agent, lets you filter by status, inspect
 * message content / extracted bookings, and retry failed or queued extractions
 * directly in place.
 */
export function EmailExtractionsView({
  api = defaultApi,
  onExtracted,
  onReviewDrafts,
}: {
  api?: typeof defaultApi;
  /** Called whenever a retry succeeds so sibling tabs (e.g. pending drafts) can refresh. */
  onExtracted?: (result: FileImportResult) => void;
  /** Optional shortcut to jump straight to the draft review tab after a retry produces drafts. */
  onReviewDrafts?: () => void;
}) {
  const [emails, setEmails] = useState<InboundEmailMetadata[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [viewing, setViewing] = useState<InboundEmailMetadata | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Record<string, RowFeedback>>({});

  const load = useCallback(async () => {
    const listFn = api.inboundEmails?.list;
    if (!listFn) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const rows = await listFn();
      setEmails(rows);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 403)) {
        setLoadError(errorMessage(err));
      }
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  async function retryRow(email: InboundEmailMetadata) {
    if (!api.imports?.reextract) return;
    setRetryingId(email.id);
    setFeedback((prev) => {
      const next = { ...prev };
      delete next[email.id];
      return next;
    });
    try {
      const result = await api.imports.reextract(email.id);
      await load();
      if (result.status === "extracted") {
        const count = result.bookings.length;
        setFeedback((prev) => ({
          ...prev,
          [email.id]: {
            kind: "success",
            bookingsCount: count,
            message: `Extracted ${count} ${count === 1 ? "booking" : "bookings"} — ready for review.`,
          },
        }));
        onExtracted?.(result);
      } else {
        setFeedback((prev) => ({
          ...prev,
          [email.id]: {
            kind: "error",
            message: result.error ?? "Extraction did not produce any bookings.",
          },
        }));
      }
    } catch (err) {
      setFeedback((prev) => ({
        ...prev,
        [email.id]: { kind: "error", message: errorMessage(err) },
      }));
    } finally {
      setRetryingId(null);
    }
  }

  const counts: Record<StatusFilter, number> = {
    all: emails.length,
    failed: emails.filter((e) => e.status === "failed").length,
    extracted: emails.filter((e) => e.status === "extracted").length,
    received: emails.filter((e) => e.status === "received").length,
    rejected: emails.filter((e) => e.status === "rejected").length,
  };

  const visible = filter === "all" ? emails : emails.filter((e) => e.status === filter);
  const canRetryApi = typeof api.imports?.reextract === "function";

  return (
    <section className="extractions-view" aria-label="Email extractions">
      <div className="extractions-toolbar">
        {/* biome-ignore lint/a11y/useSemanticElements: non-form ARIA group container */}
        <div className="extractions-filters" role="group" aria-label="Filter by status">
          {FILTERS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className={`extractions-filter-btn${filter === id ? " is-active" : ""}`}
              aria-pressed={filter === id}
              onClick={() => setFilter(id)}
            >
              {label}
              <span className="extractions-filter-count">{counts[id]}</span>
            </button>
          ))}
        </div>
        <div className="extractions-toolbar-actions">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={loading}
            onClick={() => void load()}
          >
            <ArrowClockwise size={14} aria-hidden="true" />
            Refresh
          </button>
          <Link href="/settings" className="btn btn-ghost">
            <GearSix size={14} aria-hidden="true" />
            Model &amp; ingest settings
          </Link>
        </div>
      </div>

      {loadError && (
        <p className="warning" role="alert" style={{ margin: 0 }}>
          {loadError}
        </p>
      )}

      {loading && emails.length === 0 && (
        <p className="text-muted" role="status" style={{ margin: 0 }}>
          Loading email extractions…
        </p>
      )}

      {!loading && !loadError && emails.length === 0 && (
        <div className="card extractions-empty">
          <span className="card-title">
            <Robot size={16} aria-hidden="true" style={{ marginRight: 6 }} />
            No email extractions yet
          </span>
          <p className="card-body" style={{ margin: 0 }}>
            Forward a flight, hotel, or car rental confirmation to your household ingest address
            (or upload a PDF / EML file) and every extraction attempt will appear here.
          </p>
        </div>
      )}

      {!loading && emails.length > 0 && visible.length === 0 && (
        <div className="card extractions-empty">
          <span className="card-title">No {filter === "received" ? "queued" : filter} emails</span>
          <p className="card-body" style={{ margin: 0 }}>
            Try switching the status filter above to see all {emails.length} processed emails.
          </p>
        </div>
      )}

      {visible.length > 0 && (
        <div className="extractions-list">
          {visible.map((email) => {
            const rowFeedback = feedback[email.id];
            const isRetryable =
              canRetryApi && (email.status === "failed" || email.status === "received");
            const isRetrying = retryingId === email.id;

            return (
              <article className="card extraction-card" key={email.id}>
                <div className="extraction-card-head">
                  <div className="extraction-card-title-wrap">
                    <EnvelopeSimple size={16} aria-hidden="true" className="extraction-card-icon" />
                    <button
                      type="button"
                      className="extraction-subject-btn"
                      onClick={() => setViewing(email)}
                    >
                      {email.subject || "(no subject)"}
                    </button>
                  </div>
                  <StatusBadge status={email.status} />
                </div>

                <div className="extraction-card-meta">
                  <span>From {email.from}</span>
                  <span aria-hidden="true">·</span>
                  <span>To {email.to}</span>
                  <span aria-hidden="true">·</span>
                  <time dateTime={email.receivedAt}>{formatWhen(email.receivedAt)}</time>
                </div>

                {email.error && rowFeedback?.kind !== "error" && (
                  <p className="warning extraction-card-msg">{email.error}</p>
                )}

                {rowFeedback?.kind === "error" && (
                  <p className="warning extraction-card-msg" role="alert">
                    {rowFeedback.message}
                  </p>
                )}

                {rowFeedback?.kind === "success" && (
                  <div className="extraction-card-success" role="status">
                    <span>{rowFeedback.message}</span>
                    {onReviewDrafts && (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={onReviewDrafts}
                      >
                        Review drafts
                      </button>
                    )}
                  </div>
                )}

                <div className="extraction-card-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    aria-label={`View parsed data for ${email.subject || "(no subject)"}`}
                    onClick={() => setViewing(email)}
                  >
                    <Eye size={14} aria-hidden="true" />
                    View details
                  </button>
                  {isRetryable && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={isRetrying || retryingId !== null}
                      onClick={() => void retryRow(email)}
                    >
                      <ArrowClockwise size={14} aria-hidden="true" />
                      {isRetrying ? "Retrying…" : "Retry extraction"}
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {viewing && (
        <InboundEmailDetailDialog
          email={viewing}
          api={api}
          onClose={() => setViewing(null)}
          onReextracted={(result) => {
            void load();
            if (result.status === "extracted") onExtracted?.(result);
          }}
        />
      )}
    </section>
  );
}

function StatusBadge({ status }: { status: InboundEmailMetadata["status"] }) {
  const label = status === "received" ? "queued" : status;
  const cls =
    status === "extracted"
      ? "tag tag-accent"
      : status === "failed"
        ? "tag tag-warn"
        : "tag tag-neutral";
  return <span className={`${cls} extraction-status-pill`}>{label}</span>;
}

function formatWhen(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString();
}
