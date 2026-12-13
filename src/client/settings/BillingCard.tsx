import { useEffect, useRef, useState } from "react";
import { ArrowSquareOut, CheckCircle, Sparkle } from "@phosphor-icons/react";
import { api as defaultApi } from "../api/client.js";
import { useIdentity } from "../api/identity.js";
import { useOptionalBillingContext } from "../api/billing.js";
import { errorMessage } from "../lib/errors.js";
import { FAMILY_PRO_PRICE_LABEL, type BillingSummary } from "../../shared/billing.js";

const PRO_BENEFITS = [
  "Unlimited active family trips",
  "Personal @thetravelhq.app email forwarding & AI / PDF booking imports",
  "Free-Cancellation Radar & automated Trip Check warnings",
  "Morning push digests, pre-event reminders & private calendar (.ics) feeds",
  "Host multi-household trips & Decision Board voting (invited guests always join free)",
] as const;

function formatPeriodDate(iso: string | null): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(parsed);
}

function readUpgradeParam(): boolean {
  try {
    return new URLSearchParams(window.location.search).get("upgrade") === "1";
  } catch {
    return false;
  }
}

function readBillingHash(): boolean {
  try {
    return window.location.hash === "#billing";
  } catch {
    return false;
  }
}

function readCheckoutReturnParam(): "success" | "canceled" | null {
  try {
    const param = new URLSearchParams(window.location.search).get("billing");
    if (param === "success" || param === "canceled") return param;
  } catch {
    // Ignore malformed location in non-browser harnesses.
  }
  return null;
}

