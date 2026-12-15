import { useEffect, useId, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { Check, Copy, EnvelopeSimple, FileArrowUp, UploadSimple } from "@phosphor-icons/react";
import { api as defaultApi, ApiError } from "../api/client.js";
import type { FileImportResult } from "../api/types.js";
import { useCanWrite } from "../api/identity.js";
import { DraftBookingCard } from "../components/DraftBookingCard.js";
import {
  EmailExtractionsView,
  type ExtractionStatusFilter,
} from "../imports/EmailExtractionsView.js";
import { ImportReviewQueue } from "../imports/ImportReviewQueue.js";
import { UpgradePrompt, isFeatureLocked, useBilling } from "../components/UpgradePrompt.js";
import { useAnnounce } from "../components/LiveAnnouncer.js";
import { useOpenUpgradeModal } from "../api/billing.js";
import { Tab, TabList, TabPanel, Tabs } from "../components/Tabs.js";
import { errorMessage, isUpgradeRequiredError } from "../lib/errors.js";
import { PRO_FEATURES, type ProFeature } from "../../shared/billing.js";
import "./import.css";

function toProFeature(value: string | undefined, fallback: ProFeature): ProFeature {
  return value && (PRO_FEATURES as readonly string[]).includes(value)
    ? (value as ProFeature)
    : fallback;
}

export type ImportTab = "upload" | "extractions";

const VALID_EXTRACTION_FILTERS: readonly ExtractionStatusFilter[] = [
  "all",
  "failed",
  "extracted",
  "received",
  "rejected",
];

function initialExtractionFilterFromSearch(): ExtractionStatusFilter {
  if (typeof window === "undefined") return "all";
  const status = new URLSearchParams(window.location.search).get("status");
  return status && (VALID_EXTRACTION_FILTERS as readonly string[]).includes(status)
    ? (status as ExtractionStatusFilter)
    : "all";
}

export function Import({
  api = defaultApi,
  initialTab,
}: {
  api?: typeof defaultApi;
  initialTab?: ImportTab;
}) {
  const canWrite = useCanWrite();
  const announce = useAnnounce();
  const billing = useBilling(api);
  const dropzoneTitleId = useId();
  const dropzoneHintId = useId();
  const openUpgradeModal = useOpenUpgradeModal();
  const importLocked = isFeatureLocked(billing, "email_import");
  const [location, setLocation] = useLocation();
  const [tab, setTab] = useState<ImportTab>(initialTab ?? "upload");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<FileImportResult | null>(null);
  const [queueRefresh, setQueueRefresh] = useState(0);
  const [forwardAddress, setForwardAddress] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [failedCount, setFailedCount] = useState(0);
  const [rejectedCount, setRejectedCount] = useState(0);
  const [extractionsFilter, setExtractionsFilter] = useState<ExtractionStatusFilter>(
    initialExtractionFilterFromSearch,
  );
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const attentionCount = failedCount + rejectedCount;
  const attentionLabel =
    rejectedCount > 0 ? `${attentionCount} needs attention` : `${failedCount} failed`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    void queueRefresh;
    if (!canWrite) return;
    let cancelled = false;
    // The forward chip is informational. Reading settings can 403 for admins
    // (owner-only), and test harnesses stub a partial api — fall back to the
    // static chip in both cases.
    api.settings?.get().then(
      (settings) => {
        if (!cancelled) setForwardAddress(settings.forwardAddress);
      },
      () => {},
    );
    api.inboundEmails?.list().then(
      (rows) => {
        if (!cancelled) {
          setFailedCount(rows.filter((row) => row.status === "failed").length);
          setRejectedCount(rows.filter((row) => row.status === "rejected").length);
        }
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [api, canWrite, queueRefresh]);

  function selectTab(next: ImportTab, statusFilter?: ExtractionStatusFilter) {
    if (statusFilter) setExtractionsFilter(statusFilter);
    setTab(next);
    if (next === "extractions" && location === "/import") {
      const target =
        statusFilter && statusFilter !== "all"
          ? `/extractions?status=${statusFilter}`
          : "/extractions";
      setLocation(target, { replace: true });
    } else if (next === "upload" && location === "/extractions") {
      setLocation("/import", { replace: true });
    }
  }

  function pickFile(next: File | null) {
    setFile(next);
    setError(null);
    setResult(null);
  }

  async function copyForwardAddress() {
    if (!forwardAddress) return;
    try {
      await navigator.clipboard.writeText(forwardAddress);
      if (!mountedRef.current) return;
      setCopied(true);
      announce("Forwarding address copied.");
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 2000);
    } catch {
      /* clipboard unavailable — the address is still visible to copy by hand */
    }
  }

  async function upload(event: React.FormEvent) {
    event.preventDefault();
    if (importLocked) {
      openUpgradeModal("email_import");
      return;
    }
    if (!file) {
      setError("Choose a PDF or EML file to import.");
      return;
    }
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const imported = await api.imports.file(file);
      setResult(imported);
      if (imported.status === "extracted") {
        setQueueRefresh((value) => value + 1);
      }
      if (imported.status === "failed") {
        setError(imported.error ?? "The itinerary could not be extracted.");
      }
    } catch (err) {
      if (isUpgradeRequiredError(err)) {
        openUpgradeModal(toProFeature(err.feature, "email_import"));
        return;
      }
      setError(importErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <header className="page-header">
        <div className="page-title-group">
          <h1 className="heading-page">Import bookings</h1>
          <p className="page-subline">Three ways in — everything lands as a draft for review</p>
        </div>
        <div className="page-actions import-methods">
          <span className="tag tag-outline import-chip">
            <FileArrowUp size={13} aria-hidden="true" />
            Upload .eml / PDF
          </span>
          {forwardAddress ? (
            <button
              type="button"
              className="tag import-chip import-chip--muted"
              title="Copy the forwarding address"
              onClick={() => void copyForwardAddress()}
            >
              <EnvelopeSimple size={13} aria-hidden="true" />
              Forward to <span className="import-chip-addr">{forwardAddress}</span>
              {copied ? (
                <Check size={12} aria-hidden="true" />
              ) : (
                <Copy size={12} aria-hidden="true" />
              )}
            </button>
          ) : canWrite ? (
            <Link href="/settings" className="tag import-chip import-chip--muted">
              <EnvelopeSimple size={13} aria-hidden="true" />
              Forward by email · set up in Settings
            </Link>
          ) : (
            <span className="tag import-chip import-chip--muted">
              <EnvelopeSimple size={13} aria-hidden="true" />
              Forward by email
            </span>
          )}
        </div>
      </header>

      {importLocked && (
        <div style={{ marginBottom: 16 }}>
          <UpgradePrompt
            feature="email_import"
            title="Automatic email & PDF booking imports"
            description="Forward airline, hotel, and rental confirmations to your household @thetravelhq.app address — or drop in PDFs — with Family Pro."
          />
        </div>
      )}

      {!canWrite ? (
        <div className="card import-viewer-card">
          <span className="card-title">Owners and admins only</span>
          <p className="card-body" style={{ margin: 0 }}>
            Viewers can see trips, but only owners and admins can import new draft bookings.
          </p>
        </div>
      ) : (
        <Tabs value={tab} onChange={selectTab}>
          <TabList className="seg import-tabs" aria-label="Import views">
            <Tab value="upload">Upload &amp; review</Tab>
            <Tab value="extractions">
              Email extractions
              {attentionCount > 0 && (
                <span className="import-tab-badge" role="status" aria-label={attentionLabel}>
                  {attentionLabel}
                </span>
              )}
            </Tab>
          </TabList>

          <TabPanel value="extractions">
            <EmailExtractionsView
              api={api}
              filter={extractionsFilter}
              onFilterChange={setExtractionsFilter}
              onEmailsLoaded={(rows) => {
                setFailedCount(rows.filter((row) => row.status === "failed").length);
                setRejectedCount(rows.filter((row) => row.status === "rejected").length);
              }}
              onExtracted={() => setQueueRefresh((value) => value + 1)}
              onReviewDrafts={() => selectTab("upload")}
            />
          </TabPanel>

          <TabPanel value="upload">
            <div className="import-grid">
              <section className="import-pane">
                <h2 className="section-kicker">Upload a confirmation</h2>
                <form className="import-upload" onSubmit={upload}>
                  {importLocked ? (
                    <button
                      type="button"
                      className="import-dropzone is-locked"
                      aria-labelledby={dropzoneTitleId}
                      aria-describedby={dropzoneHintId}
                      data-testid="import-dropzone-locked"
                      onClick={() => openUpgradeModal("email_import")}
                      onDragOver={(event) => event.preventDefault()}
                      onDrop={(event) => {
                        event.preventDefault();
                        openUpgradeModal("email_import");
                      }}
                    >
                      <FileArrowUp size={26} aria-hidden="true" className="dz-icon" />
                      <strong id={dropzoneTitleId} className="dz-title">
                        Drop a confirmation here, or browse
                      </strong>
                      <span id={dropzoneHintId} className="dz-hint">
                        Family Pro unlocks PDF &amp; EML itinerary imports
                      </span>
                    </button>
                  ) : (
                    <label
                      className={`import-dropzone${dragging ? " is-dragover" : ""}${
                        busy ? " is-busy" : ""
                      }`}
                      onDragOver={(event) => {
                        event.preventDefault();
                        if (!busy) setDragging(true);
                      }}
                      onDragLeave={() => setDragging(false)}
                      onDrop={(event) => {
                        event.preventDefault();
                        setDragging(false);
                        if (busy) return;
                        const dropped = event.dataTransfer.files?.[0] ?? null;
                        if (dropped) pickFile(dropped);
                      }}
                    >
                      <input
                        type="file"
                        accept=".pdf,.eml,application/pdf,message/rfc822"
                        aria-labelledby={dropzoneTitleId}
                        aria-describedby={dropzoneHintId}
                        disabled={busy}
                        onChange={(event) => pickFile(event.currentTarget.files?.[0] ?? null)}
                      />
                      <FileArrowUp size={26} aria-hidden="true" className="dz-icon" />
                      {file ? (
                        <>
                          <strong id={dropzoneTitleId} className="dz-title dz-file">
                            {file.name}
                          </strong>
                          <span id={dropzoneHintId} className="dz-hint">
                            Ready to import — or choose a different file
                          </span>
                        </>
                      ) : (
                        <>
                          <strong id={dropzoneTitleId} className="dz-title">
                            Drop a confirmation here, or browse
                          </strong>
                          <span id={dropzoneHintId} className="dz-hint">
                            PDF up to 10 MiB · EML email up to 1 MB
                          </span>
                        </>
                      )}
                    </label>
                  )}
                  <p className="import-note">
                    Travel HQ reads the file with your configured extraction model. Nothing writes
                    silently — every booking waits below as a draft.
                  </p>
                  <button type="submit" className="btn btn-primary" disabled={busy}>
                    <UploadSimple size={14} />
                    {busy ? "Importing…" : "Import file"}
                  </button>
                  {error && (
                    <p className="warning" role="alert">
                      {error}
                    </p>
                  )}
                </form>
              </section>

              <section className="import-pane">
                <h2 className="section-kicker">Parsed drafts · review before saving</h2>

                {result?.status === "extracted" && (
                  <div className="import-fresh">
                    <h3 className="heading-section">
                      {result.bookings.length} {result.bookings.length === 1 ? "draft" : "drafts"}{" "}
                      ready for review
                    </h3>
                    <p className="text-muted">Check each booking before adding it to a trip.</p>
                    <div className="import-draft-list">
                      {result.bookings.map((booking, index) => (
                        <DraftBookingCard
                          // biome-ignore lint/suspicious/noArrayIndexKey: extracted preview bookings have no persistent ID
                          key={`${result.inboundEmailId}-${index}`}
                          booking={booking}
                        />
                      ))}
                    </div>
                  </div>
                )}

                {result?.status === "received" && (
                  <p className="import-note" role="status">
                    The import was saved and is waiting for extraction. It will appear in Email
                    extractions while it is queued.
                  </p>
                )}

                <ImportReviewQueue
                  api={api}
                  refreshToken={queueRefresh}
                  rejectedCount={rejectedCount}
                  onViewRejectedEmails={() => selectTab("extractions", "rejected")}
                />
              </section>
            </div>
          </TabPanel>
        </Tabs>
      )}
    </>
  );
}

function importErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 413) {
      return "That file is too large. PDFs may be 10 MiB; EML files may be 1 MB.";
    }
    if (err.status === 415) return "Only PDF and EML itinerary files can be imported.";
    if (err.status === 422 || err.status === 502) {
      return "Travel HQ could not read that file. Try exporting it again, then re-upload it.";
    }
    if (err.status === 503) {
      return "The extraction provider is unavailable. Check the model settings and try again.";
    }
  }
  return errorMessage(err);
}
