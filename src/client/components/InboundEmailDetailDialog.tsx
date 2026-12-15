import { useEffect, useState } from "react";
import { ArrowClockwise, Check, Warning } from "@phosphor-icons/react";
import { api as defaultApi, ApiError } from "../api/client.js";
import { useCanWrite } from "../api/identity.js";
import type {
  DraftBooking,
  FileImportResult,
  InboundEmailDetail,
  InboundEmailMetadata,
} from "../api/types.js";
import { errorMessage } from "../lib/errors.js";
import { formatMoney } from "../lib/money.js";
import {
  allowSenderViaSettings,
  describeRejection,
  isSenderInAllowlist,
  normalizeSenderAddress,
} from "../lib/rejectedEmail.js";
import { Dialog } from "./Dialog.js";
import { StructuredDetails } from "./StructuredDetails.js";
import "../pages/import.css";

/**
 * Click-through from the Email extractions view or Settings ingest feed: what
 * the extractor parsed out of one stored email, alongside the readable message
 * content and a Retry extraction action while the raw message is still retained.
 */
export function InboundEmailDetailDialog({
  email,
  api = defaultApi,
  senderAllowlist,
  onAllowlistUpdated,
  onClose,
  onReextracted,
}: {
  email: InboundEmailMetadata;
  api?: typeof defaultApi;
  /** Optional household allowlist passed from parent; loaded on demand if omitted. */
  senderAllowlist?: string[] | null;
  /** Called after one-click Allow sender updates the household allowlist. */
  onAllowlistUpdated?: (allowlist: string[]) => void;
  onClose: () => void;
  onReextracted?: (result: FileImportResult) => void;
}) {
  const canWrite = useCanWrite();
  const [detail, setDetail] = useState<InboundEmailDetail | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [retryNotice, setRetryNotice] = useState<string | null>(null);
  const [localAllowlist, setLocalAllowlist] = useState<string[] | null>(null);
  const [settingsForbidden, setSettingsForbidden] = useState(false);
  const [allowing, setAllowing] = useState(false);
  const [allowError, setAllowError] = useState<string | null>(null);
  const [allowNotice, setAllowNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setDetail(null);
    setFetchError(null);
    setRetryError(null);
    setRetryNotice(null);
    setAllowError(null);
    setAllowNotice(null);
    api.inboundEmails.get(email.id).then(
      (result) => {
        if (!cancelled) setDetail(result);
      },
      (err) => {
        if (!cancelled) setFetchError(errorMessage(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, email.id]);

  const shown = detail ?? email;
  const isRejected = shown.status === "rejected";
  const effectiveAllowlist = senderAllowlist !== undefined ? senderAllowlist : localAllowlist;

  useEffect(() => {
    if (
      !isRejected ||
      senderAllowlist !== undefined ||
      !canWrite ||
      typeof api.settings?.get !== "function"
    ) {
      return;
    }
    let cancelled = false;
    api.settings.get().then(
      (settings) => {
        if (!cancelled) {
          setLocalAllowlist(settings.senderAllowlist);
          setSettingsForbidden(false);
        }
      },
      (err) => {
        if (!cancelled && err instanceof ApiError && err.status === 403) {
          setSettingsForbidden(true);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, canWrite, isRejected, senderAllowlist]);

  const canRetry =
    detail !== null &&
    detail.rawState === "retained" &&
    (shown.status === "failed" || shown.status === "received") &&
    typeof api.imports?.reextract === "function";

  const rejection = isRejected ? describeRejection(shown.from, shown.error) : null;
  const normalizedFrom = isRejected ? normalizeSenderAddress(shown.from) : null;
  const alreadyAllowed =
    isRejected &&
    rejection !== null &&
    rejection.canAllowSender &&
    effectiveAllowlist !== null &&
    isSenderInAllowlist(shown.from, effectiveAllowlist, rejection.requireExactMatch);
  const canManageAllowlistApi =
    typeof api.settings?.get === "function" && typeof api.settings?.update === "function";
  const canAllowSender =
    isRejected &&
    rejection !== null &&
    rejection.canAllowSender &&
    normalizedFrom !== null &&
    canWrite &&
    !settingsForbidden &&
    canManageAllowlistApi &&
    !alreadyAllowed;

  async function allowSender() {
    if (typeof api.settings?.get !== "function" || typeof api.settings?.update !== "function") {
      return;
    }
    setAllowing(true);
    setAllowError(null);
    setAllowNotice(null);
    try {
      const result = await allowSenderViaSettings({ settings: api.settings }, shown.from);
      setLocalAllowlist(result.settings.senderAllowlist);
      onAllowlistUpdated?.(result.settings.senderAllowlist);
      setAllowNotice(
        result.alreadyAllowed
          ? `${result.address} is already on your household allowlist. Re-forward the confirmation so Travel HQ can extract it.`
          : `Allowed ${result.address}. Re-forward the confirmation so Travel HQ can extract it.`,
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setSettingsForbidden(true);
      }
      setAllowError(errorMessage(err));
    } finally {
      setAllowing(false);
    }
  }

  async function retryExtraction() {
    if (!api.imports?.reextract) return;
    setRetrying(true);
    setRetryError(null);
    setRetryNotice(null);
    try {
      const result = await api.imports.reextract(email.id);
      const refreshed = await api.inboundEmails.get(email.id).catch(() => null);
      if (refreshed) setDetail(refreshed);
      if (result.status === "extracted") {
        const count = result.bookings.length;
        setRetryNotice(
          `Extracted ${count} ${count === 1 ? "booking" : "bookings"} — ready to review in Upload & review.`,
        );
      } else if (result.error) {
        setRetryError(result.error);
      }
      onReextracted?.(result);
    } catch (err) {
      setRetryError(errorMessage(err));
    } finally {
      setRetrying(false);
    }
  }

  return (
    <Dialog title={shown.subject || "(no subject)"} subtitle="Ingest activity" onClose={onClose}>
      <div style={{ display: "grid", gap: 10 }}>
        <div
          style={{
            display: "flex",
            gap: 8,
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
          }}
        >
          <span
            className={`tag ${
              shown.status === "extracted"
                ? "tag-accent"
                : shown.status === "failed" || shown.status === "rejected"
                  ? "tag-warn"
                  : "tag-neutral"
            }`}
          >
            {shown.status}
          </span>
          {canAllowSender && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={allowing}
              onClick={() => void allowSender()}
            >
              <Check size={14} aria-hidden="true" />
              {allowing ? "Allowing…" : "Allow sender"}
            </button>
          )}
          {canRetry && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={retrying}
              onClick={() => void retryExtraction()}
            >
              <ArrowClockwise size={14} aria-hidden="true" />
              {retrying ? "Retrying…" : "Retry extraction"}
            </button>
          )}
        </div>
        <div className="card-meta" style={{ flexWrap: "wrap" }}>
          From {shown.from} · to {shown.to} · {formatWhen(shown.receivedAt)}
        </div>
        {retryNotice && (
          <p
            className="text-muted"
            role="status"
            style={{ margin: 0, color: "var(--color-accent)" }}
          >
            {retryNotice}
          </p>
        )}
        {retryError && (
          <p className="warning" role="alert" style={{ margin: 0 }}>
            {retryError}
          </p>
        )}
        {allowError && (
          <p className="warning" role="alert" style={{ margin: 0 }}>
            {allowError}
          </p>
        )}
        {allowNotice && (
          <div className="extraction-card-success" role="status">
            <span>{allowNotice}</span>
          </div>
        )}
        {alreadyAllowed && !allowNotice && normalizedFrom && (
          <div className="extraction-card-success" role="status">
            <span>
              {normalizedFrom} is already on your household allowlist. Re-forward the confirmation
              so Travel HQ can extract it.
            </span>
          </div>
        )}
        {isRejected && rejection ? (
          <div className="extraction-rejection-notice">
            <Warning size={18} aria-hidden="true" className="extraction-rejection-notice-icon" />
            <div className="extraction-rejection-notice-body">
              <p>{rejection.summary}</p>
              {rejection.rawError && (
                <details className="extraction-raw-error">
                  <summary>Technical details</summary>
                  <code>{rejection.rawError}</code>
                </details>
              )}
            </div>
          </div>
        ) : (
          shown.error &&
          shown.error !== retryError && (
            <p className="warning" style={{ margin: 0 }}>
              {shown.error}
            </p>
          )
        )}

        <hr className="hr" style={{ margin: "4px 0" }} />
        <h3 className="heading-subsection" style={{ margin: 0 }}>
          Parsed bookings
        </h3>
        {fetchError && (
          <p className="warning" role="alert" style={{ margin: 0 }}>
            {fetchError}
          </p>
        )}
        {detail === null && !fetchError && (
          <p className="text-muted" role="status" style={{ margin: 0 }}>
            Loading parsed data…
          </p>
        )}
        {detail !== null && detail.drafts.length === 0 && (
          <p className="text-muted" style={{ margin: 0 }}>
            {noDraftsMessage(detail.status)}
          </p>
        )}
        {detail?.drafts.map((draft) => (
          <ParsedDraft draft={draft} key={draft.id} />
        ))}

        {detail !== null && (
          <>
            <hr className="hr" style={{ margin: "4px 0" }} />
            <h3 className="heading-subsection" style={{ margin: 0 }}>
              Email content
            </h3>
            {detail.textBody ? (
              <details>
                <summary>Message text</summary>
                <pre style={preStyle}>{detail.textBody}</pre>
              </details>
            ) : (
              <p className="text-muted" style={{ margin: 0 }}>
                {/* The server distinguishes "purged on schedule" from "never
                    stored" and from "cannot be decrypted"; say which, because
                    only one of the three is a problem. */}
                {detail.rawUnavailableReason ?? "No readable message body was stored."}
              </p>
            )}
            <RetentionNote detail={detail} />
            {detail.calendars.map((calendar, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: calendar attachments are positional strings without IDs
              <details key={index}>
                <summary>
                  Calendar attachment {detail.calendars.length > 1 ? index + 1 : ""}
                </summary>
                <pre style={preStyle}>{calendar}</pre>
              </details>
            ))}
          </>
        )}
      </div>
    </Dialog>
  );
}

/**
 * The retention promise, stated on the one screen where the forwarded message
 * itself is on display. A user who forwards a confirmation is entitled to
 * know how long the copy sticks around, and the honest place to say so is
 * next to the copy — not only buried in Settings.
 *
 * Rendered whether or not the message survives: when it does, this is the
 * deletion date; when it does not, the reason was already printed above and
 * repeating it here would be noise, so only the surviving-data reassurance is
 * left.
 */
function RetentionNote({ detail }: { detail: InboundEmailDetail }) {
  if (detail.rawState !== "retained") {
    return (
      <p className="text-muted" style={{ margin: 0, fontSize: 12 }}>
        The extracted bookings, the sender and the subject above are kept; only the message text is
        affected.
      </p>
    );
  }
  return (
    <p className="text-muted" style={{ margin: 0, fontSize: 12 }}>
      {detail.rawExpiresAt
        ? `This copy of the message is kept until ${formatWhen(detail.rawExpiresAt)}, then deleted automatically. The bookings extracted from it are kept.`
        : "This copy of the message is deleted automatically once its retention window passes. The bookings extracted from it are kept."}
    </p>
  );
}

/**
 * Fields the card already presents as its headline; everything else the
 * extractor produced renders below as readable label–value rows.
 */
const HEADLINE_FIELDS = [
  "kind",
  "title",
  "location",
  "startsAt",
  "startsAtTz",
  "endsAt",
  "endsAtTz",
  "confirmationNumber",
  "costCents",
  "extractionProvider",
  "details",
];

function ParsedDraft({ draft }: { draft: DraftBooking }) {
  const timing = [formatWhen(draft.startsAt), formatWhen(draft.endsAt)].filter(Boolean).join(" – ");
  const extracted = asRecord(draft.extracted);
  const costCents = extracted.costCents;
  const provider = extracted.extractionProvider;
  // Per-kind detail fields first (site, room type, flight number, …), then
  // anything unexpected at the top level, so no extracted value is dropped.
  const detailRows = { ...asRecord(extracted.details), ...extracted };
  return (
    <article className="card" style={{ alignItems: "flex-start", gap: 6 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
        <span className="card-kicker">{draft.kind}</span>
        <span className="tag tag-neutral">
          {draft.source === "ics" ? "from calendar" : "from AI"}
        </span>
        {draft.status !== "pending" && <span className="tag tag-neutral">{draft.status}</span>}
      </div>
      <strong className="card-title">{draft.title}</strong>
      {draft.location && <span className="card-body">{draft.location}</span>}
      {timing && <span className="card-meta">{timing}</span>}
      {draft.confirmationNumber && (
        <span className="card-meta">Confirmation {draft.confirmationNumber}</span>
      )}
      {typeof costCents === "number" && Number.isInteger(costCents) && (
        <span className="card-meta">Cost {formatMoney(costCents)}</span>
      )}
      <StructuredDetails value={detailRows} omit={HEADLINE_FIELDS} />
      {typeof provider === "string" && <span className="card-meta">Extracted by {provider}</span>}
    </article>
  );
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function noDraftsMessage(status: InboundEmailMetadata["status"]): string {
  switch (status) {
    case "received":
      return "This email is still queued — nothing has been extracted yet.";
    case "rejected":
      return "This email was rejected before extraction, so there is no parsed data. Travel HQ discards rejected email bodies for security — after allowing the sender, re-forward the confirmation to extract it.";
    case "failed":
      return "Extraction failed for this email, so there is no parsed data.";
    default:
      return "The extractor found no bookings in this email.";
  }
}

function formatWhen(value: string | null | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString();
}

const preStyle = {
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
  maxHeight: 320,
  overflow: "auto",
  margin: "6px 0 0",
  padding: 10,
  borderRadius: "var(--radius-md)",
  background: "var(--color-bg)",
  fontSize: 12,
} as const;
