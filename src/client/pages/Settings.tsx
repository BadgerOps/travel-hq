import { CalendarFeeds } from "../components/CalendarFeeds.js";
import { AppearanceCard } from "../components/AppearanceCard.js";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link } from "wouter";
import {
  Check,
  Copy,
  Eye,
  FloppyDisk,
  Flask,
  Info,
  Key,
  Robot,
  Trash,
} from "@phosphor-icons/react";
import { api as defaultApi, ApiError } from "../api/client.js";
import type {
  AiProvider,
  AuditEntry,
  CatalogModel,
  ExtractedBooking,
  HouseholdSettings,
  InboundEmailMetadata,
} from "../api/types.js";
import { errorMessage } from "../lib/errors.js";
import { useCanWrite, useIdentity } from "../api/identity.js";
import { DraftBookingCard } from "../components/DraftBookingCard.js";
import { focusFirstInvalid, FormField } from "../components/FormField.js";
import { HouseholdMembers } from "../household/HouseholdMembers.js";
import { HouseholdAdmin } from "../household/HouseholdAdmin.js";
import { InstanceInvitesCard } from "../household/InstanceInvitesCard.js";
import { BillingCard } from "../settings/BillingCard.js";
import { InboundEmailDetailDialog } from "../components/InboundEmailDetailDialog.js";
import { LoadingState, StatusMessage } from "../components/StatusMessage.js";
import { SrOnly } from "../components/SrOnly.js";
import {
  DEFAULT_WORKERS_AI_MAX_TOKENS,
  MAX_WORKERS_AI_MAX_TOKENS,
  MIN_WORKERS_AI_MAX_TOKENS,
  SUPPORTED_WORKERS_AI_MODELS,
} from "../../shared/workers-ai-models.js";
import {
  RAW_RETENTION_EXTRACTED_DAYS,
  RAW_RETENTION_UNRESOLVED_DAYS,
} from "../../shared/email-retention.js";
import "./settings.css";

/* Fallback presets only — the dropdown normally lists what the account can
   actually run, pulled from /api/settings/ai-models (the server caches the
   Cloudflare catalog). These cover an unreachable catalog: offline, or
   Workers AI itself down. */
const FALLBACK_WORKERS_MODELS: CatalogModel[] = [...SUPPORTED_WORKERS_AI_MODELS];
const ANTHROPIC_MODELS = ["claude-opus-4-8", "claude-sonnet-5", "claude-haiku-4-5"] as const;
const MAX_INSTRUCTIONS = 2_000;

type KeyMode = "unchanged" | "replace" | "remove";