export function BillingCard({
  api = defaultApi,
  navigate = (url: string) => {
    window.location.assign(url);
  },
}: {
  api?: typeof defaultApi;
  /** Test seam for Stripe Checkout / Portal redirects. */
  navigate?: (url: string) => void;
}) {
  const identity = useIdentity();
  const billingCtx = useOptionalBillingContext();
  const useShared = billingCtx !== null && api === billingCtx.api;
  const isOwner = identity?.role === "owner";
  const sectionRef = useRef<HTMLElement>(null);
  const [localSummary, setLocalSummary] = useState<BillingSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [returnBanner] = useState<"success" | "canceled" | null>(() =>
    useShared ? null : readCheckoutReturnParam(),
  );
  const [localUpgradeRequested] = useState<boolean>(() => readUpgradeParam());
  const [hashTargetsBilling] = useState<boolean>(() => readBillingHash());

  useEffect(() => {
    if (useShared) return;
    const getBilling = api.billing?.get;
    if (typeof getBilling !== "function") return;
    let cancelled = false;
    void getBilling()
      .then((data) => {
        if (!cancelled) setLocalSummary(data);
      })
      .catch(() => {
        // Non-blocking: Settings still renders cleanly if billing fails to load.
      });
    return () => {
      cancelled = true;
    };
  }, [api, useShared]);

  const summary = useShared ? billingCtx.summary : localSummary;
  const upgradeRequested =
    (useShared ? billingCtx.upgradeRequested : false) || localUpgradeRequested;
  const showEarlyAccessFallback =
    Boolean(summary && !summary.billingEnforced) && (upgradeRequested || hashTargetsBilling);
  const billingVisible = Boolean(summary?.billingEnforced) || showEarlyAccessFallback;

  useEffect(() => {
    if (!billingVisible) return;
    if (window.location.hash === "#billing" || showEarlyAccessFallback) {
      sectionRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    }
  }, [billingVisible, showEarlyAccessFallback]);

  // Self-hosted or non-enforced deployments keep Settings clutter-free on routine visits.
  if (!summary || (!summary.billingEnforced && !showEarlyAccessFallback)) return null;

  if (showEarlyAccessFallback) {
    return (
      <section
        id="billing"
        ref={sectionRef}
        className="card settings-form billing-card"
        aria-labelledby="billing-heading"
        data-testid="billing-early-access-card"
      >
        <div className="billing-head">
          <div>
            <h2 id="billing-heading" className="heading-section" style={{ margin: 0 }}>
              Plan &amp; Billing
            </h2>
            <p className="text-muted" style={{ margin: "4px 0 0" }}>
              One subscription covers your whole household.
            </p>
          </div>
          <span className="tag tag-ok">Family Pro · Early Access</span>
        </div>

        <p className="billing-banner billing-banner--ok" role="status">
          <CheckCircle size={15} aria-hidden="true" />
          All Family Pro features are already included for your household at no cost during early
          access. No upgrade or payment is needed right now.
        </p>
      </section>
    );
  }

  const isPro = summary.plan === "pro";
  const periodDate = formatPeriodDate(summary.currentPeriodEnd);

  async function startCheckout() {
    setBusy(true);
    setError(null);
    try {
      const { url } = await api.billing.checkout();
      navigate(url);
    } catch (err: unknown) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  async function openPortal() {
    setBusy(true);
    setError(null);
    try {
      const { url } = await api.billing.portal();
      navigate(url);
    } catch (err: unknown) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <section
      id="billing"
      ref={sectionRef}
      className="card settings-form billing-card"
      aria-labelledby="billing-heading"
    >
      <div className="billing-head">
        <div>
          <h2 id="billing-heading" className="heading-section" style={{ margin: 0 }}>
            Plan &amp; Billing
          </h2>
          <p className="text-muted" style={{ margin: "4px 0 0" }}>
            One subscription covers your whole household.
          </p>
        </div>
        <span className={`tag ${isPro ? "tag-ok" : "tag-neutral"}`}>
          {isPro
            ? summary.isOverride
              ? "Family Pro · Complimentary"
              : "Family Pro"
            : "Free Starter"}
        </span>
      </div>

      {returnBanner === "success" && (
        <p className="billing-banner billing-banner--ok" role="status">
          <CheckCircle size={15} aria-hidden="true" />
          {isPro
            ? "You're on Family Pro! Everything is unlocked for your household."
            : "Thanks for upgrading! Your Family Pro subscription is activating — refresh in a moment if it hasn't appeared yet."}
        </p>
      )}
      {returnBanner === "canceled" && (
        <p className="text-muted" role="status" style={{ margin: 0 }}>
          Checkout was canceled — no charges were made.
        </p>
      )}
      {error && (
        <p className="warning" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      )}

      {isPro ? (
        <div className="billing-status-meta">
          <p className="card-body" style={{ margin: 0 }}>
            {summary.isOverride
              ? "Your household has complimentary Family Pro access."
              : summary.status === "past_due"
                ? "Your last renewal payment failed. Update your payment method to keep Family Pro active."
                : summary.cancelAtPeriodEnd && periodDate
                  ? `Family Pro stays active until ${periodDate}, then switches to Free Starter.`
                  : periodDate
                    ? `Family Pro renews automatically on ${periodDate}.`
                    : "Family Pro is active for your household."}
          </p>
          {isOwner && summary.hasStripeCustomer && (
            <div>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busy}
                onClick={() => void openPortal()}
              >
                <ArrowSquareOut size={15} aria-hidden="true" />
                {busy ? "Opening portal…" : "Manage billing & invoices"}
              </button>
            </div>
          )}
          {!isOwner && !summary.isOverride && (
            <p className="text-muted" style={{ margin: 0 }}>
              Ask a household owner to manage invoices or subscription changes.
            </p>
          )}
        </div>
      ) : (
        <>
          <div className="billing-usage-row">
            <span>Active household trips</span>
            <strong>
              {summary.activeTripCount} / {summary.activeTripLimit ?? 1} used
            </strong>
          </div>

          <ul className="billing-benefits">
            {PRO_BENEFITS.map((item) => (
              <li key={item}>
                <Sparkle size={14} aria-hidden="true" />
                <span>{item}</span>
              </li>
            ))}
          </ul>

          {isOwner ? (
            <div className="billing-actions">
              {summary.checkoutConfigured ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => void startCheckout()}
                >
                  <Sparkle size={15} aria-hidden="true" />
                  {busy
                    ? "Redirecting to checkout…"
                    : `Upgrade to Family Pro — ${FAMILY_PRO_PRICE_LABEL}`}
                </button>
              ) : (
                <p className="text-muted" style={{ margin: 0 }}>
                  Online checkout is not configured yet on this server.
                </p>
              )}
              {summary.hasStripeCustomer && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={busy}
                  onClick={() => void openPortal()}
                >
                  View past invoices
                </button>
              )}
            </div>
          ) : (
            <p className="text-muted" style={{ margin: 0 }}>
              Ask a household owner to upgrade to Family Pro ({FAMILY_PRO_PRICE_LABEL}).
            </p>
          )}
        </>
      )}
    </section>
  );
}