export function Settings({ api = defaultApi }: { api?: typeof defaultApi }) {
  const [settings, setSettings] = useState<HouseholdSettings | null>(null);
  const [forwardAddress, setForwardAddress] = useState("");
  const [allowlistText, setAllowlistText] = useState("");
  const [aiModel, setAiModel] = useState("");
  const [aiMaxTokens, setAiMaxTokens] = useState(String(DEFAULT_WORKERS_AI_MAX_TOKENS));
  const [aiProvider, setAiProvider] = useState<AiProvider>("workers-ai");
  const [workersModels, setWorkersModels] = useState<CatalogModel[]>(FALLBACK_WORKERS_MODELS);
  const [anthropicModel, setAnthropicModel] = useState<string>(ANTHROPIC_MODELS[0]);
  const [anthropicKeyConfigured, setAnthropicKeyConfigured] = useState(false);
  const [anthropicApiKey, setAnthropicApiKey] = useState("");
  const [keyMode, setKeyMode] = useState<KeyMode>("replace");
  const [extractionInstructions, setExtractionInstructions] = useState("");
  const [activity, setActivity] = useState<InboundEmailMetadata[]>([]);
  const [activityError, setActivityError] = useState<string | null>(null);
  const [viewingEmail, setViewingEmail] = useState<InboundEmailMetadata | null>(null);
  // Owner-only (the endpoint 403s for anyone else), so this stays null for an
  // admin and the panel simply never renders — the same "not for you" handling
  // the ingest feed already uses, rather than an error nobody can act on.
  const [revealLog, setRevealLog] = useState<AuditEntry[] | null>(null);
  const [loadFailed, setLoadFailed] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const regenerateHintId = useId();
  const [saveError, setSaveError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState(false);

  function clearFieldError(field: string) {
    setFieldErrors((prev) => {
      if (!(field in prev)) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }
  const [copiedAddress, setCopiedAddress] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testSubject, setTestSubject] = useState("");
  const [testText, setTestText] = useState("");
  const [testBusy, setTestBusy] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [testBookings, setTestBookings] = useState<ExtractedBooking[]>([]);
  const canWrite = useCanWrite();
  const identity = useIdentity();
  const isOwner = identity?.role === "owner";
  const isInstanceAdmin = identity?.instanceAdmin === true && identity?.authMode === "google";
  // The SAVED provider, not the form's unsaved choice: the badge states what
  // extraction is actually billed to right now.
  const byoAnthropic =
    settings?.aiProvider === "anthropic" && (settings?.anthropicKeyConfigured ?? false);
  const [usage, setUsage] = useState<{
    monthly: number;
    monthlyLimit: number;
    daily: number;
    dailyLimit: number;
  } | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  /** Loads the ingest feed; `isStale` lets the mount effect drop late results after unmount. */
  const refreshActivity = useCallback(
    async (isStale: () => boolean = () => false) => {
      const listActivity = api.inboundEmails?.list;
      if (!listActivity) return;
      try {
        const rows = await listActivity();
        if (isStale()) return;
        setActivity(rows);
        setActivityError(null);
      } catch (err: unknown) {
        if (!isStale() && !(err instanceof ApiError && err.status === 403)) {
          setActivityError(errorMessage(err));
        }
      }
    },
    [api],
  );
  const refreshUsage = useCallback(async () => {
    if (!api.settings.aiUsage) return;
    try {
      setUsage(await api.settings.aiUsage());
      setUsageError(null);
    } catch {
      setUsageError("AI usage is unavailable");
    }
  }, [api]);
  const copyAddressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyAddressMountedRef = useRef(true);

  useEffect(() => {
    copyAddressMountedRef.current = true;
    return () => {
      copyAddressMountedRef.current = false;
      if (copyAddressTimerRef.current !== null) {
        clearTimeout(copyAddressTimerRef.current);
        copyAddressTimerRef.current = null;
      }
    };
  }, []);

  async function copyAddress() {
    if (!forwardAddress) return;
    try {
      await navigator.clipboard.writeText(forwardAddress);
      if (!copyAddressMountedRef.current) return;
      setCopiedAddress(true);
      if (copyAddressTimerRef.current !== null) {
        clearTimeout(copyAddressTimerRef.current);
      }
      copyAddressTimerRef.current = setTimeout(() => {
        copyAddressTimerRef.current = null;
        setCopiedAddress(false);
      }, 2000);
    } catch {
      /* Clipboard unavailable — input stays selectable */
    }
  }

  async function regenerateAddress() {
    setBusy(true);
    setSaveError(null);
    setCopiedAddress(false);
    try {
      const next = await api.settings.regenerateForwardAddress();
      setSettings(next);
      setForwardAddress(next.forwardAddress ?? "");
    } catch (err) {
      setSaveError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    void refreshUsage();
    api.settings.get().then(
      (s) => {
        if (cancelled) return;
        setSettings(s);
        setForwardAddress(s.forwardAddress ?? "");
        setAllowlistText(s.senderAllowlist.join("\n"));
        setAiModel(s.aiModel);
        setAiMaxTokens(String(s.aiMaxTokens ?? DEFAULT_WORKERS_AI_MAX_TOKENS));
        setAiProvider(s.aiProvider ?? "workers-ai");
        setAnthropicModel(s.anthropicModel ?? ANTHROPIC_MODELS[0]);
        setAnthropicKeyConfigured(s.anthropicKeyConfigured ?? false);
        setKeyMode(s.anthropicKeyConfigured ? "unchanged" : "replace");
        setExtractionInstructions(s.extractionInstructions ?? "");
      },
      (err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 403) setForbidden(true);
        else setLoadFailed(errorMessage(err));
      },
    );

    void refreshActivity(() => cancelled);

    const listReveals = api.audit?.reveals;
    if (listReveals) {
      listReveals().then(
        (rows) => {
          if (!cancelled) setRevealLog(rows);
        },
        () => {
          // Swallowed: 403 is the expected answer for a non-owner, and any
          // other failure of an *auxiliary* panel must not take the settings
          // form down with it.
        },
      );
    }

    const listModels = api.settings.aiModels;
    if (listModels) {
      listModels().then(
        (r) => {
          if (!cancelled && r.models.length > 0) setWorkersModels(r.models);
        },
        () => {
          /* catalog unreachable: the fallback presets stay */
        },
      );
    }
    return () => {
      cancelled = true;
    };
  }, [api, refreshActivity, refreshUsage]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setSaved(false);
    const address = forwardAddress.trim();
    if (address !== "" && !/^[^\s@]+@[^\s@]+$/.test(address)) {
      setSaveError("The forward address must be a single email address.");
      return;
    }
    const allowlist = allowlistText
      .split(/[\n,]/)
      .map((entry) => entry.trim())
      .filter(Boolean);
    const nextErrors: Record<string, string> = {};
    if (aiProvider === "workers-ai" && aiModel.trim() === "") {
      nextErrors.aiModel = "A Workers AI model id is required.";
    }
    const parsedAiMaxTokens = Number(aiMaxTokens);
    if (
      aiProvider === "workers-ai" &&
      (!Number.isInteger(parsedAiMaxTokens) ||
        parsedAiMaxTokens < MIN_WORKERS_AI_MAX_TOKENS ||
        parsedAiMaxTokens > MAX_WORKERS_AI_MAX_TOKENS)
    ) {
      nextErrors.aiMaxTokens = `Maximum output tokens must be an integer from ${MIN_WORKERS_AI_MAX_TOKENS} to ${MAX_WORKERS_AI_MAX_TOKENS}.`;
    }
    if (
      aiProvider === "anthropic" &&
      (keyMode === "remove" || (!anthropicKeyConfigured && anthropicApiKey.trim() === ""))
    ) {
      nextErrors.anthropicApiKey = "Configure an Anthropic API key before selecting Anthropic.";
    }
    const invalidFields = Object.keys(nextErrors);
    if (invalidFields.length > 0) {
      setFieldErrors(nextErrors);
      setSaveError(nextErrors[invalidFields[0]!]!);
      focusFirstInvalid(formRef.current, invalidFields);
      return;
    }

    const input: Parameters<typeof api.settings.update>[0] = {
      forwardAddress: address === "" ? null : address,
      senderAllowlist: allowlist,
      aiModel: aiModel.trim(),
      aiMaxTokens: parsedAiMaxTokens,
      aiProvider,
      anthropicModel,
      extractionInstructions,
    };
    if (keyMode === "replace" && anthropicApiKey.trim() !== "") {
      input.anthropicApiKey = anthropicApiKey;
    }
    if (keyMode === "remove") input.anthropicApiKey = null;

    setBusy(true);
    setSaveError(null);
    setFieldErrors({});
    try {
      const next = await api.settings.update(input);
      setSettings(next);
      setForwardAddress(next.forwardAddress ?? "");
      setAllowlistText(next.senderAllowlist.join("\n"));
      setAiModel(next.aiModel);
      setAiMaxTokens(String(next.aiMaxTokens));
      setAiProvider(next.aiProvider);
      setAnthropicModel(next.anthropicModel);
      setAnthropicKeyConfigured(next.anthropicKeyConfigured);
      setAnthropicApiKey("");
      setKeyMode(next.anthropicKeyConfigured ? "unchanged" : "replace");
      setExtractionInstructions(next.extractionInstructions);
      setSaved(true);
    } catch (err) {
      setSaveError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function runTest(event: React.FormEvent) {
    event.preventDefault();
    setTestBusy(true);
    setTestError(null);
    setTestBookings([]);
    try {
      const result = await api.settings.testExtraction({
        ...(testSubject.trim() ? { subject: testSubject.trim() } : {}),
        text: testText,
      });
      if ("error" in result) setTestError(result.error);
      else setTestBookings(result.bookings);
    } catch (err) {
      setTestError(errorMessage(err));
    } finally {
      setTestBusy(false);
      void refreshUsage();
    }
  }

  // Shared-trip viewers cannot read household settings, but can manage
  // their own person-scoped calendar feeds here.
  if (forbidden) {
    return (
      <>
        <SettingsHeader />
        <div className="settings-main settings-main--narrow">
          <div className="card" style={{ alignItems: "flex-start", gap: 10 }}>
            <span className="card-title">Owners and admins only</span>
            <p className="card-body" style={{ margin: 0 }}>
              Household settings control who is in this household and whose email can write into it,
              so viewing and editing them is limited to owners and admins.
            </p>
            <p className="card-body" style={{ margin: 0 }}>
              Your own details, documents and notification settings are yours whatever your role —
              they live on your profile page.
            </p>
          </div>
          {/* A viewer's own, person-scoped feeds still live here. */}
          <CalendarFeeds api={api} canWrite={canWrite} />
          <AppearanceCard api={api} />
        </div>
        {/* The build identifier remains visible to viewers reporting a bug. */}
        <AboutBuild />
      </>
    );
  }
  if (loadFailed) {
    return (
      <>
        <SettingsHeader />
        <div className="settings-main settings-main--narrow">
          <p className="warning" role="alert">
            {loadFailed}
          </p>
          <CalendarFeeds api={api} canWrite={canWrite} />
        </div>
      </>
    );
  }

  return (
    <>
      <SettingsHeader />
      {settings === null && <LoadingState />}
      {settings !== null && (
        <div className="split-main-rail">
          <div className="settings-main">
            {/* First, deliberately, and it is where /people used to be: who is
                in the household precedes every other question this page asks,
                including whose mail may write into it. */}
            <HouseholdMembers api={api} />
            {isOwner && <HouseholdAdmin api={api} />}
            <BillingCard api={api} />
            {isInstanceAdmin && <InstanceInvitesCard api={api} />}
            <CalendarFeeds api={api} canWrite={canWrite} />
            <AppearanceCard api={api} />
            <form ref={formRef} noValidate onSubmit={save} className="card settings-form">
              <h2 className="heading-section">Extraction agent</h2>
              {saveError && (
                <p className="warning" role="alert" style={{ margin: 0 }}>
                  {saveError}
                </p>
              )}
              {saved && (
                <p className="text-muted" role="status" style={{ margin: 0 }}>
                  Settings saved.
                </p>
              )}

              <h3 className="section-kicker">Email ingest</h3>
              <FormField
                id="st-forward"
                label="Forward address"
                hint={
                  <>
                    Forward flight, hotel, or rental confirmations here from any allowlisted email.
                    In Gmail, you can also add this address under{" "}
                    <em>Settings → Forwarding and POP/IMAP</em> or a travel filter.
                  </>
                }
              >
                {(props) => (
                  <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <input
                      {...props}
                      className="input"
                      placeholder="amber-otter-swiftly-7k4m9@thetravelhq.app"
                      value={forwardAddress}
                      readOnly
                      style={{ flex: 1, minWidth: 0 }}
                    />
                    {forwardAddress && (
                      <button type="button" className="btn btn-secondary" onClick={copyAddress}>
                        {copiedAddress ? (
                          <>
                            <Check size={14} /> Copied
                          </>
                        ) : (
                          <>
                            <Copy size={14} /> Copy
                          </>
                        )}
                      </button>
                    )}
                  </div>
                )}
              </FormField>
              {isOwner && (
                <div>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={busy}
                    aria-describedby={regenerateHintId}
                    onClick={regenerateAddress}
                  >
                    Regenerate forward address
                  </button>
                  <p id={regenerateHintId} className="text-muted field-hint">
                    Regenerating permanently retires the previous address (up to 5 rotations per
                    day). Update your forwarding rules afterward.
                  </p>
                </div>
              )}
              <FormField
                id="st-allowlist"
                label="Sender allowlist"
                hint="One address or domain per line. Exact addresses can use verified DKIM when Cloudflare omits its authentication verdict; domain entries require Cloudflare verification. An empty list disables email ingest."
              >
                {(props) => (
                  <textarea
                    {...props}
                    className="input"
                    rows={4}
                    placeholder={"you@example.com\nairline.com"}
                    value={allowlistText}
                    onChange={(e) => setAllowlistText(e.target.value)}
                    readOnly={!canWrite}
                  />
                )}
              </FormField>

              {/* The retention promise, in the place the forwarding address is
                  configured — the moment someone decides to send their mail
                  here is the moment they should learn how long it stays. The
                  day counts come from the same constants the purge enforces,
                  so this paragraph cannot drift away from the behaviour. */}
              <div className="settings-retention">
                <h3 className="section-kicker" style={{ margin: 0 }}>
                  What is kept, and for how long
                </h3>
                <p className="text-muted" style={{ margin: 0 }}>
                  Forwarded mail is stored encrypted, with the same key ring that protects passport
                  and confirmation numbers. The full message is kept for{" "}
                  <strong>{RAW_RETENTION_EXTRACTED_DAYS} days</strong> after it is extracted
                  successfully, and for up to <strong>{RAW_RETENTION_UNRESOLVED_DAYS} days</strong>{" "}
                  while it is still queued or after extraction failed — long enough to retry a bad
                  extraction or diagnose it.
                </p>
                <p className="text-muted" style={{ margin: 0 }}>
                  After that the message text is deleted automatically. The sender, subject, status
                  and the bookings extracted from it are kept, so your trips are unaffected; the
                  original message simply stops being readable here.
                </p>
              </div>

              <hr className="hr" />
              <h3 className="section-kicker">Extraction model</h3>
              {(usage || byoAnthropic) && <QuotaMeter usage={usage} byoAnthropic={byoAnthropic} />}
              {usageError && (
                <StatusMessage variant="alert" className="text-muted">
                  {usageError}
                </StatusMessage>
              )}
              <FormField id="st-provider" label="AI provider">
                {(props) => (
                  <select
                    {...props}
                    className="input"
                    value={aiProvider}
                    onChange={(e) => {
                      setAiProvider(e.target.value as AiProvider);
                      setFieldErrors({});
                    }}
                    disabled={!canWrite}
                  >
                    <option value="workers-ai">Workers AI</option>
                    <option value="anthropic">Anthropic</option>
                  </select>
                )}
              </FormField>

              {aiProvider === "workers-ai" ? (
                <>
                  <FormField
                    id="st-model-preset"
                    label="Extraction model"
                    error={fieldErrors.aiModel}
                    hint="Only current extraction-compatible models are listed. If strict schema mode fails, Travel HQ retries with validated JSON mode."
                  >
                    {(props) => (
                      <select
                        {...props}
                        name="aiModel"
                        className="input"
                        value={aiModel}
                        onChange={(e) => {
                          setAiModel(e.target.value);
                          clearFieldError("aiModel");
                        }}
                        disabled={!canWrite}
                      >
                        {workersModels.map(({ name, description }) => (
                          <option value={name} key={name} title={description || undefined}>
                            {name}
                          </option>
                        ))}
                      </select>
                    )}
                  </FormField>
                  <FormField
                    id="st-ai-max-tokens"
                    label="Maximum output tokens"
                    error={fieldErrors.aiMaxTokens}
                    hint="Includes reasoning and the structured result. Use 4096 for forwarded itineraries; lower values cost less but can truncate extraction."
                  >
                    {(props) => (
                      <input
                        {...props}
                        name="aiMaxTokens"
                        className="input"
                        type="number"
                        min={MIN_WORKERS_AI_MAX_TOKENS}
                        max={MAX_WORKERS_AI_MAX_TOKENS}
                        step={256}
                        value={aiMaxTokens}
                        onChange={(e) => {
                          setAiMaxTokens(e.target.value);
                          clearFieldError("aiMaxTokens");
                        }}
                        readOnly={!canWrite}
                      />
                    )}
                  </FormField>
                </>
              ) : (
                <FormField id="st-anthropic-model" label="Anthropic model">
                  {(props) => (
                    <select
                      {...props}
                      className="input"
                      value={anthropicModel}
                      onChange={(e) => setAnthropicModel(e.target.value)}
                      disabled={!canWrite}
                    >
                      {ANTHROPIC_MODELS.map((model) => (
                        <option value={model} key={model}>
                          {model}
                        </option>
                      ))}
                    </select>
                  )}
                </FormField>
              )}

              {(anthropicKeyConfigured && keyMode === "unchanged") || keyMode === "remove" ? (
                <div className="field">
                  <span className="field-label">Anthropic API key</span>
                  {anthropicKeyConfigured && keyMode === "unchanged" ? (
                    <div
                      style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}
                    >
                      <span>
                        <Key size={14} /> Configured ••••
                      </span>
                      {isOwner && (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => setKeyMode("replace")}
                        >
                          Replace
                        </button>
                      )}
                      {isOwner && (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => setKeyMode("remove")}
                        >
                          <Trash size={14} /> Remove
                        </button>
                      )}
                    </div>
                  ) : (
                    <div>
                      <StatusMessage as="span" variant="status" className="warning">
                        Key will be removed when settings are saved.
                      </StatusMessage>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        onClick={() => {
                          setKeyMode("unchanged");
                          clearFieldError("anthropicApiKey");
                        }}
                      >
                        Keep configured key
                      </button>
                    </div>
                  )}
                  {fieldErrors.anthropicApiKey && (
                    <p className="field-error">{fieldErrors.anthropicApiKey}</p>
                  )}
                  {/* Owner-only on the server too (#92): the key bills the
                      household's own Anthropic account. */}
                  {!isOwner && (
                    <p className="text-muted field-hint">
                      Only household owners can change the API key.
                    </p>
                  )}
                </div>
              ) : (
                <FormField
                  id="st-anthropic-key"
                  label="Anthropic API key"
                  error={fieldErrors.anthropicApiKey}
                  hint={!isOwner ? "Only household owners can change the API key." : undefined}
                >
                  {(props) => (
                    <>
                      <input
                        {...props}
                        name="anthropicApiKey"
                        className="input"
                        type="password"
                        autoComplete="new-password"
                        placeholder="sk-ant-…"
                        value={anthropicApiKey}
                        onChange={(e) => {
                          setAnthropicApiKey(e.target.value);
                          clearFieldError("anthropicApiKey");
                        }}
                        readOnly={!isOwner}
                      />
                      {anthropicKeyConfigured && (
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={() => {
                            setKeyMode("unchanged");
                            setAnthropicApiKey("");
                            clearFieldError("anthropicApiKey");
                          }}
                        >
                          Cancel replace
                        </button>
                      )}
                    </>
                  )}
                </FormField>
              )}

              <hr className="hr" />
              <h3 className="section-kicker">Household guidance</h3>
              <FormField
                id="st-instructions"
                label="Household extraction instructions"
                hint={`Guidance is appended after fixed safety/schema rules. ${extractionInstructions.length}/${MAX_INSTRUCTIONS}`}
                hintClassName="field-hint--end"
              >
                {(props) => (
                  <textarea
                    {...props}
                    className="input"
                    rows={5}
                    maxLength={MAX_INSTRUCTIONS}
                    value={extractionInstructions}
                    onChange={(e) => setExtractionInstructions(e.target.value)}
                    readOnly={!canWrite}
                  />
                )}
              </FormField>
              {canWrite && (
                <div>
                  <button type="submit" className="btn btn-primary" disabled={busy}>
                    <FloppyDisk size={14} /> Save settings
                  </button>
                </div>
              )}
            </form>

            <form onSubmit={runTest} className="card settings-form">
              <h2 className="heading-section">
                <Flask size={18} style={{ verticalAlign: "-2px" }} /> Test extraction
              </h2>
              <p className="text-muted" style={{ margin: 0 }}>
                Paste a confirmation to preview extraction. No bookings are saved. Workers AI tests
                count toward your household limits.
              </p>
              <div className="field">
                <label htmlFor="test-subject">Subject</label>
                <input
                  id="test-subject"
                  className="input"
                  value={testSubject}
                  onChange={(e) => setTestSubject(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="test-body">Email body</label>
                <textarea
                  id="test-body"
                  className="input"
                  rows={8}
                  value={testText}
                  onChange={(e) => setTestText(e.target.value)}
                />
              </div>
              <div>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={testBusy || testText.length === 0}
                >
                  <Flask size={14} /> Run test
                </button>
              </div>
              {testError && (
                <p className="warning" role="alert">
                  {testError}
                </p>
              )}
              {testBookings.map((booking, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: preview bookings have no persistent ID
                <DraftBookingCard booking={booking} key={`${booking.title}-${index}`} />
              ))}
            </form>
          </div>

          <div className="rail settings-rail">
            <section aria-label="Recent ingest activity">
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <h2 className="section-kicker" style={{ margin: 0 }}>
                  Recent ingest activity
                </h2>
                <Link href="/extractions" style={{ fontSize: 12, textDecoration: "none" }}>
                  View all →
                </Link>
              </div>
              {activityError && (
                <p className="warning" role="alert" style={{ margin: 0 }}>
                  {activityError}
                </p>
              )}
              {activity.length === 0 && !activityError ? (
                <div className="card" style={{ alignItems: "flex-start", gap: 10 }}>
                  <span className="card-title">
                    <Robot size={16} style={{ marginRight: 6 }} />
                    Nothing ingested yet
                  </span>
                  <p className="card-body" style={{ margin: 0 }}>
                    Recent extraction results and failures will appear here.
                  </p>
                </div>
              ) : (
                <div className="ingest-list">
                  {activity.map((email) => (
                    // One interactive element per row: the button IS the card.
                    <article className="ingest-item" key={email.id}>
                      <button
                        type="button"
                        className="ingest-row"
                        onClick={() => setViewingEmail(email)}
                      >
                        <span className="ingest-row-top">
                          <span className="ingest-subject">{email.subject || "(no subject)"}</span>{" "}
                          <StatusChip status={email.status} />
                        </span>{" "}
                        <span className="ingest-from">From {email.from}</span>{" "}
                        {email.error && (
                          <>
                            <span className="warning">{email.error}</span>{" "}
                          </>
                        )}
                        <time className="card-meta" dateTime={email.receivedAt}>
                          {new Date(email.receivedAt).toLocaleString()}
                        </time>
                        <SrOnly>, view parsed data</SrOnly>
                      </button>
                    </article>
                  ))}
                </div>
              )}
            </section>

            {revealLog !== null && <RevealLog entries={revealLog} />}

            <AboutBuild />
          </div>
        </div>
      )}
      {viewingEmail && (
        <InboundEmailDetailDialog
          email={viewingEmail}
          api={api}
          senderAllowlist={settings?.senderAllowlist ?? null}
          onAllowlistUpdated={(nextAllowlist) => {
            setSettings((prev) => (prev ? { ...prev, senderAllowlist: nextAllowlist } : prev));
            setAllowlistText(nextAllowlist.join("\n"));
          }}
          onClose={() => setViewingEmail(null)}
          onReextracted={() => {
            void refreshActivity();
            void refreshUsage();
          }}
        />
      )}
    </>
  );
}

/** "passport_number" → "Passport number". Field NAMES only ever reach here. */
function fieldLabel(field: string | null): string {
  // Nullable since audit_log started carrying events other than reveals: an
  // edit names its fields in `fields`, not in the single `field` column. This
  // panel lists reveals only, so the fallback should never render -- it is
  // here because "Reveal" is a better thing to show than a crash if it does.
  if (!field) return "Reveal";
  const words = field.replace(/_/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * A stable, human-quotable handle for the record that was revealed. The full
 * id is a UUID nobody can read aloud; the tail is enough for an owner to match
 * an entry against a booking or person they are looking at, and it is what
 * they would paste into a question about it.
 */
function shortRef(id: string): string {
  return id.length > 8 ? `…${id.slice(-8)}` : id;
}

/**
 * The owner-visible reveal audit trail (issue #8). Renders WHO unmasked WHICH
 * record's WHICH field, and WHEN.
 *
 * It cannot render the revealed value because the server never stored one —
 * `audit_log` has no column that could hold it (see
 * migrations/0016_audit_log.sql). That is the point of the panel, not a
 * limitation of it, so the footnote says so out loud: an owner reading an
 * audit trail deserves to know what it does and does not retain.
 */
function RevealLog({ entries }: { entries: AuditEntry[] }) {
  const revealNoteId = useId();
  return (
    <section aria-label="Reveal activity">
      <h2 className="section-kicker" style={{ margin: 0 }}>
        Reveal activity
      </h2>
      {entries.length === 0 ? (
        <div className="card" style={{ alignItems: "flex-start", gap: 10 }}>
          <span className="card-title">
            <Eye size={16} style={{ marginRight: 6 }} />
            No reveals yet
          </span>
          <p className="card-body" style={{ margin: 0 }}>
            Unmasking a passport, Known Traveler, redress or confirmation number is recorded here —
            who did it and when, never the number itself.
          </p>
        </div>
      ) : (
        <>
          <ul className="reveal-list" aria-describedby={revealNoteId}>
            {entries.map((entry) => (
              <li className="reveal-item" key={entry.id}>
                <span className="reveal-what">
                  {fieldLabel(entry.field)}
                  {" · "}
                  <span className="reveal-ref">
                    {entry.subjectType} {shortRef(entry.subjectId)}
                  </span>
                </span>
                <span className="reveal-who">{entry.actorEmail}</span>
                <time className="card-meta" dateTime={entry.at}>
                  {new Date(entry.at).toLocaleString()}
                </time>
              </li>
            ))}
          </ul>
          <p id={revealNoteId} className="text-muted field-hint" style={{ margin: 0 }}>
            Revealed values are never stored in this log.
          </p>
        </>
      )}
    </section>
  );
}

/**
 * The running build, parked at the foot of the rail. Nobody comes to Settings
 * looking for it, so it is deliberately quiet — but a bug report is worth far
 * more when it can name the build it came from instead of describing it, and
 * "the configuration screen" is where people already go hunting for that kind
 * of fact.
 *
 * __APP_VERSION__ is substituted at build time from package.json's `version`
 * (see the `define` in vite.config.ts, mirrored in vitest.client.config.ts).
 * It is not a string typed in here, because a hand-copied number is exactly
 * the thing that goes stale a release later and then misidentifies the build
 * in every report that quotes it.
 */
function AboutBuild() {
  return (
    <section aria-label="About this build">
      <h2 className="section-kicker" style={{ margin: 0 }}>
        About this build
      </h2>
      <div className="card" style={{ alignItems: "flex-start", gap: 10 }}>
        <span className="card-title">
          <Info size={16} style={{ marginRight: 6 }} />
          Travel HQ <span className="build-version">v{__APP_VERSION__}</span>
        </span>
        <p className="card-body text-muted" style={{ margin: 0 }}>
          Quote this version when reporting a problem — it identifies the exact build you were
          using. What changed in each release is recorded in CHANGELOG.md.
        </p>
      </div>
    </section>
  );
}

function StatusChip({ status }: { status: InboundEmailMetadata["status"] }) {
  // .ingest-status keeps the pill its natural size next to a multi-line
  // subject; the row's top line pins it with align-items: flex-start.
  const cls =
    status === "extracted"
      ? "tag-accent"
      : status === "failed" || status === "rejected"
        ? "tag-warn"
        : "tag-neutral";
  return <span className={`tag ingest-status ${cls}`}>{status}</span>;
}

function SettingsHeader() {
  return (
    <header className="page-header">
      <div className="page-title-group">
        <h1 className="heading-page">Settings</h1>
        <p className="page-subline">How the email ingest agent works for this household.</p>
      </div>
    </header>
  );
}

/**
 * The household's Workers AI allowance as two meters (month, day). With the
 * household's own Anthropic key active, extraction is billed to that key and
 * the shared caps do not apply -- said with a badge rather than hidden, since
 * switching back to Workers AI brings the caps back.
 */
function QuotaMeter({
  usage,
  byoAnthropic,
}: {
  usage: { monthly: number; monthlyLimit: number; daily: number; dailyLimit: number } | null;
  byoAnthropic: boolean;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: non-form ARIA group container
    <div className="quota-card" role="group" aria-label="Workers AI quota">
      <div className="quota-head">
        <strong>Workers AI quota</strong>
        {byoAnthropic && <span className="tag tag-ok">BYO Anthropic Key · Uncapped</span>}
      </div>
      {usage && (
        <>
          <Meter
            label="This month"
            used={usage.monthly}
            limit={usage.monthlyLimit}
            text={
              <>
                {usage.monthly} / {usage.monthlyLimit} extractions this month
              </>
            }
            uncapped={byoAnthropic}
          />
          <Meter
            label="Today"
            used={usage.daily}
            limit={usage.dailyLimit}
            text={
              <>
                {usage.daily} / {usage.dailyLimit} today
              </>
            }
            uncapped={byoAnthropic}
          />
        </>
      )}
      <p className="text-muted quota-note">
        Limits reset at midnight UTC. Extractions using your Anthropic key are exempt.
      </p>
    </div>
  );
}

function Meter({
  label,
  used,
  limit,
  text,
  uncapped,
}: {
  label: string;
  used: number;
  limit: number;
  text: ReactNode;
  uncapped: boolean;
}) {
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const tone = uncapped ? " is-ok" : pct >= 90 ? " is-danger" : pct >= 70 ? " is-warn" : "";
  return (
    <div className="quota-meter">
      <div className="quota-row">
        <span className="quota-label">{label}</span>
        <span className="quota-count">{text}</span>
      </div>
      <div
        className="meter-track"
        role="progressbar"
        aria-label={`Workers AI extractions ${label.toLowerCase()}`}
        aria-valuemin={0}
        aria-valuemax={limit}
        aria-valuenow={Math.min(used, limit)}
      >
        <div className={`meter-fill${tone}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}
